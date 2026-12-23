package ci.openlab.nexusrh.finance.domain.fne;

import org.junit.jupiter.api.Test;

import static ci.openlab.nexusrh.finance.domain.fne.Customer.Defect.*;
import static org.assertj.core.api.Assertions.assertThat;

class CustomerTest {
    @Test
    void normaliseAvantDeControler() {
        Customer c = new Customer(" Société Démo ", BillingTemplate.B2B, "1234567 a", "+225 07 09 08 07 65", "compta@demo.test");
        assertThat(c.defects()).isEmpty();
        assertThat(c.ncc()).isEqualTo("1234567A");
        assertThat(c.phone()).isEqualTo("0709080765");
    }

    @Test
    void signaleChaqueDefaut() {
        assertThat(new Customer(null, BillingTemplate.B2B, "123", "0909080765", "x@y").defects())
                .containsExactly(NAME_MISSING, NCC_INVALID, PHONE_INVALID, EMAIL_INVALID);
    }

    @Test
    void leNccNestExigeQueDuneEntreprise() {
        assertThat(new Customer("Mairie", BillingTemplate.B2G, null, "2722000000", "a@b.ci").defects()).isEmpty();
    }
}
