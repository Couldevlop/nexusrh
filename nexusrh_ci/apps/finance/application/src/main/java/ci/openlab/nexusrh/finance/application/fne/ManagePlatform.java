package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.application.ApplicationException;
import ci.openlab.nexusrh.finance.application.fne.port.PlatformStore;
import ci.openlab.nexusrh.finance.domain.fne.Customer;
import ci.openlab.nexusrh.finance.domain.fne.Environment;
import ci.openlab.nexusrh.finance.domain.fne.PaymentMethod;

import java.time.Clock;
import java.time.Instant;

/** Réglage des accès DGI par le super_admin. */
public final class ManagePlatform {

    /** {@code apiKey} nul : la clé enregistrée est conservée. */
    public record Update(String url, ApiKey apiKey, String pointOfSale, String establishment,
                         PaymentMethod paymentMethod, boolean enabled, String testNcc) { }

    private final PlatformStore store;
    private final UrlPolicy urls;
    private final Clock clock;

    public ManagePlatform(PlatformStore store, UrlPolicy urls, Clock clock) {
        this.store = store;
        this.urls = urls;
        this.clock = clock;
    }

    public Platform get(Environment env) {
        return store.find(env).orElseGet(() -> new Platform(env, env == Environment.TEST ? urls.testUrl() : null, null,
                null, null, PaymentMethod.TRANSFER, false, null, null, false, null));
    }

    public Platform update(Environment env, Update u) {
        Platform current = get(env);
        String url = env == Environment.TEST ? urls.testUrl() : urls.production(u.url());
        ApiKey key = u.apiKey() != null ? u.apiKey() : current.apiKey();
        // Une clé enregistrée pour une adresse ne part jamais vers une autre sans être ressaisie.
        if (u.apiKey() == null && key != null && current.url() != null && !current.url().equals(url)) {
            throw ApplicationException.invalid("KEY_REQUIRED_FOR_NEW_URL");
        }
        String testNcc = env == Environment.TEST ? blankToNull(Customer.normalizeNcc(u.testNcc())) : null;
        if (testNcc != null && !Customer.isNcc(testNcc)) throw ApplicationException.invalid("NCC_INVALID");
        // La première activation fait foi : une pause ne dispense pas les pièces émises entre-temps.
        Instant activatedAt = current.activatedAt() != null ? current.activatedAt() : u.enabled() ? clock.instant() : null;
        Platform next = new Platform(env, url, key, blankToNull(u.pointOfSale()), blankToNull(u.establishment()),
                u.paymentMethod(), u.enabled(), activatedAt, current.stickerBalance(), current.stickerWarning(), testNcc);
        if (next.enabled() && !next.complete()) throw ApplicationException.invalid("SETTINGS_INCOMPLETE");
        store.save(next);
        return next;
    }

    private static String blankToNull(String v) { return v == null || v.isBlank() ? null : v.strip(); }
}
