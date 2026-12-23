/**
 * Routes appelables par un visiteur ANONYME (aucune session requise).
 *
 * Les hooks globaux de `app.ts` (cloisonnement du contexte plateforme, modules
 * désactivés, tenant hors ligne) vérifient le jeton s'il est présent. Sur ces
 * routes, la présence fortuite d'une session dans le navigateur (super_admin,
 * salarié d'un autre tenant) ne doit jamais changer la réponse : la page
 * carrières d'un tenant doit s'afficher à l'identique pour tout le monde.
 * Ce n'est PAS une exemption d'authentification : ces routes ne lisent aucun
 * jeton et ne servent que des données publiées.
 */
const ANONYMOUS_PUBLIC_PREFIXES = ['/public/', '/recruitment/public/'] as const

export function isAnonymousPublicUrl(rawUrl: string): boolean {
  const path = rawUrl.split('?')[0] ?? ''
  return ANONYMOUS_PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix))
}

/**
 * Routes POST exemptées du contrôle CSRF (double soumission) de `app.ts`.
 *
 * La borne de pointage s'authentifie par l'en-tête `X-Kiosk-Token`, que le
 * navigateur n'ajoute jamais de lui-même à une requête intersite : la
 * falsification de requête est impossible par construction, et ces routes
 * n'utilisent pas le cookie de session. Sans cette exemption, une session RH
 * restée ouverte sur la tablette (cookie présent, aucun Bearer) ferait
 * refuser chaque badge en 403.
 */
const CSRF_EXEMPT_PREFIXES = ['/auth/', '/mobile-money/webhooks/', '/public/attendance-kiosk/'] as const

export function isCsrfExemptUrl(rawUrl: string): boolean {
  const path = rawUrl.split('?')[0] ?? ''
  return CSRF_EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix))
}
