import Fastify, { type FastifyError } from 'fastify'
import { config } from './config.js'
import { maintenanceCache } from './cache.js'
import { pool as maintenancePool } from './db/pool.js'
import {
  getTenantOfflineStatus,
  getAgencyOfflineStatus,
  DEFAULT_OFFLINE_MESSAGE,
} from './services/offline-status.service.js'
import { moduleKeyForUrl, getModulesForSchema } from './services/tenant-modules.service.js'
import { billingReadonlyHook } from './services/billing-lock.service.js'

// Cache TTL 30s pour le flag maintenance (évite une requête DB par request)

async function isMaintenanceModeActive(): Promise<boolean> {
  if (Date.now() < maintenanceCache.expiresAt) return maintenanceCache.value
  const generation = maintenanceCache.generation
  try {
    const res = await maintenancePool.query<{ maintenance_mode: boolean }>(
      `SELECT maintenance_mode FROM platform.platform_settings LIMIT 1`
    )
    const value = res.rows[0]?.maintenance_mode ?? false
    maintenanceCache.store(generation, value)
    return value
  } catch {
    return false
  }
}

// ── Plugins ───────────────────────────────────────────────────────────────────
import authPlugin    from './plugins/auth.js'
import corsPlugin    from './plugins/cors.js'
import swaggerPlugin from './plugins/swagger.js'
import { ensurePlatformSchema } from './utils/schema-migrations.js'
import { describeDbError } from './utils/db-error.js'
import { findInvalidUuidParam } from './utils/uuid-params.js'
import { isAnonymousPublicUrl, isCsrfExemptUrl } from './utils/public-routes.js'

// ── Routes ────────────────────────────────────────────────────────────────────
import authRoutes       from './modules/auth/auth.routes.js'
import authMfaRoutes    from './modules/auth/auth-mfa.routes.js'
import platformRoutes   from './modules/platform/platform.routes.js'
import legalWatchRoutes from './modules/platform/legal-watch.routes.js'
import employeesRoutes  from './modules/employees/employees.routes.js'
import absencesRoutes   from './modules/absences/absences.routes.js'
import payrollRoutes    from './modules/payroll/payroll.routes.js'
import payrollWorkflowRoutes from './modules/payroll/payroll-workflow.routes.js'
import payrollVariablesRoutes from './modules/payroll/payroll-variables.routes.js'
import { rateLimitKey } from './utils/rate-limit-key.js'
import ci2023ImpactRoutes from './modules/payroll/ci-2023-impact.routes.js'
import cnpsRoutes       from './modules/cnps/cnps.routes.js'
import mobileMoneyRoutes  from './modules/mobile-money/mobile-money.routes.js'
import bankTransferRoutes from './modules/bank-transfer/bank-transfer.routes.js'
import recruitmentRoutes  from './modules/recruitment/recruitment.routes.js'
import trainingRoutes     from './modules/training/training.routes.js'
import expensesRoutes     from './modules/expenses/expenses.routes.js'
import approvalsRoutes    from './modules/approvals/approvals.routes.js'
import interimsRoutes     from './modules/interims/interims.routes.js'
import reportingRoutes    from './modules/reporting/reporting.routes.js'
import careersRoutes      from './modules/careers/careers.routes.js'
import settingsRoutes     from './modules/settings/settings.routes.js'
import contractsRoutes    from './modules/contracts/contracts.routes.js'
import signedContractsRoutes from './modules/contracts/signed-contracts.routes.js'
import aiRoutes           from './modules/ai/ai.routes.js'
import { referentielsRoutes } from './modules/referentiels/referentiels.routes.js'
import agencyRoutes       from './modules/agency/agency.routes.js'
import { brandRoutes, publicBrandRoutes } from './modules/platform/brand.routes.js'
import demoRoutes from './modules/public/demo.routes.js'
import { publicPlansRoutes, planOffersAdminRoutes } from './modules/platform/plan-offers.routes.js'
import { billingAdminRoutes } from './modules/billing/billing-admin.routes.js'
import { leadsRoutes } from './modules/platform/leads.routes.js'
import { billingTenantRoutes } from './modules/billing/billing-tenant.routes.js'
import integrationsRoutes from './modules/integrations/integrations.routes.js'
import onboardingRoutes from './modules/onboarding/onboarding.routes.js'
import orgChartRoutes from './modules/org-chart/org-chart.routes.js'
import disciplineRoutes from './modules/discipline/discipline.routes.js'
import offboardingRoutes from './modules/offboarding/offboarding.routes.js'
import climateRoutes from './modules/climate/climate.routes.js'
import successionRoutes from './modules/succession/succession.routes.js'
import competenciesRoutes from './modules/competencies/competencies.routes.js'
import calibrationRoutes from './modules/calibration/calibration.routes.js'
import mobilityRoutes from './modules/mobility/mobility.routes.js'
import classificationRoutes from './modules/classification/classification.routes.js'
import signatureRoutes from './modules/signature/signature.routes.js'
import securityRoutes from './modules/security/security.routes.js'
import sageRoutes from './modules/sage/sage.routes.js'
import accountingRoutes from './modules/accounting/accounting.routes.js'
import { financeAdminRoutes } from './modules/billing/finance-admin.routes.js'
import interviewSimRoutes, { interviewSimPublicRoutes } from './modules/interview-sim/interview-sim.routes.js'
import dgRoutes from './modules/dg/dg.routes.js'
import employerBrandRoutes from './modules/employer-brand/employer-brand.routes.js'
import { attendanceRoutes } from './modules/attendance/attendance.routes.js'
import { attendanceQrRoutes } from './modules/attendance/attendance-qr.routes.js'
import { attendanceKioskRoutes } from './modules/attendance/attendance-kiosk.routes.js'
import habilitationStructureRoutes from './modules/habilitations/structure.routes.js'
import habilitationFicheRoutes from './modules/habilitations/fiche.routes.js'
import habilitationDelegationRoutes from './modules/habilitations/delegation.routes.js'
import habilitationAuditRoutes from './modules/habilitations/audit.routes.js'
import dataExportRoutes from './modules/privacy/data-export.routes.js'

