/**
 * Badgeuse par QR code — routes de la BORNE (prefix /public/attendance-kiosk).
 *
 * La borne (tablette ou écran à l'entrée) n'a pas de session utilisateur :
 * elle s'authentifie par son jeton d'appairage, présenté dans l'en-tête
 * `X-Kiosk-Token` — jamais dans l'URL. Le préfixe `/public/` la soustrait aux
 * hooks globaux fondés sur le JWT ; `resolveKiosk` refait donc ici tous les
 * contrôles : borne connue et non révoquée, tenant actif, module `attendance`
 * actif (403 `moduleDisabled`), migration du schéma.
 *
 *  - GET  /session : la borne vérifie son appairage, lit son nom et ses modes.
 *  - GET  /qr      : mode A — QR tournant (SVG) à afficher, rafraîchi à la
 *                    fin de chaque fenêtre de 30 s.
 *  - POST /scan    : mode B — un badge personnel a été lu (caméra ou douchette).
 *  - POST /presence: mode A — la borne valide le code de présence affiché par
 *                    le téléphone du salarié (caméra ou pavé numérique) ;
 *                    c'est seulement là que le pointage est créé.
 *  - POST /heartbeat : signal de vie (chaque minute) ; renvoie l'heure du
 *                    serveur (correction de l'horloge de la tablette) et les
 *                    réglages courants de la borne.
 *
 * Données personnelles : la réponse d'un scan ne porte que le prénom et
 * l'initiale du nom. Un badge inconnu ou révoqué reçoit le même message, et
 * le refus est audité sans jamais écrire le code lu.
 *
 * Lecture seule pour impayé : le hook global ne voit pas ces requêtes (pas de
 * JWT) ; le scan applique le même verrou (402 `billingLocked`) que le mode A,
 * qui passe par le hook — un tenant verrouillé n'écrit plus, quel que soit le
 * canal.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { config } from '../../config.js'
import { decrypt } from '@nexusrhci/shared/crypto'
import { auditTenant } from '../../utils/audit-log.js'
import { getTenantBillingLock } from '../../services/billing-lock.service.js'
import { findKioskOutage, kioskAcceptsEmployee, latestOutageStart, OUTAGE_MARGIN_MS, recordLivePunch, qrSvg, recordAutoPunch, resolveKiosk, type ResolvedKiosk } from './attendance-qr.service.js'
import { decodeJpeg, storePunchPhoto } from './attendance-photo.service.js'
import {
  consumePresenceCode, normalizePresenceCode, presenceCodeHash, presenceLockRemainingMs, recordPresenceOutcome,
  registerPresenceFailure, resetPresenceFailures,
} from './attendance-presence.service.js'
import {
  displayName, normalizeBadgeCode, parseKioskToken, sha256Hex, signRotatingToken, waitForFloor,
} from './attendance-qr.tokens.js'

const KIOSK_HEADER = 'x-kiosk-token'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const scanBody = z.object({
  code: z.string().min(1).max(200),
  // Identifiant unique du scan, généré par la borne : un rejeu ne double jamais le pointage.
  scanId: z.string().regex(UUID_RE).optional(),
  // Scan mis en file pendant une coupure réseau : heure de lecture, déjà
  // corrigée par la borne du décalage avec l'horloge du serveur.
  scannedAt: z.string().datetime({ offset: true }).optional(),
  // Photo de contrôle (JPEG base64), si l'option est active sur la borne.
  // Pas de borne de taille ici : une photo trop lourde ne doit jamais faire
  // échouer le pointage (decodeJpeg la rejette → « sans photo »).
  photo: z.string().optional(),
}).strict()

/** Retard maximal accepté pour un scan rejoué après une coupure réseau. */
const OFFLINE_MAX_AGE_MS = 24 * 3_600_000
/** Avance tolérée (horloge de la tablette légèrement en avance après correction). */
const OFFLINE_MAX_SKEW_MS = 2 * 60_000

/** Statut photo à inscrire dans `raw`, et la photo décodée à stocker. */
function photoPlan(kiosk: ResolvedKiosk, raw: unknown): { status: 'taken' | 'missing' | null; jpeg: Buffer | null } {
  if (!kiosk.photoEnabled) return { status: null, jpeg: null }
  const jpeg = decodeJpeg(raw)
  return { status: jpeg ? 'taken' : 'missing', jpeg }
}

