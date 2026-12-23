package ci.openlab.nexusrh.finance.application.fne;

/** Clé d'accès DGI : ne s'affiche jamais, même dans un journal technique. */
public record ApiKey(String value) {
    public ApiKey {
        if (value == null || value.isBlank()) throw new IllegalArgumentException("clé vide");
    }

    @Override
    public String toString() { return "***"; }
}
