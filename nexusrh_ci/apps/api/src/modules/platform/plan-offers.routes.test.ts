/**
 * GOLDEN — Offres publiques : GET /public/plans.
 * Route sans authentification : verrouille l'ordre, les plafonds, le prix NULL
 * (« sur devis »), le masquage des offres non publiées, le cache et l'absence
 * de fuite d'erreur interne.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.mock('pg', () => ({
  Pool: vi.fn(function () {
    return { query: queryMock, end: vi.fn(), connect: vi.fn(async () => ({ query: queryMock, release: vi.fn() })) }
  }),
}))

vi.mock('../../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
  redisLockoutStore: {},
}))

const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn() }))
vi.mock('../../utils/audit-log.js', () => ({ auditPlatform: auditMock }))

vi.mock('../../utils/schema-migrations.js', () => ({
  ensurePlatformSchema: vi.fn().mockResolvedValue(undefined),
  ensureTenantSchema:   vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    appUrl: 'http://localhost:3001', apiUrl: 'http://localhost:4001',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
    ai: { apiKey: '' }, smtp: { user: '' },
  },
}))

// Le service de provisioning charge tout le provisioning : inutile ici, on n'en lit que la constante.
vi.mock('../../db/provisioning.js', () => ({ provisionTenantSchema: vi.fn(), seedPayrollRulesCI: vi.fn(), seedAbsenceTypesCI: vi.fn() }))
vi.mock('../../db/habilitations-bootstrap.js', () => ({ provisionHabilitationStructure: vi.fn() }))
vi.mock('../../services/email.js', () => ({ sendWelcomeTenantEmail: vi.fn() }))
vi.mock('../../db/seed-demo.js', () => ({ seedDemoTenant: vi.fn() }))
vi.mock('../../db/admin-employee.js', () => ({ ensureAdminEmployeeRecord: vi.fn() }))

import { PLAN_OFFER_LIMITS, PLAN_OFFER_TYPES, type PlanOfferType, type PlanPriceUnit } from '@nexusrhci/shared/plan-offers'
import { PLAN_DEFAULTS } from '../../services/tenant-provisioning.service.js'
import authPlugin from '../../plugins/auth.js'
import { publicPlansRoutes, planOffersAdminRoutes } from './plan-offers.routes.js'
import { estimateMrr } from './plan-offers.service.js'

let app: FastifyInstance

const row = (plan_type: string, over: Record<string, unknown> = {}) => ({
  plan_type, price_fcfa: null, price_unit: 'per_year', is_published: true, is_featured: plan_type === 'business',
  updated_at: null, ...over,
})
const ALL_ROWS = ['starter', 'business', 'enterprise', 'public_sector'].map(p => row(p))

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(publicPlansRoutes, { prefix: '/public/plans' })
  await app.register(planOffersAdminRoutes, { prefix: '/platform/plan-offers' })
  await app.ready()
})
afterAll(async () => { await app.close() })
const TIER_ROWS = [
  { min_employees: 151, max_employees: 500, price_fcfa: 2_000_000 },
  { min_employees: 501, max_employees: 1000, price_fcfa: null },
  { min_employees: 1001, max_employees: null, price_fcfa: null },
]
/** Réponse par défaut : paliers pour enterprise_tiers, offres pour le reste. */
const defaultQuery = async (sql: string) => ({ rows: /enterprise_tiers/i.test(sql) && /SELECT/i.test(sql) ? TIER_ROWS : ALL_ROWS })
beforeEach(() => { queryMock.mockReset().mockImplementation(defaultQuery); auditMock.mockClear() })

