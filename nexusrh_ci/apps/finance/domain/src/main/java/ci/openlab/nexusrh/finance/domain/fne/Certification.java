package ci.openlab.nexusrh.finance.domain.fne;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.stream.Collectors;

/**
 * Certification d'une pièce. Immuable : chaque transition rend un nouvel état et
 * refuse les passages interdits. Règle centrale : une pièce qui a PEUT-ÊTRE été
 * certifiée (UNKNOWN) n'est jamais renvoyée sans décision humaine, car la DGI
 * n'offre aucune protection contre les doublons.
 */
public record Certification(BillingDocument document, CertificationStatus status,
                            int attempts, Instant nextAttemptAt, String errorCode, String errorDetail,
                            FneReceipt receipt, Instant updatedAt) {

    public static final String INTERRUPTED = "INTERRUPTED";
    public static final String AMOUNT_MISMATCH = "AMOUNT_MISMATCH";
    public static final String REFUND_ON_PORTAL = "REFUND_ON_PORTAL";
    public static final String WAITING_ORIGINAL = "WAITING_ORIGINAL";
    public static final String CUSTOMER_INCOMPLETE = "CUSTOMER_INCOMPLETE";

    private static final Duration MAX_BACKOFF = Duration.ofHours(1);
    private static final Duration RECHECK = Duration.ofMinutes(5);

    public static Certification pending(BillingDocument doc, Instant now) {
        return new Certification(doc, CertificationStatus.PENDING, 0, now, null, null, null, now);
    }

    public Certification notRequired(String reason, Instant now) {
        requireUnsent();
        return to(CertificationStatus.NOT_REQUIRED, attempts, null, reason, null, null, now);
    }

    public Certification blocked(List<Customer.Defect> defects, Instant now) {
        requireUnsent();
        return to(CertificationStatus.BLOCKED, attempts, now.plus(RECHECK), CUSTOMER_INCOMPLETE,
                defects.stream().map(Enum::name).collect(Collectors.joining(",")), null, now);
    }

    /** Avoir en attente du sort de sa facture d'origine. */
    public Certification waiting(Instant now) {
        requireUnsent();
        return to(CertificationStatus.PENDING, attempts, now.plus(RECHECK), WAITING_ORIGINAL, null, null, now);
    }

    /** À enregistrer AVANT l'appel : un arrêt brutal laisse une trace. */
    public Certification sending(Instant now) {
        requireUnsent();
        return to(CertificationStatus.SENDING, attempts + 1, null, null, null, null, now);
    }

    public Certification certified(FneReceipt r, Instant now) {
        require(CertificationStatus.SENDING);
        boolean mismatch = r.certifiedAmount() != null && r.certifiedAmount() != document.amountFcfa();
        return to(CertificationStatus.CERTIFIED, attempts, null, mismatch ? AMOUNT_MISMATCH : null,
                mismatch ? "Montant certifié : " + r.certifiedAmount() : null, r, now);
    }

    public Certification rejected(String code, String detail, Instant now) {
        if (status != CertificationStatus.SENDING) requireUnsent();
        return to(CertificationStatus.REJECTED, attempts, null, code, detail, null, now);
    }

    /** La demande n'a pas atteint la DGI : nouvel essai espacé, sans risque de doublon. */
    public Certification notSent(String code, String detail, Instant now) {
        require(CertificationStatus.SENDING);
        Duration wait = Duration.ofMinutes(1L << Math.min(attempts, 10));
        return to(CertificationStatus.PENDING, attempts, now.plus(wait.compareTo(MAX_BACKOFF) > 0 ? MAX_BACKOFF : wait),
                code, detail, null, now);
    }

    public Certification unknown(String code, String detail, Instant now) {
        require(CertificationStatus.SENDING);
        return to(CertificationStatus.UNKNOWN, attempts, null, code, detail, null, now);
    }

    /** Relance demandée par un humain : après un refus, ou après avoir constaté l'absence de la pièce sur le portail. */
    public Certification retry(boolean confirmedAbsentFromPortal, Instant now) {
        requireHumanDecision();
        if (status == CertificationStatus.UNKNOWN && !confirmedAbsentFromPortal) {
            throw new IllegalTransition("vérification sur le portail FNE non confirmée");
        }
        return to(CertificationStatus.PENDING, attempts, now, null, null, null, now);
    }

    /** La pièce existe sur le portail : l'humain reporte sa référence. */
    public Certification resolvedByHand(FneReceipt r, Instant now) {
        requireHumanDecision();
        return to(CertificationStatus.CERTIFIED, attempts, null, null, null, r, now);
    }

    private Certification to(CertificationStatus s, int n, Instant next, String code, String detail, FneReceipt r, Instant now) {
        return new Certification(document, s, n, next, code, detail, r, now);
    }

    private void requireUnsent() {
        if (status != CertificationStatus.PENDING && status != CertificationStatus.BLOCKED) {
            throw new IllegalTransition("transition impossible depuis " + status);
        }
    }

    private void requireHumanDecision() {
        if (status != CertificationStatus.UNKNOWN && status != CertificationStatus.REJECTED) {
            throw new IllegalTransition("aucune décision attendue depuis " + status);
        }
    }

    private void require(CertificationStatus expected) {
        if (status != expected) throw new IllegalTransition(expected + " attendu, " + status + " trouvé");
    }

    public static final class IllegalTransition extends IllegalStateException {
        public IllegalTransition(String message) { super(message); }
    }
}
