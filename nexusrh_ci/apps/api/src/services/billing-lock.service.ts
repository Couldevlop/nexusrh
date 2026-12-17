/**
 * Lecture seule pour impayé — cache du statut de verrouillage par tenant.
 *
 * Le cache (≤ 30 s par schéma) et `getTenantBillingLock` sont livrés avec le
 * hook de lecture seule (étape « côté client », tâche 5). Le pointage d'un
 * paiement appelle déjà `invalidateBillingLockCache()` : le jour où le cache
 * existe, l'instance qui reçoit le paiement lève le verrou immédiatement.
 */
const lockCache = new Map<string, unknown>()

/** Vide le cache du statut de verrouillage (après pointage ou déverrouillage). */
export function invalidateBillingLockCache(): void {
  lockCache.clear()
}
