package ci.openlab.nexusrh.finance.domain.accounting;

import java.util.List;

/** Journal équilibré par construction : il est impossible d'en créer un faux. */
public record Journal(String code, String entity, List<EntryLine> lines, List<Warning> warnings) {

    /** Point à vérifier par le comptable ; {@code detail} : rubrique concernée ou nombre de bulletins. */
    public record Warning(Code code, String detail, long amount) {
        public enum Code { UNKNOWN_PAY_LINE, UNBALANCED_PAYSLIPS, PAYSLIPS_WITHOUT_DETAIL }
    }

    public Journal {
        lines = List.copyOf(lines);
        warnings = List.copyOf(warnings);
        long gap = lines.stream().mapToLong(l -> l.debit() - l.credit()).reduce(0, Math::addExact);
        if (gap != 0) throw new IllegalStateException("journal déséquilibré de " + gap);
    }

    public long total() { return lines.stream().mapToLong(EntryLine::debit).sum(); }
}
