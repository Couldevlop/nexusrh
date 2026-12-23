package ci.openlab.nexusrh.finance.domain.fne;

/** États d'une certification auprès de la DGI. */
public enum CertificationStatus {
    /** Hors FNE : pièce annulée avant tout envoi, ou avoir d'une facture jamais certifiée. */
    NOT_REQUIRED,
    /** Prête à être envoyée. */
    PENDING,
    /** Fiche client incomplète : repart seule dès que la fiche est corrigée. */
    BLOCKED,
    /** Envoi en cours, enregistré AVANT l'appel à la DGI. */
    SENDING,
    CERTIFIED,
    /** Refus explicite de la DGI : rien n'a été créé chez elle. */
    REJECTED,
    /** Réponse perdue : la DGI a peut-être certifié. Jamais de renvoi automatique. */
    UNKNOWN
}
