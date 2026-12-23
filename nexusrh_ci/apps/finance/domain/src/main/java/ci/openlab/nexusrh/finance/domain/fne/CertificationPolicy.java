package ci.openlab.nexusrh.finance.domain.fne;

import java.util.List;

/** Que faire d'une pièce pas encore envoyée ? Règles pures, sans accès extérieur. */
public final class CertificationPolicy {

    public sealed interface Decision {
        record Send() implements Decision { }
        /** Avoir : identifiants FNE de la facture d'origine. */
        record SendRefund(FneReceipt original) implements Decision { }
        record Skip(String reason) implements Decision { }
        record Block(List<Customer.Defect> defects) implements Decision { }
        record WaitForOriginal() implements Decision { }
        record Reject(String code) implements Decision { }
    }

    private CertificationPolicy() { }

    /** {@code original} : certification de la facture annulée ; null si elle n'est pas suivie. */
    public static Decision decide(BillingDocument doc, Certification original) {
        if (doc.kind() == DocumentKind.INVOICE) {
            if (doc.cancelled()) return new Decision.Skip("CANCELLED_BEFORE_CERTIFICATION");
            List<Customer.Defect> defects = doc.customer().defects();
            return defects.isEmpty() ? new Decision.Send() : new Decision.Block(defects);
        }
        if (original == null) return new Decision.Skip("ORIGINAL_NOT_CERTIFIED");
        return switch (original.status()) {
            case NOT_REQUIRED, REJECTED -> new Decision.Skip("ORIGINAL_NOT_CERTIFIED");
            case CERTIFIED -> original.receipt().refundable()
                    ? new Decision.SendRefund(original.receipt())
                    : new Decision.Reject(Certification.REFUND_ON_PORTAL);
            case PENDING, BLOCKED, SENDING, UNKNOWN -> new Decision.WaitForOriginal();
        };
    }
}
