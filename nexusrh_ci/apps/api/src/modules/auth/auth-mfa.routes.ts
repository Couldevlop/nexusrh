/**
 * MFA TOTP (Time-based One-Time Password) + Forgot/Reset password.
 *
 * Sécurité :
 *   A02 — bcrypt 12 rounds sur tokens reset + backup codes (jamais en clair en BD)
 *   A03 — Zod .strict() sur tous les body
 *   A05 — secret TOTP base32 généré via otplib (cryptographique), QR code en
 *         memory (jamais persisté en clair sur disque)
 *   A07 — rate-limits stricts (3/15min sur reset, 5/15min sur verify, 20/h setup)
 *   A09 — audit log obligatoire : mfa.setup_initiated/verified/disabled,
 *         password.reset_requested/completed
 *   A10 — messages génériques côté client (anti-énumération emails)
 */
import type { FastifyPluginAsync,  FastifyRequest } from 'fastify'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import { authenticator } from 'otplib'
import { toDataURL } from 'qrcode'
import { randomBytes, randomUUID, createHash } from 'crypto'
import { config } from '../../config.js'
import { ensurePlatformSchema, ensureTenantSchema } from '../../utils/schema-migrations.js'
import { AUTH_COOKIE_NAME, withJti } from '../../plugins/auth.js'
import { sendPasswordResetLinkEmail } from '../../services/email.js'
import { consumeTotpStep, setTokenEpoch } from '../../services/redis.js'
import { pool } from '../../db/pool.js'
import { actorEmployeeSql } from '../../utils/actor-employee.js'
import { encrypt, decrypt, isEncryptionConfigured } from '@nexusrhci/shared/crypto'
import { revokeAllRefreshTokensForUser } from '../../services/refresh-token.service.js'
import { resolveEnabledModules } from '../../services/tenant-modules.service.js'
import { auditTenant } from '../../utils/audit-log.js'

const SCHEMA_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/
const TOTP_PERIOD    = 30 // secondes (défaut otplib)

/**
 * Vérifie un code TOTP AVEC anti-rejeu (OWASP A07). Un code reste valide ~90 s
 * (window:1) ; sans garde, il est rejouable. On calcule le timestep matché et on
 * le « consomme » dans Redis : un step déjà utilisé est refusé.
 * Retourne true seulement si le code est valide ET pas encore consommé.
 */
async function verifyTotpFresh(
  code: string, secret: string, schema: string, userId: string,
): Promise<boolean> {
  const delta = authenticator.checkDelta(code, secret)
  if (delta === null || delta === undefined) return false
  const matchedStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD) + delta
  return consumeTotpStep(schema, userId, matchedStep, TOTP_PERIOD * 4)
}

// MFA TOTP : authenticator.window=1 permet ±30s de dérive d'horloge mobile
authenticator.options = { window: 1, step: 30, digits: 6 }

// OWASP A02 — le secret TOTP (seed base32) est une clé cryptographique à part
// entière : quiconque lit `mfa_secret` en base (dump, backup, accès DB direct)
// peut générer des codes MFA valides indéfiniment. On le chiffre donc au repos
// (AES-256-GCM, cf. utils/crypto.ts — déjà utilisé pour NNI/IBAN).
//
// Repli gracieux : si ENCRYPTION_KEY n'est pas configurée (dev local, base
// non provisionnée), on stocke/lit en clair comme avant — MFA reste
// opérationnel plutôt que de casser un environnement sans clé.
function encryptMfaSecret(secret: string): string {
  if (!isEncryptionConfigured()) return secret
  return encrypt(secret)
}

// Compat legacy — des lignes `mfa_secret` écrites AVANT ce correctif restent
// en base32 clair. `decrypt()` échoue sur un format non-ciphertext (pas de
// "iv:tag:enc") : on retombe alors sur la valeur brute, qui est le
// comportement historique (aucune régression pour les comptes déjà enrôlés).
function decryptMfaSecret(stored: string): string {
  if (!isEncryptionConfigured()) return stored
  try {
    return decrypt(stored)
  } catch {
    return stored // secret legacy en clair, ou format non reconnu
  }
}

// OWASP A02 — sha256 utilisé pour les tokens reset (pas bcrypt — le token est
// déjà cryptographiquement aléatoire 32 octets, pas besoin de cost factor)
function hashResetToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

function generateResetTokenRaw(): string {
  return randomBytes(32).toString('base64url')  // 43 chars URL-safe
}

function generateBackupCode(): string {
  // 10 caractères alphanumériques (sauf 0/O/1/I/l pour lecture humaine)
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const buf = randomBytes(10)
  let code = ''
  for (let i = 0; i < 10; i++) code += alphabet[buf[i]! % alphabet.length]
  return code
}

// Audit log non bloquant (table audit_log dans tenant OU table platform.activity_log
// pour super_admin)
function auditMfa(
  schemaOrPlatform: string, userId: string | null, action: string,
  changes: Record<string, unknown>, ip: string | null,
): void {
  if (schemaOrPlatform === 'platform') {
    pool.query(
      `INSERT INTO platform.activity_log (actor_user_id, action, payload, ip_address)
       VALUES ($1, $2, $3, $4)`,
      [userId, action, JSON.stringify(changes), ip],
    ).catch(() => { /* table absente : non bloquant */ })
    return
  }
  if (!SCHEMA_NAME_RE.test(schemaOrPlatform)) return
  auditTenant(schemaOrPlatform, { userId: userId, action: action, entity: 'auth', entityId: null, changes: changes, ip: ip })
}

