package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.domain.fne.Environment;
import ci.openlab.nexusrh.finance.domain.fne.PaymentMethod;

import java.time.Instant;

/** Réglages d'une plateforme DGI. {@code activatedAt} : seules les pièces émises ensuite sont certifiées. */
public record Platform(Environment environment, String url, ApiKey apiKey, String pointOfSale, String establishment,
                       PaymentMethod paymentMethod, boolean enabled, Instant activatedAt,
                       Integer stickerBalance, boolean stickerWarning) {

    public boolean complete() {
        return url != null && apiKey != null && pointOfSale != null && establishment != null;
    }
}
