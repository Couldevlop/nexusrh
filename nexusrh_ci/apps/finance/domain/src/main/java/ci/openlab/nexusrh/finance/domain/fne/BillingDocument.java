package ci.openlab.nexusrh.finance.domain.fne;

import java.util.Objects;
import java.util.UUID;

/**
 * Facture ou avoir émis par OpenLab Consulting. Une seule ligne d'abonnement,
 * montant en FCFA entiers. {@code creditOf} : facture annulée par cet avoir.
 */
public record BillingDocument(UUID id, DocumentKind kind, String number, UUID creditOf, boolean cancelled,
                              Customer customer, String label, long amountFcfa) {
    public BillingDocument {
        Objects.requireNonNull(id);
        Objects.requireNonNull(kind);
        Objects.requireNonNull(number);
        Objects.requireNonNull(customer);
        if (amountFcfa <= 0) throw new IllegalArgumentException("montant non positif");
        if ((kind == DocumentKind.CREDIT_NOTE) != (creditOf != null)) {
            throw new IllegalArgumentException("un avoir, et lui seul, désigne la facture annulée");
        }
    }
}