// Identifie la table users (platform_users vs tenant.users) selon le scope
async function findUserScope(
  userId: string, schemaName: string,
): Promise<{
  table: string; mfaEnabled: boolean; mfaSecret: string | null; email: string
  /** `false` = compte désactivé (OWASP A01). `undefined` seulement hors BD réelle. */
  isActive?: boolean
} | null> {
  type Row = { email: string; mfa_enabled: boolean; mfa_secret: string | null; is_active?: boolean }
  if (schemaName === 'platform') {
    const r = await pool.query<Row>(
      `SELECT email, mfa_enabled, mfa_secret, is_active FROM platform.platform_users WHERE id = $1 LIMIT 1`,
      [userId],
    )
    if (r.rows[0]) {
      return { table: 'platform.platform_users', mfaEnabled: r.rows[0].mfa_enabled, mfaSecret: r.rows[0].mfa_secret, email: r.rows[0].email, isActive: r.rows[0].is_active }
    }
    // Un utilisateur de CABINET porte lui aussi `schemaName: 'platform'` dans
    // son token, mais il vit dans `platform.agency_users`. Sans ce repli,
    // l'enrôlement MFA répondait 404 et la vérification du code 409 : aucun
    // compte de cabinet ne pouvait entrer dès que la MFA était obligatoire.
    // Les identifiants sont des UUID propres à chaque table : aucun risque de
    // confondre un compte plateforme avec un compte cabinet.
    try {
      const a = await pool.query<Row>(
        `SELECT email, mfa_enabled, mfa_secret, is_active FROM platform.agency_users WHERE id = $1 LIMIT 1`,
        [userId],
      )
      if (!a.rows[0]) return null
      return { table: 'platform.agency_users', mfaEnabled: a.rows[0].mfa_enabled, mfaSecret: a.rows[0].mfa_secret, email: a.rows[0].email, isActive: a.rows[0].is_active }
    } catch {
      return null   // table absente (base pré-migration cabinet)
    }
  }
  if (!SCHEMA_NAME_RE.test(schemaName)) return null
  const r = await pool.query<Row>(
    `SELECT email, mfa_enabled, mfa_secret, is_active FROM "${schemaName}".users WHERE id = $1 LIMIT 1`,
    [userId],
  )
  if (!r.rows[0]) return null
  return { table: `"${schemaName}".users`, mfaEnabled: r.rows[0].mfa_enabled, mfaSecret: r.rows[0].mfa_secret, email: r.rows[0].email, isActive: r.rows[0].is_active }
}

// ─────────────────────────────────────────────────────────────────────────────
// Schémas Zod
// ─────────────────────────────────────────────────────────────────────────────

const mfaVerifySchema = z.object({
  code: z.string().regex(/^[0-9]{6}$/, 'Code TOTP 6 chiffres requis'),
}).strict()

const mfaDisableSchema = z.object({
  password: z.string().min(1).max(256),
}).strict()

const forgotPasswordSchema = z.object({
  email: z.email().max(254),
}).strict()

const resetPasswordSchema = z.object({
  token:       z.string().min(20).max(100),
  newPassword: z.string().min(8).max(256),
}).strict()

