/**
 * « Demandes et partenaires » — écran super_admin (préfixe /platform/leads).
 *
 * Demandes de démonstration (déjà conservées dans `platform.demo_requests`) et
 * codes partenaires (`platform.partner_codes`). Il n'y a pas d'inscription
 * publique : le super_admin crée lui-même les tenants et leur rattache un code.
 * Tout est réservé au super_admin (A01) ; chaque écriture est tracée (A09).
 * Aucune commission n'est calculée ici : le code n'est qu'une attribution.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { auditPlatform } from '../../utils/audit-log.js'
import { ensurePlatformSchema } from '../../utils/schema-migrations.js'
import { normalizePartnerCode } from '../../services/partner-codes.service.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const idParams = z.object({ id: z.string().regex(UUID_RE) }).strict()
const contactedBody = z.object({ contacted: z.boolean() }).strict()
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }).strip()

const optionalText = (max: number) => z.string().trim().max(max).optional().or(z.literal('')).or(z.null())

const createCodeBody = z.object({
  code:          z.string().trim().min(3).max(32),
  label:         z.string().trim().min(2).max(160),
  agencyId:      z.string().regex(UUID_RE).optional().or(z.null()),
  referrerName:  optionalText(160),
  referrerEmail: z.string().trim().toLowerCase().pipe(z.email().max(254)).optional().or(z.literal('')).or(z.null()),
}).strict()

const patchCodeBody = z.object({
  label:         z.string().trim().min(2).max(160),
  isActive:      z.boolean(),
  referrerName:  optionalText(160),
  referrerEmail: z.string().trim().toLowerCase().pipe(z.email().max(254)).or(z.literal('')).or(z.null()),
}).strict().partial()

const FAILED = { error: 'Opération impossible pour le moment.' }

export const leadsRoutes: FastifyPluginAsync = async (fastify) => {
  const superAdmin = { preHandler: [fastify.authorize('super_admin')] }

  fastify.get('/demos', {
    ...superAdmin,
    schema: { tags: ['platform'], summary: 'Demandes de démonstration' },
    handler: async (request, reply) => {
      const q = listQuery.safeParse(request.query ?? {})
      if (!q.success) return reply.status(400).send({ error: 'Paramètres invalides' })
      try {
        await ensurePlatformSchema()
        const res = await pool.query<{
          id: string; full_name: string; company: string; email: string; phone: string | null
          headcount: string | null; message: string | null; plan: string | null
          created_at: string; contacted_at: string | null
        }>(
          `SELECT id, full_name, company, email, phone, headcount, message, plan, created_at, contacted_at
             FROM platform.demo_requests ORDER BY created_at DESC LIMIT $1`,
          [q.data.limit ?? 200],
        )
        return reply.send({
          data: res.rows.map(r => ({
            id: r.id, fullName: r.full_name, company: r.company, email: r.email, phone: r.phone,
            headcount: r.headcount, message: r.message, plan: r.plan,
            createdAt: r.created_at, contactedAt: r.contacted_at,
          })),
        })
      } catch (err) {
        request.log.error({ err }, 'leads: lecture des démos impossible')
        return reply.status(500).send(FAILED)
      }
    },
  })

  /** Marque (ou démarque) une demande de démo comme « contactée ». */
  const contactedHandler = (table: 'demo_requests', entity: string) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const p = idParams.safeParse(request.params)
      const b = contactedBody.safeParse(request.body)
      if (!p.success || !b.success) return reply.status(400).send({ error: 'Requête invalide' })
      try {
        await ensurePlatformSchema()
        const res = await pool.query<{ id: string; contacted_at: string | null }>(
          `UPDATE platform.${table}
              SET contacted_at = CASE WHEN $2::boolean THEN now() ELSE NULL END,
                  contacted_by = CASE WHEN $2::boolean THEN $3::uuid ELSE NULL END
            WHERE id = $1 RETURNING id, contacted_at`,
          [p.data.id, b.data.contacted, request.user.sub],
        )
        const row = res.rows[0]
        if (!row) return reply.status(404).send({ error: 'Demande introuvable' })
        auditPlatform({
          userId: request.user.sub, action: `${entity}.contacted`, entity, entityId: row.id,
          changes: { contacted: b.data.contacted }, ip: request.ip ?? null,
        })
        return reply.send({ data: { id: row.id, contactedAt: row.contacted_at } })
      } catch (err) {
        request.log.error({ err }, 'leads: mise à jour impossible')
        return reply.status(500).send(FAILED)
      }
    }

  fastify.patch('/demos/:id', {
    ...superAdmin,
    schema: { tags: ['platform'], summary: 'Marquer une demande de démo contactée' },
    handler: contactedHandler('demo_requests', 'demo_request'),
  })

  fastify.get('/partner-codes', {
    ...superAdmin,
    schema: { tags: ['platform'], summary: 'Codes partenaires' },
    handler: async (request, reply) => {
      try {
        await ensurePlatformSchema()
        const res = await pool.query<{
          id: string; code: string; label: string; agency_id: string | null; agency_name: string | null
          referrer_name: string | null; referrer_email: string | null; is_active: boolean
          created_at: string; tenants_count: string
        }>(
          `SELECT pc.id, pc.code, pc.label, pc.agency_id, a.name AS agency_name,
                  pc.referrer_name, pc.referrer_email, pc.is_active, pc.created_at,
                  (SELECT count(*) FROM platform.tenants t WHERE t.partner_code_id = pc.id) AS tenants_count
             FROM platform.partner_codes pc
             LEFT JOIN platform.agencies a ON a.id = pc.agency_id
            ORDER BY pc.created_at DESC`,
        )
        return reply.send({
          data: res.rows.map(r => ({
            id: r.id, code: r.code, label: r.label, agencyId: r.agency_id, agencyName: r.agency_name,
            referrerName: r.referrer_name, referrerEmail: r.referrer_email, isActive: r.is_active,
            createdAt: r.created_at, tenantsCount: Number(r.tenants_count),
          })),
        })
      } catch (err) {
        request.log.error({ err }, 'leads: lecture des codes partenaires impossible')
        return reply.status(500).send(FAILED)
      }
    },
  })

  fastify.post('/partner-codes', {
    ...superAdmin,
    config: { rateLimit: { max: 60, timeWindow: '1 hour' } },
    schema: { tags: ['platform'], summary: 'Créer un code partenaire' },
    handler: async (request, reply) => {
      const b = createCodeBody.safeParse(request.body)
      if (!b.success) return reply.status(400).send({ error: 'Formulaire invalide' })
      const code = normalizePartnerCode(b.data.code)
      if (!code) return reply.status(400).send({ error: 'Code : 3 à 32 caractères, lettres, chiffres et tirets.' })
      try {
        await ensurePlatformSchema()
        if (b.data.agencyId) {
          const a = await pool.query(`SELECT 1 FROM platform.agencies WHERE id = $1`, [b.data.agencyId])
          if (a.rows.length === 0) return reply.status(400).send({ error: 'Cabinet introuvable' })
        }
        const dup = await pool.query(`SELECT 1 FROM platform.partner_codes WHERE code = $1`, [code])
        if (dup.rows.length > 0) return reply.status(409).send({ error: 'Ce code existe déjà' })
        const res = await pool.query<{ id: string }>(
          `INSERT INTO platform.partner_codes (code, label, agency_id, referrer_name, referrer_email, created_by)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [code, b.data.label, b.data.agencyId ?? null, b.data.referrerName || null, b.data.referrerEmail || null, request.user.sub],
        )
        const id = res.rows[0]?.id ?? null
        auditPlatform({
          userId: request.user.sub, action: 'partner_code.created', entity: 'partner_code', entityId: id,
          changes: { code, agencyId: b.data.agencyId ?? null }, ip: request.ip ?? null,
        })
        return reply.status(201).send({ data: { id, code } })
      } catch (err) {
        request.log.error({ err }, 'leads: création du code partenaire impossible')
        return reply.status(500).send(FAILED)
      }
    },
  })

  fastify.patch('/partner-codes/:id', {
    ...superAdmin,
    schema: { tags: ['platform'], summary: 'Modifier un code partenaire (libellé, activation, apporteur)' },
    handler: async (request, reply) => {
      const p = idParams.safeParse(request.params)
      const b = patchCodeBody.safeParse(request.body)
      if (!p.success || !b.success) return reply.status(400).send({ error: 'Requête invalide' })
      const sets: string[] = []
      const vals: unknown[] = [p.data.id]
      const push = (col: string, v: unknown): void => { vals.push(v); sets.push(`${col} = $${vals.length}`) }
      if (b.data.label !== undefined) push('label', b.data.label)
      if (b.data.isActive !== undefined) push('is_active', b.data.isActive)
      if (b.data.referrerName !== undefined) push('referrer_name', b.data.referrerName || null)
      if (b.data.referrerEmail !== undefined) push('referrer_email', b.data.referrerEmail || null)
      if (sets.length === 0) return reply.status(400).send({ error: 'Rien à modifier' })
      try {
        await ensurePlatformSchema()
        const res = await pool.query<{ id: string }>(
          `UPDATE platform.partner_codes SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING id`,
          vals,
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Code introuvable' })
        auditPlatform({
          userId: request.user.sub, action: 'partner_code.updated', entity: 'partner_code', entityId: p.data.id,
          changes: b.data, ip: request.ip ?? null,
        })
        return reply.send({ data: { id: p.data.id } })
      } catch (err) {
        request.log.error({ err }, 'leads: modification du code partenaire impossible')
        return reply.status(500).send(FAILED)
      }
    },
  })
}
