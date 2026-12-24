import { DEFAULT_CLAUDE_MODEL } from '../../services/claude-models.js'
import type { FastifyPluginAsync } from 'fastify'
import bcrypt from 'bcryptjs'
import { randomBytes } from 'crypto'
import { config } from '../../config.js'
import { provisionTenantSchema, seedPayrollRulesCI, seedAbsenceTypesCI } from '../../db/provisioning.js'
import { sendPasswordResetEmail } from '../../services/email.js'
import { ensureAdminEmployeeRecord } from '../../db/admin-employee.js'
import { maintenanceCache } from '../../cache.js'
import {
  getOfflineMessagePolicy,
  resolveOfflineMessage,
  invalidateOfflineStatusCache,
} from '../../services/offline-status.service.js'
import { createTenantWithSchema, TenantSlugConflictError, PLAN_DEFAULTS } from '../../services/tenant-provisioning.service.js'
import { LEGISLATION_PACKS, applyPackOverride, COUNTRY_LABELS, getPackByCountry } from '../../services/legislation-packs.js'
import { invalidateSourcingConfigCache as invalidateConfigCache } from '../../services/sourcing-config.service.js'
import {
  MODULE_KEYS,
  MODULE_DEFAULTS,
  modulesMapSchema,
  resolveEnabledModules,
  invalidateModulesCache,
} from '../../services/tenant-modules.service.js'
import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { estimateMrr, listBilledSubscriptions, listEnterpriseTiers, listPlanOffers } from './plan-offers.service.js'
import { auditPlatform } from '../../utils/audit-log.js'
import { verifierAdresseModele } from '../../services/ai-credentials.service.js'
import { isActivePartnerCode } from '../../services/partner-codes.service.js'
import { Readable } from 'node:stream'
import type { PoolClient } from 'pg'
import { streamTenantExport, type ExportClient } from './tenant-export.js'

// Codes pays ISO-2 de platform.country_configs → ISO-3 des packs de législation.
const ISO2_TO_ISO3: Record<string, string> = {
  CI: 'CIV', SN: 'SEN', BJ: 'BEN', TG: 'TGO', BF: 'BFA', ML: 'MLI',
  NE: 'NER', CM: 'CMR', TD: 'TCD', NG: 'NGA', GH: 'GHA',
}

// ─── Schémas Zod (OWASP A03 Injection + A05 Misconfiguration) ───────────────
// Validation systématique des bodies. Le error handler global mappe ZodError
// vers 400 avec issues exploitables côté client.

const sourcingSettingsSchema = z.object({
  max_profiles_min:         z.number().int().min(1).max(100),
  max_profiles_max:         z.number().int().min(1).max(100),
  max_profiles_default:     z.number().int().min(1).max(100),
  max_cost_eur_per_request: z.number().min(0).max(1000),
  claude_system_prompt:     z.string().max(50_000),
  mistral_system_prompt:    z.string().max(50_000),
  richness_weights:         z.record(z.string().max(60), z.number()),
}).partial()

const createTenantBodySchema = z.object({
  name: z.string().min(1, 'Nom requis').max(200),
  slug: z.string().min(2).max(50)
    .regex(/^[a-z0-9-]+$/, 'Slug : lettres minuscules, chiffres, tirets uniquement'),
  planType: z.enum(['trial', 'starter', 'business', 'enterprise', 'public_sector']).optional(),
  sector: z.string().max(50).optional(),
  city: z.string().max(100).optional(),
  cnpsNumber: z.string().max(50).optional(),
  dgiNumber: z.string().max(50).optional(),
  rccm: z.string().max(100).optional(),
  primaryColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Couleur hex requise').optional(),
  secondaryColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  logoUrl: z.url().or(z.literal('')).optional(),
  adminEmail: z.email('Email admin invalide'),
  adminFirstName: z.string().min(1).max(100).optional().default('Admin'),
  adminLastName: z.string().min(1).max(100).optional().default('Tenant'),
  adminPhone: z.string().max(30).optional(),
  seedDemoData: z.boolean().optional(),
  hasSubsidiaries: z.boolean().optional(),
  payrollMode: z.enum(['single_country', 'multi_country']).optional(),
  defaultCountryCode: z.string().length(3).optional(),
  // Modules à activer dès la création — même forme/validation que la route
  // PUT /tenants/:id/modules (clés bornées à MODULE_KEYS, OWASP A03). Absent →
  // comportement inchangé (NULL en base → fallback MODULE_DEFAULTS à la lecture).
  modules: modulesMapSchema.optional(),
  // Code partenaire (attribution commerciale) choisi par le super_admin :
  // identifiant d'un code ACTIF de platform.partner_codes, vérifié en base.
  partnerCodeId: z.uuid('Code partenaire invalide').nullable().optional(),
})

const PARTNER_CODE_REFUSED = 'Code partenaire inconnu ou désactivé'

/** Texte d'un paramètre reçu en JSON : primitives converties, tout le reste (objet, tableau, null) → vide. */
const settingText = (x: unknown): string =>
  typeof x === 'string' ? x : typeof x === 'number' || typeof x === 'boolean' ? String(x) : ''

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ── PATCH /platform/tenants/:id — validation des VALEURS (OWASP A04-3) ────────
// L'allowlist de clés protégeait déjà du mass-assignment, mais AUCUNE valeur
// n'était validée : quotas négatifs/absurdes, `status`/`plan_type` en chaîne
// libre hors enum, `logo_url` arbitraire. Tous les champs restent optionnels
// (sémantique PATCH) et `.strict()` refuse les clés inconnues au lieu de les
// ignorer silencieusement.
const TENANT_STATUSES  = ['active', 'trial', 'suspended'] as const
const TENANT_PLANS     = ['trial', 'starter', 'business', 'enterprise', 'public_sector'] as const
const HEX_COLOR_RE     = /^#[0-9a-fA-F]{6}$/
// Borne haute des quotas : très au-dessus du plan `enterprise` (9999) tout en
// excluant les valeurs absurdes qui fausseraient la facturation et les KPI.
const MAX_QUOTA = 1_000_000
const quota = z.number({
  error: (iss) => (iss.input === undefined ? undefined : 'Valeur numérique attendue'),
})
  .int('Nombre entier attendu').nonnegative('Valeur négative interdite').max(MAX_QUOTA)
// Booléens historiquement tolérants (true | 'true' | 1 | '1') — la coercition
// applicative est conservée telle quelle en aval pour ne rien casser.
const looseBool = z.union([z.boolean(), z.string().max(5), z.number().int().min(0).max(1)])
const httpUrl = (max: number) => z.url('URL invalide').max(max).refine(
  (v) => { try { return ['http:', 'https:'].includes(new URL(v).protocol) } catch { return false } },
  'Seuls les schémas http(s) sont autorisés',
)

const tenantPatchBody = z.object({
  name:                 z.string().trim().min(1).max(255),
  plan_type:            z.enum(TENANT_PLANS),
  status:               z.enum(TENANT_STATUSES),
  primary_color:        z.string().regex(HEX_COLOR_RE, 'Couleur hexadécimale attendue (#RRGGBB)'),
  secondary_color:      z.string().regex(HEX_COLOR_RE, 'Couleur hexadécimale attendue (#RRGGBB)'),
  // `z.url()` seul accepterait `javascript:` / `data:` (il délègue à
  // `new URL()`, qui ne filtre aucun schéma) : le logo étant réinjecté dans un
  // `src`/`href` côté front, on restreint explicitement à http(s).
  logo_url:             z.union([httpUrl(2000), z.literal(''), z.null()]),
  max_users:            quota,
  max_employees:        quota,
  trial_ends_at:        z.union([z.iso.datetime({ offset: true }), z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.null()]),
  city:                 z.string().trim().max(100),
  sector:               z.string().trim().max(50),
  has_subsidiaries:     z.boolean(),
  payroll_mode:         z.enum(['single_country', 'multi_country']),
  default_country_code: z.string().regex(/^[A-Z]{3}$/, 'Code pays ISO alpha-3 attendu'),
  mfa_required:            looseBool,
  ai_platform_key_enabled: looseBool,
  payment_dual_approval:   looseBool,
  // Code partenaire : UUID d'un code actif, ou null pour détacher.
  partner_code_id:      z.union([z.uuid('Code partenaire invalide'), z.null()]),
}).strict().partial()

// OWASP A03 — carte { module: boolean } aux clés strictement bornées à la liste
// canonique : forme unique importée de tenant-modules.service (réutilisée par la
// création de tenant, le PUT modules et le bulk cabinet).
const tenantModulesSchema = z.object({ modules: modulesMapSchema }).strict()

const modulesBulkSchema = z.object({
  tenantIds: z.array(z.string().regex(UUID_RE)).max(200).optional(),
  agencyId:  z.string().regex(UUID_RE).optional(),
  modules:   modulesMapSchema,
}).strict().refine(
  b => (b.tenantIds?.length ?? 0) > 0 || !!b.agencyId,
  'tenantIds ou agencyId requis',
)

// OWASP A09 — audit log non bloquant pour les actions super_admin sensibles
// (création tenant, modifications, suspensions, suppressions). Ces événements
// ont un impact catastrophique : trace OBLIGATOIRE en cas d'incident/forensics.
function auditLogPlatform(
  userId: string, action: string, entity: string,
  entityId: string | null, changes: Record<string, unknown>, ip: string | null,
): void {
  auditPlatform({ userId: userId, action: action, entity: entity, entityId: entityId, changes: changes, ip: ip })
}

