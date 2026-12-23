package ci.openlab.nexusrh.finance.domain.accounting;

import java.time.LocalDate;

/** Ligne d'écriture : un seul sens, montant FCFA entier positif. */
public record EntryLine(LocalDate date, String reference, String account, String label, long debit, long credit) {
    public EntryLine {
        if (debit < 0 || credit < 0 || (debit == 0) == (credit == 0)) {
            throw new IllegalArgumentException("une ligne porte un débit OU un crédit positif");
        }
    }

    /** Montant signé : positif au débit, négatif au crédit. */
    static EntryLine signed(LocalDate date, String ref, String account, String label, long amount) {
        return amount >= 0 ? new EntryLine(date, ref, account, label, amount, 0)
                : new EntryLine(date, ref, account, label, 0, -amount);
    }
}
