/**
 * GET /public/plans — offres affichées sur la page d'accueil.
 * Sans authentification (limiteur de débit du préfixe /public/ appliqué).
 * Aucun détail d'erreur n'est renvoyé au visiteur (OWASP A10).
 */
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { PLAN_OFFER_TYPES } from '@nexusrhci/shared/plan-offers'
import { auditPlatform } from '../../utils/audit-log.js'
import { listPlanOffers, listPublicPlans, updatePlanOffers } from './plan-offers.service.js'

export const publicPlansRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/', async (request, reply) => {
    try {
      const plans = await listPublicPlans()
      reply.header('Cache-Control', 'public, max-age=300')
      return reply.send(plans)
    } catch (err) {
      request.log.error({ err }, 'public plans: lecture impossible')
      return reply.status(503).send({ error: 'Offres momentanément indisponibles.' })
    }
  })
}

const offerSchema = z.object({
  planType: z.enum(PLAN_OFFER_TYPES),
  // Plafond = borne de la colonne integer de PostgreSQL : au-delà, l'UPDATE lèverait une 500.
  priceFcfa: z.number().int().nonnegative().max(2_147_483_647).nullable(),
  priceUnit: z.enum(['per_month', 'per_employee_month']),
  isPublished: z.boolean(),
  isFeatured: z.boolean(),
}).strict()

const updateSchema = z.object({
  offers: z.array(offerSchema).length(PLAN_OFFER_TYPES.length),
}).strict().refine(
  b => PLAN_OFFER_TYPES.every(t => b.offers.filter(o => o.planType === t).length === 1),
  { message: 'Chaque offre doit figurer exactement une fois.' },
).refine(
  b => b.offers.filter(o => o.isFeatured).length <= 1,
  { message: 'Une seule offre peut être mise en avant.' },
)

/** Administration des offres — super_admin uniquement (préfixe /platform/plan-offers). */
export const planOffersAdminRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Offres commerciales' },
    handler: async (request, reply) => {
      try {
        return reply.send({ data: await listPlanOffers() })
      } catch (err) {
        request.log.error({ err }, 'plan offers: lecture impossible')
        return reply.status(500).send({ error: 'Lecture des offres impossible.' })
      }
    },
  })

  fastify.put('/', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Met à jour les offres commerciales' },
    handler: async (request, reply) => {
      const parsed = updateSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Données invalides.' })
      }
      try {
        const data = await updatePlanOffers(parsed.data.offers, request.user.sub)
        auditPlatform({
          userId: request.user.sub,
          action: 'plan_offers.update',
          entity: 'plan_offers',
          changes: { offers: parsed.data.offers },
          ip: request.ip,
        })
        return reply.send({ data })
      } catch (err) {
        request.log.error({ err }, 'plan offers: mise à jour impossible')
        return reply.status(500).send({ error: 'Mise à jour des offres impossible.' })
      }
    },
  })
}
