package ci.openlab.nexusrh.finance.domain.fne;

/** Codes TVA de la FNE. */
public enum TaxCode {
    TVA, TVAB, TVAC, TVAD;

    /**
     * OpenLab Consulting relève de la TEE : exonération légale, code TVAD (0 %).
     * Au dépassement du plafond TEE, ce code change ET les factures doivent porter la TVA.
     */
    public static final TaxCode TEE = TVAD;
}