const mfaLoginVerifySchema = z.object({
  challenge: z.string().min(1).max(2000),
  code:      z.string().regex(/^[0-9]{6}$|^[A-Z0-9]{10}$/, 'Code TOTP 6 chiffres OU backup 10 chars'),
}).strict()

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Migration lazy des tables auth (`password_reset_tokens`, `mfa_backup_codes`)
 * dans le schéma CIBLE.
 *
 * ⚠️ Ne JAMAIS remettre ceci dans un hook d'instance (`fastify.addHook`) :
 * les hooks d'instance s'exécutent AVANT les `preHandler` de route, or c'est
 * `fastify.authenticate` (preHandler de route) qui renseigne `request.user`.
 * Le schéma y vaut donc toujours `undefined` → `ensureTenantSchema` jamais
 * appelé → 500 « relation "tenant_xxx.mfa_backup_codes" does not exist », et
 * MFA obligatoire = utilisateurs définitivement bloqués (incident 19/07/2026).
 * Le schéma doit être résolu APRÈS authentification (ou après décodage du
 * challenge pour /mfa/login-verify, qui n'est pas authentifié).
 */
async function ensureAuthSchema(schemaName: string | undefined): Promise<void> {
  if (!schemaName) return
  if (schemaName === 'platform') { await ensurePlatformSchema(); return }
  if (!SCHEMA_NAME_RE.test(schemaName)) return  // A03 — jamais d'identifiant non conforme
  await ensureTenantSchema(schemaName)
}

/**
 * preHandler de ROUTE, à placer APRÈS `fastify.authenticate` : migre le schéma
 * porté par le token qui vient d'être vérifié.
 */
async function migrateSchemaOfAuthenticatedUser(req: FastifyRequest): Promise<void> {
  const u = (req as FastifyRequest & { user?: { schemaName?: string } }).user
  await ensureAuthSchema(u?.schemaName)
}

/** Nom de l'organisation d'un compte tenant (null pour la plateforme / un cabinet). */
async function resolveAccountLabel(schemaName: string): Promise<string | null> {
  if (schemaName === 'platform' || !SCHEMA_NAME_RE.test(schemaName)) return null
  try {
    const r = await pool.query<{ name: string }>(
      `SELECT name FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schemaName])
    return r?.rows?.[0]?.name ?? null
  } catch {
    return null
  }
}

const authMfaRoutes: FastifyPluginAsync = async (fastify) => {
  // ── POST /auth/mfa/setup : génère secret + QR code + backup codes ──────────
  fastify.post('/mfa/setup', {
    preHandler: [fastify.authenticate, migrateSchemaOfAuthenticatedUser],
    schema: { tags: ['auth'], summary: 'Initialiser MFA TOTP (génère QR + backup codes)' },
    config: { rateLimit: { max: 20, timeWindow: '1 hour' } },
    handler: async (request, reply) => {
      const user = request.user
      const scope = await findUserScope(user.sub, user.schemaName)
      if (!scope) return reply.status(404).send({ error: 'Utilisateur introuvable' })

      // MFA déjà active : un nouveau secret remplacerait celui de l'application
      // d'authentification alors que /verify refuse (409) de le confirmer → compte
      // verrouillé. On refuse donc tout ré-enrôlement (passer par /disable).
      if (scope.mfaEnabled) {
        return reply.status(409).send({
          error: 'La double authentification est déjà active sur ce compte. Reconnectez-vous et saisissez le code de votre application.',
          mfaAlreadyEnabled: true,
        })
      }

      // Secret en attente (enrôlement commencé, pas encore confirmé) : on le
      // réutilise. Le régénérer à chaque passage sur la page invalidait le QR
      // déjà scanné et tous les codes saisis ensuite étaient refusés.
      let secret: string | null = null
      if (scope.mfaSecret) {
        try { secret = decryptMfaSecret(scope.mfaSecret) } catch { secret = null }
      }
      const reused = secret !== null
      if (!secret) secret = authenticator.generateSecret()

      // Generate 10 backup codes (montrés une seule fois au user)
      const backupCodesPlain: string[] = []
      for (let i = 0; i < 10; i++) backupCodesPlain.push(generateBackupCode())
      const backupCodesHashed = await Promise.all(
        backupCodesPlain.map((c) => bcrypt.hash(c, 12)),
      )

      // Stocke le secret EN ATTENTE de vérification (mfa_enabled reste false
      // jusqu'à ce que l'utilisateur saisisse le 1er code TOTP avec /verify).
      // En attendant, on stocke dans mfa_secret. La connexion ne demande PAS
      // de MFA tant que mfa_enabled=false.
      await pool.query(`UPDATE ${scope.table} SET mfa_secret = $1, updated_at = now() WHERE id = $2`,
        [encryptMfaSecret(secret), user.sub])

      // Remplace les anciens backup codes par les nouveaux (mais non actifs
      // tant que /verify n'a pas confirmé). On purge d'abord pour éviter
      // les codes orphelins d'un setup précédent abandonné.
      const codesTable = user.schemaName === 'platform'
        ? 'platform.mfa_backup_codes' : `"${user.schemaName}".mfa_backup_codes`
      await pool.query(`DELETE FROM ${codesTable} WHERE user_id = $1`, [user.sub])
      for (const hash of backupCodesHashed) {
        await pool.query(`INSERT INTO ${codesTable} (user_id, code_hash) VALUES ($1, $2)`,
          [user.sub, hash])
      }

      auditMfa(user.schemaName, user.sub, 'mfa.setup_initiated', { reused }, request.ip ?? null)

      // Une même adresse peut exister dans plusieurs tenants : l'émetteur porte
      // le nom de l'organisation, sinon l'application d'authentification
      // remplace l'entrée d'un tenant par celle de l'autre (même libellé).
      const accountLabel = await resolveAccountLabel(user.schemaName)
      const issuer = accountLabel ? `NexusRH · ${accountLabel}` : 'NexusRH'
      const qrDataUrl = await toDataURL(authenticator.keyuri(scope.email, issuer, secret))

      // OWASP — les backup codes ne seront JAMAIS retournés à nouveau
      return reply.send({
        qrCodeDataUrl: qrDataUrl,
        secret,                                  // affiché à l'utilisateur pour saisie manuelle
        backupCodes: backupCodesPlain,           // affichés UNE SEULE fois (téléchargement recommandé)
        accountLabel,                            // organisation du compte enrôlé (null = plateforme)
        email: scope.email,
        reused,
        message: 'Scannez le QR, sauvegardez les codes de secours, puis confirmez via /auth/mfa/verify',
      })
    },
  })

  // ── POST /auth/mfa/verify : valide le 1er code TOTP et active mfa_enabled ──
  fastify.post('/mfa/verify', {
    preHandler: [fastify.authenticate, migrateSchemaOfAuthenticatedUser],
    schema: { tags: ['auth'], summary: 'Vérifier le 1er code TOTP et activer MFA' },
    config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    handler: async (request, reply) => {
      const parsed = mfaVerifySchema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Code TOTP invalide' })

      const user = request.user
      const scope = await findUserScope(user.sub, user.schemaName)
      if (!scope) return reply.status(404).send({ error: 'Utilisateur introuvable' })
      if (!scope.mfaSecret) {
        return reply.status(409).send({ error: 'Aucun secret MFA en attente — exécutez /setup d\'abord' })
      }
      if (scope.mfaEnabled) {
        return reply.status(409).send({ error: 'MFA déjà activé' })
      }

      const valid = await verifyTotpFresh(parsed.data.code, decryptMfaSecret(scope.mfaSecret), user.schemaName, user.sub)
      if (!valid) {
        auditMfa(user.schemaName, user.sub, 'mfa.verify_failed', { reason: 'invalid_code' }, request.ip ?? null)
        return reply.status(401).send({ error: 'Code TOTP invalide' })
      }

      await pool.query(`UPDATE ${scope.table} SET mfa_enabled = true, updated_at = now() WHERE id = $1`, [user.sub])
      auditMfa(user.schemaName, user.sub, 'mfa.enabled', {}, request.ip ?? null)
      return reply.send({ success: true, message: 'MFA activée' })
    },
  })

  // ── POST /auth/mfa/disable : désactive MFA (re-demande mot de passe) ───────
  fastify.post('/mfa/disable', {
    preHandler: [fastify.authenticate, migrateSchemaOfAuthenticatedUser],
    schema: { tags: ['auth'], summary: 'Désactiver MFA' },
    config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    handler: async (request, reply) => {
      const parsed = mfaDisableSchema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Mot de passe requis' })

      const user = request.user
      const scope = await findUserScope(user.sub, user.schemaName)
      if (!scope) return reply.status(404).send({ error: 'Utilisateur introuvable' })

      // Re-vérifier le mot de passe (action sensible)
      const pwRes = await pool.query<{ password_hash: string }>(
        `SELECT password_hash FROM ${scope.table} WHERE id = $1 LIMIT 1`, [user.sub])
      const valid = pwRes.rows[0] && await bcrypt.compare(parsed.data.password, pwRes.rows[0].password_hash)
      if (!valid) {
        auditMfa(user.schemaName, user.sub, 'mfa.disable_failed', { reason: 'wrong_password' }, request.ip ?? null)
        return reply.status(401).send({ error: 'Mot de passe incorrect' })
      }

      await pool.query(`UPDATE ${scope.table} SET mfa_enabled = false, mfa_secret = NULL, updated_at = now() WHERE id = $1`, [user.sub])
      // Purger les backup codes existants
      const codesTable = user.schemaName === 'platform'
        ? 'platform.mfa_backup_codes' : `"${user.schemaName}".mfa_backup_codes`
      await pool.query(`DELETE FROM ${codesTable} WHERE user_id = $1`, [user.sub])
      auditMfa(user.schemaName, user.sub, 'mfa.disabled', {}, request.ip ?? null)
      return reply.send({ success: true, message: 'MFA désactivée' })
    },
  })

  // ── POST /auth/mfa/login-verify : 2e étape du login si MFA actif ───────────
  // Reçoit le challenge JWT (court, 3min) émis par /auth/login + code TOTP/backup.
  // Émet alors le JWT final 7d.
  fastify.post('/mfa/login-verify', {
    schema: { tags: ['auth'], summary: 'Valider le code TOTP/backup après login' },
    config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
    handler: async (request, reply) => {
      const parsed = mfaLoginVerifySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const { challenge, code } = parsed.data

      // Vérifier le challenge JWT
      let payload: {
        sub: string; schemaName: string; aud?: string; userId: string; tenantId: string | null
        pwdResetRequired?: boolean; pwdBreached?: boolean; pwdFirst?: boolean
        pwdDaysLeft?: number | null
      }
      try {
        const decoded = fastify.jwt.verify<typeof payload>(challenge)
        if (decoded.aud !== 'mfa-challenge') throw new Error('Wrong audience')
        payload = decoded
      } catch {
        return reply.status(401).send({ error: 'Challenge invalide ou expiré' })
      }

      // Route NON authentifiée : le schéma cible ne vient pas de `request.user`
      // mais du challenge qu'on vient de décoder. La migration lazy doit donc se
      // faire ICI, avant toute requête sur "<schema>".mfa_backup_codes.
      await ensureAuthSchema(payload.schemaName)

      const scope = await findUserScope(payload.sub, payload.schemaName)
      if (!scope || !scope.mfaEnabled || !scope.mfaSecret) {
        return reply.status(409).send({ error: 'MFA non actif sur ce compte' })
      }

      // OWASP A01 — compte désactivé entre l'étape 1 et l'étape 2 : le code MFA
      // ne doit pas rouvrir un accès révoqué (l'archivage d'un employé passe
      // `users.is_active = false`). Message générique : pas de fuite de motif.
      if (scope.isActive === false) {
        auditMfa(payload.schemaName, payload.sub, 'mfa.login_failed',
          { reason: 'user_inactive' }, request.ip ?? null)
        return reply.status(401).send({ error: 'Email ou mot de passe incorrect' })
      }

      // Vérifie TOTP en priorité ; sinon essaye backup codes
      let validMfa = false
      let usedBackupCode: string | null = null
      if (/^[0-9]{6}$/.test(code)) {
        validMfa = await verifyTotpFresh(code, decryptMfaSecret(scope.mfaSecret), payload.schemaName, payload.sub)
      } else {
        // Backup code : essayer chaque code non utilisé
        const codesTable = payload.schemaName === 'platform'
          ? 'platform.mfa_backup_codes' : `"${payload.schemaName}".mfa_backup_codes`
        const codes = await pool.query<{ id: string; code_hash: string }>(
          `SELECT id, code_hash FROM ${codesTable} WHERE user_id = $1 AND used_at IS NULL`,
          [payload.sub])
        for (const row of codes.rows) {
          if (await bcrypt.compare(code, row.code_hash)) {
            await pool.query(`UPDATE ${codesTable} SET used_at = now() WHERE id = $1`, [row.id])
            usedBackupCode = row.id
            validMfa = true
            break
          }
        }
      }

      if (!validMfa) {
        auditMfa(payload.schemaName, payload.sub, 'mfa.login_failed',
          { reason: usedBackupCode ? 'backup_invalid' : 'totp_invalid' }, request.ip ?? null)
        return reply.status(401).send({ error: 'Code MFA invalide' })
      }

      // Récupère les infos user complètes pour générer le JWT final
      // (cf. structure des tokens dans auth.routes.ts)
      const userInfo = await loadUserForToken(payload.sub, payload.schemaName, payload.tenantId)
      if (!userInfo) return reply.status(404).send({ error: 'Utilisateur introuvable' })

      // OWASP A07 — mot de passe expiré ou compromis constaté à l'étape 1 : le
      // JWT final reste RESTREINT à /auth/change-password (cf. plugins/auth.ts),
      // exactement comme sur le chemin sans MFA. Sans cela, activer le MFA
      // dispensait de la politique de mot de passe.
      const pwdResetRequired = payload.pwdResetRequired === true

      // Cast contrôlé : userInfo.tokenPayload est typé { sub, tenantId, schemaName,
      // role, email, firstName, lastName, employeeId } — compatible JwtSignPayload
      // mais TS ne le reconnait pas via le type object.
      // OWASP A07 — `jti` unique (révocation par token, cf. plugins/auth.ts).
      const finalToken = fastify.jwt.sign(
        withJti({
          ...userInfo.tokenPayload,
          ...(pwdResetRequired ? { pwdResetRequired: true } : {}),
        }) as Parameters<typeof fastify.jwt.sign>[0])
      auditMfa(payload.schemaName, payload.sub, 'mfa.login_success',
        { usedBackupCode: !!usedBackupCode, pwdResetRequired }, request.ip ?? null)

      // Le login n'est finalisé qu'ici pour un compte MFA (/auth/login s'arrête
      // au 202) : sans cette mise à jour, la dernière connexion affichée reste
      // figée à l'activation du MFA. Non bloquant : la connexion est acquise.
      // Mot de passe provisoire : c'est son changement qui posera la date.
      try {
        if (payload.pwdFirst !== true) {
          await pool.query(`UPDATE ${scope.table} SET last_login_at = now() WHERE id = $1`, [payload.sub])
        }
      } catch {
        // colonne absente (base pré-migration) : sans incidence sur la connexion
      }

      // OWASP A02 — pose le JWT en cookie httpOnly aussi (parité avec /auth/login)
      reply.setCookie(AUTH_COOKIE_NAME, finalToken, {
        httpOnly: true,
        secure:   process.env['NODE_ENV'] === 'production',
        sameSite: 'lax',
        path:     '/',
        maxAge:   60 * 60 * 24 * 7,
      })

      return reply.send({
        token: finalToken,
        user: userInfo.userPublic,
        tenantConfig: userInfo.tenantConfig,
        ...(userInfo.agencyConfig ? { agencyConfig: userInfo.agencyConfig } : {}),
        // Parité avec /auth/login : le front bascule sur le formulaire de
        // changement de mot de passe au lieu d'entrer dans l'application.
        must_change_password: pwdResetRequired,
        passwordBreached: pwdResetRequired && payload.pwdBreached === true,
        passwordExpired:  pwdResetRequired && payload.pwdBreached !== true && payload.pwdFirst !== true,
        // Compte à rebours pour le bandeau d'avertissement (J-7 / J-2 / J-1).
        // null = pas d'expiration configurée, donc rien à annoncer.
        passwordExpiresInDays: payload.pwdDaysLeft ?? null,
        redirectTo: pwdResetRequired ? '/change-password' : userInfo.redirectTo,
      })
    },
  })

  // ── POST /auth/forgot-password : demande réinitialisation ──────────────────
  fastify.post('/forgot-password', {
    schema: { tags: ['auth'], summary: 'Demander un email de réinitialisation' },
    config: { rateLimit: { max: 3, timeWindow: '15 minutes' } },
    handler: async (request, reply) => {
      const parsed = forgotPasswordSchema.safeParse(request.body)
      if (!parsed.success) {
        // OWASP A07 anti-énumération : même réponse OK que pour un email valide
        return reply.send({ success: true, message: 'Si ce compte existe, un email a été envoyé' })
      }
      const { email } = parsed.data

      // Route non authentifiée : on interroge d'abord platform.password_reset_tokens
      // → garantir le schéma platform avant toute écriture.
      await ensurePlatformSchema()

      // Cherche d'abord dans platform_users
      let found: { id: string; schemaName: string; firstName: string } | null = null
      const p = await pool.query<{ id: string; first_name: string }>(
        `SELECT id, first_name FROM platform.platform_users WHERE email = $1 AND is_active = true LIMIT 1`,
        [email])
      if (p.rows[0]) {
        found = { id: p.rows[0].id, schemaName: 'platform', firstName: p.rows[0].first_name }
      } else {
        // Cherche dans tous les tenants actifs
        const tenants = await pool.query<{ schema_name: string }>(
          `SELECT schema_name FROM platform.tenants WHERE status IN ('active', 'trial')`)
        for (const t of tenants.rows) {
          if (!SCHEMA_NAME_RE.test(t.schema_name)) continue
          const u = await pool.query<{ id: string; first_name: string }>(
            `SELECT id, first_name FROM "${t.schema_name}".users WHERE email = $1 AND is_active = true LIMIT 1`,
            [email]).catch(() => ({ rows: [] as Array<{ id: string; first_name: string }> }))
          if (u.rows[0]) {
            found = { id: u.rows[0].id, schemaName: t.schema_name, firstName: u.rows[0].first_name }
            break
          }
        }
      }

      // Générer + stocker le token uniquement si user trouvé (mais répondre OK
      // dans tous les cas — anti-énumération)
      if (found) {
        // Le compte a été localisé : son schéma est maintenant connu. Sans cette
        // migration, l'INSERT ci-dessous plantait en 500 sur un tenant ancien
        // dépourvu de password_reset_tokens (même trou que mfa_backup_codes).
        await ensureAuthSchema(found.schemaName)

        const rawToken = generateResetTokenRaw()
        const tokenHash = hashResetToken(rawToken)
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000) // 15 min
        const tokensTable = found.schemaName === 'platform'
          ? 'platform.password_reset_tokens' : `"${found.schemaName}".password_reset_tokens`

        // Invalider les anciens tokens non utilisés du même user
        await pool.query(`DELETE FROM ${tokensTable} WHERE user_id = $1 AND used_at IS NULL`, [found.id])
        await pool.query(
          `INSERT INTO ${tokensTable} (user_id, token_hash, expires_at, requested_ip) VALUES ($1, $2, $3, $4)`,
          [found.id, tokenHash, expiresAt, request.ip ?? null])

        // Envoi de l'email avec le lien magique. Non-bloquant : si SMTP down,
        // on log mais on répond OK (sinon on révèle au client l'existence du
        // compte via le timing/erreur — anti-énumération).
        const appUrl = config.appUrl ?? process.env['APP_URL'] ?? 'http://localhost:3001'
        const resetUrl = `${appUrl}/reset-password?token=${encodeURIComponent(rawToken)}`
        sendPasswordResetLinkEmail({
          to: email,
          firstName: found.firstName,
          resetUrl,
          expiresInMinutes: 15,
        }).catch((err) => {
          fastify.log.error({ err: (err as Error).message, email },
            '[forgot-password] envoi email échoué (anti-énumération : réponse OK quand même)')
        })

        auditMfa(found.schemaName, found.id, 'password.reset_requested',
          { email }, request.ip ?? null)
      } else {
        // Compte introuvable : on simule un délai variable pour masquer le timing
        await new Promise(r => setTimeout(r, 50 + Math.floor(Math.random() * 100)))
      }

      return reply.send({ success: true, message: 'Si ce compte existe, un email a été envoyé' })
    },
  })

  // ── POST /auth/reset-password : applique le nouveau mot de passe ───────────
  fastify.post('/reset-password', {
    schema: { tags: ['auth'], summary: 'Réinitialiser le mot de passe avec le token' },
    config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    handler: async (request, reply) => {
      const parsed = resetPasswordSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Token ou mot de passe invalide' })
      }
      const { token, newPassword } = parsed.data
      const tokenHash = hashResetToken(token)

      // Route non authentifiée : le schéma n'est connu qu'APRÈS avoir retrouvé le
      // token. On garantit platform ici ; côté tenants, la table a forcément été
      // créée par /forgot-password (qui migre le schéma avant d'émettre le token),
      // donc un tenant dépourvu de la table n'a par construction aucun token à
      // trouver — le `.catch()` de la boucle le saute légitimement. On ne migre
      // PAS tous les tenants ici : ce serait 170+ DDL × N tenants à chaque appel
      // d'une route publique (surface de déni de service).
      await ensurePlatformSchema()

      // Cherche le token dans platform puis dans tous les tenants actifs
      let match: { table: string; userTable: string; tokenId: string; userId: string; schemaName: string } | null = null

      const p = await pool.query<{ id: string; user_id: string; expires_at: string; used_at: string | null }>(
        `SELECT id, user_id, expires_at, used_at FROM platform.password_reset_tokens WHERE token_hash = $1 LIMIT 1`,
        [tokenHash])
      if (p.rows[0]) {
        const t = p.rows[0]
        if (t.used_at) return reply.status(409).send({ error: 'Token déjà utilisé' })
        if (new Date(t.expires_at) < new Date()) return reply.status(410).send({ error: 'Token expiré' })
        match = { table: 'platform.password_reset_tokens', userTable: 'platform.platform_users', tokenId: t.id, userId: t.user_id, schemaName: 'platform' }
      } else {
        const tenants = await pool.query<{ schema_name: string }>(
          `SELECT schema_name FROM platform.tenants WHERE status IN ('active', 'trial')`)
        for (const tn of tenants.rows) {
          if (!SCHEMA_NAME_RE.test(tn.schema_name)) continue
          const r = await pool.query<{ id: string; user_id: string; expires_at: string; used_at: string | null }>(
            `SELECT id, user_id, expires_at, used_at FROM "${tn.schema_name}".password_reset_tokens WHERE token_hash = $1 LIMIT 1`,
            [tokenHash]).catch(() => ({ rows: [] as Array<{ id: string; user_id: string; expires_at: string; used_at: string | null }> }))
          if (r.rows[0]) {
            const t = r.rows[0]
            if (t.used_at) return reply.status(409).send({ error: 'Token déjà utilisé' })
            if (new Date(t.expires_at) < new Date()) return reply.status(410).send({ error: 'Token expiré' })
            match = {
              table: `"${tn.schema_name}".password_reset_tokens`,
              userTable: `"${tn.schema_name}".users`,
              tokenId: t.id, userId: t.user_id, schemaName: tn.schema_name,
            }
            break
          }
        }
      }

      if (!match) return reply.status(404).send({ error: 'Token invalide' })

      const newHash = await bcrypt.hash(newPassword, 12)
      // Mise à jour + invalidation atomique du token. password_changed_at est
      // réinitialisé (OWASP A07 — repart pour une durée de vie complète après
      // réinitialisation par email).
      // Un mot de passe choisi par email est personnel : il remplace le provisoire.
      const personalized = match.schemaName === 'platform' ? '' : ', last_login_at = COALESCE(last_login_at, now())'
      await pool.query(`UPDATE ${match.userTable} SET password_hash = $1, password_changed_at = now()${personalized}, updated_at = now() WHERE id = $2`,
        [newHash, match.userId])
      await pool.query(`UPDATE ${match.table} SET used_at = now() WHERE id = $1`, [match.tokenId])

      // OWASP A07 — révoque TOUS les refresh tokens existants (mirroring
      // change-password) : un token volé avant la réinitialisation ne doit
      // plus pouvoir régénérer de JWT.
      await revokeAllRefreshTokensForUser(pool, match.schemaName, match.userId)
      // OWASP A01/A02 — pose une nouvelle époque d'invalidation de session :
      // tout access token déjà émis pour ce compte devient caduc au prochain
      // appel authentifié (cf. plugins/auth.ts).
      try { await setTokenEpoch(match.userId) } catch { /* fail-open : Redis indisponible */ }

      auditMfa(match.schemaName, match.userId, 'password.reset_completed', {}, request.ip ?? null)
      return reply.send({ success: true, message: 'Mot de passe réinitialisé. Vous pouvez vous connecter.' })
    },
  })
}

/**
 * Recharge un utilisateur de CABINET (`platform.agency_users`) pour le JWT
 * final post-MFA. Le payload reproduit exactement celui de /auth/login côté
 * agence : `actorType: 'agency'` + `agencyId`, jamais un rôle plateforme —
 * sans quoi un compte de cabinet ressortirait du parcours MFA en super_admin.
 */
async function loadAgencyUserForToken(
  userId: string,
): Promise<{ tokenPayload: object; userPublic: object; tenantConfig: object | null; agencyConfig: object; redirectTo: string } | null> {
  try {
    const r = await pool.query<{
      id: string; email: string; role: string; first_name: string; last_name: string
      agency_id: string; agency_name: string
      primary_color: string | null; logo_url: string | null; city: string | null
    }>(
      `SELECT au.id, au.email, au.role, au.first_name, au.last_name,
              a.id AS agency_id, a.name AS agency_name,
              a.primary_color, a.logo_url, a.city
         FROM platform.agency_users au
         JOIN platform.agencies a ON a.id = au.agency_id
        WHERE au.id = $1 LIMIT 1`,
      [userId],
    )
    const u = r.rows[0]
    if (!u) return null
    const base = {
      sub: u.id, tenantId: null, schemaName: 'platform', role: u.role,
      email: u.email, firstName: u.first_name, lastName: u.last_name,
      employeeId: null, actorType: 'agency', agencyId: u.agency_id,
    }
    return {
      tokenPayload: base,
      userPublic: base,
      tenantConfig: null,
      agencyConfig: {
        id: u.agency_id, name: u.agency_name,
        primaryColor: u.primary_color, logoUrl: u.logo_url, city: u.city,
      },
      redirectTo: '/agency/dashboard',
    }
  } catch {
    return null   // tables cabinet absentes (base pré-migration)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper : recharge un utilisateur complet pour générer le JWT final post-MFA
// ─────────────────────────────────────────────────────────────────────────────
async function loadUserForToken(
  userId: string, schemaName: string, _tenantId: string | null,
): Promise<{ tokenPayload: object; userPublic: object; tenantConfig: object | null; agencyConfig?: object; redirectTo: string } | null> {
  if (schemaName === 'platform') {
    const r = await pool.query<{
      id: string; email: string; first_name: string; last_name: string
    }>(
      `SELECT id, email, first_name, last_name FROM platform.platform_users WHERE id = $1 LIMIT 1`,
      [userId])
    if (!r.rows[0]) return loadAgencyUserForToken(userId)
    const u = r.rows[0]
    return {
      tokenPayload: { sub: u.id, tenantId: null, schemaName: 'platform', role: 'super_admin',
        email: u.email, firstName: u.first_name, lastName: u.last_name, employeeId: null },
      userPublic: { sub: u.id, tenantId: null, schemaName: 'platform', email: u.email,
        firstName: u.first_name, lastName: u.last_name, role: 'super_admin', employeeId: null },
      tenantConfig: null,
      redirectTo: '/platform/dashboard',
    }
  }
  if (!SCHEMA_NAME_RE.test(schemaName)) return null
  const userR = await pool.query<{
    id: string; email: string; role: string; first_name: string; last_name: string
  }>(`SELECT id, email, role, first_name, last_name FROM "${schemaName}".users WHERE id = $1 LIMIT 1`, [userId])
  if (!userR.rows[0]) return null
  const u = userR.rows[0]

  const tenantR = await pool.query<{
    id: string; name: string; slug: string; primary_color: string; secondary_color: string
    logo_url: string | null; city: string | null
    has_subsidiaries: boolean; payroll_mode: string; default_country_code: string
    enabled_modules: unknown
  }>(`SELECT id, name, slug, primary_color, secondary_color, logo_url, city,
         has_subsidiaries, payroll_mode, default_country_code,
         COALESCE(enabled_modules, '{}'::jsonb) AS enabled_modules
       FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schemaName])
  const t = tenantR.rows[0]
  if (!t) return null

  const empR = await pool.query<{ id: string }>(
    actorEmployeeSql(schemaName), [u.email])
  const employeeId = empR.rows[0]?.id ?? null

  return {
    tokenPayload: { sub: u.id, tenantId: t.id, schemaName, role: u.role,
      email: u.email, firstName: u.first_name, lastName: u.last_name, employeeId },
    userPublic: { sub: u.id, tenantId: t.id, schemaName, email: u.email,
      firstName: u.first_name, lastName: u.last_name, role: u.role, employeeId },
    tenantConfig: {
      id: t.id, name: t.name, slug: t.slug,
      primaryColor: t.primary_color, secondaryColor: t.secondary_color,
      logoUrl: t.logo_url, city: t.city,
      hasSubsidiaries: t.has_subsidiaries,
      payrollMode: t.payroll_mode, defaultCountryCode: t.default_country_code,
      // Parité avec /auth/login : sans les modules, le front retombe sur les
      // défauts — et `dg_view` vaut false par défaut, donc un DG connecté avec
      // MFA se retrouvait avec un menu entièrement vide.
      enabledModules: resolveEnabledModules(t.enabled_modules),
    },
    redirectTo: u.role === 'employee' ? '/mon-espace' : '/dashboard',
  }
}

// Export helper pour permettre à auth.routes.ts d'émettre un challenge MFA.
// Le payload n'est pas un JwtSignPayload complet (champs sub + schemaName +
// tenantId + aud pour mfa-challenge), donc on passe via un cast contrôlé.
type FastifyJwtLike = { jwt: { sign: (p: Record<string, unknown>, opts?: Record<string, unknown>) => string } }

export function buildMfaChallenge(
  fastify: unknown,
  payload: {
    sub: string; schemaName: string; tenantId: string | null
    /**
     * OWASP A07 — état du mot de passe évalué à l'étape 1 (expiré ou présent
     * dans une fuite). Transporté DANS le challenge signé car le mot de passe
     * en clair n'existe plus à l'étape 2 : `login-verify` ne pourrait pas
     * refaire la vérification HIBP. Le challenge est signé par le serveur et
     * vit 3 min : le client ne peut pas retirer le drapeau.
     */
    pwdResetRequired?: boolean
    /** Motif : mot de passe présent dans une fuite (sinon = expiration). */
    pwdBreached?: boolean
    /** Motif : mot de passe provisoire jamais remplacé (première connexion). */
    pwdFirst?: boolean
    /**
     * Jours restants avant expiration, évalués à l'étape 1 comme le reste.
     * Transporté ici pour la même raison : à l'étape 2, le parcours MFA ne
     * relit pas la fiche de l'utilisateur, et sans cela le bandeau
     * d'avertissement ne s'afficherait JAMAIS pour les comptes à MFA — soit
     * tous les comptes en production.
     */
    pwdDaysLeft?: number | null
  },
): string {
  const f = fastify as FastifyJwtLike
  // OWASP A07 — un `jti` même sur ce token court (3 min) : il doit rester
  // révocable individuellement pendant sa fenêtre de validité.
  return f.jwt.sign(
    withJti({ sub: payload.sub, schemaName: payload.schemaName, tenantId: payload.tenantId,
      aud: 'mfa-challenge', userId: payload.sub,
      ...(payload.pwdResetRequired ? { pwdResetRequired: true } : {}),
      ...(payload.pwdBreached ? { pwdBreached: true } : {}),
      ...(payload.pwdFirst ? { pwdFirst: true } : {}),
      ...(payload.pwdDaysLeft != null ? { pwdDaysLeft: payload.pwdDaysLeft } : {}) }),
    { expiresIn: '3m' },
  )
}

// Re-exports utilitaires (utilisables depuis tests / docs)
export { hashResetToken, generateResetTokenRaw, generateBackupCode, randomUUID }

export default authMfaRoutes
