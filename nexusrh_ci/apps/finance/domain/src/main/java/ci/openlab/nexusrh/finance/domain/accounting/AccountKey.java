package ci.openlab.nexusrh.finance.domain.accounting;

/**
 * Rôles comptables et compte SYSCOHADA révisé proposé par défaut. Chaque
 * entreprise peut remplacer un numéro ; son comptable valide le plan retenu.
 */
public enum AccountKey {
    SALARY("6611", "Appointements et salaires"),
    BONUS("6612", "Primes et gratifications"),
    PAID_LEAVE("6613", "Congés payés"),
    TERMINATION("6614", "Indemnités de préavis et de licenciement"),
    SICKNESS("6615", "Indemnités de maladie, maternité et accident"),
    BENEFIT_IN_KIND("6617", "Avantages en nature"),
    TRANSPORT("6634", "Indemnités de transport"),
    OTHER_ALLOWANCE("6638", "Autres indemnités"),
    SOCIAL_CHARGES("6641", "Charges sociales patronales"),
    EXPENSE_REFUND("6384", "Frais professionnels remboursés"),
    BENEFIT_TRANSFER("781", "Transfert de charges (avantages en nature)"),
    NET_PAYABLE("422", "Personnel, rémunérations dues"),
    ADVANCES("421", "Personnel, avances et acomptes"),
    CNPS_FAMILY("4311", "CNPS, prestations familiales et maternité"),
    CNPS_ACCIDENT("4312", "CNPS, accidents du travail"),
    CNPS_PENSION("4313", "CNPS, retraite"),
    CMU("4318", "Couverture maladie universelle"),
    HEALTH_INSURANCE("4331", "Mutuelle"),
    WAGE_TAX("4472", "État, impôts sur salaires"),
    SUSPENSE("471", "Compte d'attente, à justifier"),
    CUSTOMERS("4111", "Clients"),
    SALES("7061", "Services vendus"),
    BANK("5211", "Banque");

    private final String defaultAccount;
    private final String label;

    AccountKey(String defaultAccount, String label) {
        this.defaultAccount = defaultAccount;
        this.label = label;
    }

    public String defaultAccount() { return defaultAccount; }

    public String label() { return label; }

    /** Comptes propres à la facturation d'OpenLab, sans objet pour la paie d'un client. */
    public boolean salesOnly() { return this == CUSTOMERS || this == SALES || this == BANK; }
}
