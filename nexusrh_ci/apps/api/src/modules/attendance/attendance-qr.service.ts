/**
 * Badgeuse par QR code — accès base et orchestration.
 *
 * Deux briques partagées par les routes RH/salarié (`attendance-qr.routes.ts`)
 * et les routes de la borne (`attendance-kiosk.routes.ts`) :
 *
 *  - `resolveKiosk` : authentifie une borne SANS session utilisateur. Les hooks
 *    globaux de `app.ts` (module désactivé, tenant hors ligne, migration
 *    paresseuse) reposent tous sur un JWT : ils ne s'appliquent pas ici, donc
 *    cette fonction refait chacun de ces contrôles elle-même, fermée par défaut.
 *  - `recordAutoPunch` : écrit un pointage QR dans le moteur existant
 *    (`attendance_punches`, puis recalcul de la journée), sens automatique et
 *    anti-doublon de 2 minutes sous verrou consultatif par salarié — une
 *    caméra détecte le même code sur plusieurs images successives et une
 *    douchette peut envoyer deux fois : sans verrou, deux requêtes simultanées
 *    liraient toutes deux « aucun pointage » et écriraient deux entrées.
 */
import type { Pool } from 'pg'
import { toString as qrToString } from 'qrcode'
import { pool } from '../../db/pool.js'
import { ensureTenantSchema } from '../../utils/schema-migrations.js'
import { isValidSchemaName } from '../../utils/schema-name.js'
import { getModulesForSchema } from '../../services/tenant-modules.service.js'
import { recomputeAttendanceDays } from './attendance.routes.js'
import {
  decideAutoDirection, hashesEqual, parseKioskToken, sha256Hex, utcDayBounds, waitForFloor, DUPLICATE_SCAN_MS,
} from './attendance-qr.tokens.js'

// ── QR en SVG ─────────────────────────────────────────────────────────────

/** QR code SVG autonome (aucune ressource externe) pour un texte donné. */
export async function qrSvg(text: string): Promise<string> {
  return qrToString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 })
}

// ── Résolution d'une borne ────────────────────────────────────────────────

export interface ResolvedKiosk {
  schema: string
  tenantId: string
  tenantName: string
  kioskId: string
  name: string
  legalEntityId: string | null
  modePhone: boolean
  modeBadge: boolean
  qrSecretEnc: string
}

export type KioskResolution =
  | { ok: true; kiosk: ResolvedKiosk }
  | { ok: false; status: 401 | 403 | 503; body: Record<string, unknown> }

const KIOSK_UNKNOWN = {
  error: 'Borne non reconnue. Demandez un nouveau lien d’appairage à votre service RH.',
  code: 'kiosk_unknown',
} as const

interface TenantRow { id: string; schema_name: string; status: string; name: string }
interface KioskRow {
  id: string; name: string; legal_entity_id: string | null; mode_phone: boolean; mode_badge: boolean
  token_hash: string; qr_secret_enc: string; revoked_at: Date | string | null
}

/**
 * Authentifie le jeton présenté par une borne (en-tête `X-Kiosk-Token`).
 * Ne lève jamais : toute erreur (base indisponible comprise) est un refus.
 *
 * Ordre volontaire : l'empreinte est vérifiée AVANT de révéler quoi que ce
 * soit de l'organisation (suspendue, module coupé). Sans le jeton complet, on
 * n'obtient que la réponse générique — que le slug existe ou non, que la borne
 * soit inconnue, révoquée ou d'un autre tenant — et toujours après la même
 * durée plancher (`waitForFloor`), pour que le temps de réponse ne trahisse
 * pas lequel de ces cas a été rencontré.
 */
