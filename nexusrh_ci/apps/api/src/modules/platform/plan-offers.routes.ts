/**
 * GET /public/plans — offres affichées sur la page d'accueil.
 * Sans authentification (limiteur de débit du préfixe /public/ appliqué).
 * Aucun détail d'erreur n'est renvoyé au visiteur (OWASP A10).
 */
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { PLAN_OFFER_TYPES } from '@nexusrhci/shared/plan-offers'
import { auditPlatform } from '../../utils/audit-log.js'
import { EnterpriseTiersInUseError, listEnterpriseTiers, listPlanOffers, listPublicPlans, updatePlanOffers } from './plan-offers.service.js'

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
  priceUnit: z.enum(['per_year']),
  isPublished: z.boolean(),
  isFeatured: z.boolean(),
}).strict()

const tierSchema = z.object({
  minEmployees: z.number().int().min(1).max(2_147_483_647),
  maxEmployees: z.number().int().min(1).max(2_147_483_647).nullable(),
  priceFcfa: z.number().int().nonnegative().max(2_147_483_647).nullable(),
}).strict()

/** Premier palier à 151 (au-dessus de Business), contigus, seul le dernier est ouvert. */
function tiersAreValid(tiers: { minEmployees: number; maxEmployees: number | null }[]): boolean {
  const first = tiers[0]
  if (!first || first.minEmployees !== 151) return false
  return tiers.every((t, i) => {
    const isLast = i === tiers.length - 1
    if (isLast) return t.maxEmployees === null
    const next = tiers[i + 1]
    return t.maxEmployees !== null && t.maxEmployees >= t.minEmployees && next !== undefined && next.minEmployees === t.maxEmployees + 1
  })
}

const updateSchema = z.object({
  offers: z.array(offerSchema).length(PLAN_OFFER_TYPES.length),
  enterpriseTiers: z.array(tierSchema).min(1).max(10),
}).strict().refine(
  b => tiersAreValid(b.enterpriseTiers),
  { message: 'Les paliers doivent être contigus, le premier commence à 151 et seul le dernier est ouvert.' },
).refine(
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
        const [offers, enterpriseTiers] = await Promise.all([listPlanOffers(), listEnterpriseTiers()])
        return reply.send({ offers, enterpriseTiers })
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
        const data = await updatePlanOffers(parsed.data.offers, parsed.data.enterpriseTiers, request.user.sub)
        auditPlatform({
          userId: request.user.sub,
          action: 'plan_offers.update',
          entity: 'plan_offers',
          changes: { offers: parsed.data.offers, enterpriseTiers: parsed.data.enterpriseTiers },
          ip: request.ip,
        })
        return reply.send(data)
      } catch (err) {
        if (err instanceof EnterpriseTiersInUseError) {
          return reply.status(409).send({
            error: 'Un abonnement Entreprise est en cours : le nombre et les bornes des paliers ne peuvent pas changer (les prix, si).',
            reason: 'enterprise_tiers_in_use',
          })
        }
        request.log.error({ err }, 'plan offers: mise à jour impossible')
        return reply.status(500).send({ error: 'Mise à jour des offres impossible.' })
      }
    },
  })
}
