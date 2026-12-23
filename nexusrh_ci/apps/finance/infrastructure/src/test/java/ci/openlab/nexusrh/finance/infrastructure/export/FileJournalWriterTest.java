package ci.openlab.nexusrh.finance.infrastructure.export;

import ci.openlab.nexusrh.finance.application.accounting.port.JournalWriter.Format;
import ci.openlab.nexusrh.finance.domain.accounting.EntryLine;
import ci.openlab.nexusrh.finance.domain.accounting.Journal;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class FileJournalWriterTest {
    private static final LocalDate D = LocalDate.of(2027, 1, 31);
    private static final List<Journal> JOURNALS = List.of(new Journal("VENTES", "=cmd()", List.of(
            new EntryLine(D, "F1", "4111", "A;\"B\"", 5, 0), new EntryLine(D, "F1", "7061", "x", 0, 5)), List.of()));

    @Test
    void csvNeutraliseLesFormulesEtLesSeparateurs() {
        String csv = new String(new FileJournalWriter().write(JOURNALS, Format.CSV), StandardCharsets.UTF_8);
        assertThat(csv).startsWith("\uFEFFJournal;Date;Pièce;Compte;Libellé;Débit;Crédit;Société\r\n")
                .contains("VENTES;31/01/2027;F1;4111;\"A;\"\"B\"\"\";5;0;'=cmd()\r\n");
    }

    @Test
    void xlsxEstUnClasseur() {
        assertThat(new String(new FileJournalWriter().write(JOURNALS, Format.XLSX), 0, 2, StandardCharsets.US_ASCII)).isEqualTo("PK");
    }
}
