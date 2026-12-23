package ci.openlab.nexusrh.finance.domain.fne;

import java.util.List;

/**
 * Ce que la DGI renvoie pour une pièce certifiée. {@code fneInvoiceId} et
 * {@code itemIds} sont indispensables pour établir plus tard un avoir ; ils sont
 * absents d'une réponse d'avoir et d'une certification saisie à la main.
 */
public record FneReceipt(String reference, String verificationUrl, String fneInvoiceId, List<String> itemIds,
                         Long certifiedAmount, Integer stickerBalance, boolean stickerWarning) {
    public FneReceipt {
        if (reference == null || reference.isBlank()) throw new IllegalArgumentException("référence FNE absente");
        if (verificationUrl == null || verificationUrl.isBlank()) throw new IllegalArgumentException("lien de vérification absent");
        itemIds = itemIds == null ? List.of() : List.copyOf(itemIds);
    }

    public boolean refundable() {
        return fneInvoiceId != null && !fneInvoiceId.isBlank() && !itemIds.isEmpty();
    }
}
