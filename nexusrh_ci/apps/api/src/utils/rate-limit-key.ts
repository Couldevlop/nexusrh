/**
 * Clé du limiteur de débit. Tout le personnel d'une entreprise sort par la même
 * adresse : compter par adresse bloque les collègues entre eux. Après connexion,
 * le compteur suit donc le compte.
 *
 * La signature du jeton est VÉRIFIÉE : un jeton forgé retombe sur l'adresse,
 * sans quoi un `sub` inventé contournerait la limite ou épuiserait celle d'un
 * collègue. `authenticate` reste seul juge de l'accès.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { AUTH_COOKIE_NAME } from '../plugins/auth.js'

/** Seules routes `/auth` appelées à chaque écran par un utilisateur connecté. */
const AUTH_SESSION_ROUTES = /^\/auth\/(me|csrf-token)(\?|$)/

/** Connexion, mot de passe, pages publiques : toujours comptées par adresse. */
const ANONYMOUS_ROUTES = /^\/(auth|public)(\/|$)/

export function verifiedSubject(fastify: FastifyInstance, req: FastifyRequest): string | null {
  const header = String(req.headers.authorization ?? '')
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7) : (req.cookies?.[AUTH_COOKIE_NAME] ?? '')
  if (!token) return null
  try {
    return fastify.jwt.verify<{ sub?: string }>(token).sub ?? null
  } catch {
    return null
  }
}

export function rateLimitKey(fastify: FastifyInstance, req: FastifyRequest): string {
  if (ANONYMOUS_ROUTES.test(req.url) && !AUTH_SESSION_ROUTES.test(req.url)) return req.ip
  const sub = verifiedSubject(fastify, req)
  return sub ? `sub:${sub}` : req.ip
}
