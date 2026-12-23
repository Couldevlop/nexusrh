package ci.openlab.nexusrh.finance.infrastructure.export;

import ci.openlab.nexusrh.finance.application.accounting.port.JournalWriter;
import ci.openlab.nexusrh.finance.domain.accounting.EntryLine;
import ci.openlab.nexusrh.finance.domain.accounting.Journal;
import org.dhatim.fastexcel.Workbook;
import org.dhatim.fastexcel.Worksheet;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.time.format.DateTimeFormatter;
import java.util.List;

/** Exports lisibles par les logiciels comptables et par Excel en français. */
public final class FileJournalWriter implements JournalWriter {
    private static final List<String> HEADERS = List.of("Journal", "Date", "Pièce", "Compte", "Libellé", "Débit", "Crédit", "Société");
    private static final DateTimeFormatter DAY = DateTimeFormatter.ofPattern("dd/MM/yyyy");

    @Override
    public byte[] write(List<Journal> journals, Format format) {
        return format == Format.CSV ? csv(journals) : xlsx(journals);
    }

    private static byte[] csv(List<Journal> journals) {
        StringBuilder out = new StringBuilder("\uFEFF").append(String.join(";", HEADERS)).append("\r\n");
        for (Journal j : journals) {
            for (EntryLine l : j.lines()) {
                out.append(String.join(";", cell(j.code()), DAY.format(l.date()), cell(l.reference()), l.account(), cell(l.label()),
                        String.valueOf(l.debit()), String.valueOf(l.credit()), cell(j.entity()))).append("\r\n");
            }
        }
        return out.toString().getBytes(StandardCharsets.UTF_8);
    }

    /** Un texte qui commence comme une formule est neutralisé avant d'être ouvert dans un tableur. */
    private static String cell(String raw) {
        String v = raw == null ? "" : raw;
        if (!v.isEmpty() && "=+-@\t\r".indexOf(v.charAt(0)) >= 0) v = "'" + v;
        return v.matches("(?s).*[;\"\\r\\n].*") ? '"' + v.replace("\"", "\"\"") + '"' : v;
    }

    private static byte[] xlsx(List<Journal> journals) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (Workbook book = new Workbook(out, "NexusRH", "1.0")) {
            Worksheet sheet = book.newWorksheet("Écritures");
            for (int c = 0; c < HEADERS.size(); c++) {
                sheet.value(0, c, HEADERS.get(c));
                sheet.style(0, c).bold().set();
            }
            int row = 1;
            for (Journal j : journals) {
                for (EntryLine l : j.lines()) {
                    sheet.value(row, 0, j.code());
                    sheet.value(row, 1, l.date());
                    sheet.style(row, 1).format("dd/mm/yyyy").set();
                    sheet.value(row, 2, l.reference());
                    sheet.value(row, 3, l.account());
                    sheet.value(row, 4, l.label());
                    sheet.value(row, 5, l.debit());
                    sheet.value(row, 6, l.credit());
                    sheet.style(row, 5).format("#,##0").set();
                    sheet.style(row, 6).format("#,##0").set();
                    sheet.value(row, 7, j.entity());
                    row++;
                }
            }
            int[] widths = {10, 12, 24, 12, 48, 14, 14, 30};
            for (int c = 0; c < widths.length; c++) sheet.width(c, widths[c]);
            sheet.freezePane(0, 1);
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
        return out.toByteArray();
    }
}
