/**
 * GOLDEN — Offres publiques : GET /public/plans.
 * Route sans authentification : verrouille l'ordre, les plafonds, le prix NULL
 * (« sur devis »), le masquage des offres non publiées, le cache et l'absence
 * de fuite d'erreur interne.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }) }))

vi.mock('../../utils/schema-migrations.js', () => ({
  ensurePlatformSchema: vi.fn().mockResolvedValue(undefined),
  ensureTenantSchema:   vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
  },
}))

// Le service de provisioning charge tout le provisioning : inutile ici, on n'en lit que la constante.
vi.mock('../../db/provisioning.js', () => ({ provisionTenantSchema: vi.fn(), seedPayrollRulesCI: vi.fn(), seedAbsenceTypesCI: vi.fn() }))
vi.mock('../../db/habilitations-bootstrap.js', () => ({ provisionHabilitationStructure: vi.fn() }))
vi.mock('../../services/email.js', () => ({ sendWelcomeTenantEmail: vi.fn() }))
vi.mock('../../db/seed-demo.js', () => ({ seedDemoTenant: vi.fn() }))
vi.mock('../../db/admin-employee.js', () => ({ ensureAdminEmployeeRecord: vi.fn() }))

import { PLAN_OFFER_LIMITS, PLAN_OFFER_TYPES } from '@nexusrhci/shared/plan-offers'
import { PLAN_DEFAULTS } from '../../services/tenant-provisioning.service.js'
import { publicPlansRoutes } from './plan-offers.routes.js'

let app: FastifyInstance

const row = (plan_type: string, over: Record<string, unknown> = {}) => ({
  plan_type, price_fcfa: null, price_unit: 'per_month', is_published: true, is_featured: plan_type === 'business',
  updated_at: null, ...over,
})
const ALL_ROWS = ['starter', 'business', 'enterprise', 'public_sector'].map(p => row(p))

beforeAll(async () => {
  app = Fastify()
  await app.register(publicPlansRoutes, { prefix: '/public/plans' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => { queryMock.mockReset().mockResolvedValue({ rows: ALL_ROWS }) })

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

describe('PLAN_OFFER_LIMITS', () => {
  it('reste égal aux plafonds de PLAN_DEFAULTS', () => {
    for (const t of PLAN_OFFER_TYPES) expect(PLAN_OFFER_LIMITS[t]).toEqual(PLAN_DEFAULTS[t])
  })
})