describe('GET /public/plans', () => {
  it('renvoie les 4 offres dans l’ordre, prix null et plafonds du plan', async () => {
    const res = await app.inject({ method: 'GET', url: '/public/plans' })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as Array<Record<string, unknown>>
    expect(body.map(p => p.planType)).toEqual(['starter', 'business', 'enterprise', 'public_sector'])
    expect(body.map(p => p.priceFcfa)).toEqual([null, null, null, null])
    expect(body.map(p => p.maxEmployees)).toEqual([30, 150, 9999, 500])
    expect(body.map(p => p.maxUsers)).toEqual([30, 100, 9999, 200])
    expect(body.map(p => p.featured)).toEqual([false, true, false, false])
  })

  it('vitrine « Sur devis » : le prix du premier palier Entreprise n’est jamais publié', async () => {
    const res = await app.inject({ method: 'GET', url: '/public/plans' })
    const body = JSON.parse(res.body) as Array<Record<string, unknown>>
    expect(body.find(p => p.planType === 'enterprise')).toMatchObject({ priceFcfa: null, priceUnit: 'per_year' })
    expect(body.every(p => p.fromPrice === undefined)).toBe(true)
    expect(res.body).not.toContain('2000000')
  })

  it('remet dans l’ordre même si la base renvoie en désordre, sans exposer le prix saisi pour la facturation', async () => {
    queryMock.mockImplementation(async (sql: string) => ({ rows: /enterprise_tiers/i.test(sql) ? TIER_ROWS : [row('public_sector'), row('starter', { price_fcfa: 25000, price_unit: 'per_year' })] }))
    const res = await app.inject({ method: 'GET', url: '/public/plans' })
    const body = JSON.parse(res.body) as Array<Record<string, unknown>>
    expect(body.map(p => p.planType)).toEqual(['starter', 'public_sector'])
    expect(body[0]).toMatchObject({ priceFcfa: null, priceUnit: 'per_year' })
    expect(res.body).not.toContain('25000')
  })

  it('n’expose pas une offre non publiée', async () => {
    queryMock.mockImplementation(async (sql: string) => ({ rows: /enterprise_tiers/i.test(sql) ? TIER_ROWS : [row('starter'), row('business', { is_published: false }), row('enterprise')] }))
    const res = await app.inject({ method: 'GET', url: '/public/plans' })
    const body = JSON.parse(res.body) as Array<Record<string, unknown>>
    expect(body.map(p => p.planType)).toEqual(['starter', 'enterprise'])
  })

  it('pose un cache public de 5 minutes', async () => {
    const res = await app.inject({ method: 'GET', url: '/public/plans' })
    expect(res.headers['cache-control']).toBe('public, max-age=300')
  })

  it('répond 503 sans trace de pile quand la base échoue', async () => {
    queryMock.mockRejectedValue(new Error('connection refused at pg/lib/client.js:42'))
    const res = await app.inject({ method: 'GET', url: '/public/plans' })
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body)).toHaveProperty('error')
    expect(res.body).not.toMatch(/connection refused|client\.js|\bat \w/)
  })
})

// ─── Administration super_admin ──────────────────────────────────────────────
const tok = (role: string) => app.jwt.sign({
  sub: role === 'super_admin' ? 'sa1' : 'u1', tenantId: role === 'super_admin' ? null : 't1',
  schemaName: role === 'super_admin' ? 'platform' : 'tenant_x', role,
  email: 'x@y.ci', firstName: 'A', lastName: 'B', employeeId: null,
})
const h = (role: string) => ({ authorization: `Bearer ${tok(role)}` })
const offer = (planType: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  planType, priceFcfa: null, priceUnit: 'per_year', isPublished: true, isFeatured: false, ...over,
})
const validTiers = (): Record<string, unknown>[] => [
  { minEmployees: 151, maxEmployees: 500, priceFcfa: 2_000_000 },
  { minEmployees: 501, maxEmployees: 1000, priceFcfa: 3_500_000 },
  { minEmployees: 1001, maxEmployees: null, priceFcfa: null },
]
const validBody = (): { offers: Record<string, unknown>[]; enterpriseTiers: Record<string, unknown>[] } => ({ enterpriseTiers: validTiers(), offers: ['starter', 'business', 'enterprise', 'public_sector'].map(p =>
  offer(p, p === 'starter' ? { priceFcfa: 65000 } : p === 'business' ? { priceFcfa: 10000, priceUnit: 'per_year', isFeatured: true } : {})) })
const updates = () => queryMock.mock.calls.filter(c => /UPDATE\s+platform\.plan_offers/i.test(String(c[0])))

