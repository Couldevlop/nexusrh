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
  clampMaxShiftHours, decideAutoDirection, DUPLICATE_SCAN_MS, hashesEqual, parseKioskToken, QR_AUTO_SOURCES,
  RECHAIN_HORIZON_MS, rechainDirections, sha256Hex, utcDayBounds, waitForFloor,
  type ChainPunch, type DirectionFix, type LastPunch,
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
  /** Mode A : le pointage n'est créé que lorsque la borne valide le code de présence. */
  presenceCheck: boolean
  /** Photo de contrôle à chaque pointage validé par la borne. */
  photoEnabled: boolean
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
  presence_check: boolean | null; photo_enabled: boolean | null
  last_seen_at: Date | string | null
}

/**
 * Silence au-delà duquel le serveur considère la borne en panne : elle envoie
 * un signal de vie chaque minute, on tolère un signal manqué.
 */
export const OUTAGE_MIN_GAP_MS = 120_000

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
      `SELECT id, name, legal_entity_id, mode_phone, mode_badge, token_hash, qr_secret_enc, revoked_at,
              presence_check, photo_enabled, last_seen_at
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
    // Signal de vie. Après un silence, la panne est consignée AVANT de répondre :
    // le rejeu des scans hors ligne qui suit s'appuie sur cette fenêtre.
    // Lecture de l'ancienne valeur et mise à jour dans UNE instruction, sous
    // verrou de ligne : deux requêtes simultanées après un silence (signal de
    // vie + QR) ne voient pas le même « dernier signal » — la seconde attend
    // la première et lit sa nouvelle valeur. Une seule panne est consignée.
    // (Une comparaison à l'ancienne valeur échouait toujours : PostgreSQL
    // garde la microseconde, JavaScript la milliseconde.)
    const nowDate = new Date()
    const prevRow = await db.query<{ prev: Date | string | null }>(
      `WITH old AS (
         SELECT last_seen_at FROM "${tenant.schema_name}".attendance_kiosks WHERE id = $1 FOR UPDATE
       )
       UPDATE "${tenant.schema_name}".attendance_kiosks k SET last_seen_at = GREATEST($2::timestamptz, old.last_seen_at)
         FROM old WHERE k.id = $1
       RETURNING old.last_seen_at AS prev`,
      [row.id, nowDate],
    ).catch(() => null)
    const prevRaw = prevRow?.rows[0]?.prev
    const prev = prevRaw ? new Date(prevRaw) : null
    if (prevRow && prev && nowDate.getTime() - prev.getTime() > OUTAGE_MIN_GAP_MS) {
      await db.query(
        `INSERT INTO "${tenant.schema_name}".attendance_kiosk_outages (kiosk_id, started_at, ended_at) VALUES ($1, $2, $3)`,
        [row.id, prev, nowDate],
      ).catch(() => undefined)
    }
    return {
      ok: true,
      kiosk: {
        schema: tenant.schema_name, tenantId: tenant.id, tenantName: tenant.name,
        kioskId: row.id, name: row.name, legalEntityId: row.legal_entity_id,
        modePhone: row.mode_phone, modeBadge: row.mode_badge, qrSecretEnc: row.qr_secret_enc,
        // Colonne absente (ligne d'avant la migration) : la sécurité par défaut.
        presenceCheck: row.presence_check !== false, photoEnabled: row.photo_enabled === true,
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
  /**
   * Rejeu hors ligne : contrôles « déjà rejeté par la RH » et « plafond de
   * pointages en attente » faits SOUS LE VERROU du salarié, dans la même
   * transaction que l'écriture (des rejeux parallèles ne dépassent jamais le plafond).
   */
  offlineGuard?: { outageId: string | null }
  source: QrPunchSource
  kioskId: string
  /** Heure du pointage (heure serveur, ou heure de lecture corrigée d'un scan hors ligne). */
  nowMs: number
  /**
   * Clé d'idempotence fournie par le client (`scan|<uuid>`, `presence|<uuid>`).
   * Un rejeu de la même clé renvoie le pointage déjà écrit, jamais un second.
   */
  dedupKey?: string
  /**
   * Sens annoncé au salarié (code de présence). Si le sens réel a changé
   * entre-temps (il a pointé ailleurs), rien n'est écrit : `stale`.
   */
  expectedDirection?: 'in' | 'out'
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
  | {
    status: 'punched'; punchId: string; direction: 'in' | 'out'; at: Date; deviceStatus: DeviceStatus | null; missingOutSince: Date | null
    /** Pointages QR postérieurs dont le sens a été corrigé (rejeu placé dans le passé). */
    directionsFixed: number
  }
  | { status: 'duplicate'; direction: 'in' | 'out' | 'unknown'; at: Date; replay: boolean }
  | { status: 'stale'; direction: 'in' | 'out'; at: Date }
  | { status: 'offline_rejected' }
  | { status: 'offline_cap' }

interface LastPunchRow { punched_at: Date | string; direction: string }

/** Tier dédié : signalement, jamais compté dans l'escalade disciplinaire. */
export const MISSING_OUT_TIER = 'sortie_manquante'

function asDate(v: Date | string): Date {
  return v instanceof Date ? v : new Date(v)
}

/** Seuil « sortie manquante » du tenant (`attendance_config.qr_max_shift_hours`), repli 16 h. */
async function loadMaxShiftHours(db: Queryable, schema: string): Promise<number> {
  try {
    const r = await db.query<{ qr_max_shift_hours: number | null }>(
      `SELECT qr_max_shift_hours FROM "${schema}".attendance_config ORDER BY updated_at DESC LIMIT 1`,
    )
    return clampMaxShiftHours(r.rows[0]?.qr_max_shift_hours)
  } catch {
    return clampMaxShiftHours(null)
  }
}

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

/** Clé du verrou consultatif propre à un salarié (tous les écrivains QR la partagent). */
function employeeLockKey(schema: string, employeeId: string): string {
  return `attendance-qr|${schema}|${employeeId}`
}

/** Dernier pointage du salarié (toutes sources) au plus tard à `upTo`. */
async function loadLastPunch(db: Queryable, schema: string, employeeId: string, upTo: Date): Promise<LastPunch | null> {
  const r = await db.query<LastPunchRow>(
    `SELECT punched_at, direction FROM "${schema}".attendance_punches
      WHERE employee_id = $1 AND punched_at <= $2
      ORDER BY punched_at DESC
      LIMIT 1`,
    [employeeId, upTo],
  )
  const row = r.rows[0]
  return row ? { punchedAt: asDate(row.punched_at), direction: row.direction } : null
}

/** Pointages du salarié postérieurs à `after`, par heure croissante, dans l'horizon de correction. */
async function loadLaterPunches(db: Queryable, schema: string, employeeId: string, after: Date): Promise<ChainPunch[]> {
  const r = await db.query<{ id: string; punched_at: Date | string; direction: string; source: string }>(
    `SELECT id, punched_at, direction, source FROM "${schema}".attendance_punches
      WHERE employee_id = $1 AND punched_at > $2 AND punched_at <= $3
      ORDER BY punched_at ASC, id ASC`,
    [employeeId, after, new Date(after.getTime() + RECHAIN_HORIZON_MS)],
  )
  return r.rows.map((x) => ({ id: x.id, punchedAt: asDate(x.punched_at), direction: x.direction, source: x.source }))
}

/**
 * Écrit les corrections de sens. `causeId` = pointage inséré ou retiré qui les
 * provoque, ajouté à `raw.directionFixedBy` : la paie suspend les retenues d'une
 * journée corrigée par un pointage que la RH n'a pas encore validé.
 */
async function applyDirectionFixes(
  db: Queryable, schema: string, employeeId: string, fixes: readonly DirectionFix[], causeId: string,
): Promise<void> {
  for (const f of fixes) {
    await db.query(
      `UPDATE "${schema}".attendance_punches
          SET direction = $2,
              raw = COALESCE(raw, '{}'::jsonb) || jsonb_build_object(
                'directionFixedFrom', $3::text,
                'directionFixedBy', COALESCE(raw->'directionFixedBy', '[]'::jsonb) || jsonb_build_array($4::text))
        WHERE id = $1 AND employee_id = $5 AND source = ANY($6::text[])`,
      [f.id, f.to, f.from, causeId, employeeId, [...QR_AUTO_SOURCES]],
    )
  }
}

function daysOf(fixes: readonly DirectionFix[]): string[] {
  return fixes.map((f) => utcDayBounds(f.punchedAt.getTime()).workDate)
}

export interface OfflinePunchToReject {
  id: string; employee_id: string; punched_at: Date | string; direction: string
  device_id: string; dedup_key: string; outage_id: string | null
}

/**
 * Rejet RH d'un pointage hors ligne : rejet mémorisé, photo et pointage retirés,
 * sens des pointages QR suivants rétabli — le tout sous le verrou du salarié et
 * dans une seule transaction. Sans le dernier point, un vrai pointage inversé
 * par le rejeu resterait inversé après son rejet. `null` = plus en attente
 * (validé ou rejeté entre-temps).
 */
export async function rejectOfflinePunch(
  schema: string, punch: OfflinePunchToReject, rejectedBy: string,
): Promise<{ directionsFixed: number } | null> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  const at = asDate(punch.punched_at)
  const client = await pool.connect()
  let fixes: DirectionFix[]
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [employeeLockKey(schema, punch.employee_id)])
    const removed = await client.query<{ id: string }>(
      `DELETE FROM "${schema}".attendance_punches WHERE id = $1 AND (raw->>'review') = 'pending' RETURNING id`, [punch.id],
    )
    if (removed.rows.length === 0) {
      await client.query('ROLLBACK')
      return null
    }
    await client.query(
      `INSERT INTO "${schema}".attendance_offline_rejections
         (kiosk_id, dedup_key, employee_id, punched_at, direction, rejected_by, outage_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::uuid) ON CONFLICT (kiosk_id, dedup_key) DO NOTHING`,
      [punch.device_id, punch.dedup_key, punch.employee_id, at, punch.direction, rejectedBy, punch.outage_id],
    )
    await client.query(`DELETE FROM "${schema}".attendance_punch_photos WHERE punch_id = $1`, [punch.id])
    const maxShiftHours = await loadMaxShiftHours(client, schema)
    const start = await loadLastPunch(client, schema, punch.employee_id, at)
    fixes = rechainDirections(start, await loadLaterPunches(client, schema, punch.employee_id, at), maxShiftHours)
    await applyDirectionFixes(client, schema, punch.employee_id, fixes, punch.id)
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
  await recomputeAttendanceDays(schema, [punch.employee_id], [...new Set([utcDayBounds(at.getTime()).workDate, ...daysOf(fixes)])])
    .catch(() => undefined)
  return { directionsFixed: fixes.length }
}

/**
 * Enregistre un pointage QR pour `employeeId` (déjà vérifié par l'appelant :
 * salarié actif du tenant `schema`). `device_id` porte l'identifiant de la
 * borne (colonne sans clé étrangère) et `raw.kioskId` le répète, pour que la
 * provenance reste lisible même si la colonne change de sens un jour.
 */
export async function recordAutoPunch(schema: string, employeeId: string, input: AutoPunchInput): Promise<AutoPunchResult> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  const { workDate } = utcDayBounds(input.nowMs)
  const now = new Date(input.nowMs)
  const dedupKey = input.dedupKey ? `${input.source}|${input.dedupKey}` : `${input.source}|${employeeId}|${now.toISOString()}`
  const client = await pool.connect()
  let result: AutoPunchResult
  const fixedDays: string[] = []
  try {
    await client.query('BEGIN')
    // Verrou consultatif de transaction, propre au salarié : sérialise
    // « lire le dernier pointage → décider → écrire ».
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [employeeLockKey(schema, employeeId)])

    // Idempotence : un rejeu (file hors ligne, double soumission) renvoie le
    // pointage d'origine — ni un second pointage, ni un sens inversé.
    if (input.dedupKey) {
      const prior = await client.query<LastPunchRow>(
        `SELECT punched_at, direction FROM "${schema}".attendance_punches
          WHERE device_id = $1 AND dedup_key = $2 LIMIT 1`,
        [input.kioskId, dedupKey],
      )
      const p = prior.rows[0]
      if (p) {
        await client.query('COMMIT')
        const d = p.direction === 'in' || p.direction === 'out' ? p.direction : 'unknown'
        return { status: 'duplicate', direction: d, at: asDate(p.punched_at), replay: true }
      }
    }

    // Sous le même verrou : rejet RH et plafond recomptés juste avant l'écriture.
    if (input.offlineGuard) {
      const why = await offlineReplayRefusal(client, schema, {
        kioskId: input.kioskId, employeeId, atMs: input.nowMs, outageId: input.offlineGuard.outageId,
      })
      if (why) {
        await client.query('ROLLBACK')
        return { status: why }
      }
    }

    const maxShiftHours = await loadMaxShiftHours(client, schema)
    // Dernier pointage AU PLUS TARD à l'heure de celui-ci (un scan hors ligne
    // rejoué se place à son heure de lecture), sans borne de jour calendaire.
    const lastPunch = await loadLastPunch(client, schema, employeeId, now)
    const decision = decideAutoDirection(lastPunch, input.nowMs, maxShiftHours)
    // Pointages déjà écrits APRÈS cette heure (rejeu hors ligne placé dans le
    // passé) : relus sous le même verrou pour le doublon « vers l'avant » et la
    // correction de leur sens.
    const laterPunches = await loadLaterPunches(client, schema, employeeId, now)
    const next = laterPunches[0]

    if (decision.kind === 'punch' && next && next.punchedAt.getTime() - input.nowMs < DUPLICATE_SCAN_MS) {
      // Le même passage a déjà été enregistré juste après (scan en ligne puis
      // rejeu de la file) : symétrique de la règle des 2 minutes.
      await client.query('COMMIT')
      const d = next.direction === 'in' || next.direction === 'out' ? next.direction : 'unknown'
      result = { status: 'duplicate', direction: d, at: next.punchedAt, replay: false }
    } else if (decision.kind === 'duplicate') {
      await client.query('COMMIT')
      result = { status: 'duplicate', direction: decision.previousDirection, at: decision.previousAt, replay: false }
    } else if (input.expectedDirection && decision.direction !== input.expectedDirection) {
      await client.query('COMMIT')
      result = { status: 'stale', direction: decision.direction, at: now }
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
            ...(decision.missingOutSince ? { missingOutSince: decision.missingOutSince.toISOString() } : {}),
          }),
          dedupKey,
        ],
      )
      const punchId = ins.rows[0]?.id
      if (!punchId) throw new Error('INSERT du pointage sans ligne retournée')
      if (decision.missingOutSince) {
        // Alerte « sortie manquante » dans les avertissements de la badgeuse,
        // une seule par entrée restée ouverte (idempotente sur son heure).
        const entryAt = decision.missingOutSince.toISOString()
        await client.query(
          `INSERT INTO "${schema}".attendance_warnings
             (employee_id, tier, trigger_reason, occurrence_dates, threshold_snapshot, status)
           SELECT $1, $2, $3, ARRAY[$4::date], $5::jsonb, 'active'
            WHERE NOT EXISTS (
              SELECT 1 FROM "${schema}".attendance_warnings
               WHERE employee_id = $1 AND tier = $2 AND threshold_snapshot->>'entryAt' = $6)`,
          [
            employeeId, MISSING_OUT_TIER, 'Sortie non pointée', entryAt.slice(0, 10),
            JSON.stringify({ entryAt, maxShiftHours, source: 'qr' }), entryAt,
          ],
        )
      }
      // Alternance rétablie : les pointages QR postérieurs prennent le sens
      // qu'ils auraient eu avec celui-ci (jamais `manual` ni appareil physique).
      const fixes = rechainDirections({ punchedAt: now, direction: decision.direction }, laterPunches, maxShiftHours)
      await applyDirectionFixes(client, schema, employeeId, fixes, punchId)
      await client.query(
        `UPDATE "${schema}".attendance_kiosks SET last_punch_at = $2 WHERE id = $1 AND (last_punch_at IS NULL OR last_punch_at < $2)`,
        [input.kioskId, now],
      )
      await client.query('COMMIT')
      fixedDays.push(...daysOf(fixes))
      result = {
        status: 'punched', punchId, direction: decision.direction, at: now, deviceStatus,
        missingOutSince: decision.missingOutSince ?? null, directionsFixed: fixes.length,
      }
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
    await recomputeAttendanceDays(schema, [employeeId], [...new Set([workDate, ...fixedDays])]).catch(() => undefined)
  }
  return result
}

/**
 * Sens qu'aurait un pointage maintenant (lecture seule, sans verrou) : annoncé
 * au salarié avec son code de présence. Le pointage réel le recalcule sous
 * verrou et refuse (`stale`) s'il a changé.
 */
export async function previewAutoDirection(schema: string, employeeId: string, nowMs: number): Promise<ReturnType<typeof decideAutoDirection>> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  const maxShiftHours = await loadMaxShiftHours(pool, schema)
  return decideAutoDirection(await loadLastPunch(pool, schema, employeeId, new Date(nowMs)), nowMs, maxShiftHours)
}

/** Marge de part et d'autre d'une panne (horloge de la tablette déjà corrigée). */
export const OUTAGE_MARGIN_MS = 2 * 60_000
/**
 * Début de la dernière panne consignée de la borne (terminée depuis moins de
 * 24 h) : un scannedAt antérieur précède le dernier contact avant ce silence —
 * la borne aurait pu l'envoyer à ce moment-là.
 */
export async function latestOutageStart(schema: string, kioskId: string, sinceMs: number): Promise<Date | null> {
  if (!isValidSchemaName(schema)) return null
  const r = await pool.query<{ started_at: Date | string }>(
    `SELECT started_at FROM "${schema}".attendance_kiosk_outages
      WHERE kiosk_id = $1 AND ended_at >= $2
      ORDER BY ended_at DESC LIMIT 1`,
    [kioskId, new Date(sinceMs)],
  )
  const v = r.rows[0]?.started_at
  return v ? new Date(v) : null
}

/**
 * Vrai si `atMs` tombe dans une panne de CETTE borne constatée par le serveur
 * (± 2 min). Une borne jamais vue en ligne n'a aucune panne : aucun rejeu.
 */
export async function findKioskOutage(schema: string, kioskId: string, atMs: number): Promise<string | null> {
  if (!isValidSchemaName(schema)) return null
  const r = await pool.query<{ id: string }>(
    `SELECT id FROM "${schema}".attendance_kiosk_outages
      WHERE kiosk_id = $1 AND started_at <= $2 AND ended_at >= $3
      ORDER BY ended_at DESC
      LIMIT 1`,
    [kioskId, new Date(atMs + OUTAGE_MARGIN_MS), new Date(atMs - OUTAGE_MARGIN_MS)],
  )
  return r.rows[0]?.id ?? null
}

/** Écart d'heure revendiquée en deçà duquel un rejeu est le « même » pointage qu'un pointage rejeté. */
export const OFFLINE_REJECT_MATCH_MS = 10 * 60_000
/** Plafond de pointages hors ligne en attente de validation, par salarié et par jour. */
export const OFFLINE_PENDING_MAX_PER_DAY = 4

/**
 * Motif de refus d'un rejeu hors ligne, décidé sur des faits connus du SERVEUR
 * (borne, salarié résolu depuis le badge, heure revendiquée, panne) et jamais
 * sur l'identifiant de scan fourni par le client, qu'il suffirait de changer.
 */
export async function offlineReplayRefusal(
  db: Pick<Pool, 'query'>, schema: string, input: { kioskId: string; employeeId: string; atMs: number; outageId: string | null },
): Promise<'offline_rejected' | 'offline_cap' | null> {
  if (!isValidSchemaName(schema)) return 'offline_rejected'
  const rej = await db.query(
    `SELECT 1 FROM "${schema}".attendance_offline_rejections
      WHERE kiosk_id = $1 AND employee_id = $2
        AND (punched_at BETWEEN $3 AND $4 OR outage_id = $5::uuid)
      LIMIT 1`,
    [input.kioskId, input.employeeId,
      new Date(input.atMs - OFFLINE_REJECT_MATCH_MS), new Date(input.atMs + OFFLINE_REJECT_MATCH_MS), input.outageId],
  )
  if (rej.rows.length > 0) return 'offline_rejected'
  const { start, end } = utcDayBounds(input.atMs)
  const pending = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM "${schema}".attendance_punches
      WHERE employee_id = $1 AND (raw->>'review') = 'pending'
        AND punched_at >= $2 AND punched_at < $3`,
    [input.employeeId, start, end],
  )
  if (Number(pending.rows[0]?.n ?? 0) >= OFFLINE_PENDING_MAX_PER_DAY) return 'offline_cap'
  return null
}

/** Résultat d'un pointage en direct (sans contrôle hors ligne). */
export type LivePunchResult = Exclude<AutoPunchResult, { status: 'offline_rejected' } | { status: 'offline_cap' }>

/** Pointage en direct (téléphone, code de présence) : jamais de contrôle hors ligne. */
export async function recordLivePunch(schema: string, employeeId: string, input: Omit<AutoPunchInput, 'offlineGuard'>): Promise<LivePunchResult> {
  const r = await recordAutoPunch(schema, employeeId, input)
  if (r.status === 'offline_rejected' || r.status === 'offline_cap') throw new Error('Contrôle hors ligne inattendu')
  return r
}
