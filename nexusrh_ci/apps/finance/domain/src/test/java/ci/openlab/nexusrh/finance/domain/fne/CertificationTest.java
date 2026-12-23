package ci.openlab.nexusrh.finance.domain.fne;

import ci.openlab.nexusrh.finance.domain.fne.CertificationPolicy.Decision;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CertificationTest {
    private static final Instant T0 = Instant.parse("2027-01-04T08:00:00Z");
    private static final Customer OK = new Customer("Démo", BillingTemplate.B2B, "1234567A", "0709080765", "a@demo.test");
    private static final FneReceipt RECEIPT = new FneReceipt("REF1", "https://x.test/v/1", "inv", List.of("item"), 900_000L, 50, false);

    private static BillingDocument invoice(boolean cancelled) {
        return new BillingDocument(UUID.randomUUID(), DocumentKind.INVOICE, "NX-2027-0001", null, cancelled, OK, "Abonnement", 900_000);
    }

    private static Certification sending() { return Certification.pending(invoice(false), T0).sending(T0); }

    @Test
    void uneReponsePerdueNeRepartJamaisSansConfirmation() {
        Certification unknown = sending().unknown("TIMEOUT", null, T0);
        assertThatThrownBy(() -> unknown.sending(T0)).isInstanceOf(Certification.IllegalTransition.class);
        assertThatThrownBy(() -> unknown.retry(false, T0)).isInstanceOf(Certification.IllegalTransition.class);
        assertThat(unknown.retry(true, T0).status()).isEqualTo(CertificationStatus.PENDING);
        assertThat(unknown.resolvedByHand(RECEIPT, T0).status()).isEqualTo(CertificationStatus.CERTIFIED);
    }

    @Test
    void unePieceCertifieeEstDefinitive() {
        Certification c = sending().certified(RECEIPT, T0);
        assertThat(c.errorCode()).isNull();
        assertThatThrownBy(() -> c.retry(true, T0)).isInstanceOf(Certification.IllegalTransition.class);
        assertThatThrownBy(() -> c.sending(T0)).isInstanceOf(Certification.IllegalTransition.class);
        assertThatThrownBy(() -> c.notRequired("x", T0)).isInstanceOf(Certification.IllegalTransition.class);
    }

    @Test
    void unMontantDifferentEstSignale() {
        FneReceipt other = new FneReceipt("REF1", "https://x.test/v/1", "inv", List.of("i"), 1_062_000L, 50, false);
        assertThat(sending().certified(other, T0).errorCode()).isEqualTo(Certification.AMOUNT_MISMATCH);
    }

    @Test
    void lesNouveauxEssaisSespacentJusquaUneHeure() {
        assertThat(sending().notSent("CONNECT", null, T0).nextAttemptAt()).isEqualTo(T0.plus(Duration.ofMinutes(2)));
        Certification c = Certification.pending(invoice(false), T0);
        for (int i = 0; i < 40; i++) c = c.sending(T0).notSent("CONNECT", null, T0);
        assertThat(c.nextAttemptAt()).isEqualTo(T0.plus(Duration.ofHours(1)));
    }

    @Test
    void decisionsPourUneFacture() {
        assertThat(CertificationPolicy.decide(invoice(false), null)).isInstanceOf(Decision.Send.class);
        assertThat(CertificationPolicy.decide(invoice(true), null)).isInstanceOf(Decision.Skip.class);
    }

    @Test
    void decisionsPourUnAvoir() {
        BillingDocument orig = invoice(true);
        BillingDocument credit = new BillingDocument(UUID.randomUUID(), DocumentKind.CREDIT_NOTE, "AV-2027-0001", orig.id(), false, OK, "Avoir", 900_000);
        Certification pending = Certification.pending(orig, T0);
        Certification sending = pending.sending(T0);
        FneReceipt manual = new FneReceipt("REF1", "https://x.test/v/1", null, null, null, null, false);
        assertThat(CertificationPolicy.decide(credit, null)).isInstanceOf(Decision.Skip.class);
        assertThat(CertificationPolicy.decide(credit, pending)).isInstanceOf(Decision.WaitForOriginal.class);
        assertThat(CertificationPolicy.decide(credit, sending.unknown("T", null, T0))).isInstanceOf(Decision.WaitForOriginal.class);
        assertThat(CertificationPolicy.decide(credit, sending.rejected("400", null, T0))).isInstanceOf(Decision.Skip.class);
        assertThat(CertificationPolicy.decide(credit, sending.certified(RECEIPT, T0))).isEqualTo(new Decision.SendRefund(RECEIPT));
        assertThat(CertificationPolicy.decide(credit, sending.unknown("T", null, T0).resolvedByHand(manual, T0)))
                .isEqualTo(new Decision.Reject(Certification.REFUND_ON_PORTAL));
    }
}