describe('/platform/plan-offers — contrôle d’accès', () => {
  for (const method of ['GET', 'PUT'] as const) {
    for (const role of ['admin', 'hr_manager', 'employee']) {
      it(`${method} rôle ${role} → 403`, async () => {
        const res = await app.inject({ method, url: '/platform/plan-offers', headers: h(role), payload: method === 'PUT' ? validBody() : undefined })
        expect(res.statusCode).toBe(403)
      })
    }
    it(`${method} sans jeton → 401`, async () => {
      const res = await app.inject({ method, url: '/platform/plan-offers', payload: method === 'PUT' ? validBody() : undefined })
      expect(res.statusCode).toBe(401)
    })
  }
  it('GET super_admin → 200 + data', async () => {
    const res = await app.inject({ method: 'GET', url: '/platform/plan-offers', headers: h('super_admin') })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as { offers: unknown[]; enterpriseTiers: Array<Record<string, unknown>> }
    expect(body.offers).toHaveLength(4)
    expect(body.enterpriseTiers).toEqual([
      { minEmployees: 151, maxEmployees: 500, priceFcfa: 2_000_000 },
      { minEmployees: 501, maxEmployees: 1000, priceFcfa: null },
      { minEmployees: 1001, maxEmployees: null, priceFcfa: null },
    ])
  })
})

describe('PUT /platform/plan-offers — validation', () => {
  const bad = async (body: unknown) => {
    const res = await app.inject({ method: 'PUT', url: '/platform/plan-offers', headers: h('super_admin'), payload: body as object })
    expect(res.statusCode).toBe(400)
    expect(updates()).toHaveLength(0)
  }
  it('deux offres mises en avant → 400', async () => {
    const b = validBody(); b.offers[0]!.isFeatured = true
    await bad(b)
  })
  it('prix négatif → 400', async () => {
    const b = validBody(); b.offers[0]!.priceFcfa = -1
    await bad(b)
  })
  it('prix au-delà de la colonne integer (2 147 483 648) → 400, sans UPDATE', async () => {
    const b = validBody(); b.offers[0]!.priceFcfa = 2_147_483_648
    await bad(b)
  })
  it('prix égal à la borne (2 147 483 647) accepté', async () => {
    const b = validBody(); b.offers[0]!.priceFcfa = 2_147_483_647
    const res = await app.inject({ method: 'PUT', url: '/platform/plan-offers', headers: h('super_admin'), payload: b as object })
    expect(res.statusCode).toBe(200)
  })
  it('prix décimal → 400', async () => {
    const b = validBody(); b.offers[0]!.priceFcfa = 1500.5
    await bad(b)
  })
  it('planType trial → 400', async () => {
    const b = validBody(); b.offers[0]!.planType = 'trial'
    await bad(b)
  })
  it('champ inconnu → 400', async () => {
    const b = validBody(); b.offers[0]!.maxUsers = 5
    await bad(b)
  })
  it('offre manquante ou dupliquée → 400', async () => {
    const b = validBody(); b.offers[3]!.planType = 'starter'
    await bad(b)
    await bad({ ...validBody(), offers: validBody().offers.slice(0, 3) })
  })
  it('paliers absents → 400', async () => {
    await bad({ offers: validBody().offers })
  })
  it('paliers non contigus → 400', async () => {
    const b = validBody(); b.enterpriseTiers[1]!.minEmployees = 600
    await bad(b)
  })
  it('premier palier ne commençant pas à 151 → 400', async () => {
    const b = validBody(); b.enterpriseTiers[0]!.minEmployees = 100
    await bad(b)
  })
  it('palier intermédiaire ouvert ou dernier borné → 400', async () => {
    const open = validBody(); open.enterpriseTiers[1]!.maxEmployees = null
    await bad(open)
    const closed = validBody(); closed.enterpriseTiers[2]!.maxEmployees = 5000
    await bad(closed)
  })
  it('plus de 10 paliers → 400', async () => {
    const tiers: Record<string, unknown>[] = []
    for (let i = 0; i < 11; i++) tiers.push({ minEmployees: 151 + i * 100, maxEmployees: i === 10 ? null : 250 + i * 100, priceFcfa: 1 })
    await bad({ ...validBody(), enterpriseTiers: tiers })
  })
  it('prix de palier négatif ou décimal → 400', async () => {
    const neg = validBody(); neg.enterpriseTiers[0]!.priceFcfa = -5
    await bad(neg)
    const dec = validBody(); dec.enterpriseTiers[0]!.priceFcfa = 10.5
    await bad(dec)
  })
})

