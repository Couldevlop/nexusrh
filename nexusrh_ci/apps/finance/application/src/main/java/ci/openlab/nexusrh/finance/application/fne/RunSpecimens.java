package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.application.ApplicationException;
import ci.openlab.nexusrh.finance.application.fne.port.FneGateway;
import ci.openlab.nexusrh.finance.application.fne.port.FneGateway.Outcome;
import ci.openlab.nexusrh.finance.application.fne.port.PlatformStore;
import ci.openlab.nexusrh.finance.application.fne.port.Specimens;
import ci.openlab.nexusrh.finance.domain.fne.BillingDocument;
import ci.openlab.nexusrh.finance.domain.fne.BillingTemplate;
import ci.openlab.nexusrh.finance.domain.fne.Customer;
import ci.openlab.nexusrh.finance.domain.fne.DocumentKind;
import ci.openlab.nexusrh.finance.domain.fne.Environment;

import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/**
 * Essai sur le serveur de test DGI : une facture puis son avoir, les deux pièces
 * que la DGI demande pour valider l'interfaçage. Le client est TOUJOURS fictif
 * (ce serveur n'est pas chiffré), sauf son compte contribuable, saisi à l'écran :
 * la DGI peut refuser un numéro qui n'existe pas.
 */
public final class RunSpecimens {
    private static final long AMOUNT = 100_000;

    private final PlatformStore platforms;
    private final FneGateway gateway;
    private final Specimens specimens;
    private final Clock clock;

    public RunSpecimens(PlatformStore platforms, FneGateway gateway, Specimens specimens, Clock clock) {
        this.platforms = platforms;
        this.gateway = gateway;
        this.specimens = specimens;
        this.clock = clock;
    }

    public List<Specimen> latest() { return specimens.latest(20); }

    public List<Specimen> run() {
        Platform test = platforms.find(Environment.TEST).filter(Platform::complete)
                .orElseThrow(() -> ApplicationException.invalid("SETTINGS_INCOMPLETE"));
        if (test.testNcc() == null) throw ApplicationException.invalid("TEST_NCC_REQUIRED");
        Customer customer = new Customer("CLIENT FICTIF SPECIMEN", BillingTemplate.B2B, test.testNcc(), "0700000000", "specimen@example.com");
        String suffix = String.valueOf(clock.instant().getEpochSecond());
        BillingDocument invoice = new BillingDocument(UUID.randomUUID(), DocumentKind.INVOICE, "SPECIMEN-F-" + suffix, null,
                false, customer, "Abonnement NexusRH (spécimen)", AMOUNT);
        List<Specimen> out = new ArrayList<>();
        Specimen sale = record(test, invoice, gateway.sign(test, invoice));
        out.add(sale);
        if (sale.receipt() != null && sale.receipt().refundable()) {
            BillingDocument credit = new BillingDocument(UUID.randomUUID(), DocumentKind.CREDIT_NOTE, "SPECIMEN-A-" + suffix,
                    invoice.id(), false, customer, "Avoir sur " + invoice.number(), AMOUNT);
            out.add(record(test, credit, gateway.refund(test, sale.receipt())));
        }
        return out;
    }

    private Specimen record(Platform platform, BillingDocument doc, Outcome outcome) {
        Instant now = clock.instant();
        Specimen s = switch (outcome) {
            case Outcome.Accepted a -> new Specimen(doc, a.receipt(), null, null, now);
            case Outcome.Refused r -> new Specimen(doc, null, r.code(), r.detail(), now);
            case Outcome.Unauthorized u -> new Specimen(doc, null, "UNAUTHORIZED", u.detail(), now);
            case Outcome.NotSent n -> new Specimen(doc, null, n.code(), n.detail(), now);
            case Outcome.Lost l -> new Specimen(doc, null, l.code(), l.detail(), now);
        };
        specimens.save(s);
        if (s.receipt() != null && s.receipt().stickerBalance() != null) {
            platforms.recordStickers(platform.environment(), s.receipt().stickerBalance(), s.receipt().stickerWarning());
        }
        return s;
    }
}