export async function resolveKiosk(rawToken: unknown, db: Pool = pool): Promise<KioskResolution> {
  const startedAt = Date.now()
  const unknown = async (): Promise<KioskResolution> => {
    await waitForFloor(startedAt)
    return { ok: false, status: 401, body: { ...KIOSK_UNKNOWN } }
  }
  const parsed = parseKioskToken(rawToken)
  if (!parsed || typeof rawToken !== 'string') return unknown()
  try {
    const t = await db.query<TenantRow>(
      `SELECT id, schema_name, status, name FROM platform.tenants WHERE slug = $1 LIMIT 1`, [parsed.slug],
    )
    const tenant = t.rows[0]
    if (!tenant || !isValidSchemaName(tenant.schema_name)) return unknown()
    await ensureTenantSchema(tenant.schema_name)
    const k = await db.query<KioskRow>(
      `SELECT id, name, legal_entity_id, mode_phone, mode_badge, token_hash, qr_secret_enc, revoked_at
         FROM "${tenant.schema_name}".attendance_kiosks WHERE id = $1 LIMIT 1`,
      [parsed.kioskId],
    )
    const row = k.rows[0]
    // Empreinte comparée en temps constant sur la SEULE ligne désignée par le
    // jeton (aucune recherche par empreinte). Révoquée = même réponse qu'inconnue.
    if (!row || !hashesEqual(row.token_hash, sha256Hex(rawToken)) || row.revoked_at) return unknown()

    if (tenant.status === 'suspended') {
      return { ok: false, status: 503, body: { error: 'Service momentanément indisponible pour votre organisation.', offline: true } }
    }
    if (tenant.status !== 'active' && tenant.status !== 'trial') return unknown()
    const modules = await getModulesForSchema(db, tenant.schema_name)
    if (modules.attendance === false) {
      return {
        ok: false, status: 403,
        body: {
          error: 'Module désactivé pour votre organisation. Contactez votre administrateur.',
          moduleDisabled: true, module: 'attendance', statusCode: 403,
        },
      }
    }
    db.query(`UPDATE "${tenant.schema_name}".attendance_kiosks SET last_seen_at = now() WHERE id = $1`, [row.id])
      .catch(() => undefined)
    return {
      ok: true,
      kiosk: {
        schema: tenant.schema_name, tenantId: tenant.id, tenantName: tenant.name,
        kioskId: row.id, name: row.name, legalEntityId: row.legal_entity_id,
        modePhone: row.mode_phone, modeBadge: row.mode_badge, qrSecretEnc: row.qr_secret_enc,
      },
    }
  } catch {
    return unknown()
  }
}

// ── Rattachement filiale / site ───────────────────────────────────────────

/**
 * Vrai si un salarié peut pointer sur cette borne : une borne sans filiale
 * accepte tout le tenant ; une borne rattachée n'accepte que les salariés de
 * SA filiale.
 */
export function kioskAcceptsEmployee(kioskLegalEntityId: string | null, employeeLegalEntityId: string | null): boolean {
  if (!kioskLegalEntityId) return true
  return !!employeeLegalEntityId && employeeLegalEntityId.toLowerCase() === kioskLegalEntityId.toLowerCase()
}

// ── Pointage QR (sens automatique) ────────────────────────────────────────

export type QrPunchSource = 'qr_phone' | 'qr_badge'

/** Provenance de l'appareil d'un pointage du mode A. */
export type DeviceStatus = 'registered' | 'known' | 'unusual' | 'missing'

export interface AutoPunchInput {
  source: QrPunchSource
  kioskId: string
  nowMs: number
  /** Contexte non sensible conservé dans `raw` (jamais de jeton ni de code). */
  context?: Record<string, unknown>
  /**
   * Mode A : empreinte de l'identifiant d'appareil du navigateur (`null` s'il
   * n'a pas été fourni). `undefined` en mode B : la borne n'est pas l'appareil
   * du salarié.
   */
  deviceHash?: string | null
}

export type AutoPunchResult =
  | { status: 'punched'; punchId: string; direction: 'in' | 'out'; at: Date; deviceStatus: DeviceStatus | null }
  | { status: 'duplicate'; direction: 'in' | 'out' | 'unknown'; at: Date }

interface LastPunchRow { punched_at: Date | string; direction: string; total: string | number }

interface Queryable {
  query<R extends object>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>
}

/**
 * Classe l'appareil d'un pointage du mode A (dans la transaction, sous le
 * verrou du salarié). Premier appareil connu = appareil de référence ; tout
 * autre est « inhabituel » : enregistré, signalé à la RH, jamais bloquant.
 */