describe('PUT /platform/plan-offers — écriture', () => {
  it('PUT valide : paliers réécrits dans la même transaction, réponse = état relu', async () => {
    const res = await app.inject({ method: 'PUT', url: '/platform/plan-offers', headers: h('super_admin'), payload: validBody() })
    expect(res.statusCode).toBe(200)
    const sqls = queryMock.mock.calls.map(c => String(c[0]))
    const del = sqls.findIndex(q => /DELETE FROM platform\.enterprise_tiers/i.test(q))
    expect(del).toBeGreaterThan(sqls.indexOf('BEGIN'))
    expect(sqls.indexOf('COMMIT')).toBeGreaterThan(del)
    const inserts = queryMock.mock.calls.filter(c => /INSERT INTO platform\.enterprise_tiers/i.test(String(c[0])))
    expect(inserts.map(c => c[1])).toEqual([
      [0, 151, 500, 2_000_000],
      [1, 501, 1000, 3_500_000],
      [2, 1001, null, null],
    ])
    const body = JSON.parse(res.body) as { offers: unknown[]; enterpriseTiers: unknown[] }
    expect(body.offers).toHaveLength(4)
    expect(body.enterpriseTiers).toHaveLength(3)
  })
  it('un UPDATE par offre dans une transaction, updated_by, audit', async () => {
    const res = await app.inject({ method: 'PUT', url: '/platform/plan-offers', headers: h('super_admin'), payload: validBody() })
    expect(res.statusCode).toBe(200)
    const sqls = queryMock.mock.calls.map(c => String(c[0]))
    expect(sqls).toContain('BEGIN')
    expect(sqls).toContain('COMMIT')
    expect(updates()).toHaveLength(4)
    expect(updates()[0]?.[1]).toContain('sa1')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ userId: 'sa1', action: 'plan_offers.update', entity: 'plan_offers' }))
  })
  it('échec SQL → ROLLBACK, 500 sans fuite, pas d’audit', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      if (/UPDATE\s+platform\.plan_offers/i.test(sql)) throw new Error('boom at pg/lib/x.js:1')
      return defaultQuery(sql)
    })
    const res = await app.inject({ method: 'PUT', url: '/platform/plan-offers', headers: h('super_admin'), payload: validBody() })
    expect(res.statusCode).toBe(500)
    expect(res.body).not.toMatch(/boom|x\.js/)
    expect(queryMock.mock.calls.map(c => String(c[0]))).toContain('ROLLBACK')
    expect(auditMock).not.toHaveBeenCalled()
  })
})

