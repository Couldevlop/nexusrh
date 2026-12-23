package ci.openlab.nexusrh.finance.domain.accounting;

import java.time.LocalDate;

/** Fait comptable de la facturation d'OpenLab. {@code reference} : numéro FNE s'il existe, sinon numéro interne. */
public record SalesEvent(Type type, LocalDate date, String reference, String customer, long amountFcfa) {
    public enum Type { INVOICE, CREDIT_NOTE, PAYMENT }
}
