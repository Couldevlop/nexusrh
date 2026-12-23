package ci.openlab.nexusrh.finance.application.accounting.port;

import ci.openlab.nexusrh.finance.domain.accounting.Journal;

import java.util.List;

public interface JournalWriter {
    enum Format { CSV, XLSX }

    byte[] write(List<Journal> journals, Format format);
}
