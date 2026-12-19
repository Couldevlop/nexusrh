/**
 * Fraîcheur de l'organigramme.
 *
 * L'API reconstruit l'organigramme à chaque appel (aucun cache serveur) ; la
 * seule source de retard était le cache React Query côté navigateur
 * (`staleTime` global de 30 s, aucune invalidation de `['org-chart']`).
 *
 * Plutôt que d'ajouter un `invalidateQueries` dans chacun des écrans qui
 * déplacent un salarié (fiche, liste, import, embauche, services, comptes,
 * mobilité, sortie…), l'intercepteur axios signale toute ÉCRITURE réussie
 * sur une ressource qui façonne l'organigramme ; `main.tsx` invalide alors
 * la clé `['org-chart']`. Un nouvel écran qui écrit sur ces ressources est
 * couvert sans y penser.
 */
import type { QueryClient } from '@tanstack/react-query'

export const ORG_CHART_QUERY_KEY = ['org-chart'] as const
export const ORG_CHART_CHANGED_EVENT = 'nexusrh:org-chart-changed'

const WRITE_METHODS = new Set(['post', 'put', 'patch', 'delete'])

/**
 * Préfixes d'URL (relatifs à l'API) dont une écriture peut changer
 * l'organigramme : salarié (création, poste, service, responsable,
 * désactivation, suppression), services, comptes (fiche squelette), imports,
 * embauche (candidature → embauché), mobilité, sortie.
 */
const ORG_CHART_WRITE_PREFIXES = [
  '/employees',
  '/departments',
  '/settings/departments',
  '/settings/users',
  '/settings/import',
  '/recruitment/applications',
  '/mobility/requests',
  '/offboarding',
]

function pathOf(url: string): string {
  const noOrigin = url.replace(/^https?:\/\/[^/]+/i, '')
  const noApi = noOrigin.replace(/^\/api(?=\/)/, '')
  const path = noApi.split(/[?#]/)[0] ?? ''
  return path.startsWith('/') ? path : `/${path}`
}

/** Vrai si une écriture `method url` peut modifier l'organigramme. */
export function affectsOrgChart(method: string | undefined, url: string | undefined): boolean {
  if (!method || !url || !WRITE_METHODS.has(method.toLowerCase())) return false
  const path = pathOf(url)
  return ORG_CHART_WRITE_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))
}

/** Signale un changement (appelé par l'intercepteur de réponse axios). */
export function notifyOrgChartChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(ORG_CHART_CHANGED_EVENT))
}

/** Marque l'organigramme périmé et recharge les vues ouvertes. */
export function invalidateOrgChart(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({ queryKey: ORG_CHART_QUERY_KEY })
}

/** Branche l'écoute de l'événement sur un QueryClient. Renvoie le désabonnement. */
export function listenOrgChartChanges(qc: QueryClient): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handler = () => { void invalidateOrgChart(qc) }
  window.addEventListener(ORG_CHART_CHANGED_EVENT, handler)
  return () => window.removeEventListener(ORG_CHART_CHANGED_EVENT, handler)
}
