/**
 * Codes partenaires (`platform.partner_codes`) — attribution commerciale d'un
 * tenant à un cabinet ou à un apporteur. Un code ne donne AUCUN accès au
 * tenant : il n'écrit jamais dans `platform.agency_tenants`.
 *
 * Il n'y a pas d'inscription publique : seul le super_admin crée les tenants
 * et leur rattache un code (création ou fiche tenant).
 */

/** Code partenaire saisi → forme canonique (MAJUSCULES, A-Z 0-9 -), ou null si invalide/vide. */
export function normalizePartnerCode(raw: string | null | undefined): string | null {
  if (!raw) return null
  const code = raw.trim().toUpperCase()
  return /^[A-Z0-9-]{3,32}$/.test(code) ? code : null
}
