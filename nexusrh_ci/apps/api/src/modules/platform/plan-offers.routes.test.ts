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
  plan_type, price_fcfa: null, price_unit: 'per_month', is_published: true, is_featured: plan_type === 'business',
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
beforeEach(() => { queryMock.mockReset().mockResolvedValue({ rows: ALL_ROWS }); auditMock.mockClear() })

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

  it('remet dans l’ordre même si la base renvoie en désordre, et expose le prix saisi', async () => {
    queryMock.mockResolvedValue({ rows: [row('public_sector'), row('starter', { price_fcfa: 25000, price_unit: 'per_employee_month' })] })
    const res = await app.inject({ method: 'GET', url: '/public/plans' })
    const body = JSON.parse(res.body) as Array<Record<string, unknown>>
    expect(body.map(p => p.planType)).toEqual(['starter', 'public_sector'])
    expect(body[0]).toMatchObject({ priceFcfa: 25000, priceUnit: 'per_employee_month' })
  })

  it('n’expose pas une offre non publiée', async () => {
    queryMock.mockResolvedValue({ rows: [row('starter'), row('business', { is_published: false }), row('enterprise')] })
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
  planType, priceFcfa: null, priceUnit: 'per_month', isPublished: true, isFeatured: false, ...over,
})
const validBody = (): { offers: Record<string, unknown>[] } => ({ offers: ['starter', 'business', 'enterprise', 'public_sector'].map(p =>
  offer(p, p === 'starter' ? { priceFcfa: 65000 } : p === 'business' ? { priceFcfa: 10000, priceUnit: 'per_employee_month', isFeatured: true } : {})) })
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
    expect(JSON.parse(res.body).data).toHaveLength(4)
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
    await bad({ offers: validBody().offers.slice(0, 3) })
  })
})

describe('PUT /platform/plan-offers — écriture', () => {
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
      return { rows: ALL_ROWS }
    })
    const res = await app.inject({ method: 'PUT', url: '/platform/plan-offers', headers: h('super_admin'), payload: validBody() })
    expect(res.statusCode).toBe(500)
    expect(res.body).not.toMatch(/boom|x\.js/)
    expect(queryMock.mock.calls.map(c => String(c[0]))).toContain('ROLLBACK')
    expect(auditMock).not.toHaveBeenCalled()
  })
})

describe('estimateMrr', () => {
  const o = (planType: PlanOfferType, priceFcfa: number | null, priceUnit: PlanPriceUnit = 'per_month') =>
    ({ planType, priceFcfa, priceUnit, isPublished: true, isFeatured: false, updatedAt: null })
  const t = (planType: string, status: string, maxEmployees: number | null = 30) => ({ planType, status, maxEmployees })
  it('aucun prix → null', () => {
    expect(estimateMrr([o('starter', null), o('business', null)], [t('starter', 'active')])).toBeNull()
  })
  it('forfait mensuel × tenants actifs', () => {
    expect(estimateMrr([o('starter', 65000)], [t('starter', 'active'), t('starter', 'active')])).toBe(130000)
  })
  it('par salarié et par mois × max_employees', () => {
    expect(estimateMrr([o('business', 10000, 'per_employee_month')], [t('business', 'active', 150)])).toBe(1500000)
  })
  it('trial et suspendus ignorés, effectif null = 0', () => {
    expect(estimateMrr([o('starter', 65000), o('business', 10000, 'per_employee_month')],
      [t('trial', 'active'), t('starter', 'suspended'), t('starter', 'trial'), t('business', 'active', null)])).toBe(0)
  })
})

describe('PLAN_OFFER_LIMITS', () => {
  it('reste égal aux plafonds de PLAN_DEFAULTS', () => {
    for (const t of PLAN_OFFER_TYPES) expect(PLAN_OFFER_LIMITS[t]).toEqual(PLAN_DEFAULTS[t])
  })
})
