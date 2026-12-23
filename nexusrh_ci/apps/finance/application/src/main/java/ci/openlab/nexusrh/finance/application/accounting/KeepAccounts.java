package ci.openlab.nexusrh.finance.application.accounting;

import ci.openlab.nexusrh.finance.application.ApplicationException;
import ci.openlab.nexusrh.finance.application.accounting.port.AccountOverrides;
import ci.openlab.nexusrh.finance.application.accounting.port.JournalWriter;
import ci.openlab.nexusrh.finance.application.accounting.port.SalesEvents;
import ci.openlab.nexusrh.finance.domain.accounting.AccountKey;
import ci.openlab.nexusrh.finance.domain.accounting.ChartOfAccounts;
import ci.openlab.nexusrh.finance.domain.accounting.Journal;
import ci.openlab.nexusrh.finance.domain.accounting.PayrollJournalFactory;
import ci.openlab.nexusrh.finance.domain.accounting.PayrollSummary;
import ci.openlab.nexusrh.finance.domain.accounting.SalesJournalFactory;

import java.time.LocalDate;
import java.util.Arrays;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;

/** Écritures comptables : journal de paie des clients, journal des ventes d'OpenLab. */
public final class KeepAccounts {
    /** Plan comptable d'OpenLab ; les autres portées sont des identifiants d'entreprise cliente. */
    public static final String PLATFORM_SCOPE = "platform";

    public record Account(AccountKey key, String label, String account, String defaultAccount) { }

    private final AccountOverrides overrides;
    private final SalesEvents sales;
    private final JournalWriter writer;

    public KeepAccounts(AccountOverrides overrides, SalesEvents sales, JournalWriter writer) {
        this.overrides = overrides;
        this.sales = sales;
        this.writer = writer;
    }

    public List<Account> accounts(String scope) {
        ChartOfAccounts chart = chart(scope);
        return Arrays.stream(AccountKey.values()).filter(k -> k.salesOnly() == PLATFORM_SCOPE.equals(scope))
                .map(k -> new Account(k, k.label(), chart.account(k), k.defaultAccount())).toList();
    }

    public List<Account> saveAccounts(String scope, Map<AccountKey, String> wanted) {
        Map<AccountKey, String> custom = new EnumMap<>(AccountKey.class);
        wanted.forEach((key, account) -> {
            if (key.salesOnly() != PLATFORM_SCOPE.equals(scope) || !ChartOfAccounts.isValid(account)) {
                throw ApplicationException.invalid("ACCOUNT_INVALID");
            }
            if (!account.equals(key.defaultAccount())) custom.put(key, account);
        });
        overrides.replace(scope, custom);
        return accounts(scope);
    }

    public List<Journal> payrollJournals(String scope, List<PayrollSummary> payrolls) {
        ChartOfAccounts chart = chart(scope);
        return payrolls.stream().map(p -> PayrollJournalFactory.create(p, chart)).toList();
    }

    public Journal salesJournal(LocalDate from, LocalDate to) {
        if (to.isBefore(from) || to.isAfter(from.plusYears(1))) throw ApplicationException.invalid("PERIOD_INVALID");
        return SalesJournalFactory.create("OpenLab Consulting", sales.between(from, to), chart(PLATFORM_SCOPE));
    }

    public byte[] export(List<Journal> journals, JournalWriter.Format format) { return writer.write(journals, format); }

    private ChartOfAccounts chart(String scope) { return new ChartOfAccounts(overrides.find(scope)); }
}
