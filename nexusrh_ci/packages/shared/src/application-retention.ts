/**
 * Conservation et effacement des candidatures — loi CI n° 2013-450, art. 16 et 43
 * (conservation limitée à la finalité) et art. 28 (information du candidat sur la
 * durée de conservation).
 *
 * Partagé par l'API (suppression manuelle, suppression d'une offre, réglage du
 * tenant) et par le worker (purge quotidienne) : une seule définition de ce
 * qu'effacer une candidature veut dire, pour que les deux chemins ne puissent pas
 * diverger. Une candidature laisse des traces dans plusieurs tables sans clé
 * étrangère (proposition de contrat avec son PDF, décisions du recruteur avec
 * l'ancre du candidat, profils sourcés, parcours d'intégration) : les oublier
 * laisserait des données personnelles orphelines.
 *
 * Aucune dépendance à `pg` : le module reçoit un exécuteur de requêtes minimal,
 * pour pouvoir tourner sur un `Pool` comme sur un client en transaction.
 */

/** Durée de conservation par défaut des candidatures non retenues (mois). */
export const DEFAULT_APPLICATION_RETENTION_MONTHS = 24
export const MIN_APPLICATION_RETENTION_MONTHS = 1
export const MAX_APPLICATION_RETENTION_MONTHS = 120

const SAFE_SCHEMA = /^[a-z0-9_]{1,63}$/

/** Exécuteur minimal (sous-ensemble de `pg.Pool` / `pg.PoolClient`). */
export interface SqlExecutor {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }>
}

/**
 * Ramène une valeur lue en base (ou saisie) à un nombre entier de mois borné.
 * `null`/absent → défaut (24 mois). Jamais d'intervalle SQL construit sur un
 * nombre non vérifié.
 */
export function clampApplicationRetentionMonths(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_APPLICATION_RETENTION_MONTHS
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_APPLICATION_RETENTION_MONTHS
  return Math.min(MAX_APPLICATION_RETENTION_MONTHS, Math.max(MIN_APPLICATION_RETENTION_MONTHS, Math.trunc(n)))
}

function assertSafeSchema(schema: string): void {
  if (!SAFE_SCHEMA.test(schema)) throw new Error(`Nom de schéma invalide : ${schema}`)
}

/**
 * Candidatures dont la durée de conservation est échue :
 *  - non embauchées (une candidature `hired` est devenue un dossier salarié et
 *    n'est JAMAIS purgée par ce mécanisme) ;
 *  - ET rejetées depuis plus de `$1` mois (date de la dernière transition vers
 *    `rejected` dans l'historique, à défaut la dernière mise à jour) ;
 *  - OU rattachées à une offre clôturée depuis plus de `$1` mois.
 *  - OU orphelines : leur offre n'existe plus (supprimée avant la clé étrangère
 *    ON DELETE CASCADE) — invisibles dans l'application, effacées sans délai.
 * `$2` borne le lot (anti-saturation).
 */
export function expiredApplicationsSql(schema: string): string {
  assertSafeSchema(schema)
  const s = `"${schema}"`
  return `SELECT a.id
            FROM ${s}.applications a
            LEFT JOIN ${s}.recruitment_jobs j ON j.id = a.job_id
           WHERE COALESCE(a.stage, 'new') <> 'hired'
             AND (
               (a.stage = 'rejected'
                 AND COALESCE(
                   (SELECT max(h.changed_at) FROM ${s}.application_stage_history h
                     WHERE h.application_id = a.id AND h.to_stage = 'rejected'),
                   a.updated_at) < now() - ($1 * interval '1 month'))
               OR (a.job_id IS NOT NULL AND j.id IS NULL)
               OR (j.status = 'closed'
                 AND COALESCE(j.closed_at, j.updated_at) < now() - ($1 * interval '1 month'))
             )
           LIMIT $2`
}

/** Tables optionnelles qui gardent une trace d'une candidature (sans clé étrangère). */
const DEPENDENT_TABLES = [
  'contract_proposals',
  'recruitment_decisions',
  'onboarding_journeys',
  'sourced_profiles',
  'application_stage_history',
] as const
type DependentTable = (typeof DEPENDENT_TABLES)[number]

/**
 * Efface définitivement des candidatures et tout ce qui les cite : CV (bytea),
 * texte du CV, lettre, réponses, propositions de contrat (PDF), décisions du
 * recruteur. Les liens non personnels (parcours d'intégration, profil sourcé
 * transféré) sont détachés plutôt que supprimés.
 *
 * Ne gère PAS la transaction : l'appelant passe un client déjà en BEGIN quand
 * l'atomicité compte (suppression manuelle, suppression d'offre). Renvoie le
 * nombre de candidatures supprimées.
 */
export async function deleteApplicationsCascade(
  db: SqlExecutor, schema: string, ids: readonly string[],
): Promise<number> {
  assertSafeSchema(schema)
  if (ids.length === 0) return 0
  const s = `"${schema}"`
  const present = await db.query(
    `SELECT ${DEPENDENT_TABLES.map((t) => `to_regclass('${s}.${t}') IS NOT NULL AS ${t}`).join(', ')}`,
  )
  const has = (present.rows[0] ?? {}) as Partial<Record<DependentTable, boolean>>
  const idList = [...ids]
  if (has.contract_proposals) {
    await db.query(`DELETE FROM ${s}.contract_proposals WHERE application_id = ANY($1::uuid[])`, [idList])
  }
  if (has.recruitment_decisions) {
    await db.query(`DELETE FROM ${s}.recruitment_decisions WHERE application_id = ANY($1::uuid[])`, [idList])
  }
  if (has.onboarding_journeys) {
    await db.query(`UPDATE ${s}.onboarding_journeys SET application_id = NULL WHERE application_id = ANY($1::uuid[])`, [idList])
  }
  if (has.sourced_profiles) {
    await db.query(
      `UPDATE ${s}.sourced_profiles SET transferred_to_application_id = NULL WHERE transferred_to_application_id = ANY($1::uuid[])`,
      [idList],
    )
  }
  if (has.application_stage_history) {
    await db.query(`DELETE FROM ${s}.application_stage_history WHERE application_id = ANY($1::uuid[])`, [idList])
  }
  const del = await db.query(`DELETE FROM ${s}.applications WHERE id = ANY($1::uuid[])`, [idList])
  return del.rowCount ?? 0
}
