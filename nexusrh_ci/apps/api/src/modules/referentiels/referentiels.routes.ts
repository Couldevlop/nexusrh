import { errorMessage } from '../../utils/scalar-text.js'
import type { FastifyInstance } from 'fastify'
import { pool } from '../../db/pool.js'
import {
  searchReferentiel, getHierarchyTree,
  getArticleById, getArticlesByPayrollCode,
  seedReferentiel, reindexFromDb, getReferentielStats,
} from './referentiels.service.js'
import { ensureIndex, meiliClient } from '../../services/meilisearch.js'
import { activityPlatform } from '../../utils/audit-log.js'

const SEARCH_DOWN_ERROR = 'Le moteur de recherche est indisponible. La recherche continue sans lui ; réessayez plus tard.'

async function searchEngineDown(): Promise<boolean> {
  try {
    return !(await meiliClient().isHealthy())
  } catch {
    return true
  }
}

export async function referentielsRoutes(app: FastifyInstance): Promise<void> {
  await ensureIndex().catch(err => app.log.warn('[recherche] index non disponible :', err.message))

  // ── Recherche full-text ──────────────────────────────────────────────────────
  app.get('/search', {
    schema: {
      querystring: {
        type: 'object',
        required: ['q'],
        properties: {
          q:          { type: 'string', minLength: 1, maxLength: 200 },
          source:     { type: 'string', maxLength: 40 },     // élargi multi-pays
          countryCode:{ type: 'string', minLength: 3, maxLength: 3 },
          convention: { type: 'string', maxLength: 50 },
          livre:      { type: 'string', maxLength: 100 },
          from:       { type: 'integer', minimum: 0, default: 0 },
          size:       { type: 'integer', minimum: 1, maximum: 100, default: 10 },
        },
      },
    },
    // Connexion vérifiée avant la saisie : sans jeton, 401 même si la recherche est mal formée.
    preValidation: [app.authenticate],
    preHandler: [app.authorize('admin', 'hr_manager', 'hr_officer', 'manager', 'employee', 'readonly', 'raf_site')],
  }, async (req, reply) => {
    try {
      // Forme garantie par le schéma `querystring` de la route (Fastify/Ajv).
      return reply.send(await searchReferentiel(req.query as Parameters<typeof searchReferentiel>[0]))
    } catch (err) {
      app.log.error({ err: errorMessage(err) }, '[referentiels search]')
      return reply.status(503).send({ error: 'Service de recherche temporairement indisponible' })
    }
  })

  // ── Contexte pays du user connecté ──────────────────────────────────────────
  // Retourne le pays applicable au profil :
  //   - super_admin / pas de tenant : null (tous)
  //   - tenant.has_subsidiaries=false : default_country_code (CIV)
  //   - tenant multi-pays : pays de la legal_entity de l'employé connecté
  app.get('/my-country', {
    preHandler: [app.authenticate],
  }, async (req, reply) => {
    const user = req.user
    if (!user.tenantId) {
      return reply.send({ countryCode: null, hasSubsidiaries: false, scope: 'platform' })
    }
    try {
      const t = await pool.query<{
        has_subsidiaries: boolean; default_country_code: string
      }>(
        `SELECT has_subsidiaries, default_country_code
         FROM platform.tenants WHERE id = $1 LIMIT 1`,
        [user.tenantId],
      )
      const tenant = t.rows[0]
      if (!tenant) return reply.send({ countryCode: null, hasSubsidiaries: false, scope: 'unknown' })
      if (!tenant.has_subsidiaries) {
        return reply.send({
          countryCode: tenant.default_country_code,
          hasSubsidiaries: false,
          scope: 'single_country',
        })
      }
      // Tenant multi-pays : tenter de récupérer le pays de la legal_entity
      // de l'employé connecté. Si non rattaché, renvoyer tenant.default.
      const emp = await pool.query<{ country_code: string | null }>(
        `SELECT le.country_code
           FROM "${user.schemaName}".employees e
           LEFT JOIN "${user.schemaName}".legal_entities le ON le.id = e.legal_entity_id
          WHERE e.email = $1 OR e.user_id = $2
             OR e.id = (SELECT u.employee_id FROM "${user.schemaName}".users u WHERE u.id = $2)
          LIMIT 1`,
        [user.email, user.sub],
      ).catch(() => ({ rows: [] as Array<{ country_code: string | null }> }))
      return reply.send({
        countryCode: emp.rows[0]?.country_code ?? tenant.default_country_code,
        hasSubsidiaries: true,
        scope: 'multi_country',
        defaultCountryCode: tenant.default_country_code,
      })
    } catch (err) {
      app.log.warn({ err: errorMessage(err) }, '[referentiels my-country]')
      return reply.send({ countryCode: 'CIV', hasSubsidiaries: false, scope: 'fallback' })
    }
  })

  // ── Arborescence / Sommaire ──────────────────────────────────────────────────
  app.get('/tree', {
    preHandler: [app.authenticate],
  }, async (_req, reply) => {
    try {
      return reply.send(await getHierarchyTree())
    } catch { return reply.status(503).send({ error: 'Service indisponible' }) }
  })

  // ── Article par ID ───────────────────────────────────────────────────────────
  app.get<{ Params: { id: string } }>('/articles/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', maxLength: 50 } } } },
    preHandler: [app.authenticate],
  }, async (req, reply) => {
    const article = await getArticleById(req.params.id).catch(() => null)
    if (!article) return reply.status(404).send({ error: 'Article non trouvé' })
    return reply.send(article)
  })

  // ── Liaison bulletin ↔ loi (icône ℹ sur chaque ligne de paie) ─────────────
  app.get<{ Params: { code: string } }>('/payroll/:code', {
    schema: { params: { type: 'object', properties: { code: { type: 'string', maxLength: 10 } } } },
    preHandler: [app.authenticate],
  }, async (req, reply) => {
    try {
      return reply.send(await getArticlesByPayrollCode(req.params.code))
    } catch { return reply.status(503).send({ error: 'Service indisponible' }) }
  })

  // ── Stats admin ──────────────────────────────────────────────────────────────
  // super_admin inclus : c'est lui qui recharge le corpus depuis l'espace
  // plateforme, et il lui faut l'état courant avant et après. La réponse ne
  // contient que deux compteurs globaux, aucune donnée de tenant.
  app.get('/stats', {
    preHandler: [app.authenticate, app.authorize('admin', 'hr_manager', 'super_admin')],
  }, async (_req, reply) => {
    return reply.send(await getReferentielStats())
  })

  // OWASP A07 — rate-limit sur opérations lourdes destructives (seed reset
  // toute la base référentiel, reindex parcourt tous les articles)
  const HEAVY_ADMIN_RATE_LIMIT = { rateLimit: { max: 3, timeWindow: '5 minutes' } }

  // OWASP A09 — audit log non bloquant des opérations admin destructives
  function auditLogReferentiels(
    userId: string, action: string, changes: Record<string, unknown>, ip: string | null,
  ): void {
  activityPlatform({ userId: userId, action: action, changes: changes, ip: ip })
}

  // ── Seed : data file → PostgreSQL → Elasticsearch (super_admin UNIQUEMENT) ───
  // OWASP A01 — le référentiel légal (table `droit-ci`) et l'index ES sont des
  // ressources GLOBALES partagées par tous les tenants. Un `admin` est
  // tenant-scopé : lui laisser wipe-reseeder le référentiel commun serait une
  // atteinte à la disponibilité/intégrité inter-tenants. → super_admin seul.
  app.post('/seed', {
    preHandler: [app.authenticate, app.authorize('super_admin')],
    config: HEAVY_ADMIN_RATE_LIMIT,
  }, async (req, reply) => {
    try {
      await ensureIndex()
      const result = await seedReferentiel()
      auditLogReferentiels(req.user.sub, 'referentiels.seeded', result as Record<string, unknown>, req.ip ?? null)
      return reply.send({ success: true, ...result })
    } catch (err) {
      // OWASP A10 — masquer le détail interne (path DB/ES, stack, connection string)
      app.log.error({ err: errorMessage(err) }, '[referentiels seed] failed')
      if (await searchEngineDown()) return reply.status(503).send({ error: SEARCH_DOWN_ERROR })
      return reply.status(500).send({ error: 'Échec du seed du référentiel' })
    }
  })

  // ── Réindexation ES depuis PG (super_admin UNIQUEMENT, sans re-seed) ────────
  // OWASP A01 — même raison que /seed : l'index ES est partagé par tous les tenants.
  app.post('/reindex', {
    preHandler: [app.authenticate, app.authorize('super_admin')],
    config: HEAVY_ADMIN_RATE_LIMIT,
  }, async (req, reply) => {
    try {
      const indexed = await reindexFromDb()
      auditLogReferentiels(req.user.sub, 'referentiels.reindexed', { indexed }, req.ip ?? null)
      return reply.send({ success: true, indexed })
    } catch (err) {
      // OWASP A10 — masquer le détail interne
      app.log.error({ err: errorMessage(err) }, '[referentiels reindex] failed')
      if (await searchEngineDown()) return reply.status(503).send({ error: SEARCH_DOWN_ERROR })
      return reply.status(500).send({ error: 'Échec de la réindexation' })
    }
  })
}
