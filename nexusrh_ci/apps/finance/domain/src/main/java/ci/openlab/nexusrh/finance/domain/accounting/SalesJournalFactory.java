package ci.openlab.nexusrh.finance.domain.accounting;

import java.util.ArrayList;
import java.util.List;

/** Journal des ventes et des encaissements d'OpenLab, hors TVA (régime TEE). */
public final class SalesJournalFactory {
    public static final String JOURNAL_CODE = "VENTES";

    private SalesJournalFactory() { }

    public static Journal create(String entity, List<SalesEvent> events, ChartOfAccounts chart) {
        List<EntryLine> lines = new ArrayList<>();
        for (SalesEvent e : events) {
            switch (e.type()) {
                case INVOICE -> pair(lines, e, "Facture ", chart, AccountKey.CUSTOMERS, AccountKey.SALES);
                case CREDIT_NOTE -> pair(lines, e, "Avoir ", chart, AccountKey.SALES, AccountKey.CUSTOMERS);
                case PAYMENT -> pair(lines, e, "Règlement ", chart, AccountKey.BANK, AccountKey.CUSTOMERS);
            }
        }
        return new Journal(JOURNAL_CODE, entity, lines, List.of());
    }

    private static void pair(List<EntryLine> out, SalesEvent e, String prefix, ChartOfAccounts chart, AccountKey debit, AccountKey credit) {
        String label = prefix + e.customer();
        out.add(EntryLine.signed(e.date(), e.reference(), chart.account(debit), label, e.amountFcfa()));
        out.add(EntryLine.signed(e.date(), e.reference(), chart.account(credit), label, -e.amountFcfa()));
    }
}