const platformRoutes: FastifyPluginAsync = async (fastify) => {
  // ── GET /platform/legislation-packs — packs (code) + surcharges DB ─────────
  // Architecture hybride : code = référence, DB = surcharges validées super_admin.
  fastify.get('/legislation-packs', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Liste des packs législatifs (code + surcharges DB)' },
    handler: async (_request, reply) => {
      const ov = await pool.query<{ country_code: string; overrides: unknown; status_override: string | null; last_verified_at: string | null }>(
        `SELECT country_code, overrides, status_override, last_verified_at FROM platform.legislation_pack_overrides`,
      ).catch(() => ({ rows: [] as Array<{ country_code: string; overrides: unknown; status_override: string | null; last_verified_at: string | null }> }))
      const ovByCountry = new Map(ov.rows.map(r => [r.country_code, r]))
      const pendingCount = await pool.query<{ country_code: string; n: string }>(
        `SELECT country_code, COUNT(*) n FROM platform.legislation_proposals WHERE status = 'pending' GROUP BY country_code`,
      ).catch(() => ({ rows: [] as Array<{ country_code: string; n: string }> }))
      const pendingByCountry = new Map(pendingCount.rows.map(r => [r.country_code, Number(r.n)]))
      const data = Object.values(LEGISLATION_PACKS).map(p => {
        const o = ovByCountry.get(p.countryCode)
        const eff = applyPackOverride(p, o ? { overrides: o.overrides as Record<string, unknown>, status_override: o.status_override } : null)
        return {
          code: p.code, countryCode: p.countryCode, name: COUNTRY_LABELS[p.countryCode] ?? p.name,
          currency: eff.currency, status: eff.status, codeStatus: p.status,
          smigMensuel: eff.smigMensuel, labelCaisseSociale: eff.labelCaisseSociale, labelImpotSalaire: eff.labelImpotSalaire,
          hasOverride: !!o, lastVerifiedAt: o?.last_verified_at ?? null,
          pendingProposals: pendingByCountry.get(p.countryCode) ?? 0,
        }
      }).sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'active' ? -1 : 1))
      return reply.send({ data })
    },
  })

  // ── GET /platform/legislation-packs/:country — détail (code + surcharge) ───
  fastify.get('/legislation-packs/:country', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { country } = request.params as { country: string }
      const pack = Object.values(LEGISLATION_PACKS).find(p => p.countryCode === country.toUpperCase())
      if (!pack) return reply.status(404).send({ error: 'Pays non pris en charge' })
      const o = await pool.query<{ overrides: unknown; status_override: string | null; last_verified_at: string | null; verified_by: string | null; notes: string | null }>(
        `SELECT overrides, status_override, last_verified_at, verified_by, notes FROM platform.legislation_pack_overrides WHERE country_code = $1 LIMIT 1`,
        [country.toUpperCase()],
      ).catch(() => ({ rows: [] as Array<{ overrides: unknown; status_override: string | null; last_verified_at: string | null; verified_by: string | null; notes: string | null }> }))
      const row = o.rows[0]
      const eff = applyPackOverride(pack, row ? { overrides: row.overrides as Record<string, unknown>, status_override: row.status_override } : null)
      return reply.send({ data: { code: pack, effective: eff, override: row ?? null, name: COUNTRY_LABELS[pack.countryCode] ?? pack.name } })
    },
  })

  // ── PATCH /platform/legislation-packs/:country — surcharge manuelle ────────
  fastify.patch('/legislation-packs/:country', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { country } = request.params as { country: string }
      const cc = country.toUpperCase()
      if (!Object.values(LEGISLATION_PACKS).some(p => p.countryCode === cc)) {
        return reply.status(404).send({ error: 'Pays non pris en charge' })
      }
      const schema = z.object({
        overrides: z.record(z.string(), z.unknown()).optional(),
        statusOverride: z.enum(['active', 'stub']).nullable().optional(),
        notes: z.string().max(2000).nullable().optional(),
      }).strict()
      const parsed = schema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      const b = parsed.data
      await pool.query(
        `INSERT INTO platform.legislation_pack_overrides (country_code, overrides, status_override, notes, last_verified_at, verified_by, updated_at)
         VALUES ($1, COALESCE($2::jsonb,'{}'), $3, $4, now(), $5, now())
         ON CONFLICT (country_code) DO UPDATE SET
           overrides = COALESCE($2::jsonb, platform.legislation_pack_overrides.overrides),
           status_override = $3, notes = COALESCE($4, platform.legislation_pack_overrides.notes),
           last_verified_at = now(), verified_by = $5, updated_at = now()`,
        [cc, b.overrides ? JSON.stringify(b.overrides) : null, b.statusOverride ?? null, b.notes ?? null, request.user.email],
      )
      auditLogPlatform(request.user.sub, 'legislation.override_updated', 'legislation_pack', cc, { ...b }, request.ip)
      return reply.send({ data: { ok: true } })
    },
  })

  // ── GET /platform/legislation-proposals — propositions de la tâche planifiée ─
  fastify.get('/legislation-proposals', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { status = 'pending' } = request.query as { status?: string }
      const r = await pool.query(
        `SELECT id, country_code, summary, changes, source, status, created_at, reviewed_by, reviewed_at
           FROM platform.legislation_proposals WHERE status = $1 ORDER BY created_at DESC LIMIT 200`,
        [status],
      ).catch(() => ({ rows: [] }))
      return reply.send({ data: r.rows })
    },
  })

  // ── POST /platform/legislation-proposals — créer une proposition ───────────
  // Utilisé par la tâche planifiée (recherche de nouveautés légales) ET en manuel.
  fastify.post('/legislation-proposals', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const schema = z.object({
        countryCode: z.string().min(2).max(3),
        summary: z.string().min(1).max(2000),
        changes: z.record(z.string(), z.unknown()).optional(),
        source: z.string().max(1000).nullable().optional(),
      }).strict()
      const parsed = schema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      const b = parsed.data
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO platform.legislation_proposals (country_code, summary, changes, source)
         VALUES ($1, $2, COALESCE($3::jsonb,'{}'), $4) RETURNING id`,
        [b.countryCode.toUpperCase(), b.summary, b.changes ? JSON.stringify(b.changes) : null, b.source ?? null],
      )
      return reply.status(201).send({ data: { id: ins.rows[0]!.id } })
    },
  })

  // ── POST /platform/legislation-proposals/:id/approve — applique + valide ───
  fastify.post('/legislation-proposals/:id/approve', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const p = await pool.query<{ country_code: string; changes: unknown; status: string }>(
        `SELECT country_code, changes, status FROM platform.legislation_proposals WHERE id = $1 LIMIT 1`, [id],
      )
      const prop = p.rows[0]
      if (!prop) return reply.status(404).send({ error: 'Proposition introuvable' })
      if (prop.status !== 'pending') return reply.status(409).send({ error: `Proposition déjà ${prop.status}` })
      // Applique les changements { champ: { from, to } } → surcharge { champ: to }
      const ch = (prop.changes && typeof prop.changes === 'object' ? prop.changes as Record<string, { to?: unknown }> : {})
      const overrideValues: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(ch)) if (v && typeof v === 'object' && 'to' in v) overrideValues[k] = v.to
      await pool.query(
        `INSERT INTO platform.legislation_pack_overrides (country_code, overrides, last_verified_at, verified_by, updated_at)
         VALUES ($1, $2::jsonb, now(), $3, now())
         ON CONFLICT (country_code) DO UPDATE SET
           overrides = platform.legislation_pack_overrides.overrides || $2::jsonb,
           last_verified_at = now(), verified_by = $3, updated_at = now()`,
        [prop.country_code, JSON.stringify(overrideValues), request.user.email],
      )
      await pool.query(`UPDATE platform.legislation_proposals SET status = 'approved', reviewed_by = $2, reviewed_at = now() WHERE id = $1`, [id, request.user.email])
      auditLogPlatform(request.user.sub, 'legislation.proposal_approved', 'legislation_proposal', id, { country: prop.country_code, applied: overrideValues }, request.ip)
      return reply.send({ data: { ok: true } })
    },
  })

  // ── POST /platform/legislation-proposals/:id/reject ────────────────────────
  fastify.post('/legislation-proposals/:id/reject', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const r = await pool.query(`UPDATE platform.legislation_proposals SET status = 'rejected', reviewed_by = $2, reviewed_at = now() WHERE id = $1 AND status = 'pending'`, [id, request.user.email])
      if (r.rowCount === 0) return reply.status(404).send({ error: 'Proposition introuvable ou déjà traitée' })
      auditLogPlatform(request.user.sub, 'legislation.proposal_rejected', 'legislation_proposal', id, {}, request.ip)
      return reply.send({ data: { ok: true } })
    },
  })

  // ── GET /platform/tenants ─────────────────────────────────────────────────
  fastify.get('/tenants', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Liste tous les tenants' },
    handler: async (request, reply) => {
      const { page = '1', limit = '20', status } = request.query as Record<string, string>
      const offset = (parseInt(page) - 1) * parseInt(limit)
      const VALID_STATUSES = ['active', 'suspended', 'trial']
      const safeStatus = status && VALID_STATUSES.includes(status) ? status : null
      const params: unknown[] = [parseInt(limit), offset]
      const whereClause = safeStatus ? `WHERE t.status = $3` : ''
      if (safeStatus) params.push(safeStatus)
      const rows = await pool.query(
        `SELECT * FROM platform.tenants t ${whereClause}
         ORDER BY t.created_at DESC
         LIMIT $1 OFFSET $2`,
        params
      ).catch(async () => {
        return pool.query(
          `SELECT * FROM platform.tenants ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
          [parseInt(limit), offset]
        )
      })
      const total = await pool.query(`SELECT count(*) FROM platform.tenants`)
      // PLT-007 — enrichit chaque tenant avec ses compteurs RÉELS (utilisateurs +
      // employés actifs), comptés dans son schéma. N+1 borné (page paginée, peu
      // de tenants) ; tolérant aux schémas incomplets/manquants (→ 0).
      const tenants = rows.rows as Array<Record<string, unknown> & { schema_name?: string }>
      const counts = await Promise.all(tenants.map(async (t): Promise<{ user_count: number; employee_count: number }> => {
        const sc = t.schema_name
        if (!sc || !/^[a-z][a-z0-9_]{0,62}$/.test(sc)) return { user_count: 0, employee_count: 0 }
        const uc = await pool.query(`SELECT count(*)::int AS c FROM "${sc}".users`).catch(() => ({ rows: [{ c: 0 }] }))
        const ec = await pool.query(`SELECT count(*)::int AS c FROM "${sc}".employees WHERE is_active = true`).catch(() => ({ rows: [{ c: 0 }] }))
        return { user_count: uc.rows[0]?.c ?? 0, employee_count: ec.rows[0]?.c ?? 0 }
      }))
      // Affectation APRÈS les attentes : chaque ligne reçoit ses propres compteurs.
      tenants.forEach((t, i) => { Object.assign(t, counts[i]) })
      return reply.send({
        data: tenants,
        total: parseInt(total.rows[0]?.count ?? '0'),
        page: parseInt(page),
        limit: parseInt(limit),
      })
    },
  })

  // ── GET /platform/tenants/:id ─────────────────────────────────────────────
  fastify.get('/tenants/:id', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Détail d\'un tenant' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const res = await pool.query(
        `SELECT * FROM platform.tenants WHERE id = $1 LIMIT 1`, [id]
      )
      if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      return reply.send({ data: res.rows[0] })
    },
  })

  // ── POST /platform/tenants ────────────────────────────────────────────────
  // OWASP A07 — rate-limit anti-spam : création tenant = action très coûteuse
  // (provision schéma + seeds + envoi email) ET catastrophique en cas d'abus
  // (super_admin compromis pourrait créer des milliers de tenants fantômes).
  fastify.post('/tenants', {
    config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Créer un nouveau tenant CI' },
    handler: async (request, reply) => {
      // OWASP A03 (Injection) + A05 : validation Zod systématique
      const parsed = createTenantBodySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation échouée',
          issues: parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })),
        })
      }
      const body = parsed.data

      // Code partenaire : vérifié AVANT tout provisionnement (un refus ne doit
      // jamais laisser un tenant à moitié créé). Absent → aucune lecture.
      if (body.partnerCodeId && !(await isActivePartnerCode(pool, body.partnerCodeId))) {
        return reply.status(400).send({ error: PARTNER_CODE_REFUSED })
      }

      // Pipeline de provisionnement centralisé (service partagé avec le module
      // cabinet). Comportement identique à l'ancien handler inline.
      let created
      try {
        created = await createTenantWithSchema(pool, body, { logger: fastify.log })
      } catch (err) {
        if (err instanceof TenantSlugConflictError) {
          return reply.status(409).send({ error: err.message })
        }
        throw err
      }

      // OWASP A09 : trace de la création de tenant (action super_admin
      // catastrophique : ajout d'une organisation entière au système).
      auditLogPlatform(request.user.sub, 'tenant.created', 'tenant', created.id, {
        slug: created.slug, name: body.name, planType: created.planType,
        adminEmail: body.adminEmail,
        hasSubsidiaries: body.hasSubsidiaries ?? false,
        seedDemoData: body.seedDemoData ?? false,
        partnerCodeId: body.partnerCodeId ?? null,
      }, request.ip ?? null)

      return reply.status(201).send({
        data: { id: created.id, slug: created.slug, schemaName: created.schemaName, name: body.name, planType: created.planType },
        adminEmail:   body.adminEmail,
        // tempPassword volontairement retourné comme filet de sécurité si l'email
        // échoue (cf. CLAUDE.md). NE PAS dupliquer dans message ci-dessous —
        // le message ne doit pas véhiculer le secret en clair vers les logs HTTP.
        tempPassword: created.tempPassword,
        message: `Tenant "${body.name}" créé avec succès. Mot de passe transmis par email.`,
      })
    },
  })

  // ── PATCH /platform/tenants/:id ───────────────────────────────────────────
  fastify.patch('/tenants/:id', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Modifier un tenant' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      // OWASP A03 : UUID validation stricte avant UPDATE
      if (!UUID_RE.test(id)) {
        return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      }
      // OWASP A04-3 : valider les VALEURS avant tout UPDATE (quotas bornés,
      // enums status/plan_type, URL du logo). `.strict()` refuse les clés
      // inconnues plutôt que de les ignorer en silence.
      const parsedBody = tenantPatchBody.safeParse(request.body ?? {})
      if (!parsedBody.success) {
        return reply.status(400).send({
          error: 'Validation échouée',
          issues: parsedBody.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })),
        })
      }
      const body = parsedBody.data as Record<string, unknown>
      const allowed = ['name','plan_type','status','primary_color','secondary_color',
                       'logo_url','max_users','max_employees','trial_ends_at','city','sector',
                       'has_subsidiaries','payroll_mode','default_country_code',
                       // OWASP A07 — surcharge MFA durcissante par tenant (super_admin)
                       'mfa_required',
                       // IA — autoriser/refuser l'usage de la clé plateforme pour ce tenant
                       'ai_platform_key_enabled',
                       // Double validation des paiements (défaut actif ; désactivable
                       // pour un client à administrateur unique)
                       'payment_dual_approval',
                       // Code partenaire (attribution commerciale, vérifié ci-dessous)
                       'partner_code_id']
      const BOOL_FIELDS = ['mfa_required', 'ai_platform_key_enabled', 'payment_dual_approval']
      const sets: string[] = []
      const vals: unknown[] = []
      const modifiedFields: string[] = []
      let idx = 1
      for (const [k, v] of Object.entries(body)) {
        if (allowed.includes(k)) {
          // Champs booléens stricts (durcissement MFA, autorisation clé IA)
          const val = BOOL_FIELDS.includes(k)
            ? (v === true || v === 'true' || v === 1 || v === '1')
            : v
          sets.push(`${k} = $${idx++}`)
          vals.push(val)
          modifiedFields.push(k)
        }
      }
      // PLT-011 — changer le plan réajuste automatiquement maxUsers/maxEmployees
      // selon PLAN_DEFAULTS, SAUF si le client fournit des valeurs explicites.
      const planKey = typeof body.plan_type === 'string' ? body.plan_type : null
      const planDefaults = planKey ? PLAN_DEFAULTS?.[planKey] : undefined
      if (planDefaults) {
        if (!('max_users' in body))     { sets.push(`max_users = $${idx++}`);     vals.push(planDefaults.maxUsers);     modifiedFields.push('max_users') }
        if (!('max_employees' in body)) { sets.push(`max_employees = $${idx++}`); vals.push(planDefaults.maxEmployees); modifiedFields.push('max_employees') }
      }

      if (sets.length === 0) return reply.status(400).send({ error: 'Aucun champ valide' })

      // Code partenaire : seul un code existant ET actif se rattache ; null
      // détache. Vérifié avant tout effet de bord (multi-pays, UPDATE).
      if (typeof body.partner_code_id === 'string' && !(await isActivePartnerCode(pool, body.partner_code_id))) {
        return reply.status(400).send({ error: PARTNER_CODE_REFUSED })
      }

      // OWASP A04 (Insecure Design) : activer le multi-pays IMPOSE que le schéma
      // tenant porte déjà les colonnes/contraintes du workflow multi-filiales.
      // On (re)provisionne AVANT de basculer le flag — sinon un ancien tenant se
      // retrouverait avec has_subsidiaries=true mais des routes en erreur 500.
      // provisionTenantSchema est entièrement idempotent (CREATE/ALTER IF NOT EXISTS).
      if (body.has_subsidiaries === true) {
        const sres = await pool.query<{ schema_name: string | null }>(
          `SELECT schema_name FROM platform.tenants WHERE id = $1 LIMIT 1`, [id],
        )
        const schemaName = sres.rows[0]?.schema_name
        if (!schemaName) {
          return reply.status(409).send({
            error: 'Tenant mal provisionné (schema_name absent) — multi-pays non activable. Réparez via reset-admin.',
          })
        }
        try {
          await provisionTenantSchema(schemaName)
        } catch (err) {
          request.log.error({ err, tenantId: id, schemaName }, 'Échec provisionnement multi-pays — flag non basculé')
          return reply.status(500).send({
            error: 'Échec de la préparation du schéma multi-pays. Le tenant n\'a pas été modifié.',
          })
        }
        // OWASP A09 : trace l'événement structurel sensible (active le workflow paie).
        auditLogPlatform(request.user.sub, 'tenant.subsidiaries_enabled', 'tenant', id,
          { schemaName }, request.ip ?? null)
      }

      sets.push(`updated_at = now()`)
      vals.push(id)
      await pool.query(
        `UPDATE platform.tenants SET ${sets.join(', ')} WHERE id = $${idx}`,
        vals
      )

      // OWASP A09 : trace les modifications de tenant (changement de plan,
      // suspension, changement statut → impacts contractuels et conformité)
      auditLogPlatform(request.user.sub, 'tenant.updated', 'tenant', id, {
        modifiedFields,
        // Inclut les nouvelles valeurs pour status/plan_type qui sont les plus
        // sensibles (impact: bascule active↔suspended, downgrade de plan)
        newStatus:   typeof body.status === 'string' ? body.status : undefined,
        newPlanType: typeof body.plan_type === 'string' ? body.plan_type : undefined,
        newPartnerCodeId: 'partner_code_id' in body ? body.partner_code_id : undefined,
        // Contrôle de séparation des tâches sur les paiements : valeur tracée.
        newPaymentDualApproval: modifiedFields.includes('payment_dual_approval')
          ? vals[modifiedFields.indexOf('payment_dual_approval')]
          : undefined,
      }, request.ip ?? null)
      const res = await pool.query(`SELECT * FROM platform.tenants WHERE id = $1`, [id])
      return reply.send({ data: res.rows[0] })
    },
  })

  // ── GET /platform/tenants/:id/modules ─────────────────────────────────────
  // Carte complète des modules du tenant (résolue : surcharges + défauts).
  fastify.get('/tenants/:id/modules', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Modules activés d\'un tenant' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) {
        return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      }
      const res = await pool.query<{ enabled_modules: unknown }>(
        `SELECT enabled_modules FROM platform.tenants WHERE id = $1 LIMIT 1`, [id],
      ).catch(() => ({ rows: [] as Array<{ enabled_modules: unknown }> }))
      if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      return reply.send({
        data: {
          modules:  resolveEnabledModules(res.rows[0].enabled_modules),
          defaults: MODULE_DEFAULTS,
          keys:     MODULE_KEYS,
        },
      })
    },
  })

  // ── PUT /platform/tenants/:id/modules ─────────────────────────────────────
  // Active/désactive des modules pour UN tenant. Les clés non fournies ne sont
  // pas modifiées (merge jsonb). Action sensible → audit log obligatoire.
  fastify.put('/tenants/:id/modules', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Activer/désactiver les modules d\'un tenant' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) {
        return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      }
      // OWASP A03 — clés strictement bornées à la liste canonique des modules.
      const parsed = tenantModulesSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Modules invalides',
          issues: parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })),
        })
      }
      const res = await pool.query<{ id: string; enabled_modules: unknown }>(
        `UPDATE platform.tenants
            SET enabled_modules = COALESCE(enabled_modules, '{}'::jsonb) || $2::jsonb,
                updated_at = now()
          WHERE id = $1
          RETURNING id, enabled_modules`,
        [id, JSON.stringify(parsed.data.modules)],
      )
      if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      invalidateModulesCache()
      auditLogPlatform(request.user.sub, 'tenant.modules_updated', 'tenant', id,
        { modules: parsed.data.modules }, request.ip ?? null)
      return reply.send({
        data: { modules: resolveEnabledModules(res.rows[0].enabled_modules) },
        message: 'Modules mis à jour',
      })
    },
  })

  // ── POST /platform/tenants/modules-bulk ───────────────────────────────────
  // Applique les mêmes activations/désactivations à PLUSIEURS tenants — cas
  // d'usage : un ou plusieurs tenants clients d'un cabinet de recrutement
  // (agencyId = tous les tenants rattachés, ou tenantIds = sélection).
  fastify.post('/tenants/modules-bulk', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Modules en masse (tenants d\'un cabinet ou sélection)' },
    handler: async (request, reply) => {
      const parsed = modulesBulkSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Requête invalide',
          issues: parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })),
        })
      }
      const { agencyId, tenantIds = [], modules } = parsed.data

      // Cible = sélection explicite ∪ tenants actifs rattachés au cabinet.
      const targets = new Set<string>(tenantIds)
      if (agencyId) {
        const linked = await pool.query<{ tenant_id: string }>(
          `SELECT tenant_id FROM platform.agency_tenants
            WHERE agency_id = $1 AND detached_at IS NULL`,
          [agencyId],
        ).catch(() => ({ rows: [] as Array<{ tenant_id: string }> }))
        for (const r of linked.rows) targets.add(r.tenant_id)
      }
      if (targets.size === 0) {
        return reply.status(404).send({ error: 'Aucun tenant cible (cabinet sans tenant rattaché ?)' })
      }

      const results: Array<{ tenantId: string; ok: boolean }> = []
      for (const tenantId of targets) {
        const res = await pool.query(
          `UPDATE platform.tenants
              SET enabled_modules = COALESCE(enabled_modules, '{}'::jsonb) || $2::jsonb,
                  updated_at = now()
            WHERE id = $1 RETURNING id`,
          [tenantId, JSON.stringify(modules)],
        ).catch(() => ({ rows: [] as Array<{ id: string }> }))
        results.push({ tenantId, ok: !!res.rows[0] })
      }
      invalidateModulesCache()
      auditLogPlatform(request.user.sub, 'tenant.modules_bulk_updated', 'tenant', agencyId ?? null,
        { agencyId: agencyId ?? null, tenantCount: results.length, modules }, request.ip ?? null)
      return reply.send({
        data: results,
        updated: results.filter(r => r.ok).length,
        message: `Modules appliqués à ${results.filter(r => r.ok).length} tenant(s)`,
      })
    },
  })

  // ── POST /platform/tenants/:id/suspend ────────────────────────────────────
  // Mise hors ligne d'un tenant (et donc de ses filiales — même schéma) avec un
  // message affiché aux utilisateurs bloqués. Le message par défaut est la
  // variable système `offline_message_default` ; `offline_message_required`
  // (variable système) le rend obligatoire.
  fastify.post('/tenants/:id/suspend', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Mettre un tenant hors ligne (avec message)' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      // OWASP A03 — body optionnel validé strictement.
      const parsed = z.object({ message: z.string().max(2000).optional() })
        .safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Message hors-ligne invalide (2000 caractères max)' })
      }
      const policy = await getOfflineMessagePolicy(pool)
      const message = resolveOfflineMessage(parsed.data.message, policy)
      if (message === null) {
        return reply.status(400).send({
          error: 'Un message hors-ligne est obligatoire (politique plateforme). Renseignez-le ou définissez le message par défaut dans les paramètres.',
        })
      }
      const res = await pool.query(
        `UPDATE platform.tenants SET status = 'suspended', offline_message = $2, updated_at = now()
         WHERE id = $1 RETURNING id`,
        [id, message || null]
      ).catch(() =>
        // Repli pré-migration (colonne offline_message absente)
        pool.query(
          `UPDATE platform.tenants SET status = 'suspended', updated_at = now() WHERE id = $1 RETURNING id`, [id]
        )
      )
      if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      invalidateOfflineStatusCache()
      auditLogPlatform(
        (request.user as { sub: string }).sub, 'tenant.suspend', 'tenant', id,
        { offlineMessage: message }, request.ip ?? null,
      )
      return reply.send({ message: 'Tenant mis hors ligne', offlineMessage: message })
    },
  })

  // ── POST /platform/tenants/:id/reactivate ────────────────────────────────
  fastify.post('/tenants/:id/reactivate', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Réactiver un tenant' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const upd = await pool.query(
        `UPDATE platform.tenants SET status = 'active', offline_message = NULL, updated_at = now() WHERE id = $1`, [id]
      ).catch(() =>
        pool.query(
          `UPDATE platform.tenants SET status = 'active', updated_at = now() WHERE id = $1`, [id]
        )
      )
      if (upd.rowCount === 0) return reply.status(404).send({ error: 'Client introuvable' })
      invalidateOfflineStatusCache()
      auditLogPlatform(
        (request.user as { sub: string }).sub, 'tenant.reactivate', 'tenant', id,
        {}, request.ip ?? null,
      )
      return reply.send({ message: 'Tenant réactivé' })
    },
  })

  // ── GET /platform/tenants/:id/stats (onglet Données) ──────────────────────
  fastify.get('/tenants/:id/stats', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Statistiques d\'un tenant (employés, utilisateurs)' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const res = await pool.query<{ schema_name: string; max_users: number; max_employees: number }>(
        `SELECT schema_name, max_users, max_employees FROM platform.tenants WHERE id = $1 LIMIT 1`, [id],
      )
      const t = res.rows[0]
      if (!t) return reply.status(404).send({ error: 'Tenant introuvable' })
      const sc = t.schema_name
      const q = async (sql: string) =>
        (sc && /^[a-z][a-z0-9_]{0,62}$/.test(sc))
          ? ((await pool.query(sql.replace('{s}', sc)).catch(() => ({ rows: [{ c: 0 }] }))).rows[0]?.c ?? 0)
          : 0
      return reply.send({ data: {
        userCount:           await q(`SELECT count(*)::int AS c FROM "{s}".users`),
        employeeCount:       await q(`SELECT count(*)::int AS c FROM "{s}".employees`),
        activeEmployeeCount: await q(`SELECT count(*)::int AS c FROM "{s}".employees WHERE is_active = true`),
        payslipCount:        await q(`SELECT count(*)::int AS c FROM "{s}".pay_slips`),
        maxUsers: t.max_users, maxEmployees: t.max_employees,
      } })
    },
  })

  // ── DELETE /platform/tenants/:id (suppression définitive — onglet Données) ──
  // Destructif : DROP du schéma + suppression de la ligne. Exige la confirmation
  // du slug dans le body (confirmSlug) pour éviter toute suppression accidentelle.
  fastify.delete('/tenants/:id', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Supprimer définitivement un tenant (DROP schéma)' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      const body = (request.body ?? {}) as { confirmSlug?: string; exportConfirmed?: boolean }
      const res = await pool.query<{ schema_name: string; slug: string; name: string }>(
        `SELECT schema_name, slug, name FROM platform.tenants WHERE id = $1 LIMIT 1`, [id],
      )
      const t = res.rows[0]
      if (!t) return reply.status(404).send({ error: 'Tenant introuvable' })
      if (body.confirmSlug !== t.slug) {
        return reply.status(400).send({ error: `Confirmation requise : renvoyez confirmSlug="${t.slug}" pour supprimer définitivement ce tenant.` })
      }
      // Factures émises = pièces comptables à conserver (aucune cascade possible) :
      // refus AVANT toute destruction, sans quoi le schéma partirait et la ligne du
      // tenant resterait bloquée par la clé étrangère de platform.invoices.
      // Table absente (base jamais migrée pour la facturation) = aucune facture.
      const invoiced = await pool.query(`SELECT 1 FROM platform.invoices WHERE tenant_id = $1 LIMIT 1`, [id])
        .catch((err: unknown) => {
          if ((err as { code?: string }).code === '42P01') return { rows: [] }
          throw err
        })
      if (invoiced.rows.length > 0) {
        return reply.status(409).send({
          error: 'Ce tenant a des factures : elles doivent être conservées, il ne peut pas être supprimé. Désactivez sa facturation et mettez-le hors ligne à la place.',
          reason: 'has_invoices',
        })
      }
      // Restitution (loi CI 2013-450) : les données appartiennent au client.
      // La suppression exige d'avoir confirmé leur export (GET .../export),
      // contrôlé APRÈS les factures pour que le 409 comptable reste prioritaire.
      if (body.exportConfirmed !== true) {
        return reply.status(400).send({
          error: 'Exportez d\'abord les données du tenant (archive de restitution), puis confirmez l\'export avec exportConfirmed=true.',
          reason: 'export_not_confirmed',
        })
      }
      const sc = t.schema_name
      if (sc && /^[a-z][a-z0-9_]{0,62}$/.test(sc)) {
        await pool.query(`DROP SCHEMA IF EXISTS "${sc}" CASCADE`)
      }
      await pool.query(`DELETE FROM platform.tenants WHERE id = $1`, [id])
      invalidateOfflineStatusCache()
      auditLogPlatform((request.user as { sub: string }).sub, 'tenant.delete', 'tenant', id, { slug: t.slug, name: t.name, exportConfirmed: true }, request.ip ?? null)
      return reply.send({ message: `Tenant "${t.name}" supprimé définitivement.` })
    },
  })

  // ── GET /platform/tenants/:id/export (archive de restitution) ─────────────
  // Loi CI 2013-450 : en fin de contrat, le client (responsable du traitement)
  // récupère ses données. JSON en flux, toutes tables du schéma, un instantané ;
  // secrets exclus, valeurs chiffrées en clair, fichiers en taille + SHA-256
  // (ou base64 avec ?includeFiles=true). Détail des choix : tenant-export.ts.
  fastify.get('/tenants/:id/export', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Archive de restitution des données d\'un tenant (JSON)' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      const includeFiles = (request.query as { includeFiles?: string }).includeFiles === 'true'
      const res = await pool.query<Record<string, unknown>>(`SELECT * FROM platform.tenants WHERE id = $1 LIMIT 1`, [id])
      const t = res.rows[0]
      if (!t) return reply.status(404).send({ error: 'Tenant introuvable' })
      const sc = typeof t['schema_name'] === 'string' ? t['schema_name'] : ''
      const slug = typeof t['slug'] === 'string' ? t['slug'] : 'tenant'
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(sc)) return reply.status(409).send({ error: 'Schéma du tenant invalide : export impossible.' })
      let client: PoolClient
      try {
        client = await pool.connect()
      } catch (err) {
        request.log.error(err)
        return reply.status(503).send({ error: 'Base de données indisponible, réessayez.' })
      }
      auditLogPlatform((request.user as { sub: string }).sub, 'tenant.export', 'tenant', id, { slug, includeFiles }, request.ip ?? null)
      const conn = client
      const limits = {
        maxFileBytes: config.tenantExport.maxFileBytes,
        maxArchiveBytes: config.tenantExport.maxArchiveBytes,
      }
      async function* guarded(): AsyncGenerator<string> {
        let poisoned = false
        try {
          yield* streamTenantExport(conn as unknown as ExportClient, sc, { tenant: t ?? {}, includeFiles, ...limits })
        } catch (err) {
          // Le ROLLBACK du générateur a pu échouer lui aussi : on ne sait plus
          // dans quel état est la connexion.
          poisoned = true
          throw err
        } finally {
          // Ceinture et bretelles contre l'empoisonnement du pool : ROLLBACK sans
          // effet si la transaction est déjà terminée ; s'il échoue, la connexion
          // est détruite (release(true)) au lieu d'être rendue. Aucun SET
          // search_path n'est fait ici (noms qualifiés « schéma ». « table »).
          const ok = await conn.query('ROLLBACK').then(() => true, () => false)
          conn.release(poisoned || !ok ? true : undefined)
        }
      }
      const stream = Readable.from(guarded())
      stream.on('error', (err) => { request.log.error(err, 'export tenant interrompu') })
      return reply
        .header('Content-Type', 'application/json; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="restitution-${slug}-${new Date().toISOString().slice(0, 10)}.json"`)
        .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
        .send(stream)
    },
  })

  // ── GET /platform/tenants/:id/users (consultation — PLT-014) ──────────────
  // Lecture seule : email, rôle, statut, date création. Pas de création ici.
  fastify.get('/tenants/:id/users', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Lister les utilisateurs d\'un tenant (lecture)' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const res = await pool.query<{ schema_name: string }>(
        `SELECT schema_name FROM platform.tenants WHERE id = $1 LIMIT 1`, [id],
      )
      const t = res.rows[0]
      if (!t) return reply.status(404).send({ error: 'Tenant introuvable' })
      const sc = t.schema_name
      if (!sc || !/^[a-z][a-z0-9_]{0,62}$/.test(sc)) return reply.send({ data: [] })
      const users = await pool.query(
        `SELECT id, email, first_name, last_name, role, is_active, created_at, last_login_at
           FROM "${sc}".users ORDER BY created_at ASC`,
      ).catch(() => ({ rows: [] }))
      return reply.send({ data: users.rows })
    },
  })

  // ── PATCH /platform/tenants/:id/users/:userId (suspendre/réactiver — PLT-015) ──
  fastify.patch('/tenants/:id/users/:userId', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Activer/désactiver un utilisateur de tenant' },
    handler: async (request, reply) => {
      const { id, userId } = request.params as { id: string; userId: string }
      if (!UUID_RE.test(id) || !UUID_RE.test(userId)) {
        return reply.status(400).send({ error: 'id/userId invalides (UUID requis)' })
      }
      const { isActive } = (request.body ?? {}) as { isActive?: boolean }
      if (typeof isActive !== 'boolean') return reply.status(400).send({ error: 'isActive (boolean) requis' })
      const res = await pool.query<{ schema_name: string }>(
        `SELECT schema_name FROM platform.tenants WHERE id = $1 LIMIT 1`, [id],
      )
      const t = res.rows[0]
      if (!t) return reply.status(404).send({ error: 'Tenant introuvable' })
      const sc = t.schema_name
      if (!sc || !/^[a-z][a-z0-9_]{0,62}$/.test(sc)) return reply.status(400).send({ error: 'Schéma tenant invalide' })
      const upd = await pool.query(
        `UPDATE "${sc}".users SET is_active = $2, updated_at = now() WHERE id = $1 RETURNING id, email, is_active`,
        [userId, isActive],
      )
      if (!upd.rows[0]) return reply.status(404).send({ error: 'Utilisateur introuvable' })
      auditLogPlatform((request.user as { sub: string }).sub,
        isActive ? 'tenant.user.reactivate' : 'tenant.user.suspend', 'user', userId, { tenantId: id }, request.ip ?? null)
      return reply.send({ data: upd.rows[0] })
    },
  })

  // ── POST /platform/tenants/:id/reset-admin ───────────────────────────────
  // Body optionnel : { adminEmail, firstName, lastName } pour mode auto-réparation
  // (re-provisionne le schéma si manquant + crée l'admin si manquant).
  fastify.post('/tenants/:id/reset-admin', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Réinitialiser le mot de passe admin d\'un tenant (+ auto-repair si body fourni)' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const body = (request.body ?? {}) as { adminEmail?: string; firstName?: string; lastName?: string }
      const repairMode = Boolean(body.adminEmail && body.firstName && body.lastName)

      try {
        const res = await pool.query<{
          schema_name: string; name: string; slug: string; at_rate: string | null
          primary_color: string | null; city: string | null
        }>(
          `SELECT schema_name, name, slug, at_rate, primary_color, city FROM platform.tenants WHERE id = $1 LIMIT 1`, [id]
        )
        const tenant = res.rows[0]
        if (!tenant) return reply.status(404).send({ error: 'Tenant introuvable' })

        // Calculer schema_name effectif (auto-réparer si vide)
        let schemaName = tenant.schema_name
        if (!schemaName) {
          if (!repairMode) {
            request.log.error({ tenantId: id }, 'reset-admin: schema_name vide')
            return reply.status(409).send({
              error: 'Tenant mal provisionné : schema_name absent. Utilisez le mode réparation (fournir adminEmail/firstName/lastName).',
            })
          }
          schemaName = `tenant_${tenant.slug.replace(/[^a-z0-9_]/g, '_')}`
          await pool.query(`UPDATE platform.tenants SET schema_name = $1, updated_at = now() WHERE id = $2`, [schemaName, id])
          request.log.warn({ tenantId: id, schemaName }, 'reset-admin: schema_name réparé')
        }

        // Vérifier présence du schéma en base
        const schemaCheck = await pool.query<{ exists: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM information_schema.schemata WHERE schema_name = $1) AS exists`,
          [schemaName],
        )
        if (!schemaCheck.rows[0]?.exists) {
          if (!repairMode) {
            request.log.error({ tenantId: id, schemaName }, 'reset-admin: schéma absent en base')
            return reply.status(409).send({
              error: `Schéma "${schemaName}" introuvable. Utilisez le mode réparation (fournir adminEmail/firstName/lastName) pour le provisionner.`,
            })
          }
          request.log.warn({ schemaName }, 'reset-admin: provisionnement du schéma manquant')
          await provisionTenantSchema(schemaName)
          const atRate = tenant.at_rate ? parseFloat(tenant.at_rate) : 0.02
          await seedPayrollRulesCI(schemaName, atRate)
          await seedAbsenceTypesCI(schemaName)
        }

        // Chercher admin existant
        const adminRes = await pool.query<{ id: string; email: string }>(
          `SELECT id, email FROM "${schemaName}".users WHERE role = 'admin' LIMIT 1`
        )
        let admin = adminRes.rows[0]

        // Créer admin si absent (mode repair) — sinon 409
        if (!admin) {
          if (!repairMode) {
            return reply.status(409).send({
              error: 'Aucun utilisateur admin dans ce tenant. Utilisez le mode réparation pour en créer un.',
            })
          }
          const tempPassword = `CI_${randomBytes(6).toString('base64url').toUpperCase()}!`
          const passwordHash = await bcrypt.hash(tempPassword, 12)
          const inserted = await pool.query<{ id: string; email: string }>(
            `INSERT INTO "${schemaName}".users (email, password_hash, first_name, last_name, role, is_active)
             VALUES ($1, $2, $3, $4, 'admin', true)
             RETURNING id, email`,
            [body.adminEmail!.toLowerCase(), passwordHash, body.firstName!, body.lastName!],
          )
          admin = inserted.rows[0]!
          request.log.warn({ tenantId: id, email: admin.email }, 'reset-admin: admin créé via mode réparation')
          // Fiche employé « à compléter » liée (ou fiche existante de même email).
          await ensureAdminEmployeeRecord(pool, schemaName, admin.email)

          sendPasswordResetEmail({
            to: admin.email, firstName: body.firstName!, tempPassword,
            loginUrl: `${config.appUrl}/login`,
            tenantName: tenant.name,
            primaryColor: tenant.primary_color ?? '#E85D04',
            tenantCity: tenant.city,
          }).catch(err => request.log.warn({ err }, 'reset-admin: envoi email échoué (non bloquant)'))

          return reply.send({ adminEmail: admin.email, tempPassword, tenantName: tenant.name, repaired: true })
        }

        // Cas nominal : reset password d'un admin existant
        const tempPassword = `CI_${randomBytes(6).toString('base64url').toUpperCase()}!`
        const passwordHash = await bcrypt.hash(tempPassword, 12)
        await pool.query(
          `UPDATE "${schemaName}".users SET password_hash = $1, is_active = true, last_login_at = NULL, updated_at = now() WHERE id = $2`,
          [passwordHash, admin.id]
        )

        sendPasswordResetEmail({
          to:           admin.email,
          firstName:    admin.email.split('@')[0] ?? 'Admin',
          tempPassword,
          loginUrl:     `${config.appUrl}/login`,
          tenantName:   tenant.name,
          primaryColor: tenant.primary_color ?? '#E85D04',
          tenantCity:   tenant.city,
        }).catch(err => request.log.warn({ err }, 'reset-admin: envoi email échoué (non bloquant)'))

        return reply.send({ adminEmail: admin.email, tempPassword, tenantName: tenant.name })
      } catch (err) {
        request.log.error({ err, tenantId: id, repairMode }, 'reset-admin: erreur interne')
        return reply.status(500).send({
          error: 'Erreur interne lors de la réinitialisation. Consultez les logs API.',
        })
      }
    },
  })

  // ── GET /platform/tenants/:id/admin-status ────────────────────────────────
  fastify.get('/tenants/:id/admin-status', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Diagnostic admin d\'un tenant' },
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const tenantRes = await pool.query<{ schema_name: string; name: string }>(
        `SELECT schema_name, name FROM platform.tenants WHERE id = $1 LIMIT 1`, [id]
      )
      const tenant = tenantRes.rows[0]
      if (!tenant) return reply.status(404).send({ error: 'Tenant introuvable' })

      try {
        const adminRes = await pool.query(
          `SELECT id, email, is_active, mfa_enabled,
                  (password_hash IS NOT NULL AND password_hash != '') AS has_hash
           FROM "${tenant.schema_name}".users WHERE role = 'admin' LIMIT 1`
        )
        return reply.send({
          schemaExists: true,
          tenantName: tenant.name,
          adminUser: adminRes.rows[0] ?? null,
        })
      } catch {
        return reply.send({ schemaExists: false, tenantName: tenant.name, adminUser: null })
      }
    },
  })

  // ── GET /platform/settings ───────────────────────────────────────────────
  fastify.get('/settings', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Paramètres plateforme' },
    handler: async (_request, reply) => {
      // Retourner les settings stockés + infos de la plateforme
      const res = await pool.query(
        `SELECT * FROM platform.platform_settings ORDER BY created_at ASC LIMIT 1`
      ).catch(async () => {
        // Table n'existe pas encore, la créer
        await pool.query(`
          CREATE TABLE IF NOT EXISTS platform.platform_settings (
            id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            app_name        varchar(100) DEFAULT 'NexusRH',
            app_url         varchar(255) DEFAULT 'http://localhost:3001',
            support_email   varchar(255) DEFAULT 'waopron@openlabconsulting.com',
            support_phone   varchar(30)  DEFAULT '+225 07 49 43 92 03',
            logo_url        text,
            favicon_url     text,
            primary_color   varchar(7)   DEFAULT '#E85D04',
            maintenance_mode boolean      DEFAULT false,
            allow_new_tenants boolean     DEFAULT true,
            max_tenants     int          DEFAULT 9999,
            smtp_host       varchar(255),
            smtp_port       int,
            smtp_user       varchar(255),
            default_trial_days int       DEFAULT 30,
            ai_model        varchar(100) DEFAULT '${DEFAULT_CLAUDE_MODEL}',
            ai_enabled      boolean      DEFAULT true,
            legal_name      varchar(255) DEFAULT 'OpenLab Consulting',
            legal_address   text         DEFAULT 'Cocody, Rivièra Faya Lauriers 8, Abidjan',
            mfa_required_super_admin  boolean NOT NULL DEFAULT false,
            mfa_required_tenant_users boolean NOT NULL DEFAULT false,
            password_max_age_days     int     NOT NULL DEFAULT 30,
            password_history_count    int     NOT NULL DEFAULT 5,
            breach_check_enabled      boolean NOT NULL DEFAULT true,
            lockout_enabled           boolean NOT NULL DEFAULT true,
            lockout_max_attempts      int     NOT NULL DEFAULT 5,
            lockout_window_minutes    int     NOT NULL DEFAULT 15,
            lockout_duration_minutes  int     NOT NULL DEFAULT 15,
            offline_message_default   text    NOT NULL DEFAULT 'Ce site est temporairement hors service. Veuillez contacter votre administrateur.',
            offline_message_required  boolean NOT NULL DEFAULT true,
            created_at      timestamptz  NOT NULL DEFAULT now(),
            updated_at      timestamptz  NOT NULL DEFAULT now()
          )
        `)
        await pool.query(`INSERT INTO platform.platform_settings DEFAULT VALUES ON CONFLICT DO NOTHING`)
        return pool.query(`SELECT * FROM platform.platform_settings ORDER BY created_at ASC LIMIT 1`)
      })

      const settings = res.rows[0] ?? {}
      return reply.send({
        data: {
          ...settings,
          aiConfigured: !!config.ai.apiKey,
          smtpConfigured: !!config.smtp.user,
          version: '1.0.0',
          environment: config.env,
        }
      })
    },
  })

  // ── PATCH /platform/settings ──────────────────────────────────────────────
  fastify.patch('/settings', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Mettre à jour les paramètres plateforme' },
    handler: async (request, reply) => {
      const body = request.body as Record<string, unknown>
      const allowed = [
        'app_name','support_email','support_phone','logo_url','favicon_url',
        'primary_color','maintenance_mode','allow_new_tenants','max_tenants',
        'default_trial_days','ai_enabled','legal_name','legal_address',
        // ── Politique de sécurité paramétrable (OWASP A07) ──
        'mfa_required_super_admin','mfa_required_tenant_users',
        'password_max_age_days','password_history_count','breach_check_enabled',
        'lockout_enabled','lockout_max_attempts','lockout_window_minutes','lockout_duration_minutes',
        // ── Mise hors ligne (variable système : message + caractère obligatoire) ──
        'offline_message_default','offline_message_required',
        // ── Modèle IA auto-hébergé (dernier recours de l'assistante) ──
        // Réservé au super_admin : l'adresse décide où partent les questions
        // RH envoyées au modèle (A10). Un tenant n'y touche jamais.
        'ai_local_api_url','ai_local_model','ai_local_label',
      ]
      // OWASP A03 — coercition de type avant écriture (les toggles/nombres
      // arrivent parfois en string depuis le frontend). Les booleans/ints sont
      // normalisés ; les bornes des durées/historique sont contraintes.
      const BOOL_FIELDS = new Set([
        'maintenance_mode','allow_new_tenants','ai_enabled',
        'mfa_required_super_admin','mfa_required_tenant_users','breach_check_enabled',
        'lockout_enabled','offline_message_required',
      ])
      const INT_FIELDS = new Set(['max_tenants','default_trial_days','password_max_age_days','password_history_count',
        'lockout_max_attempts','lockout_window_minutes','lockout_duration_minutes'])
      const sets: string[] = []
      const vals: unknown[] = []
      let idx = 1
      for (const [k, rawV] of Object.entries(body)) {
        if (!allowed.includes(k)) continue
        let v: unknown = rawV
        if (BOOL_FIELDS.has(k)) {
          v = rawV === true || rawV === 'true' || rawV === 1 || rawV === '1'
        } else if (INT_FIELDS.has(k)) {
          const n = typeof rawV === 'number' ? rawV : parseInt(String(rawV), 10)
          if (!Number.isFinite(n) || n < 0) continue
          // bornes raisonnables : durée de vie ≤ 3650 j, historique ≤ 50
          if (k === 'password_max_age_days') v = Math.min(n, 3650)
          else if (k === 'password_history_count') v = Math.min(n, 50)
          else v = n
        } else if (k === 'ai_local_api_url') {
          // Vider le champ désactive le repli ; sinon l'URL doit être utilisable,
          // faute de quoi l'assistante répondrait 503 sans qu'on sache pourquoi.
          const raw = settingText(rawV).trim()
          if (raw) {
            // OWASP A10 — refus AU MOMENT DE L'ÉCRITURE, avec le motif exact :
            // un hôte interne non déclaré par l'exploitant ferait de cet écran
            // un scanner du réseau du cluster (cf. verifierAdresseModele).
            const verdict = await verifierAdresseModele(raw)
            if (!verdict.ok) return reply.status(400).send({ error: verdict.raison })
          }
          v = raw || null
        } else if (k === 'ai_local_model' || k === 'ai_local_label') {
          v = settingText(rawV).trim().slice(0, k === 'ai_local_label' ? 60 : 100) || null
        } else if (k === 'offline_message_default') {
          // OWASP A03 — texte libre borné (affiché tel quel, jamais interprété)
          v = settingText(rawV).slice(0, 2000)
        }
        sets.push(`${k} = $${idx++}`); vals.push(v)
      }
      if (!sets.length) return reply.status(400).send({ error: 'Aucun champ valide' })
      sets.push(`updated_at = now()`)

      // Singleton : garantir l'unique ligne sans en créer de doublon (index unique
      // sur `singleton`). Repli sur DEFAULT VALUES si l'index n'existe pas encore.
      await pool.query(
        `INSERT INTO platform.platform_settings (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING`
      ).catch(() => pool.query(
        `INSERT INTO platform.platform_settings DEFAULT VALUES ON CONFLICT DO NOTHING`
      ).catch(() => null))

      await pool.query(
        `UPDATE platform.platform_settings SET ${sets.join(', ')} WHERE id = (SELECT id FROM platform.platform_settings ORDER BY created_at ASC LIMIT 1)`,
        vals
      )
      if ('maintenance_mode' in body) maintenanceCache.invalidate()
      return reply.send({ success: true })
    },
  })

  // ── GET /platform/logs ────────────────────────────────────────────────────
  fastify.get('/logs', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Logs d\'activité plateforme' },
    handler: async (request, reply) => {
      const { limit = '50', page = '1', tenant_id } = request.query as Record<string, string>
      const lim = Math.min(Math.max(parseInt(limit) || 50, 1), 200)
      const pg = Math.max(parseInt(page) || 1, 1)
      const offset = (pg - 1) * lim
      // Les actions « tenant » stockent l'id du tenant dans entity_id → jointure
      // sur entity_id pour récupérer le nom du tenant (PLT-018).
      const where: string[] = []
      const params: unknown[] = []
      let idx = 1
      if (tenant_id) { where.push(`al.entity_id = $${idx++}`); params.push(tenant_id) }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      // Pagination en une seule requête : on lit lim+1 lignes → la présence de
      // la (lim+1)e indique qu'il reste une page suivante (hasMore).
      const res = await pool.query(
        `SELECT al.*, al.entity AS entity_type, t.name AS tenant_name
           FROM platform.audit_log al
           LEFT JOIN platform.tenants t ON t.id = al.entity_id
           ${whereSql}
           ORDER BY al.created_at DESC
           LIMIT $${idx++} OFFSET $${idx}`,
        [...params, lim + 1, offset],
      ).catch(() => ({ rows: [] }))
      const hasMore = res.rows.length > lim
      const data = hasMore ? res.rows.slice(0, lim) : res.rows
      return reply.send({ data, meta: { page: pg, limit: lim, hasMore } })
    },
  })

  // ── GET /platform/legal-constants — Store de Lois ────────────────────────
  fastify.get('/legal-constants', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Constantes légales par pays (Store de Lois)' },
    handler: async (_request, reply) => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS platform.legal_constants (
          id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          country     varchar(5) NOT NULL DEFAULT 'CI',
          version     varchar(20) NOT NULL DEFAULT '2024',
          effective   date NOT NULL DEFAULT CURRENT_DATE,
          constants   jsonb NOT NULL DEFAULT '{}',
          is_active   boolean NOT NULL DEFAULT true,
          notes       text,
          created_at  timestamptz NOT NULL DEFAULT now(),
          updated_at  timestamptz NOT NULL DEFAULT now(),
          UNIQUE (country, version)
        )
      `).catch(() => null)

      // ITS — réforme de l'ordonnance n° 2023-719 (en vigueur au 01/01/2024) :
      // barème sur 100 % du brut imposable (abattement supprimé, CNPS non
      // déduite), puis RICF de 5 500 FCFA par demi-part au-delà de 1 part,
      // plafond 5 parts (44 000 FCFA).
      const itsConstants2024 = {
        ABATTEMENT_ITS: 0,
        TRANCHES_ITS: [
          { max: 75000, taux: 0.00 },
          { max: 240000, taux: 0.16 },
          { max: 800000, taux: 0.21 },
          { max: 2400000, taux: 0.24 },
          { max: 8000000, taux: 0.28 },
          { max: null, taux: 0.32 },
        ],
        RICF_PAR_DEMI_PART: 5500,
        RICF_PLAFOND_PARTS: 5,
        RICF_MAX: 44000,
      }
      // Seed CI 2024 si absent. Migrations idempotentes d'une ligne existante,
      // chacune limitée aux clés erronées — les autres constantes éventuellement
      // surchargées par le super_admin sont gardées :
      //  - ancien régime ITS (abattement 15 %, crédits marié/enfants) → ITS 2024 ;
      //  - congés à 2,5 j/mois → 2,2 j ouvrables / mois (CT art. 25.1) ;
      //  - plafonds CNPS périmés (1 647 315 / 70 000) → 3 375 000 / 75 000,
      //    en vigueur au 01/01/2023 (communiqué CNPS, décret n° 2022-986) ;
      //    seules les valeurs encore égales aux anciennes sont remplacées.
      await pool.query(`
        INSERT INTO platform.legal_constants (country, version, effective, constants, notes)
        VALUES ('CI', '2024', '2024-01-01', $1, 'Constantes légales CI 2024 — CNPS + ITS/DGI + Code du Travail')
        ON CONFLICT (country, version) DO UPDATE
          SET constants = CASE
                  WHEN platform.legal_constants.constants->>'ABATTEMENT_ITS' = '0.15'
                  THEN (platform.legal_constants.constants
                    - 'CREDIT_IMPOT_MARIE' - 'CREDIT_IMPOT_1ENFANT'
                    - 'CREDIT_IMPOT_2ENFANTS' - 'CREDIT_IMPOT_3ENFANTS_PLUS') || $2::jsonb
                  ELSE platform.legal_constants.constants
                END
                || CASE
                  WHEN platform.legal_constants.constants->'CONGES_JOURS_PAR_MOIS' = '2.5'::jsonb
                  THEN $3::jsonb ELSE '{}'::jsonb
                END
                || CASE
                  WHEN platform.legal_constants.constants->'PLAFOND_CNPS_RETRAITE_MENSUEL' = '1647315'::jsonb
                  THEN '{"PLAFOND_CNPS_RETRAITE_MENSUEL": 3375000}'::jsonb ELSE '{}'::jsonb
                END
                || CASE
                  WHEN platform.legal_constants.constants->'PLAFOND_CNPS_AT_PF_MENSUEL' = '70000'::jsonb
                  THEN '{"PLAFOND_CNPS_AT_PF_MENSUEL": 75000}'::jsonb ELSE '{}'::jsonb
                END,
              updated_at = NOW()
          WHERE platform.legal_constants.constants->>'ABATTEMENT_ITS' = '0.15'
             OR platform.legal_constants.constants->'CONGES_JOURS_PAR_MOIS' = '2.5'::jsonb
             OR platform.legal_constants.constants->'PLAFOND_CNPS_RETRAITE_MENSUEL' = '1647315'::jsonb
             OR platform.legal_constants.constants->'PLAFOND_CNPS_AT_PF_MENSUEL' = '70000'::jsonb
      `, [JSON.stringify({
          SMIG_MENSUEL: 75000,
          SMIG_HORAIRE: 433,
          PLAFOND_CNPS_AT_PF_MENSUEL: 75000,         // communiqué CNPS 01/2023 (= SMIG)
          PLAFOND_CNPS_RETRAITE_MENSUEL: 3375000,    // 45 × SMIG, depuis le 01/01/2023
          TAUX_CNPS_RETRAITE_SAL: 0.063,
          TAUX_CNPS_RETRAITE_PAT: 0.077,
          TAUX_CNPS_PF_PAT: 0.050,
          TAUX_CNPS_MATERNITE_PAT: 0.0075,
          TAUX_CNPS_AT_COMMERCE: 0.020,
          TAUX_CNPS_AT_BTP: 0.030,
          TAUX_CNPS_AT_INDUSTRIE: 0.040,
          TAUX_CNPS_AT_EXTRACTION: 0.050,
          CONGES_JOURS_PAR_MOIS: 2.2,   // CT art. 25.1 : 2,2 j ouvrables / mois
          CONTRIBUTION_FDFP: 0.004,
          ...itsConstants2024,
        }), JSON.stringify(itsConstants2024), JSON.stringify({ CONGES_JOURS_PAR_MOIS: 2.2 })]).catch(() => null)

      const res = await pool.query(
        `SELECT * FROM platform.legal_constants ORDER BY country, version DESC`
      ).catch(() => ({ rows: [] }))
      return reply.send({ data: res.rows })
    },
  })

  // PATCH /platform/legal-constants/:country/:version — mise à jour SMIG et constants
  fastify.patch('/legal-constants/:country/:version', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Mettre à jour les constantes légales (Store de Lois)' },
    handler: async (request, reply) => {
      const { country, version } = request.params as { country: string; version: string }
      // OWASP A03 — `constants` DOIT être un objet ; sans garde, un corps invalide
      // (constants absent) faisait planter `constants['SMIG_MENSUEL']` → 500.
      const body = (request.body ?? {}) as { constants?: unknown; notes?: string; effective?: string }
      if (typeof body.constants !== 'object' || body.constants === null || Array.isArray(body.constants)) {
        return reply.status(400).send({ error: 'Corps invalide : « constants » (objet) requis' })
      }
      const constants = body.constants as Record<string, unknown>
      const { notes, effective } = body

      await pool.query(`
        CREATE TABLE IF NOT EXISTS platform.legal_constants (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          country varchar(5) NOT NULL DEFAULT 'CI', version varchar(20) NOT NULL DEFAULT '2024',
          effective date NOT NULL DEFAULT CURRENT_DATE, constants jsonb NOT NULL DEFAULT '{}',
          is_active boolean NOT NULL DEFAULT true, notes text,
          created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
          UNIQUE (country, version)
        )
      `).catch(() => null)

      await pool.query(
        `INSERT INTO platform.legal_constants (country, version, effective, constants, notes)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (country, version) DO UPDATE SET
           constants = EXCLUDED.constants, notes = EXCLUDED.notes,
           effective = EXCLUDED.effective, updated_at = now()`,
        [country, version, effective ?? new Date().toISOString().split('T')[0], JSON.stringify(constants), notes ?? null]
      )

      // Propager le nouveau SMIG à tous les tenants actifs (audit log)
      if (constants['SMIG_MENSUEL']) {
        await pool.query(
          `INSERT INTO platform.audit_log (action, entity, changes)
           VALUES ('LEGAL_UPDATE', 'legal_constants', $1)`,
          [JSON.stringify({ country, version, smig: constants['SMIG_MENSUEL'], updatedAt: new Date() })]
        ).catch(() => null)
      }

      return reply.send({ success: true, message: `Constantes ${country} ${version} mises à jour` })
    },
  })

  // GET /platform/country-configs — Multi-législatif : configurations par pays
  // Lecture ouverte aux super_admin + admins/RH tenant (catalogue pays non sensible).
  fastify.get('/country-configs', {
    preHandler: [fastify.authorize('super_admin', 'admin', 'hr_manager', 'hr_officer')],
    schema: { tags: ['platform'], summary: 'Configurations multi-pays (UEMOA/OHADA)' },
    handler: async (_request, reply) => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS platform.country_configs (
          id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          country_code varchar(5) NOT NULL UNIQUE,
          country_name varchar(100) NOT NULL,
          currency     varchar(5) NOT NULL DEFAULT 'XOF',
          timezone     varchar(50) NOT NULL DEFAULT 'Africa/Abidjan',
          payroll_engine varchar(30) NOT NULL DEFAULT 'ci_2024',
          is_active    boolean NOT NULL DEFAULT false,
          config       jsonb NOT NULL DEFAULT '{}',
          created_at   timestamptz NOT NULL DEFAULT now()
        )
      `).catch(() => null)

      // Tous les packs législatifs supportés par la plateforme (UEMOA + CEMAC + NGA).
      // is_active=true pour visibilité commerciale ; le statut technique du moteur
      // de paie reste géré dans legislation-packs.ts (status: active/stub).
      // DO UPDATE permet d'activer rétroactivement les pays seedés à false.
      await pool.query(`
        INSERT INTO platform.country_configs
          (country_code, country_name, currency, timezone, payroll_engine, is_active, config)
        VALUES
          ('CI','Côte d''Ivoire','XOF','Africa/Abidjan','ci_2024',true,'{"smig":75000,"cnpsRetraite":0.063,"itsAbattement":0,"zone":"UEMOA"}'),
          ('SN','Sénégal','XOF','Africa/Dakar','sn_2024',true,'{"smig":69120,"ipresRetraite":0.056,"cfceTaux":0.08,"zone":"UEMOA"}'),
          ('BJ','Bénin','XOF','Africa/Porto-Novo','bj_2024',true,'{"smig":52000,"cnssRetraite":0.036,"zone":"UEMOA"}'),
          ('TG','Togo','XOF','Africa/Lome','tg_2024',true,'{"smig":35000,"cnavsRetraite":0.04,"zone":"UEMOA"}'),
          ('BF','Burkina Faso','XOF','Africa/Ouagadougou','bf_2024',true,'{"smig":34664,"cnssRetraite":0.055,"zone":"UEMOA"}'),
          ('ML','Mali','XOF','Africa/Bamako','ml_2024',true,'{"smig":40000,"inpsRetraite":0.037,"zone":"UEMOA"}'),
          ('NE','Niger','XOF','Africa/Niamey','ne_2024',true,'{"smig":30047,"cnssRetraite":0.052,"zone":"UEMOA"}'),
          ('CM','Cameroun','XAF','Africa/Douala','cm_2024',true,'{"smig":36270,"cnpsRetraite":0.042,"zone":"CEMAC"}'),
          ('TD','Tchad','XAF','Africa/Ndjamena','td_2024',true,'{"smig":60000,"cnpsRetraite":0.035,"zone":"CEMAC"}'),
          ('NG','Nigeria','NGN','Africa/Lagos','ng_2024',true,'{"smig":70000,"pensionEmployee":0.08,"zone":"ECOWAS"}'),
          ('GH','Ghana','GHS','Africa/Accra','gh_2024',true,'{"smig":480,"ssnitEmployee":0.055,"zone":"ECOWAS"}')
        ON CONFLICT (country_code) DO UPDATE SET
          is_active = EXCLUDED.is_active,
          currency = EXCLUDED.currency,
          timezone = EXCLUDED.timezone,
          payroll_engine = EXCLUDED.payroll_engine,
          config = EXCLUDED.config
      `).catch(() => null)

      const res = await pool.query(`SELECT * FROM platform.country_configs ORDER BY is_active DESC, country_name`).catch(() => ({ rows: [] }))
      // Le SMIG affiché vient du pack de législation (source de vérité de la paie),
      // jamais de la valeur figée dans config : sinon la plateforme montre un SMIG
      // différent de celui réellement appliqué (ex. SN 69 120 vs 64 710, TG 35 000 vs 52 500).
      const rows = (res.rows as Array<{ country_code: string; config: Record<string, unknown> | null }>).map((row) => {
        const pack = getPackByCountry(ISO2_TO_ISO3[row.country_code] ?? row.country_code)
        return pack ? { ...row, config: { ...(row.config ?? {}), smig: pack.smigMensuel } } : row
      })
      return reply.send({ data: rows })
    },
  })

  // ── GET /platform/dashboard ───────────────────────────────────────────────
  fastify.get('/dashboard', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'KPIs plateforme' },
    handler: async (request, reply) => {
      // PLT-022 — MRR estimé (FCFA) lu des prix saisis dans platform.plan_offers ;
      // null tant qu'aucun prix n'est renseigné (aucun chiffre inventé).
      const stats = await pool.query(`
        SELECT
          count(*) FILTER (WHERE status = 'active') AS active_count,
          count(*) FILTER (WHERE status = 'trial')  AS trial_count,
          count(*) FILTER (WHERE status = 'suspended') AS suspended_count,
          count(*) AS total_count
        FROM platform.tenants
      `)
      const row = stats.rows[0]
      let estimatedMrr: number | null = null
      try {
        const offers = await listPlanOffers() // garantit aussi le schéma plateforme
        const tiers = await listEnterpriseTiers()
        const subs = await listBilledSubscriptions()
        estimatedMrr = estimateMrr(subs, offers, tiers)
      } catch (err) {
        request.log.warn({ err }, 'dashboard: revenu estimé indisponible')
      }
      // PLT-021 — croissance : nb de tenants créés par mois sur 12 mois glissants.
      const growth = await pool.query<{ period: string; count: string }>(`
        SELECT to_char(m.month, 'YYYY-MM') AS period, count(t.id) AS count
          FROM generate_series(
                 date_trunc('month', now()) - interval '11 months',
                 date_trunc('month', now()),
                 interval '1 month') AS m(month)
          LEFT JOIN platform.tenants t ON date_trunc('month', t.created_at) = m.month
         GROUP BY m.month ORDER BY m.month ASC
      `).catch(() => ({ rows: [] as { period: string; count: string }[] }))
      // PLT-019 — trials expirant sous 7 jours (alerte dashboard super_admin).
      const expiring = await pool.query<{ id: string; name: string; slug: string; trial_ends_at: string }>(`
        SELECT id, name, slug, trial_ends_at
          FROM platform.tenants
         WHERE status = 'trial' AND trial_ends_at IS NOT NULL
           AND trial_ends_at >= now() AND trial_ends_at < now() + interval '7 days'
         ORDER BY trial_ends_at ASC
      `).catch(() => ({ rows: [] as { id: string; name: string; slug: string; trial_ends_at: string }[] }))
      return reply.send({
        data: {
          activeCount:    parseInt(row?.active_count ?? '0'),
          trialCount:     parseInt(row?.trial_count ?? '0'),
          suspendedCount: parseInt(row?.suspended_count ?? '0'),
          totalCount:     parseInt(row?.total_count ?? '0'),
          estimatedMrr,
          expiringTrials: expiring.rows.map(r => ({
            id: r.id, name: r.name, slug: r.slug, trialEndsAt: r.trial_ends_at,
          })),
          growth: growth.rows.map(r => ({ period: r.period, count: parseInt(r.count, 10) })),
        },
      })
    },
  })

  // ── GET /platform/ai-usage ────────────────────────────────────────────────
  // Conso de tokens IA par tenant SUR LA CLÉ PLATEFORME (clé générale du
  // super_admin). N'inclut JAMAIS les tenants qui utilisent leur propre clé
  // (ils la paient directement). Coût estimé via le catalogue platform.ai_models
  // (tarifs/1M tokens paramétrables) quand le modèle y figure.
  fastify.get('/ai-usage', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Conso tokens IA par tenant (clé plateforme)' },
    handler: async (request, reply) => {
      const { month } = request.query as Record<string, string>
      // Filtre mois optionnel (YYYY-MM) ; défaut = tous les mois cumulés.
      const monthOk = typeof month === 'string' && /^\d{4}-\d{2}$/.test(month)
      const params: unknown[] = []
      let whereMonth = ''
      if (monthOk) {
        params.push(`${month}-01`)
        whereMonth = `WHERE u.period_month = $1::date`
      }
      const res = await pool.query(`
        SELECT
          u.schema_name,
          u.tenant_id,
          t.name  AS tenant_name,
          t.slug  AS tenant_slug,
          u.provider,
          u.model,
          to_char(u.period_month, 'YYYY-MM') AS period,
          u.input_tokens,
          u.output_tokens,
          u.calls,
          m.input_cost_per_1m_eur,
          m.output_cost_per_1m_eur,
          ROUND(
            (u.input_tokens::numeric  / 1000000) * COALESCE(m.input_cost_per_1m_eur, 0)
          + (u.output_tokens::numeric / 1000000) * COALESCE(m.output_cost_per_1m_eur, 0)
          , 4) AS est_cost_eur
        FROM platform.ai_usage u
        LEFT JOIN platform.tenants  t ON t.id = u.tenant_id
        LEFT JOIN platform.ai_models m ON m.provider = u.provider AND m.model_id = u.model
        ${whereMonth}
        ORDER BY u.period_month DESC, (u.input_tokens + u.output_tokens) DESC
        LIMIT 1000
      `, params).catch(() => ({ rows: [] as Record<string, unknown>[] }))

      // Agrégat global (totaux) pour l'en-tête de la vue.
      const totals = res.rows.reduce(
        (acc, r) => {
          acc.inputTokens  += Number(r.input_tokens ?? 0)
          acc.outputTokens += Number(r.output_tokens ?? 0)
          acc.calls        += Number(r.calls ?? 0)
          acc.estCostEur   += Number(r.est_cost_eur ?? 0)
          return acc
        },
        { inputTokens: 0, outputTokens: 0, calls: 0, estCostEur: 0 },
      )
      totals.estCostEur = Math.round(totals.estCostEur * 10000) / 10000

      return reply.send({
        data: res.rows.map(r => ({
          schemaName:   r.schema_name,
          tenantId:     r.tenant_id,
          tenantName:   r.tenant_name ?? r.schema_name,
          tenantSlug:   r.tenant_slug ?? null,
          provider:     r.provider,
          model:        r.model,
          period:       r.period,
          inputTokens:  Number(r.input_tokens ?? 0),
          outputTokens: Number(r.output_tokens ?? 0),
          calls:        Number(r.calls ?? 0),
          estCostEur:   Number(r.est_cost_eur ?? 0),
        })),
        totals,
        month: monthOk ? month : null,
      })
    },
  })

  // ── Sourcing IA : configuration paramétrable (super_admin only) ────────────
  // OWASP A01 : authorize('super_admin') sur tous les endpoints.
  // Invalidation du cache après chaque mutation pour propager immédiatement.

  // ─── GET /platform/sourcing/models ─── liste des modèles IA
  fastify.get('/sourcing/models', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (_req, reply) => {
      const res = await pool.query(`
        SELECT id, provider, model_id, display_name, max_tokens,
               input_cost_per_1m_eur::float AS input_cost_per_1m_eur,
               output_cost_per_1m_eur::float AS output_cost_per_1m_eur,
               is_active, sort_order
          FROM platform.ai_models
         ORDER BY sort_order, provider, model_id
      `).catch(() => ({ rows: [] }))
      return reply.send({ data: res.rows })
    },
  })

  fastify.post('/sourcing/models', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const body = request.body as {
        provider?: string; model_id?: string; display_name?: string
        max_tokens?: number; input_cost_per_1m_eur?: number
        output_cost_per_1m_eur?: number; is_active?: boolean; sort_order?: number
      }
      if (!body.provider || !body.model_id || !body.display_name) {
        return reply.status(400).send({ error: 'provider, model_id et display_name obligatoires' })
      }
      try {
        const res = await pool.query(`
          INSERT INTO platform.ai_models
            (provider, model_id, display_name, max_tokens,
             input_cost_per_1m_eur, output_cost_per_1m_eur, is_active, sort_order)
          VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,true),COALESCE($8,0))
          RETURNING *
        `, [
          body.provider, body.model_id, body.display_name,
          body.max_tokens ?? 4000,
          body.input_cost_per_1m_eur ?? 0,
          body.output_cost_per_1m_eur ?? 0,
          body.is_active, body.sort_order,
        ])
        invalidateConfigCache()
        return reply.status(201).send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error({ err }, 'sourcing.models.create failed')
        return reply.status(500).send({ error: 'Erreur création modèle' })
      }
    },
  })

  fastify.patch('/sourcing/models/:id', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const body = request.body as Record<string, unknown>
      const allowed = ['provider','model_id','display_name','max_tokens',
        'input_cost_per_1m_eur','output_cost_per_1m_eur','is_active','sort_order']
      const sets: string[] = []
      const vals: unknown[] = []
      for (const k of allowed) {
        if (k in body) { sets.push(`${k} = $${vals.length + 1}`); vals.push(body[k]) }
      }
      if (!sets.length) return reply.status(400).send({ error: 'Aucun champ à mettre à jour' })
      sets.push(`updated_at = now()`)
      vals.push(id)
      try {
        const res = await pool.query(
          `UPDATE platform.ai_models SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
          vals,
        )
        invalidateConfigCache()
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error({ err }, 'sourcing.models.update failed')
        return reply.status(500).send({ error: 'Erreur mise à jour' })
      }
    },
  })

  fastify.delete('/sourcing/models/:id', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      try {
        // OWASP A09 : snapshot AVANT suppression pour traçabilité
        const snap = await pool.query<{ provider: string; model_id: string; display_name: string }>(
          `SELECT provider, model_id, display_name FROM platform.ai_models WHERE id = $1`,
          [id],
        )
        const del = await pool.query(`DELETE FROM platform.ai_models WHERE id = $1`, [id])
        if (del.rowCount === 0) return reply.status(404).send({ error: 'Modèle introuvable' })
        invalidateConfigCache()
        auditLogPlatform(request.user.sub, 'sourcing.model_deleted', 'ai_model', id, {
          provider: snap.rows[0]?.provider ?? null,
          modelId:  snap.rows[0]?.model_id ?? null,
          displayName: snap.rows[0]?.display_name ?? null,
        }, request.ip ?? null)
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error({ err }, 'sourcing.models.delete failed')
        return reply.status(500).send({ error: 'Erreur suppression' })
      }
    },
  })

  // ─── GET /platform/sourcing/platforms ─── plateformes de sourcing
  fastify.get('/sourcing/platforms', {
    preHandler: [fastify.authorize('super_admin', 'admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const { country_code } = request.query as { country_code?: string }
      const where: string[] = []
      const params: unknown[] = []
      if (country_code) {
        where.push(`(country_code = $${params.length + 1} OR is_panafrican = true)`)
        params.push(country_code)
      }
      const sql = `SELECT id, code, name, country_code, url, est_pool, is_active, is_panafrican, sort_order
                     FROM platform.sourcing_platforms
                    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                    ORDER BY sort_order, name`
      const res = await pool.query(sql, params).catch(() => ({ rows: [] }))
      return reply.send({ data: res.rows })
    },
  })

  fastify.post('/sourcing/platforms', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const body = request.body as {
        code?: string; name?: string; country_code?: string | null
        url?: string | null; est_pool?: number | null
        is_active?: boolean; is_panafrican?: boolean; sort_order?: number
      }
      if (!body.code || !body.name) {
        return reply.status(400).send({ error: 'code et name obligatoires' })
      }
      try {
        const res = await pool.query(`
          INSERT INTO platform.sourcing_platforms
            (code, name, country_code, url, est_pool, is_active, is_panafrican, sort_order)
          VALUES ($1,$2,$3,$4,$5,COALESCE($6,true),COALESCE($7,false),COALESCE($8,0))
          RETURNING *
        `, [
          body.code, body.name, body.country_code ?? null, body.url ?? null,
          body.est_pool ?? null, body.is_active, body.is_panafrican, body.sort_order,
        ])
        invalidateConfigCache()
        return reply.status(201).send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error({ err }, 'sourcing.platforms.create failed')
        return reply.status(500).send({ error: 'Erreur création plateforme' })
      }
    },
  })

  fastify.patch('/sourcing/platforms/:id', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      const body = request.body as Record<string, unknown>
      const allowed = ['code','name','country_code','url','est_pool','is_active','is_panafrican','sort_order']
      const sets: string[] = []
      const vals: unknown[] = []
      for (const k of allowed) {
        if (k in body) { sets.push(`${k} = $${vals.length + 1}`); vals.push(body[k]) }
      }
      if (!sets.length) return reply.status(400).send({ error: 'Aucun champ à mettre à jour' })
      sets.push(`updated_at = now()`)
      vals.push(id)
      try {
        const res = await pool.query(
          `UPDATE platform.sourcing_platforms SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
          vals,
        )
        invalidateConfigCache()
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error({ err }, 'sourcing.platforms.update failed')
        return reply.status(500).send({ error: 'Erreur mise à jour' })
      }
    },
  })

  fastify.delete('/sourcing/platforms/:id', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      try {
        const snap = await pool.query<{ name: string; country_code: string; url: string | null }>(
          `SELECT name, country_code, url FROM platform.sourcing_platforms WHERE id = $1`,
          [id],
        )
        const del = await pool.query(`DELETE FROM platform.sourcing_platforms WHERE id = $1`, [id])
        if (del.rowCount === 0) return reply.status(404).send({ error: 'Plateforme introuvable' })
        invalidateConfigCache()
        auditLogPlatform(request.user.sub, 'sourcing.platform_deleted', 'sourcing_platform', id, {
          name: snap.rows[0]?.name ?? null,
          countryCode: snap.rows[0]?.country_code ?? null,
          url: snap.rows[0]?.url ?? null,
        }, request.ip ?? null)
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error({ err }, 'sourcing.platforms.delete failed')
        return reply.status(500).send({ error: 'Erreur suppression' })
      }
    },
  })

  // ─── GET/PATCH /platform/sourcing/settings ─── singleton clé/valeur ────────
  fastify.get('/sourcing/settings', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (_req, reply) => {
      const res = await pool.query(
        `SELECT key, value, description, updated_at FROM platform.sourcing_settings`,
      ).catch(() => ({ rows: [] }))
      // Retour sous forme d'objet aplati : { max_profiles_min: 1, ... }
      const obj: Record<string, unknown> = {}
      for (const r of res.rows) {
        obj[r.key] = (r.value && typeof r.value === 'object' && 'value' in r.value)
          ? (r.value as { value: unknown }).value
          : r.value
      }
      return reply.send({ data: obj })
    },
  })

  fastify.patch('/sourcing/settings', {
    preHandler: [fastify.authorize('super_admin')],
    handler: async (request, reply) => {
      const parsed = sourcingSettingsSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        const fields = [...new Set(parsed.error.issues.map(i => String(i.path[0] ?? '')))].filter(Boolean)
        return reply.status(400).send({ error: `Réglage invalide : ${fields.join(', ')}.` })
      }
      const settings = Object.entries(parsed.data)
      if (settings.length === 0) return reply.status(400).send({ error: 'Aucun réglage reconnu à enregistrer.' })
      try {
        for (const [key, value] of settings) {
          // Sérialiser proprement : nombres/strings → JSON value, objets → JSONB
          const jsonValue = JSON.stringify({ value })
          await pool.query(
            `INSERT INTO platform.sourcing_settings (key, value, updated_at, updated_by)
             VALUES ($1, $2::jsonb, now(), $3)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value,
                                              updated_at = now(),
                                              updated_by = EXCLUDED.updated_by`,
            [key, key === 'richness_weights' ? JSON.stringify(value) : jsonValue,
             request.user.sub],
          )
        }
        invalidateConfigCache()
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error({ err }, 'sourcing.settings.update failed')
        return reply.status(500).send({ error: 'Erreur mise à jour settings' })
      }
    },
  })
}

export default platformRoutes
