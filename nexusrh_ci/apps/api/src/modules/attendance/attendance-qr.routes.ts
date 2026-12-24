/**
 * Badgeuse par QR code — routes authentifiées (prefix /attendance).
 *
 *  - Bornes (`/kiosks`) : création avec lien d'appairage affiché UNE fois,
 *    modes A/B, renouvellement du jeton, révocation.
 *  - Badges (`/badges`) : émission/réémission (l'ancien badge devient
 *    invalide), révocation, liste du périmètre.
 *  - Mode A (`POST /qr/punch`) : le salarié connecté a scanné le QR tournant
 *    d'une borne avec son téléphone.
 *
 * SÉCURITÉ
 *  - OWASP A01 : gestion réservée à admin / hr_manager / hr_officer (grille
 *    d'habilitations comprise) ; périmètre RH (`requestHrScope`) appliqué en
 *    SQL aux badges (salariés hors périmètre = 404, jamais 403) et aux bornes
 *    rattachées à une filiale. Le pointage du mode A est fait pour le salarié
 *    du JETON DE SESSION — aucun identifiant de salarié n'est lu du client.
 *  - OWASP A02 : jetons de borne et codes de badge stockés hachés, secret
 *    HMAC chiffré ; aucun d'eux n'apparaît dans une réponse autre que celle
 *    qui les émet, ni dans la piste d'audit.
 *  - OWASP A09 : création, renouvellement, révocation et refus de scan audités.
 *  - Module gate : préfixe /attendance → hook global de `app.ts` (403
 *    `moduleDisabled`) ; aucune duplication ici.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { randomUUID } from 'crypto'
import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { config } from '../../config.js'
import { encrypt, decrypt } from '@nexusrhci/shared/crypto'
import { auditTenant } from '../../utils/audit-log.js'
import { actorEmployeeSql } from '../../utils/actor-employee.js'
import { ensureTenantSchemaHook } from '../../utils/tenant-schema-hook.js'
import { requestHrScope, legalEntityInHrScope, employeeInHrScope } from '../../utils/hr-scope.js'
import { AUTH_COOKIE_NAME, getRequestHab } from '../../plugins/auth.js'
import { isSelfAction, SELF_ACTION_ERROR } from '../../services/habilitation.service.js'
import { kioskAcceptsEmployee, previewAutoDirection, qrSvg, recordLivePunch, rejectOfflinePunch } from './attendance-qr.service.js'
import { createPresenceCode, PRESENCE_QR_PREFIX } from './attendance-presence.service.js'
import { PHOTO_RETENTION_DAYS } from './attendance-photo.service.js'
import { recomputeAttendanceDays } from './attendance.routes.js'
import {
  generateBadgeCode, generateKioskToken, generateQrSecret, normalizeDeviceId, sha256Hex, verifyRotatingToken, waitForFloor,
  checkGeofence, roundCoord, DEFAULT_GEOFENCE_RADIUS_M, clampMaxShiftHours,
} from './attendance-qr.tokens.js'

const HR_ROLES = ['admin', 'hr_manager', 'hr_officer'] as const
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const uuid = z.string().regex(UUID_RE, 'Identifiant invalide (uuid attendu)')

/** Géorepérage facultatif d'une borne (preuve de présence du mode A). */
const geofenceBody = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  radiusM: z.number().int().min(20, 'Rayon minimal : 20 m').max(5_000, 'Rayon maximal : 5 000 m').default(DEFAULT_GEOFENCE_RADIUS_M),
}).strict()

const kioskCreateBody = z.object({
  name: z.string().trim().min(1, 'Nom requis').max(150),
  legalEntityId: uuid.nullable().optional(),
  modePhone: z.boolean(),
  modeBadge: z.boolean(),
  geofence: geofenceBody.nullable().optional(),
  // Validation du mode A par la borne : activée par défaut.
  presenceCheck: z.boolean().default(true),
  // Photo de contrôle : désactivée par défaut.
  photoEnabled: z.boolean().default(false),
}).strict().refine((b) => b.modePhone || b.modeBadge, {
  message: 'Activez au moins un mode (QR affiché ou badge personnel)', path: ['modePhone'],
})

const kioskPatchBody = z.object({
  name: z.string().trim().min(1).max(150).optional(),
  modePhone: z.boolean().optional(),
  modeBadge: z.boolean().optional(),
  // undefined = inchangé · null = désactivé · objet = remplacé.
  geofence: geofenceBody.nullable().optional(),
  presenceCheck: z.boolean().optional(),
  photoEnabled: z.boolean().optional(),
}).strict()

const badgeIssueBody = z.object({
  employeeIds: z.array(uuid).min(1, 'Sélectionnez au moins un salarié').max(200, '200 badges au plus par impression')
    .refine((ids) => new Set(ids.map((i) => i.toLowerCase())).size === ids.length, { message: 'Salariés en double' }),
}).strict()

const qrPunchBody = z.object({
  k: uuid,
  t: z.string().min(1).max(64),
  // Identifiant aléatoire de l'appareil du salarié (localStorage), facultatif.
  d: z.string().max(100).optional(),
  // Identifiant unique de la confirmation (double appui, rejeu réseau → un seul pointage).
  s: uuid.optional(),
  // Position du téléphone, envoyée seulement si la borne exige une preuve de présence.
  geo: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracy: z.number().min(0).max(1_000_000).nullable().optional(),
  }).strict().optional(),
}).strict()

/** Seul message renvoyé à une personne qui n'a pas le droit d'utiliser ce QR. */
const NEUTRAL_REFUSAL = 'Connectez-vous avec votre compte NexusRH.'

