package ci.openlab.nexusrh.finance.application.fne.port;

import ci.openlab.nexusrh.finance.domain.fne.Certification;

import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public interface Certifications {
    void insertIfAbsent(Certification certification);

    Optional<Certification> find(UUID documentId);

    /** Pièces à traiter maintenant, dans l'ordre d'émission. */
    List<Certification> due(Instant now, int limit);

    List<Certification> sendingSince(Instant before);

    List<Certification> latest(int limit);

    /** Écrit {@code after} seulement si la base porte encore {@code before} ; false si un autre a pris la main. */
    boolean replace(Certification before, Certification after);
}
