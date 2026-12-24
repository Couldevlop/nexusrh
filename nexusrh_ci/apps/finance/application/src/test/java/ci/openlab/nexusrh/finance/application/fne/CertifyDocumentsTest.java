package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.application.ApplicationException;
import ci.openlab.nexusrh.finance.application.fne.port.Alerts;
import ci.openlab.nexusrh.finance.application.fne.port.BillingDocuments;
import ci.openlab.nexusrh.finance.application.fne.port.Certifications;
import ci.openlab.nexusrh.finance.application.fne.port.FneGateway;
import ci.openlab.nexusrh.finance.application.fne.port.PlatformStore;
import ci.openlab.nexusrh.finance.domain.fne.*;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.*;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CertifyDocumentsTest {
    private static final Instant T0 = Instant.parse("2027-01-04T08:00:00Z");
    private static final Customer OK = new Customer("Démo", BillingTemplate.B2B, "1234567A", "0709080765", "a@demo.test");

    private Instant now = T0;
    private final Map<UUID, BillingDocument> docs = new LinkedHashMap<>();
    private final Map<UUID, Certification> certs = new LinkedHashMap<>();
    private final Map<Environment, Platform> platforms = new EnumMap<>(Environment.class);
    private final List<Alerts.Kind> alerts = new ArrayList<>();
    private final List<String> calls = new ArrayList<>();
    private final Deque<FneGateway.Outcome> outcomes = new ArrayDeque<>();
    private CertifyDocuments useCase;

    @BeforeEach
    void setUp() {
        platforms.put(Environment.PRODUCTION, new Platform(Environment.PRODUCTION, "https://x.gouv.ci/ws", new ApiKey("k"),
                "Siège", "OPENLAB", PaymentMethod.TRANSFER, true, T0.minusSeconds(60), null, false, null));
        Clock clock = new Clock() {
            @Override public ZoneId getZone() { return ZoneOffset.UTC; }
            @Override public Clock withZone(ZoneId z) { return this; }
            @Override public Instant instant() { return now; }
        };
        useCase = new CertifyDocuments(new PlatformStore() {
            @Override public Optional<Platform> find(Environment e) { return Optional.ofNullable(platforms.get(e)); }
            @Override public void save(Platform p) { platforms.put(p.environment(), p); }
            @Override public void recordStickers(Environment e, int balance, boolean warning) { calls.add("stickers " + balance); }
        }, new BillingDocuments() {
            @Override public Optional<BillingDocument> find(UUID id) { return Optional.ofNullable(docs.get(id)); }
            @Override public Optional<Instant> issuedAt(UUID id) { return find(id).map(d -> T0); }
            @Override public List<BillingDocument> untrackedSince(Instant t) {
                return docs.values().stream().filter(d -> !certs.containsKey(d.id())).toList();
            }
        }, new Certifications() {
            @Override public void insertIfAbsent(Certification c) { certs.putIfAbsent(c.document().id(), c); }
            @Override public Optional<Certification> find(UUID id) { return Optional.ofNullable(certs.get(id)); }
            @Override public List<Certification> due(Instant t, int limit) {
                return certs.values().stream().filter(c -> c.nextAttemptAt() != null && !c.nextAttemptAt().isAfter(t))
                        .map(c -> new Certification(docs.get(c.document().id()), c.status(), c.attempts(), c.nextAttemptAt(),
                                c.errorCode(), c.errorDetail(), c.receipt(), c.updatedAt())).toList();
            }
            @Override public List<Certification> sendingSince(Instant t) {
                return certs.values().stream().filter(c -> c.status() == CertificationStatus.SENDING && c.updatedAt().isBefore(t)).toList();
            }
            @Override public List<Certification> latest(int n) { return List.copyOf(certs.values()); }
            @Override public boolean replace(Certification before, Certification after) {
                Certification cur = certs.get(before.document().id());
                if (cur.status() != before.status() || cur.attempts() != before.attempts()) return false;
                certs.put(after.document().id(), after);
                return true;
            }
        }, new FneGateway() {
            @Override public Outcome sign(Platform p, BillingDocument d) { calls.add("sign " + d.number()); return outcomes.remove(); }
            @Override public Outcome refund(Platform p, FneReceipt r) { calls.add("refund " + r.fneInvoiceId()); return outcomes.remove(); }
        }, (kind, message) -> alerts.add(kind), clock);
    }

    private BillingDocument invoice(String number, Customer customer) {
        BillingDocument d = new BillingDocument(UUID.randomUUID(), DocumentKind.INVOICE, number, null, false, customer, "Abonnement", 900_000);
        docs.put(d.id(), d);
        return d;
    }

    private BillingDocument credit(BillingDocument original) {
        docs.put(original.id(), new BillingDocument(original.id(), original.kind(), original.number(), null, true,
                original.customer(), original.label(), original.amountFcfa()));
        BillingDocument d = new BillingDocument(UUID.randomUUID(), DocumentKind.CREDIT_NOTE, "AV-1", original.id(), false,
                original.customer(), "Avoir", original.amountFcfa());
        docs.put(d.id(), d);
        return d;
    }

    private static FneGateway.Outcome accepted(String ref) {
        return new FneGateway.Outcome.Accepted(new FneReceipt(ref, "https://x.gouv.ci/v/" + ref, "id-" + ref, List.of("i1"), 900_000L, 9, false));
    }

    private CertificationStatus status(BillingDocument d) { return certs.get(d.id()).status(); }

    @Test
    void certifieUneFacturePuisSonAvoir() {
        BillingDocument inv = invoice("NX-1", OK);
        outcomes.add(accepted("F1"));
        useCase.sweep();
        assertThat(status(inv)).isEqualTo(CertificationStatus.CERTIFIED);
        BillingDocument av = credit(inv);
        outcomes.add(accepted("A1"));
        useCase.sweep();
        assertThat(status(av)).isEqualTo(CertificationStatus.CERTIFIED);
        assertThat(calls).containsExactly("sign NX-1", "stickers 9", "refund id-F1", "stickers 9");
        assertThat(alerts).isEmpty();
    }

    @Test
    void uneReponsePerdueArreteTout() {
        BillingDocument a = invoice("NX-1", OK);
        BillingDocument b = invoice("NX-2", OK);
        outcomes.add(new FneGateway.Outcome.Lost("TIMEOUT", null));
        useCase.sweep();
        assertThat(status(a)).isEqualTo(CertificationStatus.UNKNOWN);
        assertThat(status(b)).isEqualTo(CertificationStatus.PENDING);
        outcomes.add(accepted("F2"));
        now = now.plus(Duration.ofDays(3));
        useCase.sweep();
        assertThat(calls).containsExactly("sign NX-1", "sign NX-2", "stickers 9");
        assertThat(status(a)).isEqualTo(CertificationStatus.UNKNOWN);
        assertThat(alerts).containsExactly(Alerts.Kind.FNE_UNKNOWN);
        assertThatThrownBy(() -> useCase.retry(a.id(), false)).isInstanceOf(ApplicationException.class);
    }

    @Test
    void unEnvoiInterrompuDevientInconnuEtNeRepartPas() {
        BillingDocument a = invoice("NX-1", OK);
        certs.put(a.id(), Certification.pending(a, now).sending(now));
        useCase.sweep();
        assertThat(status(a)).isEqualTo(CertificationStatus.SENDING);
        now = now.plus(Duration.ofMinutes(6));
        useCase.sweep();
        assertThat(status(a)).isEqualTo(CertificationStatus.UNKNOWN);
        assertThat(calls).isEmpty();
    }

    @Test
    void uneCleRefuseeArreteLePassageEtLaPieceResteEnAttente() {
        BillingDocument a = invoice("NX-1", OK);
        invoice("NX-2", OK);
        outcomes.add(new FneGateway.Outcome.Unauthorized("Unauthorized"));
        useCase.sweep();
        assertThat(calls).containsExactly("sign NX-1");
        assertThat(status(a)).isEqualTo(CertificationStatus.PENDING);
        assertThat(alerts).containsExactly(Alerts.Kind.FNE_UNAUTHORIZED);
    }

    @Test
    void uneFicheIncompleteBloqueUneFoisPuisRepartSeule() {
        BillingDocument a = invoice("NX-1", new Customer("Démo", BillingTemplate.B2B, null, "0709080765", "a@demo.test"));
        useCase.sweep();
        now = now.plus(Duration.ofMinutes(6));
        useCase.sweep();
        assertThat(alerts).containsExactly(Alerts.Kind.FNE_BLOCKED);
        docs.put(a.id(), new BillingDocument(a.id(), a.kind(), a.number(), null, false, OK, a.label(), a.amountFcfa()));
        outcomes.add(accepted("F1"));
        now = now.plus(Duration.ofMinutes(6));
        useCase.sweep();
        assertThat(status(a)).isEqualTo(CertificationStatus.CERTIFIED);
    }

    @Test
    void annuleeAvantEnvoiNiLaFactureNiLavoirNePartent() {
        BillingDocument a = invoice("NX-1", OK);
        BillingDocument av = credit(a);
        useCase.sweep();
        now = now.plus(Duration.ofMinutes(6));
        useCase.sweep();
        assertThat(status(a)).isEqualTo(CertificationStatus.NOT_REQUIRED);
        assertThat(status(av)).isEqualTo(CertificationStatus.NOT_REQUIRED);
        assertThat(calls).isEmpty();
    }

    @Test
    void rienNePartTantQueLaProductionNestPasActive() {
        platforms.remove(Environment.PRODUCTION);
        BillingDocument a = invoice("NX-1", OK);
        useCase.sweep();
        assertThat(certs).isEmpty();
        assertThat(useCase.stateOf(a.id()).required()).isFalse();
    }

    @Test
    void unePieceRecenteEstExigeeAvantMemeLePremierPassage() {
        BillingDocument a = invoice("NX-1", OK);
        assertThat(useCase.stateOf(a.id())).isEqualTo(new CertifyDocuments.DocumentState(true, null));
        assertThatThrownBy(() -> useCase.stateOf(UUID.randomUUID())).isInstanceOf(ApplicationException.class);
    }
}
