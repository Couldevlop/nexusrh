/**
 * GET /public/plans — offres affichées sur la page d'accueil.
 * Sans authentification (limiteur de débit du préfixe /public/ appliqué).
 * Aucun détail d'erreur n'est renvoyé au visiteur (OWASP A10).
 */
import type { FastifyPluginAsync } from 'fastify'
import { listPublicPlans } from './plan-offers.service.js'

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
