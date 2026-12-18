/**
 * Lecture seule pour impayé — statut de verrouillage par tenant + hook API.
 *
 * Un abonnement passe à `state = 'locked'` (tâche quotidienne `billing-daily`)
 * quand une facture reste impayée au-delà de sa grâce ; le pointage du solde
 * le déverrouille (routes super_admin). Tant qu'il est verrouillé, le tenant
 * garde l'accès en LECTURE à toutes ses données — consultation et exports —
 * mais aucune écriture : la spec interdit de couper l'accès aux données.
 *
 * Sécurité :
 *   A01 — appliqué côté API (hook `onRequest`), le web ne fait que l'afficher.
 *   A04 — fail-open sur erreur de lecture, comme le hors-ligne : un incident de
 *         base ne doit pas transformer toute la plateforme en lecture seule.
 *
 * Performance : statut mis en cache 30 s par schéma (comme le hors-ligne).
 * `invalidateBillingLockCache()` est appelée par le pointage d'un paiement et
 * par l'avoir : l'instance qui les traite lève le verrou immédiatement ; les
 * autres pods suivent en ≤ 30 s.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'

export interface TenantBillingLock {
  locked: boolean
  message: string | null
  invoiceNumber: string | null
}

const LOCK_TTL_MS = 30_000
const UNLOCKED: TenantBillingLock = { locked: false, message: null, invoiceNumber: null }

const lockCache = new Map<string, { status: TenantBillingLock; expiresAt: number }>()

/** Message renvoyé avec le 402 (et affiché par le web). */
function lockMessage(invoiceNumber: string | null): string {
  return invoiceNumber
    ? `Compte en lecture seule : la facture ${invoiceNumber} est impayée. Contactez votre administrateur.`
    : 'Compte en lecture seule : une facture est impayée. Contactez votre administrateur.'
}

/**
 * Statut de verrouillage d'un tenant (par schema_name), avec cache 30 s.
 * Requête paramétrée sur `platform` uniquement ; une erreur de lecture rend
 * « non verrouillé » sans être mise en cache (la requête suivante réessaie).
 */
export async function getTenantBillingLock(pool: Pool, schemaName: string): Promise<TenantBillingLock> {
  const cached = lockCache.get(schemaName)
  if (cached && Date.now() < cached.expiresAt) return cached.status
  let status: TenantBillingLock
  try {
    const { rows } = await pool.query<{ state: string | null; invoice_number: string | null }>(
      `SELECT s.state,
              (SELECT i.number FROM platform.invoices i
                WHERE i.tenant_id = t.id AND i.kind = 'invoice' AND i.status = 'due'
                ORDER BY i.due_date ASC, i.number ASC LIMIT 1) AS invoice_number
         FROM platform.tenants t
         JOIN platform.subscriptions s ON s.tenant_id = t.id
        WHERE t.schema_name = $1 AND s.billing_enabled
        LIMIT 1`,
      [schemaName],
    )
    const row = rows[0]
    status = row?.state === 'locked'
      ? { locked: true, invoiceNumber: row.invoice_number, message: lockMessage(row.invoice_number) }
      : UNLOCKED
  } catch {
    return UNLOCKED
  }
  lockCache.set(schemaName, { status, expiresAt: Date.now() + LOCK_TTL_MS })
  return status
}

/** Vide le cache du statut de verrouillage (après pointage ou déverrouillage). */
export function invalidateBillingLockCache(): void {
  lockCache.clear()
}

/**
 * `POST` autorisés en lecture seule : ceux qui ne font que LIRE (relevés dans
 * `modules/**`), plus la GÉNÉRATION des obligations déclaratives du client (DISA,
 * déclaration e-CNPS) — la spec autorise les exports « y compris s'ils sont en
 * POST » : un client verrouillé doit pouvoir remplir ses obligations légales, et
 * l'écriture se limite à sa propre déclaration (`disa_records`,
 * `cnps_declarations`). Les exports et téléchargements en `GET` (DISA, RNS,
 * déclarations CNPS, piste d'audit, fichiers de virement, bulletins) passent sans
 * figurer ici. Sont volontairement EXCLUS : la soumission d'une déclaration
 * (`/cnps/declarations/:id/submit`, identifiant dans le chemin),
 * `/bank-transfer/send` (envoie aux banques), les aperçus à identifiant dans le
 * chemin (`/bank-transfer/templates/:id/preview`,
 * `/recruitment/jobs/:id/screening/preview`) qu'un préfixe ne sait pas cibler
 * sans ouvrir aussi les écritures voisines.
 */
export const BILLING_READONLY_POST_ALLOWLIST: readonly string[] = [
  '/ai/chat',                          // assistant IA (lecture ; compteur d'usage plateforme seulement)
  '/ai/simulate-its',                  // simulation ITS, calcul pur
  '/ai/generate-document',             // génération d'un document RH, rien n'est enregistré
  '/payroll/calculate',                // calcul d'un bulletin, non enregistré
  '/payroll/simulate',                 // simulation de paie, non enregistrée
  '/settings/payslip-template/preview', // aperçu PDF du modèle de bulletin
  '/bank-transfer/templates/import',   // analyse d'un fichier exemple (ne crée rien)
  '/onboarding/templates/generate',    // brouillon de parcours par IA, non enregistré
  '/cnps/disa/generate',               // obligation légale : DISA annuelle du client
  '/cnps/declarations/generate',       // obligation légale : déclaration e-CNPS mensuelle
]

/** Vrai si ce chemin de `POST` est une lecture de la liste blanche (query string ignorée). */
export function isReadonlyAllowedPost(url: string): boolean {
  const path = url.split('?')[0] ?? ''
  return BILLING_READONLY_POST_ALLOWLIST.some(e => path === e || path.startsWith(`${e}/`))
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Hook `onRequest` de lecture seule — à enregistrer APRÈS le hook hors-ligne
 * (le 503 prime). Mêmes exemptions que le hors-ligne, plus `/billing/` (le
 * client doit pouvoir consulter et télécharger ses factures).
 */
export function billingReadonlyHook(pool: Pool) {
  return async function billingReadonly(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    if (READ_METHODS.has(request.method)) return
    // Exemptions lues sur le CHEMIN (query string retirée), comme les autres hooks.
    const url = request.url.split('?')[0] ?? ''
    if (
      url === '/health' ||
      url.startsWith('/auth/') ||
      url.startsWith('/platform/') ||
      url.startsWith('/public/') ||
      url.startsWith('/docs') ||
      url.startsWith('/billing/') ||
      // Espace cabinet (tables platform.agency_*) : une session cabinet scopée
      // sur un tenant verrouillé doit pouvoir en sortir (/agency/sessions/deactivate).
      url.startsWith('/agency/')
    ) return
    if (request.method === 'POST' && isReadonlyAllowedPost(url)) return

    let user: { schemaName?: string; role?: string }
    try {
      await request.jwtVerify()
      user = request.user as typeof user
    } catch {
      return // non authentifié → l'auth de la route répondra 401
    }
    if (user.role === 'super_admin') return
    if (!user.schemaName || user.schemaName === 'platform') return

    const st = await getTenantBillingLock(pool, user.schemaName)
    if (!st.locked) return
    // Retourner la réponse (et non l'attendre) : c'est ainsi qu'un hook async
    // Fastify interrompt la requête, comme le hook hors-ligne.
    return reply.status(402).send({
      error: st.message ?? lockMessage(null),
      statusCode: 402,
      billingLocked: true,
    })
  }
}
