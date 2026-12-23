package ci.openlab.nexusrh.finance.infrastructure.web;

import ci.openlab.nexusrh.finance.application.ApplicationException;
import ci.openlab.nexusrh.finance.application.accounting.KeepAccounts;
import ci.openlab.nexusrh.finance.application.accounting.port.JournalWriter.Format;
import ci.openlab.nexusrh.finance.domain.accounting.AccountKey;
import ci.openlab.nexusrh.finance.domain.accounting.Journal;
import ci.openlab.nexusrh.finance.domain.accounting.PayrollSummary;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.time.LocalDate;
import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/internal/v1/accounting")
public class AccountingController {

    record JournalView(String code, String entity, long total, List<ci.openlab.nexusrh.finance.domain.accounting.EntryLine> lines,
                       List<Journal.Warning> warnings) {
        static JournalView of(Journal j) { return new JournalView(j.code(), j.entity(), j.total(), j.lines(), j.warnings()); }
    }

    private final KeepAccounts accounting;

    public AccountingController(KeepAccounts accounting) { this.accounting = accounting; }

    private static String scope(String raw) {
        if (!KeepAccounts.PLATFORM_SCOPE.equals(raw) && !raw.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) {
            throw ApplicationException.invalid("SCOPE_INVALID");
        }
        return raw;
    }

    @GetMapping("/accounts/{scope}")
    List<KeepAccounts.Account> accounts(@PathVariable String scope) { return accounting.accounts(scope(scope)); }

    @PutMapping("/accounts/{scope}")
    List<KeepAccounts.Account> saveAccounts(@PathVariable String scope, @RequestBody Map<AccountKey, String> accounts) {
        return accounting.saveAccounts(scope(scope), accounts);
    }

    @PostMapping("/payroll-journals/{scope}")
    List<JournalView> payroll(@PathVariable String scope, @RequestBody List<PayrollSummary> payrolls) {
        return accounting.payrollJournals(scope(scope), payrolls).stream().map(JournalView::of).toList();
    }

    @PostMapping("/payroll-journals/{scope}/export")
    ResponseEntity<byte[]> exportPayroll(@PathVariable String scope, @RequestParam Format format, @RequestBody List<PayrollSummary> payrolls) {
        return file(accounting.export(accounting.payrollJournals(scope(scope), payrolls), format), format);
    }

    @GetMapping("/sales-journal")
    JournalView sales(@RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate from,
                      @RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate to) {
        return JournalView.of(accounting.salesJournal(from, to));
    }

    @GetMapping("/sales-journal/export")
    ResponseEntity<byte[]> exportSales(@RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate from,
                                       @RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate to, @RequestParam Format format) {
        return file(accounting.export(List.of(accounting.salesJournal(from, to)), format), format);
    }

    private static ResponseEntity<byte[]> file(byte[] bytes, Format format) {
        return ResponseEntity.ok().header("Content-Type", format == Format.CSV ? "text/csv; charset=utf-8"
                : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").body(bytes);
    }
}
