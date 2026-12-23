package ci.openlab.nexusrh.finance.domain.accounting;

import ci.openlab.nexusrh.finance.domain.accounting.PayrollSummary.ImportedTotals;
import ci.openlab.nexusrh.finance.domain.accounting.PayrollSummary.LineType;
import ci.openlab.nexusrh.finance.domain.accounting.PayrollSummary.PayLine;
import org.junit.jupiter.api.Test;

import java.time.LocalDate;
import java.time.YearMonth;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class JournalTest {
    private static final YearMonth JAN = YearMonth.of(2027, 1);

    private static PayLine l(String code, LineType type, long amount) { return new PayLine(code, "Rubrique " + code, type, amount); }

    private static long balance(Journal j, String account) {
        return j.lines().stream().filter(x -> x.account().equals(account)).mapToLong(x -> x.debit() - x.credit()).sum();
    }

    @Test
    void bulletinDeReference() {
        Journal j = PayrollJournalFactory.create(new PayrollSummary("Démo", JAN, 1, 242_520, List.of(
                l("1000", LineType.EARNING, 260_000), l("1300", LineType.EARNING, 30_000),
                l("2000", LineType.EMPLOYEE_CONTRIBUTION, 16_380), l("2100", LineType.EMPLOYEE_CONTRIBUTION, 30_600),
                l("2200", LineType.EMPLOYEE_CONTRIBUTION, 500), l("3000", LineType.EMPLOYER_CONTRIBUTION, 20_020),
                l("3100", LineType.EMPLOYER_CONTRIBUTION, 3_750), l("3200", LineType.EMPLOYER_CONTRIBUTION, 562),
                l("3300", LineType.EMPLOYER_CONTRIBUTION, 1_500), l("3400", LineType.EMPLOYER_CONTRIBUTION, 500)), null),
                ChartOfAccounts.standard());
        assertThat(j.warnings()).isEmpty();
        assertThat(j.total()).isEqualTo(316_332);
        assertThat(balance(j, "422")).isEqualTo(-242_520);
        assertThat(balance(j, "4313")).isEqualTo(-36_400);
        assertThat(balance(j, "4311")).isEqualTo(-4_312);
        assertThat(balance(j, "4472")).isEqualTo(-30_600);
        assertThat(balance(j, "6641")).isEqualTo(26_332);
        assertThat(j.lines().getFirst().date()).isEqualTo(LocalDate.of(2027, 1, 31));
    }

    @Test
    void retenuesNegativesAvantageEnNatureEtFrais() {
        Journal j = PayrollJournalFactory.create(new PayrollSummary("Démo", JAN, 1, 215_000, List.of(
                l("1000", LineType.EARNING, 200_000), l("1010", LineType.EARNING, -10_000), l("1260", LineType.EARNING, 50_000),
                l("5200", LineType.DEDUCTION, 50_000), l("5000", LineType.DEDUCTION, 5_000),
                l("6000", LineType.REIMBURSEMENT, 30_000)), null), ChartOfAccounts.standard());
        assertThat(j.warnings()).isEmpty();
        assertThat(balance(j, "6611")).isEqualTo(190_000);
        assertThat(balance(j, "781")).isEqualTo(-50_000);
        assertThat(balance(j, "6384")).isEqualTo(30_000);
    }

    @Test
    void rubriqueInconnueEtEcartVontAuCompteDattente() {
        Journal j = PayrollJournalFactory.create(new PayrollSummary("Démo", JAN, 1, 100_000,
                List.of(l("1000", LineType.EARNING, 90_000), l("9999", LineType.EARNING, 7_000)), null), ChartOfAccounts.standard());
        assertThat(balance(j, "471")).isEqualTo(10_000);
        assertThat(j.warnings()).extracting(w -> w.code().name()).containsExactly("UNKNOWN_PAY_LINE", "UNBALANCED_PAYSLIPS");
    }

    @Test
    void bulletinsImportesSansLignes() {
        Journal j = PayrollJournalFactory.create(new PayrollSummary("Démo", JAN, 1, 242_920, List.of(),
                new ImportedTotals(1, 290_000, 16_380, 30_600, 20_020, 1_500, 25_832)), ChartOfAccounts.standard());
        assertThat(balance(j, "4311")).isEqualTo(-4_312);
        assertThat(j.warnings()).extracting(w -> w.code().name()).containsExactly("PAYSLIPS_WITHOUT_DETAIL", "UNBALANCED_PAYSLIPS");
        assertThat(balance(j, "471")).isEqualTo(-100);
    }

    @Test
    void ventesAvoirEtReglement() {
        LocalDate d = LocalDate.of(2027, 1, 5);
        Journal j = SalesJournalFactory.create("OpenLab", List.of(
                new SalesEvent(SalesEvent.Type.INVOICE, d, "F1", "Démo", 900_000),
                new SalesEvent(SalesEvent.Type.CREDIT_NOTE, d, "A1", "Démo", 900_000),
                new SalesEvent(SalesEvent.Type.INVOICE, d, "F2", "Démo", 3_000_000),
                new SalesEvent(SalesEvent.Type.PAYMENT, d, "F2", "Démo", 1_000_000)),
                new ChartOfAccounts(Map.of(AccountKey.BANK, "521100")));
        assertThat(balance(j, "4111")).isEqualTo(2_000_000);
        assertThat(balance(j, "7061")).isEqualTo(-3_000_000);
        assertThat(balance(j, "521100")).isEqualTo(1_000_000);
    }

    @Test
    void refuseUnJournalDesequilibreEtUnCompteInvalide() {
        EntryLine alone = new EntryLine(LocalDate.of(2027, 1, 1), "x", "6611", "x", 1, 0);
        assertThatThrownBy(() -> new Journal("X", "x", List.of(alone), List.of())).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> new ChartOfAccounts(Map.of(AccountKey.BANK, "=1+1"))).isInstanceOf(IllegalArgumentException.class);
    }
}
