/** Accès de l'API au service interne « finance » : client, traduction des refus, envoi des fichiers. */
import type { FastifyReply } from 'fastify'
import { FinanceServiceError, financeClientFromEnv, type FinanceClient, type JournalFormat } from '@nexusrhci/shared/finance-client'

const MESSAGES: Record<string, string> = {
  NOT_CONFIGURED: "Le service comptable et FNE n'est pas activé sur ce serveur.",
  UNAVAILABLE: 'Le service comptable et FNE ne répond pas. Réessayez dans quelques minutes.',
  URL_INVALID: "L'adresse de la plateforme FNE est invalide.",
  URL_NOT_ALLOWED: "Cette adresse n'est pas autorisée : la production exige une adresse https de la DGI.",
  KEY_REQUIRED_FOR_NEW_URL: "L'adresse change : ressaisissez la clé API.",
  KEY_INVALID: 'La clé API contient des caractères non valides.',
  NCC_INVALID: 'Le compte contribuable doit comporter 7 chiffres suivis d’une lettre.',
  TEST_NCC_REQUIRED: "Renseignez et enregistrez le compte contribuable des pièces de test avant l'envoi.",
  SETTINGS_INCOMPLETE: "Renseignez l'adresse, la clé API, le point de vente et l'établissement avant d'activer.",
  TRANSITION_REFUSED: "Cette action n'est pas possible dans l'état actuel de la facture.",
  CHANGED_MEANWHILE: "La facture vient de changer d'état. Actualisez la page.",
  RECEIPT_INVALID: 'Le numéro FNE ou le lien de vérification est invalide.',
  ACCOUNT_INVALID: 'Un numéro de compte est invalide (2 à 12 chiffres, classes 1 à 8).',
  PERIOD_INVALID: 'La période est invalide (un an au maximum).',
  INVALID_REQUEST: 'Données invalides.',
  NOT_FOUND: 'Élément introuvable.',
}

/** Client configuré, ou refus 503 explicite. */
export function requireFinance(): FinanceClient {
  const client = financeClientFromEnv()
  if (!client) throw new FinanceServiceError(503, 'NOT_CONFIGURED')
  return client
}

/** Répond si l'erreur vient du service finance ; `false` sinon (l'appelant traite). */
export function sendFinanceError(reply: FastifyReply, err: unknown): boolean {
  if (!(err instanceof FinanceServiceError)) return false
  void reply.status(err.status).send({ error: MESSAGES[err.code] ?? 'Opération refusée par le service comptable et FNE.', reason: err.code })
  return true
}

const MIME: Record<JournalFormat, string> = {
  CSV: 'text/csv; charset=utf-8',
  XLSX: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

/** `name` est construit par le serveur à partir de dates validées, jamais d'une saisie libre. */
export function sendJournalFile(reply: FastifyReply, file: Buffer, name: string, format: JournalFormat): FastifyReply {
  return reply
    .header('Content-Type', MIME[format])
    .header('Content-Disposition', `attachment; filename="${name}.${format.toLowerCase()}"`)
    .send(file)
}
