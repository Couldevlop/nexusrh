/**
 * Inscription en ligne — essai de 30 jours (préfixe /public/signup, sans auth).
 *
 * Deux temps, pour que rien ne soit créé tant que l'adresse n'est pas prouvée :
 *
 *   POST /request  formulaire + captcha → ligne `platform.signup_requests` et
 *                  courriel de vérification (jeton à usage unique, 24 h, seul
 *                  son SHA-256 est stocké). Réponse TOUJOURS identique : aucune
 *                  énumération d'adresses (A07), aucune recherche dans les
 *                  tenants sur cette route publique.
 *   POST /confirm  jeton + mot de passe choisi → revendication ATOMIQUE du
 *                  jeton, puis création du tenant d'essai. Jamais un GET : les
 *                  antivirus de messagerie préchargent les liens.
 *
 * Défenses : limitation de débit (A07), captcha signé à usage unique partagé
 * avec la demande de démo, champ piège, Zod `.strict()` (A03), délai par
 * adresse contre le bombardement de courriels, interrupteur « Inscriptions
 * ouvertes » appliqué en échec fermé (A04), messages génériques (A10). Le jeton
 * voyage dans le FRAGMENT du lien (#token=…) : il n'atteint ni les journaux du
 * serveur ni l'en-tête Referer.
 */
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import bcrypt from 'bcryptjs'
import { PLAN_OFFER_TYPES } from '@nexusrhci/shared/plan-offers'
import { pool } from '../../db/pool.js'
import { config } from '../../config.js'
import { consumeOnce } from '../../services/redis.js'
import { sendSignupNotificationEmail, sendSignupVerificationEmail } from '../../services/email.js'
import { ensurePlatformSchema } from '../../utils/schema-migrations.js'
import { auditPlatform } from '../../utils/audit-log.js'
import { COUNTRY_LABELS } from '../../services/legislation-packs.js'
import { getSecurityPolicy } from '../../services/security-policy.service.js'
import { isPasswordBreached } from '../../services/breach-check.service.js'
import { createTenantWithSchema, TenantSlugConflictError } from '../../services/tenant-provisioning.service.js'
import {
  SIGNUP_HEADCOUNTS, SIGNUP_RESEND_COOLDOWN_MINUTES, SIGNUP_TOKEN_TTL_HOURS,
  checkSignupPassword, emailAlreadyRegistered, hashSignupToken, isSignupOpen,
  newSignupToken, normalizePartnerCode, schemaTakenForSlug, slugFromCompany, slugWithSuffix,
} from '../../services/signup.service.js'
import { CHALLENGE_TTL_MS, DEMO_RECIPIENT, headerSafe, verifyChallenge } from './demo.routes.js'

const SIGNUPS_CLOSED = { error: 'Les inscriptions en ligne sont momentanément fermées. Demandez une démonstration.', signupsClosed: true }
const UNAVAILABLE = { error: 'Inscription momentanément indisponible. Réessayez plus tard.' }

const requestSchema = z.object({
  company:       headerSafe.pipe(z.string().trim().min(2).max(160)),
  countryCode:   z.string().refine(c => Object.prototype.hasOwnProperty.call(COUNTRY_LABELS, c), { message: 'Pays non pris en charge' }),
  city:          headerSafe.pipe(z.string().trim().min(2).max(100)),
  headcount:     z.enum(SIGNUP_HEADCOUNTS),
  firstName:     headerSafe.pipe(z.string().trim().min(1).max(100)),
  lastName:      headerSafe.pipe(z.string().trim().min(1).max(100)),
  email:         z.string().trim().toLowerCase().pipe(z.email().max(254)),
  phone:         headerSafe.pipe(z.string().trim().max(40)).optional().or(z.literal('')),
  plan:          z.enum(PLAN_OFFER_TYPES).optional(),
  partnerCode:   headerSafe.pipe(z.string().trim().max(32)).optional().or(z.literal('')),
  acceptTerms:   z.literal(true),
  acceptDataProcessing: z.literal(true),
  lang:          z.enum(['fr', 'en']).optional(),
  captchaToken:  z.string().min(10).max(300),
  captchaAnswer: z.string().min(1).max(6),
  /** Piège à robots : invisible pour un humain, donc toujours vide. */
  website:       z.string().max(200).optional(),
}).strict()

