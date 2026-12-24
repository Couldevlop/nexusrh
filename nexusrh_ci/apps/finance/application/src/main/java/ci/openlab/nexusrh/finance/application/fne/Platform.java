package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.domain.fne.Environment;
import ci.openlab.nexusrh.finance.domain.fne.PaymentMethod;

import java.time.Instant;

/**
 * Réglages d'une plateforme DGI. {@code activatedAt} : seules les pièces émises ensuite sont certifiées.
 * {@code testNcc} : compte contribuable porté par les pièces de test, propre à l'environnement TEST.
 */
public record Platform(Environment environment, String url, ApiKey apiKey, String pointOfSale, String establishment,
                       PaymentMethod paymentMethod, boolean enabled, Instant activatedAt,
                       Integer stickerBalance, boolean stickerWarning, String testNcc) {

    public boolean complete() {
        return url != null && apiKey != null && pointOfSale != null && establishment != null;
    }
}
