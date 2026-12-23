import type { Job } from 'bullmq'
import { Pool } from 'pg'
import { logger } from '../logger.js'

// Badgeuse QR — purge quotidienne des données à durée de vie courte :
//  - photos de contrôle des pointages (`attendance_punch_photos`) au-delà de
//    30 jours : c'est la durée annoncée sur l'écran de la borne ;
//  - codes de présence du mode A (`attendance_presence_codes`) de plus d'un
//    jour : valables 60 s, leur issue est déjà dans le pointage et l'audit.
//
// Pourquoi un job du worker ET un filtre en lecture (côté API) : la lecture
// seule ne supprime rien chez un tenant qui ne pointe plus ; le job seul
// laisserait voir une photo échue si le worker était arrêté. Les deux ensemble
// tiennent la promesse des 30 jours.
//
// Patron identique à interview-sim-consent-purge.ts : fan-out sur les tenants,
// garde SAFE_SCHEMA avant toute interpolation, cap anti-storm, pannes isolées
// par tenant, journal sans aucune donnée personnelle (compteurs seuls).
const pool = new Pool({ connectionString: process.env['DATABASE_URL'], max: 3 })
const MAX_TENANTS = Number(process.env['ATTENDANCE_PHOTO_PURGE_MAX_TENANTS'] ?? 500)
const SAFE_SCHEMA = /^[a-z0-9_]{1,63}$/

export const PHOTO_RETENTION_DAYS = 30
export const PRESENCE_CODE_RETENTION_DAYS = 1

const PG_UNDEFINED_TABLE = '42P01'
function isMissingTable(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === PG_UNDEFINED_TABLE
}

export async function processAttendancePhotoPurgeJob(_job: Job): Promise<void> {
  let photos = 0
  let codes = 0
  let tenants = 0
  try {
    const res = await pool.query<{ schema_name: string }>(
      `SELECT schema_name FROM platform.tenants
        WHERE status NOT IN ('rejected', 'cancelled')
        LIMIT $1`,
      [MAX_TENANTS],
    )
    for (const t of res.rows) {
      const schema = t.schema_name
      if (!SAFE_SCHEMA.test(schema)) {
        logger.warn({ schema }, 'attendance-photo-purge: schema_name invalide, ignoré')
        continue
      }
      try {
        // Un tenant SUSPENDU est purgé lui aussi : la durée de conservation
        // d'une photo ne s'allonge pas parce que le compte est gelé.
        const p = await pool.query(
          `DELETE FROM "${schema}".attendance_punch_photos WHERE created_at < now() - make_interval(days => $1)`,
          [PHOTO_RETENTION_DAYS],
        ).catch((e: unknown) => { if (isMissingTable(e)) return { rowCount: 0 as number | null }; throw e })
        const c = await pool.query(
          `DELETE FROM "${schema}".attendance_presence_codes WHERE created_at < now() - make_interval(days => $1)`,
          [PRESENCE_CODE_RETENTION_DAYS],
        ).catch((e: unknown) => { if (isMissingTable(e)) return { rowCount: 0 as number | null }; throw e })
        photos += p.rowCount ?? 0
        codes += c.rowCount ?? 0
        tenants++
      } catch (e) {
        logger.error({ err: e, schema }, 'attendance-photo-purge: tenant en échec')
      }
    }
    logger.info({ tenants, photos, codes }, 'attendance-photo-purge: balayage quotidien terminé')
  } catch (e) {
    logger.error({ err: e }, 'attendance-photo-purge: échec du balayage')
  }
}