function validationError(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): { error: string; issues: Array<{ field: string; message: string }> } {
  return { error: 'Validation échouée', issues: issues.map((i) => ({ field: i.path.map(String).join('.'), message: i.message })) }
}

function audit(request: FastifyRequest, action: string, entity: string, id: string | null, changes: Record<string, unknown>): void {
  auditTenant(request.user.schemaName, {
    userId: request.user.sub ?? null, action, entity, entityId: id, changes, ip: request.ip ?? null,
  })
}

/** Lien d'appairage : jeton dans le FRAGMENT (#), jamais transmis au serveur web ni journalisé. */
function pairingUrl(token: string): string {
  return `${config.appUrl.replace(/\/+$/, '')}/borne#pair=${encodeURIComponent(token)}`
}

async function tenantSlug(tenantId: string | null | undefined): Promise<string | null> {
  if (!tenantId) return null
  const r = await pool.query<{ slug: string }>(`SELECT slug FROM platform.tenants WHERE id = $1 LIMIT 1`, [tenantId])
  return r.rows[0]?.slug ?? null
}

/**
 * Clé de limitation de débit par compte (et non par IP : tout le personnel
 * arrive derrière la même adresse NAT à 8 h). La signature est VÉRIFIÉE : un
 * jeton forgé retombe sur l'IP, sans quoi un `sub` inventé contournerait la
 * limite ou épuiserait celle d'un collègue. `authenticate` reste seul juge.
 */
function subjectKey(fastify: FastifyInstance) {
  return (req: FastifyRequest): string => {
    const header = String(req.headers.authorization ?? '')
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7) : (req.cookies?.[AUTH_COOKIE_NAME] ?? '')
    if (token) {
      try {
        const decoded = fastify.jwt.verify<{ sub?: string }>(token)
        if (decoded.sub) return `qr-sub:${decoded.sub}`
      } catch { /* jeton illisible, forgé ou expiré : repli sur l'IP */ }
    }
    return `qr-ip:${req.ip}`
  }
}

/**
 * Périmètre RH appliqué aux bornes (alias `k`). Ouvert ('TRUE') pour un
 * périmètre complet ; sinon seules les bornes RATTACHÉES à une filiale du
 * périmètre sont visibles et modifiables — une borne sans filiale vaut pour
 * tout le tenant, donc hors de portée d'un périmètre restreint (404).
 * Le changement de filiale d'une borne n'est pas exposé (PATCH strict) : une
 * borne ne peut pas « passer à null » après coup.
 */
async function kioskScope(request: FastifyRequest): Promise<string> {
  const scope = await requestHrScope(request, 'k')
  return scope === 'TRUE' ? 'TRUE' : `(k.legal_entity_id IS NOT NULL AND ${scope})`
}

interface KioskListRow {
  id: string; name: string; legal_entity_id: string | null; mode_phone: boolean; mode_badge: boolean
  geo_lat: number | null; geo_lng: number | null; geo_radius_m: number | null
  presence_check: boolean; photo_enabled: boolean; last_punch_at: string | null
  online: boolean; offline_since: string | null
  created_at: string; token_rotated_at: string; last_seen_at: string | null; revoked_at: string | null
}