function kioskToken(request: FastifyRequest): string {
  const v = request.headers[KIOSK_HEADER]
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * Clé de limitation : borne + IP. Pas l'IP seule (le personnel partage
 * l'adresse NAT de l'entreprise) ; pas la borne seule (un tiers qui connaît
 * l'identifiant d'une borne pourrait épuiser son quota depuis l'extérieur).
 */
function kioskRateKey(request: FastifyRequest): string {
  const parsed = parseKioskToken(kioskToken(request))
  return parsed ? `kiosk:${parsed.kioskId}|${request.ip}` : `kiosk-ip:${request.ip}`
}

/** Plafond par IP, toutes bornes confondues (plusieurs bornes partagent un NAT). */
const KIOSK_IP_MAX_PER_MINUTE = 600

/** Authentifie la borne ; répond lui-même au refus (renvoie `null`). */
async function authenticateKiosk(request: FastifyRequest, reply: FastifyReply): Promise<ResolvedKiosk | null> {
  const res = await resolveKiosk(kioskToken(request))
  if (!res.ok) {
    // Pas d'`await` : FastifyReply est « thenable », l'attendre suspendrait
    // jusqu'à la fin de l'envoi. L'appelant renvoie `reply` tel quel.
    void reply.status(res.status).send(res.body)
    return null
  }
  return res.kiosk
}

function auditKiosk(kiosk: ResolvedKiosk, request: FastifyRequest, action: string, entity: string, id: string | null, changes: Record<string, unknown>): void {
  auditTenant(kiosk.schema, { userId: null, action, entity, entityId: id, changes: { kioskId: kiosk.kioskId, ...changes }, ip: request.ip ?? null })
}

const presenceBody = z.object({
  code: z.string().min(1).max(40),
  scanId: z.string().regex(UUID_RE).optional(),
  photo: z.string().optional(),
}).strict()

/** Réglages de la borne transmis à l'écran (session et signal de vie). */
function kioskSettings(kiosk: ResolvedKiosk) {
  return {
    id: kiosk.kioskId, name: kiosk.name, modePhone: kiosk.modePhone, modeBadge: kiosk.modeBadge,
    presenceCheck: kiosk.presenceCheck, photoEnabled: kiosk.photoEnabled,
  }
}

interface PresenceEmployeeRow {
  first_name: string; last_name: string; is_active: boolean; deleted_at: string | null; legal_entity_id: string | null
}

interface BadgeRow {
  id: string; employee_id: string; revoked_at: string | null
  first_name: string; last_name: string; is_active: boolean; deleted_at: string | null
  legal_entity_id: string | null
}

export async function attendanceKioskRoutes(fastify: FastifyInstance) {
  // `kioskRateKey` lit un identifiant de borne non encore vérifié : en changer à
  // chaque appel ouvrirait un quota neuf. Ce plafond-ci ne dépend que de l'IP.
  if (fastify.hasDecorator('createRateLimit')) {
    const ipCeiling = fastify.createRateLimit({
      max: KIOSK_IP_MAX_PER_MINUTE, timeWindow: '1 minute', keyGenerator: (req) => `kiosk-all:${req.ip}`,
    })
    fastify.addHook('onRequest', async (request, reply) => {
      const limit = await ipCeiling(request)
      if (!limit.isAllowed && limit.isExceeded) {
        return reply.status(429).send({ error: 'Trop de requêtes. Veuillez patienter.' })
      }
    })
  }

  fastify.get('/session', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: kioskRateKey } },
    schema: { tags: ['attendance'], summary: 'Borne QR : vérifier l’appairage' },
    handler: async (request, reply) => {
      const kiosk = await authenticateKiosk(request, reply)
      if (!kiosk) return reply
      let brand: { primary_color: string | null; logo_url: string | null } | undefined
      try {
        const b = await pool.query<{ primary_color: string | null; logo_url: string | null }>(
          `SELECT primary_color, logo_url FROM platform.tenants WHERE id = $1 LIMIT 1`, [kiosk.tenantId],
        )
        brand = b.rows[0]
      } catch { /* habillage facultatif */ }
      return reply.header('Cache-Control', 'no-store').send({
        data: {
          kiosk: kioskSettings(kiosk),
          serverTime: new Date().toISOString(),
          tenant: { name: kiosk.tenantName, primaryColor: brand?.primary_color ?? null, logoUrl: brand?.logo_url ?? null },
        },
      })
    },
  })

  fastify.get('/qr', {
    config: { rateLimit: { max: 12, timeWindow: '1 minute', keyGenerator: kioskRateKey } },
    schema: { tags: ['attendance'], summary: 'Borne QR : QR tournant du mode A' },
    handler: async (request, reply) => {
      const kiosk = await authenticateKiosk(request, reply)
      if (!kiosk) return reply
      if (!kiosk.modePhone) {
        return reply.status(409).send({ error: 'Le mode « QR affiché » est désactivé pour cette borne.', code: 'mode_disabled' })
      }
      try {
        const { token, refreshInMs } = signRotatingToken(decrypt(kiosk.qrSecretEnc), kiosk.kioskId, Date.now())
        const url = `${config.appUrl.replace(/\/+$/, '')}/pointer?k=${kiosk.kioskId}&t=${encodeURIComponent(token)}`
        const svg = await qrSvg(url)
        // Jamais mis en cache : un QR servi depuis un cache serait déjà expiré.
        return reply.header('Cache-Control', 'no-store').send({ data: { svg, refreshInMs } })
      } catch {
        return reply.status(500).send({ error: 'Échec de génération du QR' })
      }
    },
  })

  fastify.post('/scan', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: kioskRateKey } },
    schema: { tags: ['attendance'], summary: 'Borne QR : lecture d’un badge personnel (mode B)' },
    handler: async (request, reply) => {
      const kiosk = await authenticateKiosk(request, reply)
      if (!kiosk) return reply
      if (!kiosk.modeBadge) {
        return reply.status(409).send({ error: 'Le mode « badge personnel » est désactivé pour cette borne.', code: 'mode_disabled' })
      }
      const lock = await getTenantBillingLock(pool, kiosk.schema)
      if (lock.locked) {
        return reply.status(402).send({ error: lock.message, statusCode: 402, billingLocked: true })
      }
      const startedAt = Date.now()
      const parsed = scanBody.safeParse(request.body)
      // Un texte qui n'est pas un code de badge est haché quand même : la
      // requête en base a lieu dans tous les cas, « malformé », « inconnu »,
      // « révoqué » et « badge d'un autre tenant » (absent de CE schéma) ont
      // le même coût, la même réponse et la même durée plancher.
      // Scan rejoué après coupure : accepté jusqu'à 24 h de retard, refusé au-delà.
      let punchAtMs = Date.now()
      let offline = false
      let outageId: string | null = null
      // Heure revendiquée hors de toute panne constatée : le pointage est pris
      // à l'heure du SERVEUR (jamais antidaté), marqué « heure non vérifiable ».
      let claimedAt: string | null = null
      // Refus d'un rejeu : 422 avec `dropFromQueue` — la borne retire le scan de
      // sa file et l'affiche « refusé, à saisir par la RH » (distinct d'une panne
      // réseau, qui le garde en file). On ne l'enregistre PAS à l'heure du
      // serveur : ce serait une heure fausse (et un sens faux) présentée comme
      // un vrai pointage.
      const refuse = (reason: string, error: string, employeeId?: string) => {
        auditKiosk(kiosk, request, 'attendance.kiosk.offline_refused', 'attendance_kiosk', kiosk.kioskId, {
          reason, scannedAt: parsed.success ? parsed.data.scannedAt ?? null : null,
          scanId: parsed.success ? parsed.data.scanId ?? null : null,
          ...(employeeId ? { employeeId } : {}),
        })
        return reply.status(422).send({ error, code: reason, dropFromQueue: true })
      }
      if (parsed.success && parsed.data.scannedAt) {
        const at = Date.parse(parsed.data.scannedAt)
        if (!parsed.data.scanId) {
          return refuse('offline_scan_id_required', 'Pointage hors ligne sans identifiant de scan : refusé.')
        }
        if (at > punchAtMs + OFFLINE_MAX_SKEW_MS) {
          return refuse('offline_in_future', 'Heure de lecture dans le futur : refusée.')
        }
        if (at < punchAtMs - OFFLINE_MAX_AGE_MS) {
          return refuse('offline_too_old', 'Pointage hors ligne trop ancien (plus de 24 h) : à saisir par la RH.')
        }
        // Antidatage impossible : l'heure de lecture n'est retenue que si elle
        // tombe dans une panne de CETTE borne constatée par le serveur (silence
        // de plus de 2 signaux de vie, du dernier signal au premier contact).
        outageId = await findKioskOutage(kiosk.schema, kiosk.kioskId, at)
        if (outageId) {
          punchAtMs = Math.min(at, punchAtMs)
          offline = true
        } else {
          // Antérieure au dernier contact qui a précédé la dernière panne : refusée.
          const lastStart = await latestOutageStart(kiosk.schema, kiosk.kioskId, punchAtMs - OFFLINE_MAX_AGE_MS)
          if (lastStart && at < lastStart.getTime() - OUTAGE_MARGIN_MS) {
            return refuse('offline_before_last_contact', 'Heure de lecture antérieure au dernier contact de la borne : à saisir par la RH.')
          }
          // Aucune panne constatée : heure du serveur, l'heure revendiquée est gardée pour la RH.
          claimedAt = new Date(at).toISOString()
          auditKiosk(kiosk, request, 'attendance.kiosk.offline_time_unverified', 'attendance_kiosk', kiosk.kioskId, {
            scannedAt: claimedAt, scanId: parsed.data.scanId,
          })
        }
      }
      const code = parsed.success ? normalizeBadgeCode(parsed.data.code) : null
      const probe = code ?? `invalid|${parsed.success ? parsed.data.code : ''}`
      const refused = { error: 'Badge inconnu ou révoqué.', code: 'badge_unknown' }
      try {
        const row = (await pool.query<BadgeRow>(
          `SELECT b.id, b.employee_id, b.revoked_at, e.first_name, e.last_name, e.is_active, e.deleted_at,
                  e.legal_entity_id
             FROM "${kiosk.schema}".attendance_badges b
             JOIN "${kiosk.schema}".employees e ON e.id = b.employee_id
            WHERE b.token_hash = $1 LIMIT 1`,
          [sha256Hex(probe)],
        )).rows[0]
        if (!code || !row || row.revoked_at || !row.is_active || row.deleted_at) {
          auditKiosk(kiosk, request, 'attendance.kiosk.scan_refused', 'attendance_kiosk', kiosk.kioskId, {
            reason: !code || !row ? 'badge_unknown' : row.revoked_at ? 'badge_revoked' : 'employee_inactive',
            ...(code && row ? { employeeId: row.employee_id } : {}),
          })
          await waitForFloor(startedAt)
          return reply.status(404).send(refused)
        }
        if (!kioskAcceptsEmployee(kiosk.legalEntityId, row.legal_entity_id)) {
          auditKiosk(kiosk, request, 'attendance.kiosk.scan_refused', 'attendance_kiosk', kiosk.kioskId, {
            reason: 'wrong_site', employeeId: row.employee_id,
          })
          await waitForFloor(startedAt)
          return reply.status(403).send({ error: 'Cette borne n’est pas celle de votre site.', code: 'wrong_site' })
        }
        const photo = photoPlan(kiosk, parsed.success ? parsed.data.photo : undefined)
        // Rejeu hors ligne : « déjà rejeté par la RH » (même borne, ± 10 min ou
        // même panne) et plafond de pointages en attente, contrôlés sur le
        // salarié résolu depuis le badge, sous son verrou (cf. recordAutoPunch).
        const result = await recordAutoPunch(kiosk.schema, row.employee_id, {
          ...(offline && outageId ? { offlineGuard: { outageId } } : {}),
          source: 'qr_badge', kioskId: kiosk.kioskId, nowMs: punchAtMs,
          context: {
            badgeId: row.id,
            // Hors ligne = « à valider » par la RH (compté dans la journée, mais
            // sans retenue de paie tant qu'il n'est pas validé).
            ...(offline ? { offline: true, review: 'pending', outageId, receivedAt: new Date().toISOString() } : {}),
            ...(claimedAt ? { timeUnverified: true, claimedAt } : {}),
            ...(photo.status ? { photo: photo.status } : {}),
          },
          ...(parsed.success && parsed.data.scanId ? { dedupKey: `scan|${parsed.data.scanId.toLowerCase()}` } : {}),
        })
        if (result.status === 'offline_rejected') {
          return refuse(result.status, 'Pointage hors ligne déjà rejeté par la RH pour cette coupure.', row.employee_id)
        }
        if (result.status === 'offline_cap') {
          return refuse(result.status, 'Trop de pointages hors ligne en attente de validation pour cette journée : à saisir par la RH.', row.employee_id)
        }
        if (result.status === 'punched' && photo.jpeg) {
          await storePunchPhoto(kiosk.schema, { punchId: result.punchId, employeeId: row.employee_id, kioskId: kiosk.kioskId, photo: photo.jpeg })
        }
        pool.query(`UPDATE "${kiosk.schema}".attendance_badges SET last_used_at = now() WHERE id = $1`, [row.id])
          .catch(() => undefined)
        if (result.status === 'punched') {
          auditKiosk(kiosk, request, 'attendance.kiosk.punched', 'attendance_punch', result.punchId, {
            employeeId: row.employee_id, direction: result.direction, source: 'qr_badge', offline,
          })
          if (result.directionsFixed > 0) {
            // Recalcul du sens des pointages QR postérieurs : un compte, aucune donnée personnelle.
            auditKiosk(kiosk, request, 'attendance.qr.directions_fixed', 'attendance_punch', result.punchId, { count: result.directionsFixed })
          }
        }
        return reply.send({
          data: {
            status: result.status,
            direction: result.direction,
            at: result.at.toISOString(),
            displayName: displayName(row.first_name, row.last_name),
          },
        })
      } catch {
        return reply.status(500).send({ error: 'Échec du pointage' })
      }
    },
  })

  // Signal de vie : `resolveKiosk` met à jour `last_seen_at`. Sert aussi de
  // sonde de reprise après coupure et de source d'heure pour la tablette.
  fastify.post('/heartbeat', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: kioskRateKey } },
    schema: { tags: ['attendance'], summary: 'Borne QR : signal de vie et heure du serveur' },
    handler: async (request, reply) => {
      const kiosk = await authenticateKiosk(request, reply)
      if (!kiosk) return reply
      return reply.header('Cache-Control', 'no-store').send({
        data: { serverTime: new Date().toISOString(), kiosk: kioskSettings(kiosk) },
      })
    },
  })

  fastify.post('/presence', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: kioskRateKey } },
    schema: { tags: ['attendance'], summary: 'Borne QR : valider le code de présence d’un téléphone (mode A)' },
    handler: async (request, reply) => {
      const kiosk = await authenticateKiosk(request, reply)
      if (!kiosk) return reply
      if (!kiosk.modePhone || !kiosk.presenceCheck) {
        return reply.status(409).send({ error: 'La validation sur la borne est désactivée pour cette borne.', code: 'mode_disabled' })
      }
      const lock = await getTenantBillingLock(pool, kiosk.schema)
      if (lock.locked) {
        return reply.status(402).send({ error: lock.message, statusCode: 402, billingLocked: true })
      }
      const startedAt = Date.now()
      const invalid = { error: 'Code invalide ou expiré. Rescannez le QR de la borne.', code: 'presence_code_invalid' }
      try {
        const nowMs = Date.now()
        const pause = await presenceLockRemainingMs(kiosk.schema, kiosk.kioskId, nowMs)
        if (pause > 0) {
          return reply.status(429).send({ error: 'Trop de codes faux : patientez quelques secondes.', code: 'too_many_attempts', retryInMs: pause })
        }
        const parsed = presenceBody.safeParse(request.body)
        const code = parsed.success ? normalizePresenceCode(parsed.data.code) : null
        // Code malformé, inconnu, expiré, déjà utilisé, d'une autre borne : même
        // réponse, même durée plancher, et chacun compte comme une tentative.
        const consumed = code
          ? await consumePresenceCode(kiosk.schema, kiosk.kioskId, presenceCodeHash(kiosk.qrSecretEnc, kiosk.kioskId, code), nowMs)
          : null
        if (!consumed) {
          const locked = await registerPresenceFailure(kiosk.schema, kiosk.kioskId, nowMs)
          auditKiosk(kiosk, request, 'attendance.kiosk.presence_refused', 'attendance_kiosk', kiosk.kioskId, {
            reason: 'code_invalid', locked: locked > 0,
          })
          await waitForFloor(startedAt)
          if (locked > 0) {
            return reply.status(429).send({ error: 'Trop de codes faux : patientez quelques secondes.', code: 'too_many_attempts', retryInMs: locked })
          }
          return reply.status(404).send(invalid)
        }
        await resetPresenceFailures(kiosk.schema, kiosk.kioskId)

        // Le salarié peut avoir été désactivé ou changé de site depuis l'émission.
        const emp = (await pool.query<PresenceEmployeeRow>(
          `SELECT first_name, last_name, is_active, deleted_at, legal_entity_id
             FROM "${kiosk.schema}".employees WHERE id = $1 LIMIT 1`,
          [consumed.employeeId],
        )).rows[0]
        if (!emp || !emp.is_active || emp.deleted_at) {
          await recordPresenceOutcome(kiosk.schema, consumed.id, { status: 'refused', direction: consumed.direction, at: new Date(nowMs), punchId: null })
          auditKiosk(kiosk, request, 'attendance.kiosk.presence_refused', 'attendance_kiosk', kiosk.kioskId, {
            reason: 'employee_inactive', employeeId: consumed.employeeId,
          })
          await waitForFloor(startedAt)
          return reply.status(404).send(invalid)
        }
        if (!kioskAcceptsEmployee(kiosk.legalEntityId, emp.legal_entity_id)) {
          await recordPresenceOutcome(kiosk.schema, consumed.id, { status: 'refused', direction: consumed.direction, at: new Date(nowMs), punchId: null })
          auditKiosk(kiosk, request, 'attendance.kiosk.presence_refused', 'attendance_kiosk', kiosk.kioskId, {
            reason: 'wrong_site', employeeId: consumed.employeeId,
          })
          return reply.status(403).send({ error: 'Cette borne n’est pas celle de votre site.', code: 'wrong_site' })
        }

        const photo = photoPlan(kiosk, parsed.success ? parsed.data.photo : undefined)
        const result = await recordLivePunch(kiosk.schema, consumed.employeeId, {
          source: 'qr_phone', kioskId: kiosk.kioskId, nowMs,
          dedupKey: `presence|${consumed.id}`, expectedDirection: consumed.direction,
          context: {
            ...consumed.context, presence: 'kiosk', challengeId: consumed.id,
            ...(photo.status ? { photo: photo.status } : {}),
          },
          deviceHash: consumed.deviceHash,
        })
        if (result.status === 'punched' && photo.jpeg) {
          await storePunchPhoto(kiosk.schema, { punchId: result.punchId, employeeId: consumed.employeeId, kioskId: kiosk.kioskId, photo: photo.jpeg })
        }
        await recordPresenceOutcome(kiosk.schema, consumed.id, {
          status: result.status, direction: result.direction, at: result.at,
          punchId: result.status === 'punched' ? result.punchId : null,
        })
        if (result.status === 'stale') {
          // Il a pointé ailleurs entre-temps : le sens annoncé n'est plus le bon.
          return reply.status(409).send({ error: 'Code périmé : rescannez le QR de la borne.', code: 'presence_stale' })
        }
        if (result.status === 'punched') {
          auditKiosk(kiosk, request, 'attendance.kiosk.punched', 'attendance_punch', result.punchId, {
            employeeId: consumed.employeeId, direction: result.direction, source: 'qr_phone', presence: 'kiosk',
          })
          if (result.directionsFixed > 0) {
            auditKiosk(kiosk, request, 'attendance.qr.directions_fixed', 'attendance_punch', result.punchId, { count: result.directionsFixed })
          }
        }
        return reply.send({
          data: {
            status: result.status, direction: result.direction, at: result.at.toISOString(),
            displayName: displayName(emp.first_name, emp.last_name),
          },
        })
      } catch {
        return reply.status(500).send({ error: 'Échec de la validation' })
      }
    },
  })
}
