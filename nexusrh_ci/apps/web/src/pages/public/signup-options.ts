/**
 * Listes fermées du formulaire d'inscription. Doivent rester égales à celles de
 * l'API : pays = clés de COUNTRY_LABELS (packs législatifs), effectifs =
 * SIGNUP_HEADCOUNTS (`apps/api/src/services/signup.service.ts`).
 */
export const SIGNUP_COUNTRIES = [
  'CIV', 'BEN', 'TGO', 'BFA', 'SEN', 'MLI', 'NER', 'TCD',
  'NGA', 'CMR', 'GAB', 'COG', 'CAF', 'GNQ', 'GNB', 'GHA',
] as const

export const SIGNUP_HEADCOUNTS = ['1-20', '21-50', '51-150', '151-500', '500+'] as const

/** Même règle que l'API (`checkSignupPassword`) : 12 caractères et trois familles sur quatre. */
export function passwordAcceptable(pw: string): boolean {
  if (pw.length < 12 || pw.length > 128) return false
  return [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(pw)).length >= 3
}
