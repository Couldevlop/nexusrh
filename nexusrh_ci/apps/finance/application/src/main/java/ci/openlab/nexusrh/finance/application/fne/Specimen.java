package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.domain.fne.BillingDocument;
import ci.openlab.nexusrh.finance.domain.fne.FneReceipt;

import java.time.Instant;

/** Pièce fictive envoyée au serveur de test. {@code receipt} nul : échec décrit par {@code errorCode}. */
public record Specimen(BillingDocument document, FneReceipt receipt, String errorCode, String errorDetail, Instant createdAt) { }
