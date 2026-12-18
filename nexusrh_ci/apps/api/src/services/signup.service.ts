/**
 * Inscription en ligne (essai de 30 jours) — fonctions pures et lectures
 * plateforme partagées par les routes publiques et l'écran super_admin.
 *
 * Aucune de ces fonctions n'envoie de courriel ni ne crée de tenant : elles
 * décident (slug, politique de mot de passe, statut affiché) ou constatent
 * (inscriptions ouvertes ? adresse déjà connue ?).
 */
import { createHash, randomBytes } from 'crypto'
import type { Pool } from 'pg'

/** Durée de validité du lien de vérification. */
export const SIGNUP_TOKEN_TTL_HOURS = 24

/** Délai minimal entre deux courriels de vérification vers une même adresse. */
export const SIGNUP_RESEND_COOLDOWN_MINUTES = 10

/** Tranches d'effectif proposées (alignées sur les plafonds des offres). */
export const SIGNUP_HEADCOUNTS = ['1-20', '21-50', '51-150', '151-500', '500+'] as const

/** Statut montré au super_admin (« abandonnée » est calculé, sans tâche planifiée). */
export type SignupDisplayStatus = 'email_pending' | 'provisioning' | 'created' | 'rejected' | 'abandoned'

const SCHEMA_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/

/** Jeton de vérification : 32 octets aléatoires ; seule l'empreinte est stockée. */
export function newSignupToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString('base64url')
  return { raw, hash: hashSignupToken(raw) }
}

export function hashSignupToken(raw: string): string {
  return createHash('sha256').update(`signup|${raw}`).digest('hex')
}

/**
 * Slug dérivé de la raison sociale : sans accents, minuscules, chiffres et
 * tirets, 30 caractères au plus (schéma `tenant_<slug>` bien sous 63). Un
 * suffixe aléatoire est ajouté par l'appelant en cas de collision.
 */
export function slugFromCompany(company: string): string {
  const base = company
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/g, '')
  return base.length >= 2 ? base : 'entreprise'
}

/** Variante avec suffixe aléatoire (4 caractères) pour lever une collision de slug. */
export function slugWithSuffix(slug: string): string {
  const suffix = randomBytes(3).toString('hex').slice(0, 4)
  return `${slug.slice(0, 30)}-${suffix}`
}

/**
 * Politique du mot de passe choisi à l'inscription : 12 à 128 caractères et au
 * moins trois familles (minuscules, majuscules, chiffres, autres). Renvoie le
 * code d'erreur, ou null si le mot de passe convient.
 */
export function checkSignupPassword(password: string): 'too_short' | 'too_long' | 'too_simple' | null {
  if (password.length < 12) return 'too_short'
  if (password.length > 128) return 'too_long'
  const families = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(password)).length
  return families >= 3 ? null : 'too_simple'
}

/** Code partenaire saisi → forme canonique (MAJUSCULES, A-Z 0-9 -), ou null si invalide/vide. */
export function normalizePartnerCode(raw: string | null | undefined): string | null {
  if (!raw) return null
  const code = raw.trim().toUpperCase()
  return /^[A-Z0-9-]{3,32}$/.test(code) ? code : null
}

export function signupDisplayStatus(status: string, expiresAt: Date | string, now: Date = new Date()): SignupDisplayStatus {
  if (status === 'created') return 'created'
  if (status === 'rejected') return 'rejected'
  if (status === 'provisioning') return 'provisioning'
  return new Date(expiresAt).getTime() <= now.getTime() ? 'abandoned' : 'email_pending'
}

type Queryable = Pick<Pool, 'query'>

/**
 * Le schéma qu'un slug produirait (`tenant_<slug>`, tirets en soulignés)
 * est-il déjà pris — par un tenant inscrit OU par un schéma existant ?
 * `createTenantWithSchema` ne vérifie que le slug ; sur la route publique,
 * un schéma préexistant ne doit jamais être réutilisé.
 */
export async function schemaTakenForSlug(pool: Queryable, slug: string): Promise<boolean> {
  const schemaName = `tenant_${slug.replace(/-/g, '_')}`
  const res = await pool.query(
    `SELECT 1 FROM platform.tenants WHERE schema_name = $1 OR slug = $2
     UNION ALL SELECT 1 FROM information_schema.schemata WHERE schema_name = $1
     LIMIT 1`,
    [schemaName, slug],
  )
  return res.rows.length > 0
}

/**
 * « Inscriptions ouvertes » (platform_settings.allow_new_tenants). Ligne absente
 * ou colonne NULL → ouvert (valeur par défaut de la colonne). Une ERREUR de
 * lecture est relancée : l'appelant refuse (échec fermé).
 */
export async function isSignupOpen(pool: Queryable): Promise<boolean> {
  const res = await pool.query<{ allow_new_tenants: boolean | null }>(
    `SELECT allow_new_tenants FROM platform.platform_settings ORDER BY created_at ASC LIMIT 1`,
  )
  const v = res.rows[0]?.allow_new_tenants
  return v !== false
}

/**
 * L'adresse est-elle déjà connue de la plateforme ? Comptes super_admin,
 * cabinets, inscriptions déjà abouties, puis utilisateurs de chaque tenant
 * (même parcours que la connexion). N'est appelée qu'APRÈS la preuve de
 * possession de l'adresse : la réponse ne révèle rien à un tiers.
 */
export async function emailAlreadyRegistered(pool: Queryable, email: string): Promise<boolean> {
  const e = email.trim().toLowerCase()
  const direct = await pool.query(
    `SELECT 1 FROM platform.platform_users WHERE lower(email) = $1
     UNION ALL SELECT 1 FROM platform.agency_users WHERE lower(email) = $1
     UNION ALL SELECT 1 FROM platform.signup_requests WHERE lower(email) = $1 AND status = 'created'
     LIMIT 1`,
    [e],
  )
  if (direct.rows.length > 0) return true
  const tenants = await pool.query<{ schema_name: string }>(`SELECT schema_name FROM platform.tenants`)
  for (const t of tenants.rows) {
    if (!SCHEMA_NAME_RE.test(t.schema_name)) continue
    try {
      const r = await pool.query(`SELECT 1 FROM "${t.schema_name}".users WHERE lower(email) = $1 LIMIT 1`, [e])
      if (r.rows.length > 0) return true
    } catch {
      // Schéma absent ou incomplet : rien à y trouver.
    }
  }
  return false
}
