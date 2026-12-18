import type { Job } from 'bullmq'
import { Pool } from 'pg'
import {
  clampApplicationRetentionMonths, deleteApplicationsCascade, expiredApplicationsSql,
} from '@nexusrhci/shared/application-retention'
import { logger } from '../logger.js'

// Purge quotidienne des candidatures non retenues au-delà de la durée de
// conservation du tenant (loi CI n° 2013-450, art. 16 et 43 ; étude ARTCI du
// 18/12/2026, écart B-04). Durée : `platform.tenants.application_retention_months`,
// 24 mois si NULL. Sont effacées les candidatures rejetées et celles d'offres
// clôturées, jamais une candidature embauchée ; le CV (bytea), la proposition de
// contrat et les décisions liées partent avec elles (règle commune dans
// `@nexusrhci/shared/application-retention`, utilisée aussi par l'API).
//
// Patron identique à interview-sim-consent-purge.ts : fan-out sur les tenants,
// garde SAFE_SCHEMA avant toute interpolation, cap anti-storm (OWASP A04),
// isolation des pannes par tenant. Journal : des COMPTES, jamais d'identité.
const pool = new Pool({ connectionString: process.env['DATABASE_URL'], max: 3 })
const MAX_TENANTS = Number(process.env['RECRUITMENT_PURGE_MAX_TENANTS'] ?? 500)
/** Taille d'un lot : une transaction courte par lot, pas un DELETE géant. */
const BATCH_SIZE = 200
/** Lots maximum par tenant et par passage (le reste part le lendemain). */
const MAX_BATCHES = 50
const SAFE_SCHEMA = /^[a-z0-9_]{1,63}$/

const PG_UNDEFINED_TABLE = '42P01'
const PG_UNDEFINED_COLUMN = '42703'
function isMissingSchemaObject(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code
  return code === PG_UNDEFINED_TABLE || code === PG_UNDEFINED_COLUMN
}

async function purgeBatch(schema: string, ids: string[]): Promise<number> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const deleted = await deleteApplicationsCascade(client, schema, ids)
    await client.query('COMMIT')
    return deleted
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

async function purgeTenant(schema: string, rawMonths: unknown): Promise<{ months: number; deleted: number }> {
  const months = clampApplicationRetentionMonths(rawMonths)
  let deleted = 0
  for (let i = 0; i < MAX_BATCHES; i++) {
    const res = await pool.query<{ id: string }>(expiredApplicationsSql(schema), [months, BATCH_SIZE])
    const ids = res.rows.map((r) => r.id)
    if (ids.length === 0) break
    deleted += await purgeBatch(schema, ids)
    if (ids.length < BATCH_SIZE) break
  }
  if (deleted > 0) {
    // Piste d'audit du tenant : le client voit que la purge a eu lieu, et combien.
    await pool.query(
      `INSERT INTO "${schema}".audit_log (user_id, action, entity, entity_id, changes, ip_address)
       VALUES (NULL, $1, $2, NULL, $3, NULL)`,
      ['recruitment.retention_purge', 'application', JSON.stringify({ deleted, retentionMonths: months })],
    ).catch(() => { /* audit non bloquant */ })
  }
  return { months, deleted }
}

export async function processRecruitmentRetentionPurgeJob(_job: Job): Promise<void> {
  let tenantCount = 0
  let totalDeleted = 0
  try {
    // Tenants suspendus/rejetés/annulés exclus : schéma gelé, purge reprise à la
    // réactivation (même choix que la purge des consentements d'entretien).
    const tenants = await pool.query<{ schema_name: string; application_retention_months: number | null }>(
      `SELECT schema_name, application_retention_months FROM platform.tenants
        WHERE status NOT IN ('rejected', 'suspended', 'cancelled')
        LIMIT $1`,
      [MAX_TENANTS],
    )
    for (const t of tenants.rows) {
      const schema = t.schema_name
      if (!SAFE_SCHEMA.test(schema)) {
        logger.warn({ schema }, 'recruitment-retention-purge: schema_name invalide, ignoré')
        continue
      }
      try {
        const { months, deleted } = await purgeTenant(schema, t.application_retention_months)
        totalDeleted += deleted
        tenantCount++
        logger.info({ schema, months, deleted }, 'recruitment-retention-purge: tenant purgé')
      } catch (e) {
        if (isMissingSchemaObject(e)) {
          tenantCount++
          continue // tenant sans module recrutement migré : rien à purger
        }
        logger.error({ err: e, schema }, 'recruitment-retention-purge: fan-out tenant échoué')
      }
    }
    logger.info({ tenants: tenantCount, totalDeleted }, 'recruitment-retention-purge: balayage quotidien terminé')
  } catch (e) {
    logger.error({ err: e }, 'recruitment-retention-purge: échec du balayage')
  }
}