describe('PUT /platform/plan-offers — paliers Entreprise en cours d’usage', () => {
  const withEnterpriseSub = (present: boolean) => queryMock.mockImplementation(async (sql: string) => {
    if (/FROM platform\.subscriptions/i.test(sql)) return { rows: present ? [{ '?column?': 1 }] : [] }
    return defaultQuery(sql)
  })
  const put = (body: unknown) => app.inject({ method: 'PUT', url: '/platform/plan-offers', headers: h('super_admin'), payload: body as object })
  const rewritesTiers = () => queryMock.mock.calls.some(c => /INSERT INTO platform\.enterprise_tiers/i.test(String(c[0])))

  it('bornes modifiées avec un abonnement Entreprise actif → 409, ROLLBACK, rien réécrit', async () => {
    withEnterpriseSub(true)
    const b = validBody()
    b.enterpriseTiers = [
      { minEmployees: 151, maxEmployees: 400, priceFcfa: 2_000_000 },
      { minEmployees: 401, maxEmployees: 1000, priceFcfa: 3_500_000 },
      { minEmployees: 1001, maxEmployees: null, priceFcfa: null },
    ]
    const res = await put(b)
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).reason).toBe('enterprise_tiers_in_use')
    expect(queryMock.mock.calls.map(c => String(c[0]))).toContain('ROLLBACK')
    expect(rewritesTiers()).toBe(false)
    expect(updates()).toHaveLength(0)
    expect(auditMock).not.toHaveBeenCalled()
  })
  it('palier ajouté avec un abonnement Entreprise actif → 409', async () => {
    withEnterpriseSub(true)
    const b = validBody()
    b.enterpriseTiers = [
      { minEmployees: 151, maxEmployees: 500, priceFcfa: 2_000_000 },
      { minEmployees: 501, maxEmployees: 1000, priceFcfa: 3_500_000 },
      { minEmployees: 1001, maxEmployees: 2000, priceFcfa: null },
      { minEmployees: 2001, maxEmployees: null, priceFcfa: null },
    ]
    expect((await put(b)).statusCode).toBe(409)
  })
  it('seuls les prix changent avec un abonnement Entreprise actif → 200', async () => {
    withEnterpriseSub(true)
    const b = validBody()
    b.enterpriseTiers = b.enterpriseTiers.map(t => ({ ...t, priceFcfa: 9_000_000 }))
    expect((await put(b)).statusCode).toBe(200)
    expect(rewritesTiers()).toBe(true)
  })
  it('bornes modifiées sans abonnement Entreprise en cours → 200, requête ciblée', async () => {
    withEnterpriseSub(false)
    const b = validBody()
    b.enterpriseTiers = [
      { minEmployees: 151, maxEmployees: 400, priceFcfa: 2_000_000 },
      { minEmployees: 401, maxEmployees: null, priceFcfa: 3_500_000 },
    ]
    expect((await put(b)).statusCode).toBe(200)
    const sub = queryMock.mock.calls.map(c => String(c[0])).find(q => /FROM platform\.subscriptions/i.test(q))
    expect(sub).toMatch(/plan_type = 'enterprise'/)
    expect(sub).toMatch(/state IN \('active', 'locked'\)/)
    expect(sub).toMatch(/billing_enabled = true/)
  })
})

describe('estimateMrr', () => {
  const o = (planType: PlanOfferType, priceFcfa: number | null, priceUnit: PlanPriceUnit = 'per_year') =>
    ({ planType, priceFcfa, priceUnit, isPublished: true, isFeatured: false, updatedAt: null })
  const tiers = [
    { minEmployees: 151, maxEmployees: 500, priceFcfa: 2_400_000 },
    { minEmployees: 501, maxEmployees: null, priceFcfa: 6_000_000 },
  ]
  const sub = (planType: string | null, tierIndex: number | null = null, negotiatedPriceFcfa: number | null = null) =>
    ({ planType, tierIndex, negotiatedPriceFcfa })
  it('aucun abonnement facturé → null', () => {
    expect(estimateMrr([], [o('starter', 300_000)], tiers)).toBeNull()
  })
  it('prix annuels ÷ 12, palier Entreprise par tier_index, prix négocié prioritaire', () => {
    const subs = [sub('starter'), sub('enterprise', 1), sub('business', null, 1_200_000)]
    // 300 000 + 6 000 000 + 1 200 000 = 7 500 000 / 12 = 625 000
    expect(estimateMrr(subs, [o('starter', 300_000), o('business', 900_000)], tiers)).toBe(625_000)
  })
  it('arrondi à l’entier et prix inconnu compté pour 0', () => {
    expect(estimateMrr([sub('starter'), sub('business')], [o('starter', 100_000), o('business', null)], tiers)).toBe(8333)
  })
})

describe('PLAN_OFFER_LIMITS', () => {
  it('reste égal aux plafonds de PLAN_DEFAULTS', () => {
    for (const t of PLAN_OFFER_TYPES) expect(PLAN_OFFER_LIMITS[t]).toEqual(PLAN_DEFAULTS[t])
  })
})
