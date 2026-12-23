package ci.openlab.nexusrh.finance.application.fne.port;

/** Alertes visibles du super_admin. Une alerte identique encore ouverte n'est pas répétée. */
public interface Alerts {
    enum Kind { FNE_BLOCKED, FNE_REJECTED, FNE_UNKNOWN, FNE_UNAUTHORIZED, FNE_AMOUNT, FNE_STICKERS }

    void raise(Kind kind, String message);
}
