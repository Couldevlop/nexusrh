/**
 * Badgeuse QR — preuve de présence par la BORNE (mode A).
 *
 * Un lien transféré ou une position GPS falsifiée ne suffisent plus : après
 * le scan du QR tournant et la confirmation, le téléphone n'enregistre rien.
 * Il reçoit un code à usage unique (6 chiffres + un petit QR qui le porte),
 * lié au salarié, à la borne et au sens, valable 60 s. Le pointage n'est créé
 * que lorsque la borne elle-même valide ce code — par sa caméra qui lit le QR
 * affiché par le téléphone, ou par son pavé numérique. Un absent qui reçoit
 * le lien obtient un code qu'il ne peut saisir nulle part.
 *
 * Garanties :
 *  - code haché en base : HMAC-SHA256 avec le secret de LA borne (jamais en
 *    clair, inutilisable sur une autre borne — l'empreinte n'y correspond pas) ;
 *  - usage unique : consommation par un seul `UPDATE … RETURNING` conditionnel
 *    (deux bornes ou deux validations simultanées : une seule gagne) ;
 *  - un seul code actif par salarié, codes actifs uniques par borne ;
 *  - tentatives limitées par borne : 5 codes faux par minute, puis 30 s de
 *    pause. L'état est en base (colonnes de la borne), donc partagé par toutes
 *    les instances de l'API et conservé à leur redémarrage.
 *
 * Toutes les comparaisons d'heure utilisent l'heure passée en paramètre
 * (horloge de l'API), jamais `now()` mélangé à l'heure applicative.
 */
import { createHmac, randomInt } from 'node:crypto'
import { pool } from '../../db/pool.js'
import { decrypt } from '@nexusrhci/shared/crypto'
import { isValidSchemaName } from '../../utils/schema-name.js'

/** Durée de validité d'un code de présence. */
export const PRESENCE_CODE_TTL_MS = 60_000
/** Codes faux tolérés par borne et par minute, avant la pause. */
export const PRESENCE_MAX_FAILURES = 5
export const PRESENCE_FAILURE_WINDOW_MS = 60_000
export const PRESENCE_LOCK_MS = 30_000
/** Préfixe du QR affiché par le téléphone (distinct d'un badge `NXB…`). */
export const PRESENCE_QR_PREFIX = 'NXP'

const CODE_RE = /^(?:NXP)?(\d{6})$/

/** Code saisi au pavé ou lu dans le QR du téléphone → 6 chiffres, ou `null`. */
export function normalizePresenceCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const m = CODE_RE.exec(raw.replace(/\s+/g, '').toUpperCase())
  return m?.[1] ?? null
}

/** Empreinte du code, propre à la borne (secret HMAC de la borne). */
export function presenceCodeHash(qrSecretEnc: string, kioskId: string, code: string): string {
  return createHmac('sha256', decrypt(qrSecretEnc)).update(`nxpresence1|${kioskId.toLowerCase()}|${code}`).digest('hex')
}