export async function attendanceQrRoutes(fastify: FastifyInstance) {
  fastify.addHook('preHandler', ensureTenantSchemaHook)

  // ═══════════════════════════════════════════════════════════════════════
  // Bornes
  // ═══════════════════════════════════════════════════════════════════════

  fastify.get('/kiosks', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    schema: { tags: ['attendance'], summary: 'Lister les bornes QR' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const scope = await kioskScope(request)
        const res = await pool.query<KioskListRow>(
          `SELECT k.id, k.name, k.legal_entity_id, k.mode_phone, k.mode_badge, k.geo_lat, k.geo_lng, k.geo_radius_m, k.created_at,
                  k.token_rotated_at, k.last_seen_at, k.revoked_at, k.presence_check, k.photo_enabled, k.last_punch_at,
                  -- État calculé par la base (jamais par l'horloge du navigateur RH) :
                  -- signal de vie chaque minute, en ligne si reçu depuis moins de 2 min.
                  (k.last_seen_at IS NOT NULL AND k.last_seen_at > now() - interval '2 minutes') AS online,
                  CASE WHEN k.last_seen_at IS NULL OR k.last_seen_at <= now() - interval '2 minutes'
                       THEN k.last_seen_at END AS offline_since,
                  (k.last_seen_at IS NULL OR k.last_seen_at <= now() - interval '15 minutes') AS offline_alert
             FROM "${schema}".attendance_kiosks k
            WHERE ${scope}
            ORDER BY k.revoked_at NULLS FIRST, k.created_at DESC
            LIMIT 200`,
        )
        return reply.send({ data: res.rows })
      } catch {
        return reply.status(500).send({ error: 'Échec de récupération des bornes' })
      }
    },
  })

  fastify.post('/kiosks', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    config: { rateLimit: { max: 30, timeWindow: '1 hour' } },
    schema: { tags: ['attendance'], summary: 'Créer une borne QR (lien d’appairage affiché une seule fois)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const parsed = kioskCreateBody.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues))
      const b = parsed.data
      try {
        const scope = await requestHrScope(request, 'e')
        if (!b.legalEntityId && scope !== 'TRUE') {
          // Une borne sans filiale accepte TOUT le tenant : hors de portée d'un
          // RH dont le périmètre est restreint.
          return reply.status(403).send({
            error: 'Votre périmètre impose de rattacher la borne à une filiale.', code: 'legal_entity_required',
          })
        }
        if (b.legalEntityId) {
          const exists = await pool.query(`SELECT 1 FROM "${schema}".legal_entities WHERE id = $1 LIMIT 1`, [b.legalEntityId])
          if (!exists.rows[0] || !(await legalEntityInHrScope(schema, b.legalEntityId, scope))) {
            return reply.status(404).send({ error: 'Filiale introuvable' })
          }
        }
        const slug = await tenantSlug(request.user.tenantId)
        if (!slug) return reply.status(500).send({ error: 'Organisation introuvable' })
        const id = randomUUID()
        const { token, hash } = generateKioskToken(slug, id)
        await pool.query(
          `INSERT INTO "${schema}".attendance_kiosks
             (id, name, legal_entity_id, mode_phone, mode_badge, token_hash, qr_secret_enc, created_by,
              geo_lat, geo_lng, geo_radius_m)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [id, b.name, b.legalEntityId ?? null, b.modePhone, b.modeBadge, hash, encrypt(generateQrSecret()), request.user.sub,
            b.geofence?.lat ?? null, b.geofence?.lng ?? null, b.geofence?.radiusM ?? null],
        )
        await pool.query(
          `UPDATE "${schema}".attendance_kiosks SET presence_check = $2, photo_enabled = $3 WHERE id = $1`,
          [id, b.presenceCheck, b.photoEnabled],
        )
        audit(request, 'attendance.kiosk.created', 'attendance_kiosk', id, {
          name: b.name, legalEntityId: b.legalEntityId ?? null, modePhone: b.modePhone, modeBadge: b.modeBadge,
          geofence: b.geofence ? { radiusM: b.geofence.radiusM } : null,
          presenceCheck: b.presenceCheck, photoEnabled: b.photoEnabled,
        })
        return reply.status(201).send({
          data: {
            id, name: b.name, modePhone: b.modePhone, modeBadge: b.modeBadge,
            presenceCheck: b.presenceCheck, photoEnabled: b.photoEnabled, pairingUrl: pairingUrl(token),
          },
        })
      } catch {
        return reply.status(500).send({ error: 'Échec de création de la borne' })
      }
    },
  })

  fastify.patch('/kiosks/:id', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    config: { rateLimit: { max: 60, timeWindow: '1 hour' } },
    schema: { tags: ['attendance'], summary: 'Modifier une borne QR (nom, modes)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      const parsed = kioskPatchBody.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues))
      const b = parsed.data
      if (b.name === undefined && b.modePhone === undefined && b.modeBadge === undefined && b.geofence === undefined
        && b.presenceCheck === undefined && b.photoEnabled === undefined) {
        return reply.status(400).send({ error: 'Aucun champ' })
      }
      try {
        const scope = await kioskScope(request)
        const cur = await pool.query<{ mode_phone: boolean; mode_badge: boolean }>(
          `SELECT k.mode_phone, k.mode_badge FROM "${schema}".attendance_kiosks k
            WHERE k.id = $1 AND k.revoked_at IS NULL AND ${scope} LIMIT 1`, [id],
        )
        const row = cur.rows[0]
        if (!row) return reply.status(404).send({ error: 'Borne introuvable' })
        const modePhone = b.modePhone ?? row.mode_phone
        const modeBadge = b.modeBadge ?? row.mode_badge
        if (!modePhone && !modeBadge) {
          return reply.status(400).send({ error: 'Activez au moins un mode (QR affiché ou badge personnel)' })
        }
        await pool.query(
          `UPDATE "${schema}".attendance_kiosks
              SET name = COALESCE($2, name), mode_phone = $3, mode_badge = $4, updated_at = now()
            WHERE id = $1`,
          [id, b.name ?? null, modePhone, modeBadge],
        )
        if (b.presenceCheck !== undefined || b.photoEnabled !== undefined) {
          await pool.query(
            `UPDATE "${schema}".attendance_kiosks
                SET presence_check = COALESCE($2, presence_check), photo_enabled = COALESCE($3, photo_enabled)
              WHERE id = $1`,
            [id, b.presenceCheck ?? null, b.photoEnabled ?? null],
          )
        }
        if (b.geofence !== undefined) {
          await pool.query(
            `UPDATE "${schema}".attendance_kiosks SET geo_lat = $2, geo_lng = $3, geo_radius_m = $4 WHERE id = $1`,
            [id, b.geofence?.lat ?? null, b.geofence?.lng ?? null, b.geofence?.radiusM ?? null],
          )
        }
        // Les coordonnées de la borne ne vont pas dans la piste d'audit : seul le fait.
        const { geofence, ...rest } = b
        audit(request, 'attendance.kiosk.updated', 'attendance_kiosk', id, {
          ...rest, ...(geofence !== undefined ? { geofence: geofence ? { radiusM: geofence.radiusM } : null } : {}),
        })
        return reply.send({ data: { id, updated: true } })
      } catch {
        return reply.status(500).send({ error: 'Échec de mise à jour de la borne' })
      }
    },
  })

  // Nouveau lien d'appairage : l'ancien jeton ET l'ancien secret du QR
  // tournant cessent immédiatement de fonctionner.
  fastify.post('/kiosks/:id/rotate', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    config: { rateLimit: { max: 20, timeWindow: '1 hour' } },
    schema: { tags: ['attendance'], summary: 'Renouveler le lien d’appairage d’une borne' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      try {
        const scope = await kioskScope(request)
        const cur = await pool.query<{ id: string }>(
          `SELECT k.id FROM "${schema}".attendance_kiosks k WHERE k.id = $1 AND k.revoked_at IS NULL AND ${scope} LIMIT 1`, [id],
        )
        if (!cur.rows[0]) return reply.status(404).send({ error: 'Borne introuvable' })
        const slug = await tenantSlug(request.user.tenantId)
        if (!slug) return reply.status(500).send({ error: 'Organisation introuvable' })
        const { token, hash } = generateKioskToken(slug, id)
        const upd = await pool.query(
          `UPDATE "${schema}".attendance_kiosks
              SET token_hash = $2, qr_secret_enc = $3, token_rotated_at = now(), updated_at = now()
            WHERE id = $1 AND revoked_at IS NULL
          RETURNING id`,
          [id, hash, encrypt(generateQrSecret())],
        )
        if (!upd.rows[0]) return reply.status(404).send({ error: 'Borne introuvable' })
        audit(request, 'attendance.kiosk.rotated', 'attendance_kiosk', id, {})
        return reply.send({ data: { id, pairingUrl: pairingUrl(token) } })
      } catch {
        return reply.status(500).send({ error: 'Échec du renouvellement du lien' })
      }
    },
  })

  fastify.post('/kiosks/:id/revoke', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    config: { rateLimit: { max: 30, timeWindow: '1 hour' } },
    schema: { tags: ['attendance'], summary: 'Révoquer une borne QR' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      try {
        const scope = await kioskScope(request)
        const res = await pool.query<{ id: string }>(
          `UPDATE "${schema}".attendance_kiosks k
              SET revoked_at = now(), revoked_by = $2, updated_at = now()
            WHERE k.id = $1 AND k.revoked_at IS NULL AND ${scope}
          RETURNING k.id`,
          [id, request.user.sub],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Borne introuvable' })
        audit(request, 'attendance.kiosk.revoked', 'attendance_kiosk', id, {})
        return reply.send({ data: { id, revoked: true } })
      } catch {
        return reply.status(500).send({ error: 'Échec de la révocation de la borne' })
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════
  // Badges personnels
  // ═══════════════════════════════════════════════════════════════════════

  fastify.get('/badges', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    schema: { tags: ['attendance'], summary: 'Salariés du périmètre et état de leur badge QR' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const scope = await requestHrScope(request, 'e')
        const res = await pool.query(
          `SELECT e.id AS employee_id, e.first_name, e.last_name, e.employee_number,
                  b.id AS badge_id, b.issued_at, b.last_used_at
             FROM "${schema}".employees e
             LEFT JOIN "${schema}".attendance_badges b ON b.employee_id = e.id AND b.revoked_at IS NULL
            WHERE e.is_active = true AND e.deleted_at IS NULL AND ${scope}
            ORDER BY e.last_name, e.first_name
            LIMIT 2000`,
        )
        return reply.send({ data: res.rows })
      } catch {
        return reply.status(500).send({ error: 'Échec de récupération des badges' })
      }
    },
  })

  // Émission / réémission. Le code n'est stocké que haché : la réponse est la
  // SEULE occasion d'imprimer le badge. Réimprimer = réémettre (l'ancien
  // badge cesse alors de fonctionner, ce qui est le comportement voulu pour
  // un badge perdu).
  fastify.post('/badges/issue', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    config: { rateLimit: { max: 60, timeWindow: '1 hour' } },
    schema: { tags: ['attendance'], summary: 'Émettre ou réémettre des badges QR (impression)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const parsed = badgeIssueBody.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues))
      const ids = parsed.data.employeeIds.map((i) => i.toLowerCase())

      let employees: Array<{ id: string; first_name: string; last_name: string; employee_number: string | null }>
      try {
        const scope = await requestHrScope(request, 'e')
        const res = await pool.query<{ id: string; first_name: string; last_name: string; employee_number: string | null }>(
          `SELECT e.id, e.first_name, e.last_name, e.employee_number
             FROM "${schema}".employees e
            WHERE e.id = ANY($1::uuid[]) AND e.is_active = true AND e.deleted_at IS NULL AND ${scope}`,
          [ids],
        )
        employees = res.rows
      } catch {
        return reply.status(500).send({ error: 'Échec de l’émission des badges' })
      }
      // Un seul salarié hors périmètre (ou inexistant) : rien n'est émis, et la
      // réponse ne dit pas lequel — même 404 qu'un identifiant inconnu.
      if (employees.length !== ids.length) return reply.status(404).send({ error: 'Salarié introuvable' })

      // Codes et SVG produits AVANT l'écriture : si le rendu échouait après
      // validation, les badges seraient perdus sans avoir pu être imprimés.
      let prepared: Array<{ employee: typeof employees[number]; hash: string; svg: string }>
      try {
        prepared = await Promise.all(employees.map(async (employee) => {
          const code = generateBadgeCode()
          return { employee, hash: sha256Hex(code), svg: await qrSvg(code) }
        }))
      } catch {
        return reply.status(500).send({ error: 'Échec de génération des QR codes' })
      }

      const client = await pool.connect()
      let reissued = 0
      try {
        await client.query('BEGIN')
        for (const p of prepared) {
          const rev = await client.query(
            `UPDATE "${schema}".attendance_badges SET revoked_at = now(), revoked_by = $2
              WHERE employee_id = $1 AND revoked_at IS NULL`,
            [p.employee.id, request.user.sub],
          )
          reissued += rev.rowCount ?? 0
          await client.query(
            `INSERT INTO "${schema}".attendance_badges (employee_id, token_hash, issued_by) VALUES ($1, $2, $3)`,
            [p.employee.id, p.hash, request.user.sub],
          )
        }
        await client.query('COMMIT')
      } catch {
        await client.query('ROLLBACK').catch(() => undefined)
        return reply.status(500).send({ error: 'Échec de l’émission des badges' })
      } finally {
        client.release()
      }

      audit(request, 'attendance.badge.issued', 'attendance_badge', null, {
        employeeIds: ids, count: prepared.length, reissued,
      })
      const issuedAt = new Date().toISOString()
      return reply.status(201).send({
        data: {
          reissued,
          badges: prepared.map((p) => ({
            employeeId: p.employee.id,
            firstName: p.employee.first_name,
            lastName: p.employee.last_name,
            employeeNumber: p.employee.employee_number,
            qrSvg: p.svg,
            issuedAt,
          })),
        },
      })
    },
  })

  fastify.post('/badges/:employeeId/revoke', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    config: { rateLimit: { max: 120, timeWindow: '1 hour' } },
    schema: { tags: ['attendance'], summary: 'Révoquer le badge QR d’un salarié' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { employeeId } = request.params as { employeeId: string }
      try {
        const scope = await requestHrScope(request, 'e')
        if (!(await employeeInHrScope(schema, employeeId, scope))) {
          return reply.status(404).send({ error: 'Salarié introuvable' })
        }
        const res = await pool.query<{ id: string }>(
          `UPDATE "${schema}".attendance_badges SET revoked_at = now(), revoked_by = $2
            WHERE employee_id = $1 AND revoked_at IS NULL
          RETURNING id`,
          [employeeId, request.user.sub],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Aucun badge actif pour ce salarié' })
        audit(request, 'attendance.badge.revoked', 'attendance_badge', res.rows[0].id, { employeeId })
        return reply.send({ data: { employeeId, revoked: true } })
      } catch {
        return reply.status(500).send({ error: 'Échec de la révocation du badge' })
      }
    },
  })

  // ═══════════════════════════════════════════════════════════════════════
  // Mode A — le salarié a scanné le QR tournant de la borne
  //
  // Le QR ne sert qu'au salarié : refus NEUTRE (même statut, même message,
  // même durée plancher) pour tout compte qui n'est pas un salarié actif du
  // tenant de la borne — compte cabinet ou plateforme, compte sans fiche,
  // fiche inactive ou archivée, borne d'un autre tenant (inconnue dans le
  // schéma de la session). Aucun nom de borne, de tenant ou de salarié n'est
  // renvoyé dans un refus. Seuls les salariés légitimes de ce tenant reçoivent
  // un message précis (QR expiré, autre site).
  // ═══════════════════════════════════════════════════════════════════════

  fastify.post('/qr/punch', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 20, timeWindow: '1 minute', keyGenerator: subjectKey(fastify) } },
    schema: { tags: ['attendance'], summary: 'Pointer en scannant le QR de la borne (salarié connecté)' },
    handler: async (request, reply) => {
      const startedAt = Date.now()
      const schema = request.user.schemaName
      const neutral = async () => {
        await waitForFloor(startedAt)
        return reply.status(403).send({ error: NEUTRAL_REFUSAL, code: 'not_allowed' })
      }
      // Compte plateforme ou cabinet (même en session déléguée) : jamais un salarié.
      if (request.user.role === 'super_admin' || request.user.actorType === 'agency' || schema === 'platform') {
        return neutral()
      }
      const parsed = qrPunchBody.safeParse(request.body)
      if (!parsed.success) return neutral()
      const { k, t, d, geo, s: scanId } = parsed.data
      const kioskId = k.toLowerCase()
      try {
        // Identité EXCLUSIVEMENT tirée du jeton de session (jamais du corps).
        const self = await pool.query<{ id: string | null }>(actorEmployeeSql(schema), [request.user.email])
        const selfId = self.rows[0]?.id ?? null
        const emp = selfId
          ? await pool.query<{ id: string; legal_entity_id: string | null }>(
              `SELECT id, legal_entity_id FROM "${schema}".employees
                WHERE id = $1 AND is_active = true AND deleted_at IS NULL LIMIT 1`, [selfId],
            )
          : null
        const employee = emp?.rows[0]
        const kq = await pool.query<{
          id: string; name: string; qr_secret_enc: string; mode_phone: boolean
          revoked_at: string | null; legal_entity_id: string | null
          geo_lat: number | null; geo_lng: number | null; geo_radius_m: number | null
          presence_check: boolean | null
        }>(
          `SELECT id, name, qr_secret_enc, mode_phone, revoked_at, legal_entity_id, geo_lat, geo_lng, geo_radius_m, presence_check
             FROM "${schema}".attendance_kiosks WHERE id = $1 LIMIT 1`,
          [kioskId],
        )
        const kiosk = kq.rows[0]

        let refusal: string | null = null
        if (!employee) refusal = selfId ? 'employee_inactive' : 'no_employee'
        else if (!kiosk) refusal = 'kiosk_unknown'
        else if (kiosk.revoked_at) refusal = 'kiosk_revoked'
        else if (!kiosk.mode_phone) refusal = 'mode_disabled'
        if (!employee || !kiosk || refusal) {
          audit(request, 'attendance.qr.scan_refused', 'attendance_kiosk', kiosk?.id ?? null, {
            reason: refusal, employeeId: employee?.id ?? null,
          })
          return neutral()
        }

        const nowMs = Date.now()
        const check = verifyRotatingToken(decrypt(kiosk.qr_secret_enc), kiosk.id, t, nowMs)
        if (check !== 'valid') {
          audit(request, 'attendance.qr.scan_refused', 'attendance_kiosk', kiosk.id, {
            reason: `token_${check}`, employeeId: employee.id,
          })
          await waitForFloor(startedAt)
          if (check === 'expired') {
            return reply.status(410).send({ error: 'QR expiré, rescannez le QR affiché sur la borne.', code: 'qr_expired' })
          }
          return reply.status(400).send({ error: 'QR invalide. Rescannez le QR affiché sur la borne.', code: 'qr_invalid' })
        }
        if (!kioskAcceptsEmployee(kiosk.legal_entity_id, employee.legal_entity_id)) {
          audit(request, 'attendance.qr.scan_refused', 'attendance_kiosk', kiosk.id, {
            reason: 'wrong_site', employeeId: employee.id,
          })
          return reply.status(403).send({ error: 'Cette borne n’est pas celle de votre site.', code: 'wrong_site' })
        }

        // Preuve de présence, si la borne l'exige. Jamais de contrôle par IP ou
        // réseau : les téléphones sortent en 4G, l'adresse ne dit rien du lieu.
        let geoContext: Record<string, unknown> = {}
        if (typeof kiosk.geo_lat === 'number' && typeof kiosk.geo_lng === 'number' && typeof kiosk.geo_radius_m === 'number') {
          const geoCheck = checkGeofence({ lat: kiosk.geo_lat, lng: kiosk.geo_lng, radiusM: kiosk.geo_radius_m }, geo)
          if (!geo || !geoCheck.ok) {
            const reason = geoCheck.ok ? 'missing' : geoCheck.reason
            audit(request, 'attendance.qr.scan_refused', 'attendance_kiosk', kiosk.id, {
              reason: `geo_${reason}`, employeeId: employee.id, distanceM: geoCheck.distanceM,
            })
            return reply.status(403).send({
              error: 'Vous devez être sur place pour pointer.',
              code: reason === 'missing' ? 'geo_required' : 'geo_out_of_range',
            })
          }
          // Position arrondie à 4 décimales (~11 m) et distance : rien de plus.
          geoContext = {
            geo: {
              lat: roundCoord(geo.lat), lng: roundCoord(geo.lng),
              accuracyM: typeof geo.accuracy === 'number' ? Math.round(geo.accuracy) : null,
              distanceM: geoCheck.distanceM,
            },
          }
        }

        const deviceId = normalizeDeviceId(d)
        const deviceHash = deviceId ? sha256Hex(`device|${employee.id}|${deviceId}`) : null

        // Validation par la borne (défaut) : AUCUN pointage n'est écrit ici. Le
        // téléphone reçoit un code à usage unique que seule la borne peut valider.
        if (kiosk.presence_check !== false) {
          const preview = await previewAutoDirection(schema, employee.id, nowMs)
          if (preview.kind === 'duplicate') {
            return reply.send({
              data: {
                status: 'duplicate', direction: preview.previousDirection, at: preview.previousAt.toISOString(),
                kioskName: kiosk.name, unusualDevice: false,
              },
            })
          }
          const created = await createPresenceCode({
            schema, kioskId: kiosk.id, qrSecretEnc: kiosk.qr_secret_enc, employeeId: employee.id,
            direction: preview.direction, context: { userId: request.user.sub, ...geoContext }, deviceHash, nowMs,
          })
          // Ni le code ni son empreinte dans la piste d'audit.
          audit(request, 'attendance.qr.presence_issued', 'attendance_kiosk', kiosk.id, {
            employeeId: employee.id, direction: preview.direction, challengeId: created.challengeId,
          })
          return reply.header('Cache-Control', 'no-store').send({
            data: {
              status: 'pending', challengeId: created.challengeId, code: created.code,
              codeQrSvg: await qrSvg(`${PRESENCE_QR_PREFIX}${created.code}`),
              expiresAt: created.expiresAt.toISOString(), direction: preview.direction, kioskName: kiosk.name,
            },
          })
        }

        const result = await recordLivePunch(schema, employee.id, {
          source: 'qr_phone', kioskId: kiosk.id, nowMs, context: { userId: request.user.sub, ...geoContext },
          ...(scanId ? { dedupKey: `scan|${scanId.toLowerCase()}` } : {}),
          deviceHash,
        })
        if (result.status === 'punched') {
          audit(request, 'attendance.qr.punched', 'attendance_punch', result.punchId, {
            employeeId: employee.id, kioskId: kiosk.id, direction: result.direction, source: 'qr_phone',
            deviceStatus: result.deviceStatus,
          })
          if (result.directionsFixed > 0) {
            audit(request, 'attendance.qr.directions_fixed', 'attendance_punch', result.punchId, { count: result.directionsFixed })
          }
        }
        return reply.send({
          data: {
            status: result.status,
            direction: result.direction,
            at: result.at.toISOString(),
            kioskName: kiosk.name,
            unusualDevice: result.status === 'punched' && result.deviceStatus === 'unusual',
          },
        })
      } catch {
        return reply.status(500).send({ error: 'Échec du pointage' })
      }
    },
  })

  // Photo de contrôle d'un pointage (RH, dans son périmètre). Hors périmètre,
  // inexistante ou de plus de 30 jours : même 404. Chaque consultation est auditée.
  fastify.get('/punches/:id/photo', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { tags: ['attendance'], summary: 'Photo de contrôle d’un pointage QR (RH)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) return reply.status(404).send({ error: 'Photo introuvable' })
      try {
        const scope = await requestHrScope(request, 'e')
        const r = await pool.query<{ photo: Buffer; employee_id: string }>(
          `SELECT ph.photo, ph.employee_id
             FROM "${schema}".attendance_punch_photos ph
             JOIN "${schema}".employees e ON e.id = ph.employee_id
            WHERE ph.punch_id = $1 AND ph.created_at > now() - make_interval(days => $2) AND ${scope}
            LIMIT 1`,
          [id, PHOTO_RETENTION_DAYS],
        )
        const row = r.rows[0]
        if (!row) return reply.status(404).send({ error: 'Photo introuvable' })
        audit(request, 'attendance.punch.photo_viewed', 'attendance_punch', id, { employeeId: row.employee_id })
        return reply
          .header('Content-Type', 'image/jpeg')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'no-store, private')
          .header('Content-Disposition', 'inline')
          .send(row.photo)
      } catch {
        return reply.status(500).send({ error: 'Échec de lecture de la photo' })
      }
    },
  })

  // ── Réglage du tenant : seuil « sortie manquante » (4 à 24 h, défaut 16) ──
  fastify.get('/qr/settings', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    schema: { tags: ['attendance'], summary: 'Réglages de la badgeuse QR du tenant' },
    handler: async (request, reply) => {
      try {
        const r = await pool.query<{ qr_max_shift_hours: number | null }>(
          `SELECT qr_max_shift_hours FROM "${request.user.schemaName}".attendance_config ORDER BY updated_at DESC LIMIT 1`,
        )
        return { data: { maxShiftHours: clampMaxShiftHours(r.rows[0]?.qr_max_shift_hours) } }
      } catch {
        return reply.status(500).send({ error: 'Échec de lecture des réglages' })
      }
    },
  })

  fastify.put('/qr/settings', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    schema: { tags: ['attendance'], summary: 'Modifier le seuil « sortie manquante » de la badgeuse QR' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const parsed = z.object({ maxShiftHours: z.number().int().min(4).max(24) }).strict().safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Seuil invalide (4 à 24 heures)' })
      try {
        const existing = await pool.query<{ id: string }>(
          `SELECT id FROM "${schema}".attendance_config ORDER BY updated_at DESC LIMIT 1`,
        )
        const id = existing.rows[0]?.id
        if (id) {
          await pool.query(
            `UPDATE "${schema}".attendance_config SET qr_max_shift_hours = $1, updated_at = now() WHERE id = $2`,
            [parsed.data.maxShiftHours, id],
          )
        } else {
          await pool.query(
            `INSERT INTO "${schema}".attendance_config (qr_max_shift_hours) VALUES ($1)`, [parsed.data.maxShiftHours],
          )
        }
        audit(request, 'attendance.qr.settings_updated', 'attendance_config', id ?? null, { maxShiftHours: parsed.data.maxShiftHours })
        return { data: { maxShiftHours: parsed.data.maxShiftHours } }
      } catch {
        return reply.status(500).send({ error: 'Échec de mise à jour des réglages' })
      }
    },
  })

  // ── Pointages hors ligne : contrôle RH ──────────────────────────────────
  // Rejoués par une borne après une coupure, ils comptent dans la journée mais
  // restent « à valider » : aucune retenue de paie tant que la RH ne les a pas
  // validés (cf. loadAttendanceMonth). Périmètre RH appliqué (404 hors périmètre).
  fastify.get('/qr/offline-punches', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    schema: { tags: ['attendance'], summary: 'Pointages hors ligne à valider (RH)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const scope = await requestHrScope(request, 'e')
        const r = await pool.query(
          `SELECT p.id, p.employee_id, p.punched_at, p.direction, p.source, p.device_id AS kiosk_id,
                  k.name AS kiosk_name, (p.raw->>'receivedAt') AS received_at,
                  e.first_name, e.last_name, e.employee_number
             FROM "${schema}".attendance_punches p
             JOIN "${schema}".employees e ON e.id = p.employee_id
             LEFT JOIN "${schema}".attendance_kiosks k ON k.id = p.device_id
            WHERE (p.raw->>'review') = 'pending' AND ${scope}
            ORDER BY p.punched_at DESC
            LIMIT 500`,
        )
        return { data: r.rows }
      } catch {
        return reply.status(500).send({ error: 'Échec de lecture des pointages hors ligne' })
      }
    },
  })

  const REVIEW_ROLES = ['admin', 'hr_manager'] as const
  async function pendingOfflinePunch(request: FastifyRequest, id: string) {
    const schema = request.user.schemaName
    const scope = await requestHrScope(request, 'e')
    const r = await pool.query<{ id: string; employee_id: string; punched_at: Date; direction: string; device_id: string; dedup_key: string; outage_id: string | null }>(
      `SELECT p.id, p.employee_id, p.punched_at, p.direction, p.device_id, p.dedup_key, (p.raw->>'outageId') AS outage_id
         FROM "${schema}".attendance_punches p
         JOIN "${schema}".employees e ON e.id = p.employee_id
        WHERE p.id = $1 AND (p.raw->>'review') = 'pending' AND ${scope}
        LIMIT 1`,
      [id],
    )
    return r.rows[0] ?? null
  }
  /**
   * Nul ne juge son propre pointage : il touche sa propre paie. Le jeton couvre
   * les comptes sans affectation RH ; le contexte est chargé ici parce que le
   * périmètre ne le charge pas pour un admin.
   */
  async function isOwnPunch(request: FastifyRequest, employeeId: string): Promise<boolean> {
    if (request.user.employeeId === employeeId) return true
    await getRequestHab(request)
    return isSelfAction(request, employeeId)
  }
  const workDateOf = (d: Date) => new Date(d).toISOString().slice(0, 10)

  fastify.post('/qr/offline-punches/:id/validate', {
    preHandler: [fastify.authorize(...REVIEW_ROLES)],
    schema: { tags: ['attendance'], summary: 'Valider un pointage hors ligne (RH)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) return reply.status(404).send({ error: 'Pointage introuvable' })
      try {
        const row = await pendingOfflinePunch(request, id)
        if (!row) return reply.status(404).send({ error: 'Pointage introuvable' })
        if (await isOwnPunch(request, row.employee_id)) return reply.status(403).send({ error: SELF_ACTION_ERROR })
        const done = await pool.query<{ id: string }>(
          `UPDATE "${schema}".attendance_punches
              SET raw = raw || jsonb_build_object('review', 'validated', 'reviewedBy', $2::text, 'reviewedAt', now())
            WHERE id = $1 AND (raw->>'review') = 'pending'
          RETURNING id`,
          [id, request.user.sub],
        )
        // Rejeté entre-temps par un autre RH : ne jamais annoncer une validation sans effet.
        if (done.rows.length === 0) return reply.status(404).send({ error: 'Pointage introuvable' })
        audit(request, 'attendance.offline_punch.validated', 'attendance_punch', id, {
          employeeId: row.employee_id, punchedAt: new Date(row.punched_at).toISOString(), direction: row.direction,
        })
        await recomputeAttendanceDays(schema, [row.employee_id], [workDateOf(row.punched_at)]).catch(() => undefined)
        return { data: { id, review: 'validated' } }
      } catch {
        return reply.status(500).send({ error: 'Échec de la validation' })
      }
    },
  })

  fastify.post('/qr/offline-punches/:id/reject', {
    preHandler: [fastify.authorize(...REVIEW_ROLES)],
    schema: { tags: ['attendance'], summary: 'Rejeter un pointage hors ligne (RH)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) return reply.status(404).send({ error: 'Pointage introuvable' })
      try {
        const row = await pendingOfflinePunch(request, id)
        if (!row) return reply.status(404).send({ error: 'Pointage introuvable' })
        if (await isOwnPunch(request, row.employee_id)) return reply.status(403).send({ error: SELF_ACTION_ERROR })
        const rejected = await rejectOfflinePunch(schema, row, request.user.sub)
        if (!rejected) return reply.status(404).send({ error: 'Pointage introuvable' })
        audit(request, 'attendance.offline_punch.rejected', 'attendance_punch', id, {
          employeeId: row.employee_id, punchedAt: new Date(row.punched_at).toISOString(), direction: row.direction,
        })
        if (rejected.directionsFixed > 0) {
          audit(request, 'attendance.qr.directions_fixed', 'attendance_punch', id, { count: rejected.directionsFixed })
        }
        return { data: { id, review: 'rejected' } }
      } catch {
        return reply.status(500).send({ error: 'Échec du rejet' })
      }
    },
  })

  // Le téléphone interroge l'issue de son code de présence (validé par la
  // borne, expiré, ou encore en attente). Strictement limité au salarié de la
  // session : le code d'un autre renvoie 404, comme un code inexistant.
  fastify.get('/qr/challenge/:id', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: subjectKey(fastify) } },
    schema: { tags: ['attendance'], summary: 'Issue de mon code de présence (mode A)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      const notFound = () => reply.status(404).send({ error: 'Code introuvable', code: 'challenge_unknown' })
      if (!UUID_RE.test(id) || schema === 'platform' || request.user.actorType === 'agency') return notFound()
      try {
        const self = await pool.query<{ id: string | null }>(actorEmployeeSql(schema), [request.user.email])
        const selfId = self.rows[0]?.id
        if (!selfId) return notFound()
        const r = await pool.query<{
          expires_at: Date | string; consumed_at: Date | string | null
          result_status: string | null; result_direction: string | null; result_at: Date | string | null
        }>(
          `SELECT expires_at, consumed_at, result_status, result_direction, result_at
             FROM "${schema}".attendance_presence_codes WHERE id = $1 AND employee_id = $2 LIMIT 1`,
          [id, selfId],
        )
        const row = r.rows[0]
        if (!row) return notFound()
        const iso = (v: Date | string | null) => (v ? new Date(v).toISOString() : null)
        let status: string
        if (row.result_status) status = row.result_status
        else if (row.consumed_at) status = 'processing'
        else if (new Date(row.expires_at).getTime() <= Date.now()) status = 'expired'
        else status = 'pending'
        return reply.header('Cache-Control', 'no-store').send({
          data: { status, direction: row.result_direction, at: iso(row.result_at), expiresAt: iso(row.expires_at) },
        })
      } catch {
        return reply.status(500).send({ error: 'Échec de lecture du code' })
      }
    },
  })

  // Réinitialise les appareils connus d'un salarié (nouveau téléphone) : le
  // prochain pointage du mode A enregistre le nouvel appareil de référence.
  fastify.post('/badges/:employeeId/reset-device', {
    preHandler: [fastify.authorize(...HR_ROLES)],
    config: { rateLimit: { max: 120, timeWindow: '1 hour' } },
    schema: { tags: ['attendance'], summary: 'Réinitialiser l’appareil de référence d’un salarié (mode A)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { employeeId } = request.params as { employeeId: string }
      try {
        const scope = await requestHrScope(request, 'e')
        if (!(await employeeInHrScope(schema, employeeId, scope))) {
          return reply.status(404).send({ error: 'Salarié introuvable' })
        }
        // Périmètre complet : le contrôle ci-dessus ne vérifie pas que la fiche existe.
        const known = await pool.query(`SELECT 1 FROM "${schema}".employees WHERE id = $1`, [employeeId])
        if (known.rowCount === 0) return reply.status(404).send({ error: 'Salarié introuvable' })
        const res = await pool.query(`DELETE FROM "${schema}".attendance_qr_devices WHERE employee_id = $1`, [employeeId])
        audit(request, 'attendance.qr.devices_reset', 'attendance_qr_device', null, { employeeId, removed: res.rowCount ?? 0 })
        return reply.send({ data: { employeeId, reset: true } })
      } catch {
        return reply.status(500).send({ error: 'Échec de la réinitialisation' })
      }
    },
  })
}
