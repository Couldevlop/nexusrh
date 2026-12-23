package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.application.ApplicationException;
import ci.openlab.nexusrh.finance.application.fne.port.Alerts;
import ci.openlab.nexusrh.finance.application.fne.port.BillingDocuments;
import ci.openlab.nexusrh.finance.application.fne.port.Certifications;
import ci.openlab.nexusrh.finance.application.fne.port.FneGateway;
import ci.openlab.nexusrh.finance.application.fne.port.FneGateway.Outcome;
import ci.openlab.nexusrh.finance.application.fne.port.PlatformStore;
import ci.openlab.nexusrh.finance.domain.fne.BillingDocument;
import ci.openlab.nexusrh.finance.domain.fne.Certification;
import ci.openlab.nexusrh.finance.domain.fne.CertificationPolicy;
import ci.openlab.nexusrh.finance.domain.fne.CertificationPolicy.Decision;
import ci.openlab.nexusrh.finance.domain.fne.CertificationStatus;
import ci.openlab.nexusrh.finance.domain.fne.Environment;
import ci.openlab.nexusrh.finance.domain.fne.FneReceipt;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;

/** Certification des factures et avoirs réels d'OpenLab, en production uniquement. */
public final class CertifyDocuments {
    private static final int BATCH = 50;
    /** Au-delà, l'envoi a été interrompu (le délai d'appel est bien plus court). */
    private static final Duration STALE = Duration.ofMinutes(5);

    /** État d'une pièce ; {@code certification} nulle si elle n'est pas (encore) suivie. */
    public record DocumentState(boolean required, Certification certification) { }

    private final PlatformStore platforms;
    private final BillingDocuments documents;
    private final Certifications certifications;
    private final FneGateway gateway;
    private final Alerts alerts;
    private final Clock clock;

    public CertifyDocuments(PlatformStore platforms, BillingDocuments documents, Certifications certifications,
                            FneGateway gateway, Alerts alerts, Clock clock) {
        this.platforms = platforms;
        this.documents = documents;
        this.certifications = certifications;
        this.gateway = gateway;
        this.alerts = alerts;
        this.clock = clock;
    }

    /** Un passage complet. Deux passages simultanés sont sans danger : chaque envoi est réservé en base. */
    public void sweep() {
        flagInterrupted();
        Platform platform = platforms.find(Environment.PRODUCTION).orElse(null);
        if (platform == null || !platform.enabled() || !platform.complete()) return;
        for (BillingDocument doc : documents.untrackedSince(platform.activatedAt())) {
            certifications.insertIfAbsent(Certification.pending(doc, clock.instant()));
        }
        for (Certification c : certifications.due(clock.instant(), BATCH)) {
            if (!process(platform, c)) return;
        }
    }

    public List<Certification> latest() { return certifications.latest(200); }

    public DocumentState stateOf(UUID documentId) {
        Optional<Certification> tracked = certifications.find(documentId);
        if (tracked.isPresent()) {
            return new DocumentState(tracked.get().status() != CertificationStatus.NOT_REQUIRED, tracked.get());
        }
        Instant issuedAt = documents.issuedAt(documentId).orElseThrow(ApplicationException::notFound);
        Instant activatedAt = platforms.find(Environment.PRODUCTION).map(Platform::activatedAt).orElse(null);
        return new DocumentState(activatedAt != null && !issuedAt.isBefore(activatedAt), null);
    }

    public Certification retry(UUID documentId, boolean confirmedAbsentFromPortal) {
        return decideByHand(documentId, c -> c.retry(confirmedAbsentFromPortal, clock.instant()));
    }

    public Certification resolve(UUID documentId, FneReceipt receipt) {
        return decideByHand(documentId, c -> c.resolvedByHand(receipt, clock.instant()));
    }

    private Certification decideByHand(UUID id, java.util.function.UnaryOperator<Certification> decision) {
        Certification before = certifications.find(id).orElseThrow(ApplicationException::notFound);
        Certification after;
        try {
            after = decision.apply(before);
        } catch (Certification.IllegalTransition e) {
            throw ApplicationException.conflict("TRANSITION_REFUSED");
        }
        if (!certifications.replace(before, after)) throw ApplicationException.conflict("CHANGED_MEANWHILE");
        return after;
    }

    private void flagInterrupted() {
        Instant now = clock.instant();
        for (Certification c : certifications.sendingSince(now.minus(STALE))) {
            if (certifications.replace(c, c.unknown(Certification.INTERRUPTED, null, now))) alertUnknown(c);
        }
    }