function sixDigits(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

export interface PresenceContext {
  userId: string
  geo?: Record<string, unknown>
}

export interface CreatedPresenceCode {
  challengeId: string
  code: string
  expiresAt: Date
}

/**
 * Émet un code pour `employeeId` sur la borne. Annule d'abord ses codes encore
 * actifs (un seul à la fois), puis insère un code absent des codes actifs de
 * la borne (nouveau tirage en cas de collision).
 */
export async function createPresenceCode(input: {
  schema: string
  kioskId: string
  qrSecretEnc: string
  employeeId: string
  direction: 'in' | 'out'
  context: PresenceContext
  deviceHash: string | null
  nowMs: number
}): Promise<CreatedPresenceCode> {
  if (!isValidSchemaName(input.schema)) throw new Error('Schéma tenant invalide')
  const t = `"${input.schema}".attendance_presence_codes`
  const now = new Date(input.nowMs)
  const expiresAt = new Date(input.nowMs + PRESENCE_CODE_TTL_MS)
  // Ménage : codes vieux de plus d'un jour (consommés ou expirés) — aucune
  // valeur probante, l'issue est déjà dans le pointage et la piste d'audit.
  await pool.query(`DELETE FROM ${t} WHERE created_at < $1`, [new Date(input.nowMs - 86_400_000)])
  await pool.query(
    `UPDATE ${t} SET expires_at = $2 WHERE employee_id = $1 AND consumed_at IS NULL AND expires_at > $2`,
    [input.employeeId, now],
  )
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = sixDigits()
    const hash = presenceCodeHash(input.qrSecretEnc, input.kioskId, code)
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO ${t} (kiosk_id, employee_id, code_hash, direction, context, device_hash, created_at, expires_at)
       SELECT $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::jsonb, $6::varchar, $7::timestamptz, $8::timestamptz
        WHERE NOT EXISTS (
          SELECT 1 FROM ${t}
           WHERE kiosk_id = $1::uuid AND code_hash = $3::varchar AND consumed_at IS NULL AND expires_at > $7::timestamptz)
       RETURNING id`,
      [input.kioskId, input.employeeId, hash, input.direction, JSON.stringify(input.context), input.deviceHash, now, expiresAt],
    )
    const id = ins.rows[0]?.id
    if (id) return { challengeId: id, code, expiresAt }
  }
  throw new Error('Aucun code de présence libre après 10 tirages')
}

export interface ConsumedPresenceCode {
  id: string
  employeeId: string
  direction: 'in' | 'out'
  context: PresenceContext
  deviceHash: string | null
}

/** Consomme le code (usage unique, atomique). `null` : inconnu, expiré ou déjà utilisé. */
export async function consumePresenceCode(schema: string, kioskId: string, codeHash: string, nowMs: number): Promise<ConsumedPresenceCode | null> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  const r = await pool.query<{ id: string; employee_id: string; direction: string; context: PresenceContext | string | null; device_hash: string | null }>(
    `UPDATE "${schema}".attendance_presence_codes
        SET consumed_at = $3
      WHERE kiosk_id = $1 AND code_hash = $2 AND consumed_at IS NULL AND expires_at > $3
      RETURNING id, employee_id, direction, context, device_hash`,
    [kioskId, codeHash, new Date(nowMs)],
  )
  const row = r.rows[0]
  if (!row) return null
  const ctx = typeof row.context === 'string' ? (JSON.parse(row.context) as PresenceContext) : (row.context ?? { userId: '' })
  return {
    id: row.id, employeeId: row.employee_id, direction: row.direction === 'out' ? 'out' : 'in',
    context: ctx, deviceHash: row.device_hash,
  }
}

/** Issue du pointage, lue par le téléphone qui interroge l'API. */
export async function recordPresenceOutcome(schema: string, challengeId: string, outcome: {
  status: string; direction: string; at: Date; punchId: string | null
}): Promise<void> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  await pool.query(
    `UPDATE "${schema}".attendance_presence_codes
        SET result_status = $2, result_direction = $3, result_at = $4, punch_id = $5
      WHERE id = $1`,
    [challengeId, outcome.status, outcome.direction, outcome.at, outcome.punchId],
  )
}

// ── Limitation des codes faux, par borne ──────────────────────────────────

/** Millisecondes de pause restantes pour la borne (0 = libre). */
export async function presenceLockRemainingMs(schema: string, kioskId: string, nowMs: number): Promise<number> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  const r = await pool.query<{ code_locked_until: Date | string | null }>(
    `SELECT code_locked_until FROM "${schema}".attendance_kiosks WHERE id = $1 LIMIT 1`, [kioskId],
  )
  const until = r.rows[0]?.code_locked_until
  if (!until) return 0
  return Math.max(0, new Date(until).getTime() - nowMs)
}

/**
 * Compte un code faux. Fenêtre glissante d'une minute ; au 5e échec, la borne
 * est mise en pause 30 s et le compteur repart à zéro. Chaque `UPDATE` est
 * atomique (verrou de ligne), les expressions lisent l'état d'avant.
 * Renvoie la pause imposée (0 si aucune).
 */
export async function registerPresenceFailure(schema: string, kioskId: string, nowMs: number): Promise<number> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  const k = `"${schema}".attendance_kiosks`
  const now = new Date(nowMs)
  const windowStart = new Date(nowMs - PRESENCE_FAILURE_WINDOW_MS)
  const r = await pool.query<{ code_fail_count: number }>(
    `UPDATE ${k}
        SET code_fail_count = CASE WHEN code_fail_window_start IS NULL OR code_fail_window_start < $2
                                   THEN 1 ELSE code_fail_count + 1 END,
            code_fail_window_start = CASE WHEN code_fail_window_start IS NULL OR code_fail_window_start < $2
                                          THEN $3 ELSE code_fail_window_start END
      WHERE id = $1
      RETURNING code_fail_count`,
    [kioskId, windowStart, now],
  )
  if ((r.rows[0]?.code_fail_count ?? 0) < PRESENCE_MAX_FAILURES) return 0
  await pool.query(
    `UPDATE ${k} SET code_locked_until = $2, code_fail_count = 0, code_fail_window_start = NULL WHERE id = $1`,
    [kioskId, new Date(nowMs + PRESENCE_LOCK_MS)],
  )
  return PRESENCE_LOCK_MS
}

/** Un code juste remet le compteur à zéro. */
export async function resetPresenceFailures(schema: string, kioskId: string): Promise<void> {
  if (!isValidSchemaName(schema)) throw new Error('Schéma tenant invalide')
  await pool.query(
    `UPDATE "${schema}".attendance_kiosks SET code_fail_count = 0, code_fail_window_start = NULL WHERE id = $1`, [kioskId],
  )
}
