package ci.openlab.nexusrh.finance.domain.accounting;

import ci.openlab.nexusrh.finance.domain.accounting.Journal.Warning;
import ci.openlab.nexusrh.finance.domain.accounting.PayrollSummary.ImportedTotals;
import ci.openlab.nexusrh.finance.domain.accounting.PayrollSummary.PayLine;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;

/**
 * Journal de paie : charges au débit, dettes envers les salariés, la CNPS et
 * l'État au crédit. Rien n'est jamais perdu : une rubrique inconnue ou un écart
 * va au compte d'attente, avec un avertissement.
 */
public final class PayrollJournalFactory {
    public static final String JOURNAL_CODE = "PAIE";

    private static final Map<String, AccountKey> EARNINGS = Map.ofEntries(
            Map.entry("1000", AccountKey.SALARY), Map.entry("1010", AccountKey.SALARY), Map.entry("1020", AccountKey.SALARY),
            Map.entry("1100", AccountKey.BONUS), Map.entry("1200", AccountKey.BONUS), Map.entry("1250", AccountKey.BONUS),
            Map.entry("1260", AccountKey.BENEFIT_IN_KIND), Map.entry("1300", AccountKey.TRANSPORT),
            Map.entry("1350", AccountKey.OTHER_ALLOWANCE),
            Map.entry("1400", AccountKey.SALARY), Map.entry("1450", AccountKey.SALARY), Map.entry("1500", AccountKey.SALARY),
            Map.entry("1520", AccountKey.SALARY), Map.entry("1550", AccountKey.SALARY),
            Map.entry("1600", AccountKey.PAID_LEAVE), Map.entry("1610", AccountKey.PAID_LEAVE),
            Map.entry("1620", AccountKey.TERMINATION), Map.entry("1630", AccountKey.TERMINATION),
            Map.entry("1700", AccountKey.SICKNESS), Map.entry("1800", AccountKey.SICKNESS), Map.entry("1900", AccountKey.SICKNESS));

    private static final Map<String, AccountKey> WITHHOLDINGS = Map.of(
            "2000", AccountKey.CNPS_PENSION, "2100", AccountKey.WAGE_TAX, "2200", AccountKey.CMU,
            "4000", AccountKey.HEALTH_INSURANCE, "5000", AccountKey.ADVANCES, "5200", AccountKey.BENEFIT_TRANSFER);

    private static final Map<String, AccountKey> EMPLOYER = Map.of(
            "3000", AccountKey.CNPS_PENSION, "3100", AccountKey.CNPS_FAMILY, "3200", AccountKey.CNPS_FAMILY,
            "3300", AccountKey.CNPS_ACCIDENT, "3400", AccountKey.CMU, "4100", AccountKey.HEALTH_INSURANCE);

    private static final Map<String, AccountKey> REIMBURSEMENTS = Map.of("6000", AccountKey.EXPENSE_REFUND);

    private PayrollJournalFactory() { }

    public static Journal create(PayrollSummary pay, ChartOfAccounts chart) {
        Map<AccountKey, Long> balances = new EnumMap<>(AccountKey.class);
        List<Warning> warnings = new ArrayList<>();

        for (PayLine line : pay.lines()) post(balances, warnings, line);
        postImported(balances, warnings, pay.withoutDetail());
        add(balances, AccountKey.NET_PAYABLE, -pay.netPayable());

        long gap = balances.values().stream().mapToLong(Long::longValue).reduce(0, Math::addExact);
        if (gap != 0) {
            add(balances, AccountKey.SUSPENSE, -gap);
            warnings.add(new Warning(Warning.Code.UNBALANCED_PAYSLIPS, String.valueOf(pay.payslips()), gap));
        }

        LocalDate date = pay.month().atEndOfMonth();
        String ref = JOURNAL_CODE + "-" + pay.month();
        List<EntryLine> debits = new ArrayList<>();
        List<EntryLine> credits = new ArrayList<>();
        balances.forEach((key, amount) -> {
            if (amount != 0) {
                (amount > 0 ? debits : credits).add(EntryLine.signed(date, ref, chart.account(key), key.label(), amount));
            }
        });
        debits.addAll(credits);
        return new Journal(JOURNAL_CODE, pay.entity(), debits, warnings);
    }

    private static void post(Map<AccountKey, Long> balances, List<Warning> warnings, PayLine line) {
        switch (line.type()) {
            case EARNING -> add(balances, resolve(EARNINGS, line, warnings), line.amount());
            case REIMBURSEMENT -> add(balances, resolve(REIMBURSEMENTS, line, warnings), line.amount());
            case EMPLOYEE_CONTRIBUTION, DEDUCTION -> add(balances, resolve(WITHHOLDINGS, line, warnings), -line.amount());
            case EMPLOYER_CONTRIBUTION -> {
                add(balances, AccountKey.SOCIAL_CHARGES, line.amount());
                add(balances, resolve(EMPLOYER, line, warnings), -line.amount());
            }
        }
    }

    private static void postImported(Map<AccountKey, Long> balances, List<Warning> warnings, ImportedTotals t) {
        if (t.payslips() == 0) return;
        warnings.add(new Warning(Warning.Code.PAYSLIPS_WITHOUT_DETAIL, String.valueOf(t.payslips()), t.gross()));
        add(balances, AccountKey.SALARY, t.gross());
        add(balances, AccountKey.CNPS_PENSION, -Math.addExact(t.employeePension(), t.employerPension()));
        add(balances, AccountKey.WAGE_TAX, -t.wageTax());
        add(balances, AccountKey.SOCIAL_CHARGES, t.employerTotal());
        add(balances, AccountKey.CNPS_ACCIDENT, -t.employerAccident());
        // La maternité n'a pas de colonne propre : elle est comprise dans le reste du total patronal.
        add(balances, AccountKey.CNPS_FAMILY, -(t.employerTotal() - t.employerPension() - t.employerAccident()));
    }

    private static AccountKey resolve(Map<String, AccountKey> table, PayLine line, List<Warning> warnings) {
        AccountKey key = table.get(line.code());
        if (key != null) return key;
        warnings.add(new Warning(Warning.Code.UNKNOWN_PAY_LINE, line.code() + " " + line.label(), line.amount()));
        return AccountKey.SUSPENSE;
    }

    private static void add(Map<AccountKey, Long> balances, AccountKey key, long amount) {
        balances.merge(key, amount, Math::addExact);
    }
}
