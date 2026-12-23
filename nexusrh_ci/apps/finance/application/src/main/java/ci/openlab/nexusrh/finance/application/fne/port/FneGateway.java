package ci.openlab.nexusrh.finance.application.fne.port;

import ci.openlab.nexusrh.finance.application.fne.Platform;
import ci.openlab.nexusrh.finance.domain.fne.BillingDocument;
import ci.openlab.nexusrh.finance.domain.fne.FneReceipt;

/** Plateforme FNE de la DGI. N'échoue jamais par exception : chaque issue est un résultat explicite. */
public interface FneGateway {

    sealed interface Outcome {
        record Accepted(FneReceipt receipt) implements Outcome { }
        /** Refus explicite : rien n'a été créé. */
        record Refused(String code, String detail) implements Outcome { }
        /** Clé refusée : rien n'a été créé, inutile d'insister. */
        record Unauthorized(String detail) implements Outcome { }
        /** La demande n'est pas arrivée à destination. */
        record NotSent(String code, String detail) implements Outcome { }
        /** Sort inconnu : la pièce existe peut-être. */
        record Lost(String code, String detail) implements Outcome { }
    }

    Outcome sign(Platform platform, BillingDocument invoice);

    /** Avoir total : reprend toutes les lignes de la facture d'origine. */
    Outcome refund(Platform platform, FneReceipt original);
}
