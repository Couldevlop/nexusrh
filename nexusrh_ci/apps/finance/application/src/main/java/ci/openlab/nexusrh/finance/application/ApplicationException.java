package ci.openlab.nexusrh.finance.application;

/** Refus métier, exprimé par un code stable que l'écran traduit. */
public final class ApplicationException extends RuntimeException {
    public enum Kind { INVALID, NOT_FOUND, CONFLICT }

    private final Kind kind;
    private final String code;

    private ApplicationException(Kind kind, String code) {
        super(code);
        this.kind = kind;
        this.code = code;
    }

    public static ApplicationException invalid(String code) { return new ApplicationException(Kind.INVALID, code); }

    public static ApplicationException notFound() { return new ApplicationException(Kind.NOT_FOUND, "NOT_FOUND"); }

    public static ApplicationException conflict(String code) { return new ApplicationException(Kind.CONFLICT, code); }

    public Kind kind() { return kind; }

    public String code() { return code; }
}