/** Routes du corpus juridique (platform.*) ouvertes au super_admin hors /platform/. */
const SUPER_ADMIN_CORPUS_ROUTES: ReadonlySet<string> = new Set([
  '/referentiels/stats', '/referentiels/seed', '/referentiels/reindex',
])

export async function buildApp() {
  const fastify = Fastify({
    logger: {
      level: config.logLevel,
      ...(config.env === 'development'
        ? {
            transport: {
              target: 'pino-pretty',
              options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
            },
          }
        : {}),
    },
    // OWASP A07 — plages de proxys de confiance (défaut : adresses privées,
    // soit l'ingress du cluster). `true` faisait confiance à TOUS les
    // intermédiaires : `request.ip` suivait alors le `X-Forwarded-For` fourni
    // par le client, qui réinitialisait ainsi le limiteur de débit à chaque
    // requête. Cf. config.TRUST_PROXY pour le détail et les topologies à CDN.
    trustProxy: config.trustProxy,
    // Simulations d'entretien — jeton public HMAC porté en paramètre d'URL
    // (/public/interview-sim/:token) : plus long que le défaut find-my-way
    // (100 car.), qui ferait 404 systématiquement sur ces routes (§7).
    // Sous `routerOptions` : l'emplacement racine est déprécié depuis Fastify 5
    // et disparaît en Fastify 6.
    routerOptions: { maxParamLength: 1000 },
    // Le démarrage enregistre une quarantaine de modules de routes. Le défaut
    // Fastify de 10 s laissait `security-authz-sweep.golden.test.ts` — qui monte
    // l'application ENTIÈRE pour balayer toutes les routes — à ~9,4 s de boot :
    // sur une machine chargée (CI, ou suite complète en parallèle), le boot
    // dépassait le seuil et le test échouait en « Plugin did not start in time »
    // alors qu'il passe en isolation. Un invariant de sécurité ne doit pas être
    // instable à cause d'une marge de temporisation.
    pluginTimeout: 60_000,
  })

  // ── Plugins globaux ──────────────────────────────────────────────────────────
  await fastify.register(corsPlugin)
  // OWASP A05 — Swagger /docs n'est servi qu'en dev (ou via ENABLE_DOCS=true) :
  // ne pas divulguer toute la surface d'API en production.
  if (config.enableDocs) {
    await fastify.register(swaggerPlugin)
  }
  await fastify.register(authPlugin)

  // Migrations lazy du schéma platform au démarrage (idempotent, non bloquant) :
  // garantit la présence des colonnes de politique de sécurité (mfa_required,
  // password_changed_at, platform_settings.*) avant le premier login. Sans cela,
  // une base déjà provisionnée mais non migrée renverrait des 500 au login.
  await ensurePlatformSchema().catch((err) => {
    fastify.log.warn({ err: (err as Error).message }, '[boot] ensurePlatformSchema a échoué (non bloquant)')
  })

  // ── Rate limiting (OWASP A07 — Brute-force protection) ───────────────────────
  await fastify.register(import('@fastify/rate-limit'), {
    global:     true,
    max:        200,
    timeWindow: '1 minute',
    // Une entreprise entière sort par la même adresse : après connexion, le
    // compteur suit l'utilisateur. Avant connexion il reste lié à l'adresse.
    keyGenerator: (req) => rateLimitKey(fastify, req),
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Trop de requêtes. Veuillez patienter.',
    }),
  })

  // ── Security headers (OWASP A05 — Security Misconfiguration) ─────────────────
  // CSP strict pour l'API (JSON only) ; CSP permissive pour /docs (Swagger UI
  // qui charge HTML/JS inline). Réponses sensibles (PDF/CSV bulletins, exports
  // CNPS) : Cache-Control: no-store pour éviter la fuite via cache navigateur
  // partagé sur poste RH (multi-utilisateur).
  const API_CSP  = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  const DOCS_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
  // OWASP A05-2 — l'allowlist est conservée (une denylist `text/html`+assets
  // mettrait no-store sur TOUTES les réponses JSON : changement de sémantique
  // de cache pour l'API entière, hors périmètre du correctif). Elle est étendue
  // aux formats bureautiques : `GET /bank-transfer/file` sert un .xlsx qui
  // contient les IBAN et NNI DÉCHIFFRÉS des salariés payés par virement.
  // Le préfixe `vnd.openxmlformats-officedocument` couvre xlsx/docx/pptx.
  const SENSITIVE_CONTENT_TYPES = /^(application\/pdf|text\/csv|application\/xml|application\/vnd\.openxmlformats-officedocument|application\/vnd\.ms-excel|application\/octet-stream|application\/zip)/i

  fastify.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options',  'nosniff')
    reply.header('X-Frame-Options',          'DENY')
    reply.header('X-XSS-Protection',         '0')
    reply.header('Strict-Transport-Security','max-age=31536000; includeSubDomains; preload')
    reply.header('Referrer-Policy',          'strict-origin-when-cross-origin')
    reply.header('Permissions-Policy',       'geolocation=(), microphone=(), camera=()')
    reply.header('Cross-Origin-Resource-Policy', 'same-origin')
    reply.header('Cross-Origin-Opener-Policy',   'same-origin')

    // CSP différencié selon la route (Swagger UI a besoin d'inline scripts)
    const url = req.raw.url ?? ''
    if (url.startsWith('/docs')) {
      reply.header('Content-Security-Policy', DOCS_CSP)
    } else {
      reply.header('Content-Security-Policy', API_CSP)
    }

    // Cache-Control no-store sur réponses contenant des données RH sensibles
    // (bulletins PDF, exports DISA/CNPS CSV, déclarations XML). Évite que le
    // bulletin d'un salarié reste accessible dans le cache après logout sur
    // un poste partagé.
    // Filet transverse : toute réponse servie en pièce jointe est un
    // téléchargement de données RH → no-store quel que soit son Content-Type.
    // Couvre automatiquement les futurs formats d'export sans re-toucher au regex.
    const ct = String(reply.getHeader('content-type') ?? '')
    const cd = String(reply.getHeader('content-disposition') ?? '')
    if (SENSITIVE_CONTENT_TYPES.test(ct) || /attachment/i.test(cd)) {
      reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
      reply.header('Pragma',         'no-cache')
    }
  })

  // ── Multipart (upload fichiers) ──────────────────────────────────────────────
  await fastify.register(import('@fastify/multipart'), {
    limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  })

  // ── CSRF guard (OWASP A01 — double-submit token) ─────────────────────────────
  // S'applique UNIQUEMENT quand la requête est authentifiée via cookie httpOnly
  // (mode SPA browser). Les clients API qui utilisent `Authorization: Bearer`
  // ne sont pas concernés (le header n'est pas auto-injecté par le navigateur
  // sur une requête cross-site, contrairement au cookie).
  fastify.addHook('preHandler', async (request, reply) => {
    const method = request.method.toUpperCase()
    if (method !== 'POST' && method !== 'PATCH' && method !== 'PUT' && method !== 'DELETE') return

    const url = request.url
    // Bypass : auth flow (login, mfa, reset password) + webhooks signés HMAC
    // + borne de pointage (jeton en en-tête, jamais ajouté par le navigateur).
    if (isCsrfExemptUrl(url)) return

    const cookies = (request as unknown as { cookies?: Record<string, string> }).cookies ?? {}
    const hasCookie = !!cookies['nexusrh_token']
    const hasBearer = String(request.headers.authorization ?? '').toLowerCase().startsWith('bearer ')
    // Si auth via header Bearer uniquement (pas de cookie) → pas de CSRF requis
    if (!hasCookie || hasBearer) return

    const csrfHeader = String(request.headers['x-csrf-token'] ?? '').trim()
    if (!csrfHeader) {
      return reply.status(403).send({ error: 'CSRF token requis (X-CSRF-Token)' })
    }
    try {
      const decoded = fastify.jwt.verify<{ sub: string; aud?: string }>(csrfHeader)
      if (decoded.aud !== 'csrf') {
        return reply.status(403).send({ error: 'CSRF token invalide (audience)' })
      }
      // Vérifie que le sujet du CSRF match l'utilisateur (sub doit correspondre
      // au futur user résolu par jwtVerify dans le handler). On extrait le sub
      // du JWT auth (cookie) sans le valider pleinement ici (le authenticate
      // du handler le fera).
      const jwtPayload = fastify.jwt.decode<{ sub: string }>(cookies['nexusrh_token'] ?? '')
      if (!jwtPayload || jwtPayload.sub !== decoded.sub) {
        return reply.status(403).send({ error: 'CSRF token / session mismatch' })
      }
    } catch {
      return reply.status(403).send({ error: 'CSRF token invalide' })
    }
  })

  // ── Cloisonnement contexte plateforme → routes tenant (OWASP A01) ────────────
  // Un acteur en CONTEXTE plateforme (super_admin, ou cabinet hors session
  // scopée — schemaName='platform') ne doit jamais atteindre une route tenant :
  // sinon les handlers interrogent platform.<table_tenant> → 500. On renvoie un
  // 403 net. Les sessions cabinet SCOPÉES (schemaName='tenant_x') ne sont pas
  // concernées et agissent normalement. Sans token valide → on laisse la route
  // gérer son 401 (et les pages publiques /careers passent sans token).
  fastify.addHook('preHandler', async (request, reply) => {
    const url = (request.url.split('?')[0] ?? '')
    if (
      url === '/health' ||
      url.startsWith('/auth/') ||
      url.startsWith('/platform/') ||
      url.startsWith('/agency/') ||
      isAnonymousPublicUrl(url) ||
      url.startsWith('/docs')
    ) return
    try { await request.jwtVerify() } catch { return }
    const actor = request.user as { schemaName?: string; role?: string }
    if (actor.schemaName === 'platform') {
      // Corpus juridique : global, rechargé par le super_admin depuis l'espace
      // plateforme. Liste fermée ; aucune de ces routes ne lit un schéma tenant.
      if (actor.role === 'super_admin' && SUPER_ADMIN_CORPUS_ROUTES.has(url)) return
      return reply.status(403).send({ error: 'Action hors de votre périmètre' })
    }
  })

  // ── Modules activables par tenant (OWASP A01 — enforcement côté API) ────────
  // Le super_admin peut désactiver des modules pour un tenant (ou en masse pour
  // les tenants d'un cabinet). Le frontend masque la navigation, mais la vérité
  // est ici : toute route d'un module désactivé renvoie 403 { moduleDisabled }.
  // Exemptions : non-authentifié (pages publiques /careers — la route gère son
  // 401), contexte plateforme (super_admin) et webhooks signés (pas de JWT).
  fastify.addHook('preHandler', async (request, reply) => {
    const url = (request.url.split('?')[0] ?? '')
    const moduleKey = moduleKeyForUrl(url)
    if (!moduleKey) return
    if (url.startsWith('/mobile-money/webhooks/')) return
    // Page carrières publique : la session d'un AUTRE tenant ne décide pas
    // des modules du tenant affiché.
    if (isAnonymousPublicUrl(url)) return
    try { await request.jwtVerify() } catch { return }
    const u = request.user as { schemaName?: string; role?: string }
    if (!u.schemaName || u.schemaName === 'platform' || u.role === 'super_admin') return
    try {
      const modules = await getModulesForSchema(maintenancePool, u.schemaName)
      if (modules[moduleKey] === false) {
        return reply.status(403).send({
          error: 'Module désactivé pour votre organisation. Contactez votre administrateur.',
          moduleDisabled: true,
          module: moduleKey,
          statusCode: 403,
        })
      }
    } catch {
      // Vérification impossible (DB) : fail-open — un toggle commercial ne doit
      // pas rendre la plateforme indisponible.
    }
  })

  // ── Middleware maintenance : bloque tous les accès tenant sauf super_admin ───
  fastify.addHook('onRequest', async (request, reply) => {
    const url = request.url
    // Toujours autorisés : health, auth, /platform/* (super_admin), /public/*
    // (logos publics — doivent rester chargeables, y compris dans les emails).
    if (
      url === '/health' ||
      url.startsWith('/auth/') ||
      url.startsWith('/platform/') ||
      url.startsWith('/public/')
    ) return

    const inMaintenance = await isMaintenanceModeActive()
    if (!inMaintenance) return

    // Laisser passer les super_admin authentifiés
    try {
      await request.jwtVerify()
      if ((request.user as { role?: string })?.role === 'super_admin') return
    } catch { /* non authentifié → bloquer aussi */ }

    return reply.status(503).send({
      error: 'Service en maintenance. Veuillez réessayer ultérieurement.',
      statusCode: 503,
      maintenance: true,
    })
  })

  // ── Middleware hors-ligne : tenant ou cabinet suspendu → 503 + message ──────
  // OWASP A01 — une session déjà ouverte sur un tenant/cabinet mis hors usage
  // par le super_admin est bloquée en ≤ 30s (cache statut par organisation),
  // pas seulement au prochain login. Le message configuré est renvoyé au client
  // (flag `offline: true` → page hors-ligne côté web).
  fastify.addHook('onRequest', async (request, reply) => {
    const url = request.url
    // Mêmes exemptions que la maintenance : auth (le login gère lui-même le cas
    // hors-ligne), portail super_admin, assets publics, health, docs.
    if (
      url === '/health' ||
      url.startsWith('/auth/') ||
      url.startsWith('/platform/') ||
      isAnonymousPublicUrl(url) ||
      url.startsWith('/docs')
    ) return

    let user: { schemaName?: string; role?: string; actorType?: string; agencyId?: string }
    try {
      await request.jwtVerify()
      user = request.user as typeof user
    } catch {
      return // non authentifié → l'auth de la route répondra 401
    }
    if (user.role === 'super_admin') return

    try {
      // Cabinet suspendu : bloque ses utilisateurs (y compris session re-scopée
      // sur un tenant client).
      if (user.actorType === 'agency' && user.agencyId) {
        const st = await getAgencyOfflineStatus(maintenancePool, user.agencyId)
        if (st.offline) {
          return reply.status(503).send({
            error: st.message || DEFAULT_OFFLINE_MESSAGE,
            statusCode: 503,
            offline: true,
          })
        }
      }
      // Tenant suspendu : bloque tous ses utilisateurs (filiales incluses —
      // elles vivent dans le même schéma).
      if (user.schemaName && user.schemaName !== 'platform') {
        const st = await getTenantOfflineStatus(maintenancePool, user.schemaName)
        if (st.offline) {
          return reply.status(503).send({
            error: st.message || DEFAULT_OFFLINE_MESSAGE,
            statusCode: 503,
            offline: true,
          })
        }
      }
    } catch {
      // Vérification impossible (DB) : fail-open, cohérent avec la maintenance.
    }
  })

  // ── Lecture seule pour impayé : abonnement verrouillé → 402 sur les écritures ─
  // Enregistré APRÈS le hors-ligne : un tenant suspendu ET verrouillé reçoit le
  // 503 (le hors-ligne prime). GET/HEAD/OPTIONS et la liste blanche des POST de
  // lecture (exports, simulations, IA) passent toujours : le client garde
  // l'accès à ses données. super_admin, /platform/*, /auth/* et /billing/* ne
  // sont jamais bloqués. Fail-open sur erreur de lecture (cf. hors-ligne).
  fastify.addHook('onRequest', billingReadonlyHook(maintenancePool))

  // ── Paramètres de route UUID (OWASP A03/A05 — robustesse) ───────────────────
  // `GET /employees/pas-un-uuid` transmettait la chaîne à PostgreSQL, qui levait
  // `22P02` (string_to_uuid) ; l'erreur remontait non interceptée en **500**.
  // Pas une injection — les requêtes sont paramétrées, c'est bien pourquoi
  // PostgreSQL se plaint du type — mais un 500 sur un chemin trivialement
  // atteignable signale qu'un handler a échoué sans maîtrise, et consomme une
  // connexion du pool. 31 routes à `:id` étaient concernées.
  //
  // En `preValidation` : la phase précède le `preHandler` par route qui porte
  // l'autorisation, donc un UUID malformé est écarté avant toute requête DB.
  // Un UUID *valide* n'est pas touché et suit le parcours d'authentification
  // habituel — l'invariant « sans jeton → 401 » reste intact pour lui.
  fastify.addHook('preValidation', async (request, reply) => {
    const bad = findInvalidUuidParam(request.params)
    if (bad) {
      return reply.status(400).send({
        error: `Le paramètre « ${bad} » doit être un identifiant valide.`,
        statusCode: 400,
      })
    }
  })

  // ── Health check ─────────────────────────────────────────────────────────────
  fastify.get('/health', {
    schema: { hide: true },
    handler: async () => ({
      status: 'ok',
      version: '1.0.0',
      service: 'nexusrh-ci-api',
      timestamp: new Date().toISOString(),
    }),
  })

  // ── Error handler ─────────────────────────────────────────────────────────────
  // OWASP A05 : pas de stack trace exposée en production.
  // OWASP A09 : log complet côté serveur pour audit.
  // Fastify 5 type le premier paramètre en `unknown` (le handler peut recevoir
  // n'importe quel throw). On l'annote explicitement : la logique ci-dessous
  // était déjà écrite pour une FastifyError et reste inchangée.
  fastify.setErrorHandler((error: FastifyError, _request, reply) => {
    const statusCode = error.statusCode ?? 500
    fastify.log.error({ err: error, statusCode }, error.message)

    // ZodError (validation body/params) → 400 avec issues exploitables
    if (error.name === 'ZodError' && 'issues' in error) {
      const issues = (error as unknown as { issues: Array<{ path: (string|number)[]; message: string }> }).issues
      return reply.status(400).send({
        error: 'Validation échouée',
        issues: issues.map(i => ({ field: i.path.join('.'), message: i.message })),
        statusCode: 400,
      })
    }

    // Filet de sécurité GLOBAL : toute erreur technique reconnue (PostgreSQL,
    // chiffrement indisponible) est traduite en message MÉTIER personnalisé en
    // français — jamais de « Internal Server Error » brut ni de fuite de SQL.
    // Le détail complet est déjà loggé ci-dessus (OWASP A05/A09).
    const mapped = describeDbError(error)
    if (mapped) {
      return reply.status(mapped.statusCode).send({
        error: mapped.error, code: mapped.code, statusCode: mapped.statusCode,
      })
    }

    if (statusCode === 401) {
      return reply.status(401).send({ error: 'Non authentifié', statusCode: 401 })
    }
    if (statusCode === 403) {
      return reply.status(403).send({ error: 'Accès interdit', statusCode: 403 })
    }
    // Erreurs applicatives volontaires (messages déjà rédigés côté handler).
    if (statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({ error: error.message, statusCode })
    }

    // Dernier recours : message neutre et personnalisé, jamais le détail brut.
    return reply.status(500).send({
      error: 'Une erreur inattendue est survenue. Nos équipes ont été notifiées.',
      statusCode: 500,
    })
  })


  // ── Routes applicatives ───────────────────────────────────────────────────────
  await fastify.register(authRoutes,         { prefix: '/auth' })
  await fastify.register(authMfaRoutes,      { prefix: '/auth' })
  await fastify.register(platformRoutes,     { prefix: '/platform' })
  await fastify.register(legalWatchRoutes,   { prefix: '/platform/legal-watch' })
  await fastify.register(employeesRoutes,    { prefix: '/employees' })
  await fastify.register(absencesRoutes,     { prefix: '/absences' })
  await fastify.register(payrollRoutes,      { prefix: '/payroll' })
  await fastify.register(ci2023ImpactRoutes, { prefix: '/payroll' })
  await fastify.register(payrollVariablesRoutes, { prefix: '/payroll' })
  await fastify.register(payrollWorkflowRoutes, { prefix: '/payroll-workflow' })
  await fastify.register(cnpsRoutes,         { prefix: '/cnps' })
  await fastify.register(mobileMoneyRoutes,  { prefix: '/mobile-money' })
  await fastify.register(bankTransferRoutes, { prefix: '/bank-transfer' })
  await fastify.register(recruitmentRoutes, { prefix: '/recruitment' })
  await fastify.register(trainingRoutes,    { prefix: '/training' })
  await fastify.register(expensesRoutes,    { prefix: '/expenses' })
  await fastify.register(approvalsRoutes,   { prefix: '/approvals' })
  await fastify.register(interimsRoutes,    { prefix: '/settings' })
  await fastify.register(reportingRoutes,   { prefix: '/reporting' })
  await fastify.register(careersRoutes,     { prefix: '/careers' })
  await fastify.register(settingsRoutes,    { prefix: '/settings' })
  await fastify.register(contractsRoutes,   { prefix: '/contracts' })
  // Contrat signé : dépôt RH/manager + « Mon contrat » dans l'espace employé (option tenant).
  await fastify.register(signedContractsRoutes, { prefix: '/contracts/signed' })
  await fastify.register(aiRoutes,          { prefix: '/ai' })
  await fastify.register(referentielsRoutes, { prefix: '/referentiels' })
  await fastify.register(agencyRoutes,       { prefix: '/agency' })
  await fastify.register(brandRoutes,        { prefix: '/platform/brand' })
  await fastify.register(planOffersAdminRoutes, { prefix: '/platform/plan-offers' })
  // Facturation des abonnements — administration super_admin.
  await fastify.register(billingAdminRoutes, { prefix: '/platform/billing' })
  await fastify.register(financeAdminRoutes, { prefix: '/platform/billing/finance' })
  await fastify.register(leadsRoutes,        { prefix: '/platform/leads' })
  await fastify.register(billingTenantRoutes, { prefix: '/billing' })
  await fastify.register(publicBrandRoutes,  { prefix: '/public/brand' })
  await fastify.register(demoRoutes,          { prefix: '/public/demo' })
  await fastify.register(publicPlansRoutes,   { prefix: '/public/plans' })
  await fastify.register(integrationsRoutes, { prefix: '/integrations' })
  await fastify.register(onboardingRoutes,   { prefix: '/onboarding' })
  // Organigramme dynamique — lecture seule dérivée de departments/employees.
  await fastify.register(orgChartRoutes,     { prefix: '/org-chart' })
  // Gestion disciplinaire / sanctions — donnée niveau 4, accès RH restreint.
  await fastify.register(disciplineRoutes,   { prefix: '/discipline' })
  // Processus de sortie (offboarding) + solde de tout compte.
  await fastify.register(offboardingRoutes,  { prefix: '/offboarding' })
  // Enquêtes climat social (engagement) — réponses confidentielles, résultats agrégés.
  await fastify.register(climateRoutes,      { prefix: '/climate' })
  // Plans de succession & viviers de talents.
  await fastify.register(successionRoutes,   { prefix: '/succession' })
  // Référentiel postes & compétences (taxonomie de Bloom).
  await fastify.register(competenciesRoutes, { prefix: '/competencies' })
  // Calibrage (sessions 9-box performance × potentiel).
  await fastify.register(calibrationRoutes,  { prefix: '/calibration' })
  // Mobilités (passerelles selon compétences + workflow de validation).
  await fastify.register(mobilityRoutes,     { prefix: '/mobility' })
  // Classification des données à 4 niveaux (politique d'accès / export).
  await fastify.register(classificationRoutes, { prefix: '/classification' })
  // Signature électronique de documents RH (workflow signataires + audit).
  await fastify.register(signatureRoutes, { prefix: '/signature' })
  // Sécurité & conformité : SSO/AD + export SIEM (réservé admin du tenant).
  await fastify.register(securityRoutes, { prefix: '/security' })
  // Interface SAGE : export amont-paie (CSV paramétrable), complément du moteur natif.
  await fastify.register(sageRoutes, { prefix: '/sage' })
  await fastify.register(accountingRoutes, { prefix: '/accounting' })
  // Marque employeur : tableau de bord agrégé (attractivité, recrutement, rétention).
  await fastify.register(employerBrandRoutes, { prefix: '/employer-brand' })
  // Vue DG 360° — module opt-in (dg_view), bloqué par le hook modules si le
  // super_admin ne l'a pas activé pour le tenant.
  await fastify.register(dgRoutes,           { prefix: '/dg' })
  // Badgeuse / Pointage — module opt-in (attendance), enforcement via le hook modules.
  await fastify.register(attendanceRoutes,   { prefix: '/attendance' })
  // Badgeuse par QR code : bornes, badges et mode A (même module, même gate).
  await fastify.register(attendanceQrRoutes, { prefix: '/attendance' })
  // Écran de la borne : authentifié par son jeton d'appairage (pas de JWT),
  // contrôles tenant/module refaits par resolveKiosk.
  await fastify.register(attendanceKioskRoutes, { prefix: '/public/attendance-kiosk' })
  // Habilitations RH — administration de la grille, réservée à l'admin du tenant.
  await fastify.register(habilitationStructureRoutes, { prefix: '/habilitations' })
  // Circuit de fiche : ouvert aux acteurs désignés par la fiche (cf. fiche.routes.ts).
  await fastify.register(habilitationFicheRoutes, { prefix: '/habilitations' })
  await fastify.register(habilitationDelegationRoutes, { prefix: '/habilitations' })
  await fastify.register(habilitationAuditRoutes, { prefix: '/habilitations' })
  await fastify.register(interviewSimRoutes, { prefix: '/interview-sim' })
  await fastify.register(interviewSimPublicRoutes, { prefix: '/public/interview-sim' })
  // Droit d'accès / portabilité (loi CI 2013-450, art. 29 et 38) : export de SES données.
  await fastify.register(dataExportRoutes, { prefix: '/me' })

  // ── 404 handler ───────────────────────────────────────────────────────────────
  fastify.setNotFoundHandler((_request, reply) => {
    reply.status(404).send({ error: 'Route introuvable', statusCode: 404 })
  })

  return fastify
}
