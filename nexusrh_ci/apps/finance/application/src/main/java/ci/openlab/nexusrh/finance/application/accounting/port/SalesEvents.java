package ci.openlab.nexusrh.finance.application.accounting.port;

import ci.openlab.nexusrh.finance.domain.accounting.SalesEvent;

import java.time.LocalDate;
import java.util.List;

/** Factures, avoirs et règlements d'OpenLab entre deux dates incluses. */
public interface SalesEvents {
    List<SalesEvent> between(LocalDate from, LocalDate to);
}
