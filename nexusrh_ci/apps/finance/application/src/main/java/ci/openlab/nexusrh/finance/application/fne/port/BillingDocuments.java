package ci.openlab.nexusrh.finance.application.fne.port;

import ci.openlab.nexusrh.finance.domain.fne.BillingDocument;

import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

/** Factures et avoirs émis par NexusRH, en lecture seule. */
public interface BillingDocuments {
    Optional<BillingDocument> find(UUID id);

    Optional<Instant> issuedAt(UUID id);

    /** Pièces émises depuis cette date et pas encore suivies, des plus anciennes aux plus récentes. */
    List<BillingDocument> untrackedSince(Instant activatedAt);
}