async function classifyDevice(db: Queryable, schema: string, employeeId: string, deviceHash: string | null): Promise<DeviceStatus> {
  if (!deviceHash) return 'missing'
  const known = await db.query<{ device_hash: string; is_reference: boolean }>(
    `SELECT device_hash, is_reference FROM "${schema}".attendance_qr_devices WHERE employee_id = $1`, [employeeId],
  )
  if (known.rows.length === 0) {
    await db.query(
      `INSERT INTO "${schema}".attendance_qr_devices (employee_id, device_hash, is_reference) VALUES ($1, $2, true)
       ON CONFLICT (employee_id, device_hash) DO NOTHING`,
      [employeeId, deviceHash],
    )
    return 'registered'
  }
  const match = known.rows.find((r) => hashesEqual(r.device_hash, deviceHash))
  await db.query(
    `INSERT INTO "${schema}".attendance_qr_devices (employee_id, device_hash, is_reference) VALUES ($1, $2, false)
     ON CONFLICT (employee_id, device_hash) DO UPDATE SET last_seen_at = now()`,
    [employeeId, deviceHash],
  )
  return match?.is_reference ? 'known' : 'unusual'
}

/**
 * Enregistre un pointage QR pour `employeeId` (déjà vérifié par l'appelant :
 * salarié actif du tenant `schema`). `device_id` porte l'identifiant de la
 * borne (colonne sans clé étrangère) et `raw.kioskId` le répète, pour que la
 * provenance reste lisible même si la colonne change de sens un jour.
 */
export async function recordAutoPunch(schema: string, employeeId: string, input: AutoPunchInput): Promise<AutoPunchResult> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  const { start, end, workDate } = utcDayBounds(input.nowMs)
  const now = new Date(input.nowMs)
  const client = await pool.connect()
  let result: AutoPunchResult
  try {
    await client.query('BEGIN')
    // Verrou consultatif de transaction, propre au salarié : sérialise
    // « lire le dernier pointage → décider → écrire ».
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`attendance-qr|${schema}|${employeeId}`])
    const last = await client.query<LastPunchRow>(
      `SELECT punched_at, direction,
              (SELECT COUNT(*) FROM "${schema}".attendance_punches c
                WHERE c.employee_id = $1 AND c.punched_at >= $2 AND c.punched_at < $3) AS total
         FROM "${schema}".attendance_punches
        WHERE employee_id = $1 AND punched_at >= $4 AND punched_at < $3
        ORDER BY punched_at DESC
        LIMIT 1`,
      // $4 : on regarde aussi les 2 minutes qui précèdent minuit, pour que
      // l'anti-doublon ne saute pas au changement de jour.
      [employeeId, start, end, new Date(Math.min(start.getTime(), input.nowMs - DUPLICATE_SCAN_MS))],
    )
    const row = last.rows[0]
    const lastPunch = row
      ? { punchedAt: row.punched_at instanceof Date ? row.punched_at : new Date(row.punched_at), direction: row.direction }
      : null
    const decision = decideAutoDirection(lastPunch, Number(row?.total ?? 0), input.nowMs)

    if (decision.kind === 'duplicate') {
      await client.query('COMMIT')
      result = { status: 'duplicate', direction: decision.previousDirection, at: decision.previousAt }
    } else {
      const deviceStatus = input.deviceHash === undefined
        ? null
        : await classifyDevice(client, schema, employeeId, input.deviceHash)
      const ins = await client.query<{ id: string }>(
        `INSERT INTO "${schema}".attendance_punches
           (employee_id, raw_employee_ref, device_id, punched_at, direction, source, raw, dedup_key)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          employeeId, input.kioskId, now, decision.direction, input.source,
          JSON.stringify({
            kioskId: input.kioskId, mode: input.source, ...(input.context ?? {}),
            ...(deviceStatus ? { deviceStatus } : {}),
          }),
          `${input.source}|${employeeId}|${now.toISOString()}`,
        ],
      )
      const punchId = ins.rows[0]?.id
      if (!punchId) throw new Error('INSERT du pointage sans ligne retournée')
      await client.query('COMMIT')
      result = { status: 'punched', punchId, direction: decision.direction, at: now, deviceStatus }
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }

  if (result.status === 'punched') {
    // Retard / présence du jour suivent immédiatement (le balayage quotidien ne
    // traite que la veille). Un échec de recalcul ne perd pas le pointage.
    await recomputeAttendanceDays(schema, [employeeId], [workDate]).catch(() => undefined)
  }
  return result
}