const confirmSchema = z.object({
  token:    z.string().min(20).max(100),
  password: z.string().min(1).max(256),
}).strict()

interface SignupRow {
  id: string; company: string; country_code: string; city: string; headcount: string
  first_name: string; last_name: string; email: string; phone: string | null
  plan: string | null; partner_code_raw: string | null
}

/** Lecture de l'interrupteur, en échec FERMÉ : `null` = lecture impossible. */
async function signupOpenOrNull(log: { error: (o: object, m: string) => void }): Promise<boolean | null> {
  try {
    return await isSignupOpen(pool)
  } catch (err) {
    log.error({ err: (err as Error).message }, '[signup] lecture de « Inscriptions ouvertes » impossible')
    return null
  }
}

const signupRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/request', {
    config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
    schema: { tags: ['public'], summary: 'Demander un essai de 30 jours (envoie un lien de vérification)' },
    handler: async (request, reply) => {
      const parsed = requestSchema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Formulaire incomplet ou invalide.' })
      const d = parsed.data

      if (d.website && d.website.trim() !== '') return reply.send({ ok: true })

      const check = verifyChallenge(d.captchaToken, d.captchaAnswer)
      if (!check.ok) return reply.status(400).send({ error: 'Réponse au test anti-robot incorrecte ou expirée.' })
      const fresh = await consumeOnce(`demo:captcha:${check.nonce}`, Math.ceil(CHALLENGE_TTL_MS / 1000))
      if (!fresh) return reply.status(400).send({ error: 'Ce test anti-robot a déjà été utilisé.' })

      try {
        await ensurePlatformSchema()
      } catch (err) {
        fastify.log.error({ err: (err as Error).message }, '[signup] migration plateforme impossible')
        return reply.status(503).send(UNAVAILABLE)
      }
      const open = await signupOpenOrNull(fastify.log)
      if (open === null) return reply.status(503).send(UNAVAILABLE)
      if (!open) return reply.status(403).send(SIGNUPS_CLOSED)

      const token = newSignupToken()
      const partnerRaw = d.partnerCode ? d.partnerCode.toUpperCase().slice(0, 32) : null
      let rowId: string | undefined
      try {
        // Conservation bornée à 24 mois, comme les demandes de démo.
        await pool.query(
          `DELETE FROM platform.signup_requests WHERE created_at < now() - interval '24 months' AND status <> 'created'`,
        ).catch(() => undefined)
        // Délai par adresse : un formulaire qui écrit à une adresse arbitraire ne
        // doit pas servir à la bombarder. Même réponse, rien n'est envoyé.
        const recent = await pool.query(
          `SELECT 1 FROM platform.signup_requests
            WHERE lower(email) = $1 AND status = 'pending'
              AND created_at > now() - make_interval(mins => $2::int) LIMIT 1`,
          [d.email, SIGNUP_RESEND_COOLDOWN_MINUTES],
        )
        if (recent.rows.length > 0) return reply.send({ ok: true })

        const ins = await pool.query<{ id: string }>(
          `INSERT INTO platform.signup_requests
             (company, country_code, city, headcount, first_name, last_name, email, phone, plan,
              partner_code_raw, token_hash, expires_at, lang, ip_address, user_agent)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(hours => $12::int), $13, $14, $15)
           RETURNING id`,
          [d.company, d.countryCode, d.city, d.headcount, d.firstName, d.lastName, d.email,
            d.phone || null, d.plan ?? null, partnerRaw, token.hash, SIGNUP_TOKEN_TTL_HOURS,
            d.lang ?? 'fr', request.ip ?? null, request.headers['user-agent']?.slice(0, 500) ?? null],
        )
        rowId = ins.rows[0]?.id
      } catch (err) {
        fastify.log.error({ err: (err as Error).message }, '[signup] enregistrement impossible')
        return reply.status(503).send(UNAVAILABLE)
      }

      try {
        await sendSignupVerificationEmail({
          to: d.email, firstName: d.firstName, company: d.company,
          verifyUrl: `${config.appUrl}/inscription/confirmer#token=${token.raw}`,
          expiresInHours: SIGNUP_TOKEN_TTL_HOURS, lang: d.lang ?? 'fr',
        })
      } catch (err) {
        fastify.log.error({ err: (err as Error).message }, '[signup] envoi du lien de vérification impossible')
        // Sans courriel, la ligne bloquerait l'adresse pendant le délai : on la retire.
        if (rowId) await pool.query(`DELETE FROM platform.signup_requests WHERE id = $1`, [rowId]).catch(() => undefined)
        return reply.status(502).send({
          error: 'Le courriel de confirmation n\'a pas pu être envoyé. Réessayez ou écrivez-nous à waopron@openlabconsulting.com.',
        })
      }
      return reply.send({ ok: true })
    },
  })

  fastify.post('/confirm', {
    config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
    schema: { tags: ['public'], summary: 'Confirmer l’adresse, choisir le mot de passe et créer l’espace d’essai' },
    handler: async (request, reply) => {
      const parsed = confirmSchema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Lien ou mot de passe invalide.' })
      const { token, password } = parsed.data

      // Le mot de passe est contrôlé AVANT de consommer le jeton : une erreur de
      // saisie ne doit pas brûler le lien.
      const weak = checkSignupPassword(password)
      if (weak) {
        return reply.status(400).send({
          error: 'Mot de passe trop faible : 12 caractères au moins, avec trois familles parmi minuscules, majuscules, chiffres et symboles.',
          passwordError: weak,
        })
      }
      try {
        await ensurePlatformSchema()
        const policy = await getSecurityPolicy(pool)
        if (policy.breachCheckEnabled && (await isPasswordBreached(password)) === true) {
          return reply.status(400).send({
            error: 'Ce mot de passe figure dans des fuites de données connues. Choisissez-en un autre.',
            passwordError: 'breached',
          })
        }
      } catch (err) {
        fastify.log.error({ err: (err as Error).message }, '[signup] contrôle du mot de passe impossible')
        return reply.status(503).send(UNAVAILABLE)
      }

      const open = await signupOpenOrNull(fastify.log)
      if (open === null) return reply.status(503).send(UNAVAILABLE)
      if (!open) return reply.status(403).send(SIGNUPS_CLOSED)

      // Revendication atomique : deux clics simultanés ne créent jamais deux tenants.
      let row: SignupRow | undefined
      try {
        const claim = await pool.query<SignupRow>(
          `UPDATE platform.signup_requests SET status = 'provisioning'
            WHERE token_hash = $1 AND status = 'pending' AND expires_at > now()
            RETURNING id, company, country_code, city, headcount, first_name, last_name,
                      email, phone, plan, partner_code_raw`,
          [hashSignupToken(token)],
        )
        row = claim.rows[0]
      } catch (err) {
        fastify.log.error({ err: (err as Error).message }, '[signup] revendication du jeton impossible')
        return reply.status(503).send(UNAVAILABLE)
      }
      if (!row) {
        return reply.status(410).send({ error: 'Ce lien est invalide, expiré ou déjà utilisé. Recommencez l’inscription.' })
      }
      const r = row
      const release = async (): Promise<void> => {
        await pool.query(
          `UPDATE platform.signup_requests SET status = 'pending' WHERE id = $1 AND status = 'provisioning'`, [r.id],
        ).catch(() => undefined)
      }

      try {
        // L'adresse est prouvée : dire qu'elle est déjà connue ne révèle rien à un tiers.
        if (await emailAlreadyRegistered(pool, r.email)) {
          await pool.query(
            `UPDATE platform.signup_requests SET status = 'rejected', confirmed_at = now() WHERE id = $1`, [r.id],
          )
          return reply.status(409).send({
            error: 'Un compte NexusRH existe déjà pour cette adresse. Connectez-vous ou utilisez « Mot de passe oublié ».',
            alreadyRegistered: true,
          })
        }
      } catch (err) {
        fastify.log.error({ err: (err as Error).message }, '[signup] vérification de l’adresse impossible')
        await release()
        return reply.status(503).send(UNAVAILABLE)
      }

      // Code partenaire : résolu sur un code ACTIF ; inconnu = aucune attribution,
      // jamais révélé au visiteur. Aucun accès n'est donné au cabinet.
      let partner: { id: string; label: string } | null = null
      const code = normalizePartnerCode(r.partner_code_raw)
      if (code) {
        try {
          const p = await pool.query<{ id: string; label: string }>(
            `SELECT id, label FROM platform.partner_codes WHERE code = $1 AND is_active = true LIMIT 1`, [code],
          )
          partner = p.rows[0] ?? null
        } catch (err) {
          fastify.log.warn({ err: (err as Error).message }, '[signup] résolution du code partenaire impossible')
        }
      }

      let created: Awaited<ReturnType<typeof createTenantWithSchema>> | null = null
      try {
        const passwordHash = await bcrypt.hash(password, 12)
        const base = slugFromCompany(r.company)
        for (let attempt = 0; attempt < 4 && !created; attempt++) {
          const slug = attempt === 0 ? base : slugWithSuffix(base)
          // Le visiteur choisit sa raison sociale, donc son schéma : un schéma
          // déjà présent (autre tenant, schéma orphelin) n'est JAMAIS réutilisé.
          if (await schemaTakenForSlug(pool, slug)) continue
          try {
            created = await createTenantWithSchema(pool, {
              name: r.company, slug, planType: 'trial', city: r.city,
              adminEmail: r.email, adminFirstName: r.first_name, adminLastName: r.last_name,
              defaultCountryCode: r.country_code,
            }, { adminPasswordHash: passwordHash, sendWelcomeEmail: false, logger: fastify.log })
          } catch (err) {
            if (!(err instanceof TenantSlugConflictError)) throw err
          }
        }
        if (!created) throw new Error('slug_exhausted')
      } catch (err) {
        fastify.log.error({ err: (err as Error).message }, '[signup] création de l’espace d’essai impossible')
        await release()
        return reply.status(500).send({ error: 'La création de votre espace a échoué. Réessayez dans quelques minutes avec le même lien.' })
      }

      const tenant = created
      // Deux écritures indépendantes : l'échec de l'une ne doit pas laisser
      // l'inscription « en cours de création » alors que l'espace existe.
      try {
        await pool.query(
          `UPDATE platform.signup_requests
              SET status = 'created', tenant_id = $2, partner_code_id = $3, confirmed_at = now()
            WHERE id = $1`,
          [r.id, tenant.id, partner?.id ?? null],
        )
      } catch (err) {
        fastify.log.error({ err: (err as Error).message, tenantId: tenant.id }, '[signup] statut de la demande non mis à jour')
      }
      try {
        await pool.query(
          `UPDATE platform.tenants SET partner_code_id = $1, signup_request_id = $2 WHERE id = $3`,
          [partner?.id ?? null, r.id, tenant.id],
        )
      } catch (err) {
        // Le tenant existe et fonctionne : l'attribution manquante se corrige à la main.
        fastify.log.error({ err: (err as Error).message, tenantId: tenant.id }, '[signup] attribution non enregistrée')
      }

      auditPlatform({
        userId: null, action: 'tenant.self_signup', entity: 'tenant', entityId: tenant.id,
        changes: { slug: tenant.slug, signupRequestId: r.id, partnerCodeId: partner?.id ?? null, plan: r.plan },
        ip: request.ip ?? null,
      })

      const trialEndsAt = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)
      sendSignupNotificationEmail({
        to: DEMO_RECIPIENT, company: r.company, fullName: `${r.first_name} ${r.last_name}`,
        email: r.email, phone: r.phone, country: COUNTRY_LABELS[r.country_code] ?? r.country_code,
        city: r.city, headcount: r.headcount, plan: r.plan,
        partnerCode: r.partner_code_raw, partnerLabel: partner?.label ?? null,
        tenantSlug: tenant.slug, trialEndsAt,
      }).catch(err => fastify.log.warn({ err: (err as Error).message }, '[signup] avis commercial non envoyé'))

      return reply.status(201).send({ ok: true, email: r.email, loginPath: '/login' })
    },
  })
}

export default signupRoutes
