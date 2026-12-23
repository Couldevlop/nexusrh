package ci.openlab.nexusrh.finance.domain.accounting;

import java.time.YearMonth;
import java.util.List;

/**
 * Paie clôturée d'une filiale, agrégée par rubrique : aucun nom de salarié n'entre
 * dans ce service. {@code withoutDetail} : cumuls des bulletins importés sans lignes.
 */
public record PayrollSummary(String entity, YearMonth month, int payslips, long netPayable,
                             List<PayLine> lines, ImportedTotals withoutDetail) {

    public enum LineType { EARNING, EMPLOYEE_CONTRIBUTION, EMPLOYER_CONTRIBUTION, DEDUCTION, REIMBURSEMENT }

    public record PayLine(String code, String label, LineType type, long amount) {
        public PayLine {
            code = code == null ? "" : code;
            label = label == null ? "" : label;
        }
    }

    public record ImportedTotals(int payslips, long gross, long employeePension, long wageTax,
                                 long employerPension, long employerAccident, long employerTotal) {
        public static ImportedTotals none() { return new ImportedTotals(0, 0, 0, 0, 0, 0, 0); }
    }

    public PayrollSummary {
        lines = List.copyOf(lines);
        withoutDetail = withoutDetail == null ? ImportedTotals.none() : withoutDetail;
    }
}
