package ci.openlab.nexusrh.finance.domain.fne;

/** Les abonnements se règlent par virement ; « à terme » reste possible selon l'avis du comptable. */
public enum PaymentMethod {
    TRANSFER("transfer"), DEFERRED("deferred");

    private final String code;

    PaymentMethod(String code) { this.code = code; }

    public String code() { return code; }
}