    /** Rend false quand il est inutile de poursuivre le passage (clé refusée, DGI injoignable). */
    private boolean process(Platform platform, Certification c) {
        BillingDocument doc = c.document();
        Certification original = doc.creditOf() == null ? null : certifications.find(doc.creditOf()).orElse(null);
        Instant now = clock.instant();
        return switch (CertificationPolicy.decide(doc, original)) {
            case Decision.Send ignored -> send(platform, c, () -> gateway.sign(platform, doc));
            case Decision.SendRefund r -> send(platform, c, () -> gateway.refund(platform, r.original()));
            case Decision.Skip s -> done(certifications.replace(c, c.notRequired(s.reason(), now)));
            case Decision.WaitForOriginal ignored -> done(certifications.replace(c, c.waiting(now)));
            case Decision.Reject r -> {
                if (certifications.replace(c, c.rejected(r.code(), null, now))) alertRejected(doc, r.code());
                yield true;
            }
            case Decision.Block b -> {
                Certification blocked = c.blocked(b.defects(), now);
                boolean news = c.status() != CertificationStatus.BLOCKED || !Objects.equals(c.errorDetail(), blocked.errorDetail());
                if (certifications.replace(c, blocked) && news) {
                    alerts.raise(Alerts.Kind.FNE_BLOCKED, "Facture " + doc.number()
                            + " non certifiée : la fiche de facturation du client est incomplète (" + blocked.errorDetail() + ").");
                }
                yield true;
            }
        };
    }

    private static boolean done(boolean ignoredResult) { return true; }

    private boolean send(Platform platform, Certification c, Supplier<Outcome> call) {
        Certification sending = c.sending(clock.instant());
        // Réservation enregistrée AVANT l'appel : un second passage ne peut pas envoyer la même pièce.
        if (!certifications.replace(c, sending)) return true;
        Outcome outcome = call.get();
        Instant now = clock.instant();
        String number = c.document().number();
        return switch (outcome) {
            case Outcome.Accepted a -> {
                Certification certified = sending.certified(a.receipt(), now);
                certifications.replace(sending, certified);
                afterCertified(platform, certified);
                yield true;
            }
            case Outcome.Refused r -> {
                if (certifications.replace(sending, sending.rejected(r.code(), r.detail(), now))) alertRejected(c.document(), r.detail());
                yield true;
            }
            case Outcome.Unauthorized u -> {
                certifications.replace(sending, sending.notSent("UNAUTHORIZED", u.detail(), now));
                alerts.raise(Alerts.Kind.FNE_UNAUTHORIZED, "La DGI refuse la clé d'accès FNE : aucune facture n'est plus certifiée.");
                yield false;
            }
            case Outcome.NotSent n -> {
                certifications.replace(sending, sending.notSent(n.code(), n.detail(), now));
                yield false;
            }
            case Outcome.Lost l -> {
                if (certifications.replace(sending, sending.unknown(l.code(), l.detail(), now))) alertUnknown(c);
                yield false;
            }
        };
    }

    private void afterCertified(Platform platform, Certification c) {
        FneReceipt r = c.receipt();
        if (Certification.AMOUNT_MISMATCH.equals(c.errorCode())) {
            alerts.raise(Alerts.Kind.FNE_AMOUNT, "Pièce " + c.document().number() + " : la DGI a certifié "
                    + r.certifiedAmount() + " FCFA au lieu de " + c.document().amountFcfa() + ".");
        }
        if (r.stickerBalance() == null) return;
        platforms.recordStickers(platform.environment(), r.stickerBalance(), r.stickerWarning());
        if (r.stickerWarning()) {
            alerts.raise(Alerts.Kind.FNE_STICKERS, "Le stock de stickers FNE est bientôt épuisé : rechargez-le sur le portail de la DGI.");
        }
    }

    private void alertRejected(BillingDocument doc, String why) {
        alerts.raise(Alerts.Kind.FNE_REJECTED, "La DGI a refusé la pièce " + doc.number() + (why == null ? "." : " : " + why));
    }

    private void alertUnknown(Certification c) {
        alerts.raise(Alerts.Kind.FNE_UNKNOWN, "Pièce " + c.document().number()
                + " : réponse de la DGI non reçue. Vérifiez sur le portail FNE si elle existe avant de la renvoyer.");
    }
}
