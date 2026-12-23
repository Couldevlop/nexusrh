package ci.openlab.nexusrh.finance.config;

import ci.openlab.nexusrh.finance.application.fne.CertifyDocuments;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/** Passage régulier. Une erreur est journalisée par Spring et n'empêche pas le passage suivant. */
@Component
class CertificationScheduler {
    private final CertifyDocuments certify;

    CertificationScheduler(CertifyDocuments certify) { this.certify = certify; }

    @Scheduled(initialDelayString = "${finance.fne-sweep-interval}", fixedDelayString = "${finance.fne-sweep-interval}")
    void sweep() { certify.sweep(); }
}
