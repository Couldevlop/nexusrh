/**
 * Lecture seule pour impayé — hook `onRequest` réel de `buildApp()`.
 *
 * Monté sur l'application complète pour que l'ordre des hooks soit celui de la
 * production : le hors-ligne (503) passe AVANT la lecture seule (402).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'

vi.hoisted(() => {
  process.env.NODE_ENV     = 'test'
  process.env.DATABASE_URL = 'postgresql://test:test@localhost:5434/test'
  process.env.JWT_SECRET   = 'billing-readonly-secret-minimum-32-characters!'
  process.env.LOG_LEVEL    = 'silent'
})

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.mock('pg', () => ({
  Pool: vi.fn(function () {
    return { query: queryMock, end: vi.fn(), connect: vi.fn(async () => ({ query: queryMock, release: vi.fn() })) }
  }),
}))
vi.mock('./services/redis.js', () => ({
  redis:              { quit: vi.fn(), disconnect: vi.fn() },
  blacklistToken:     vi.fn().mockResolvedValue(undefined),
  blacklistTokenSafe: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
  getTokenEpoch:      vi.fn().mockResolvedValue(0),
  setTokenEpoch:      vi.fn().mockResolvedValue(undefined),
  consumeTotpStep:    vi.fn().mockResolvedValue(true),
  redisLockoutStore:  {},
}))

import { buildApp } from './app.js'
import { invalidateBillingLockCache } from './services/billing-lock.service.js'
import { offlineStatusCache } from './cache.js'

let app: FastifyInstance
let tenantStatus = 'active'
let subState = 'locked'
let billingEnabled = true

beforeAll(async () => { app = await buildApp(); await app.ready() })
afterAll(async () => { await app.close() })
beforeEach(() => {
  invalidateBillingLockCache()
  offlineStatusCache.invalidate()
  tenantStatus = 'active'
  subState = 'locked'
  billingEnabled = true
  queryMock.mockReset().mockImplementation(async (sql: string) => {
    const s = sql.replace(/\s+/g, ' ')
    if (/JOIN platform\.subscriptions/.test(s) && /schema_name = \$1/.test(s)) {
      // Le filtre SQL `AND s.billing_enabled` écarte la ligne d'un abonnement désactivé.
      if (!billingEnabled && /AND s\.billing_enabled/.test(s)) return { rows: [], rowCount: 0 }
      return { rows: [{ state: subState, invoice_number: 'NX-2027-0004' }], rowCount: 1 }
    }
    if (/SELECT status, offline_message FROM platform\.tenants WHERE schema_name/.test(s)) {
      return { rows: [{ status: tenantStatus, offline_message: null }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  })
})

const UUID = '11111111-1111-4111-8111-111111111111'
const tok = (role: string, schemaName = 'tenant_sotra') => app.jwt.sign({
  sub: UUID, jti: UUID, tenantId: role === 'super_admin' ? null : UUID, schemaName, role,
  email: 'x@sotra.ci', firstName: 'A', lastName: 'B', employeeId: null,
})
const h = (role: string, schemaName?: string) => ({ authorization: `Bearer ${tok(role, schemaName)}` })

describe('Lecture seule (402) pour un tenant verrouillé', () => {
  it('GET /employees → passe (ni 402 ni 503)', async () => {
    const r = await app.inject({ method: 'GET', url: '/employees', headers: h('admin') })
    expect(r.statusCode).not.toBe(402)
    expect(r.statusCode).not.toBe(503)
  })

  it('exports (DISA, déclaration CNPS, RNS) et bulletin PDF : routes GET → jamais 402', async () => {
    for (const [pattern, url] of [
      ['/cnps/disa/:year/export', '/cnps/disa/2026/export'],
      ['/cnps/declarations/:id/export', `/cnps/declarations/${UUID}/export`],
      ['/cnps/rns/:year/pdf', '/cnps/rns/2026/pdf'],
      ['/payroll/my-payslips/:id/pdf', `/payroll/my-payslips/${UUID}/pdf`],
    ] as const) {
      // La route existe bien en GET (un 404 du handler = « aucune donnée » simulée).
      expect(app.hasRoute({ method: 'GET', url: pattern }), pattern).toBe(true)
      const r = await app.inject({ method: 'GET', url, headers: h('admin') })
      expect(r.statusCode, url).not.toBe(402)
    }
  })

  it('session cabinet scopée sur le tenant verrouillé → peut quitter la session (/agency/*)', async () => {
    const token = app.jwt.sign({
      sub: UUID, jti: UUID, tenantId: UUID, schemaName: 'tenant_sotra', role: 'agency_owner',
      actorType: 'agency', agencyId: UUID, email: 'owner@cabinet.ci', firstName: 'A', lastName: 'B', employeeId: null,
    })
    const r = await app.inject({ method: 'POST', url: '/agency/sessions/deactivate', headers: { authorization: `Bearer ${token}` }, payload: {} })
    expect(r.statusCode).not.toBe(402)
  })

  it('POST /employees → 402 billingLocked avec le message nommant la facture', async () => {
    const r = await app.inject({ method: 'POST', url: '/employees', headers: h('admin'), payload: {} })
    expect(r.statusCode).toBe(402)
    expect(r.json()).toEqual({
      error: 'Compte en lecture seule : la facture NX-2027-0004 est impayée. Contactez votre administrateur.',
      statusCode: 402,
      billingLocked: true,
    })
  })

  it('PUT et DELETE sont aussi refusés', async () => {
    expect((await app.inject({ method: 'PUT', url: `/employees/${UUID}`, headers: h('admin'), payload: {} })).statusCode).toBe(402)
    expect((await app.inject({ method: 'DELETE', url: `/employees/${UUID}`, headers: h('admin') })).statusCode).toBe(402)
  })

  it('POST de la liste blanche (simulation de paie) → passe', async () => {
    const r = await app.inject({ method: 'POST', url: '/payroll/simulate', headers: h('admin'), payload: {} })
    expect(r.statusCode).not.toBe(402)
  })

  it('POST /cnps/disa/generate et /cnps/declarations/generate (obligations légales) → passent', async () => {
    expect((await app.inject({ method: 'POST', url: '/cnps/disa/generate', headers: h('admin'), payload: {} })).statusCode).not.toBe(402)
    expect((await app.inject({ method: 'POST', url: '/cnps/declarations/generate', headers: h('admin'), payload: {} })).statusCode).not.toBe(402)
  })

  it('POST /cnps/events/cessation (écriture RH) → 402', async () => {
    const r = await app.inject({ method: 'POST', url: '/cnps/events/cessation', headers: h('admin'), payload: {} })
    expect(r.statusCode).toBe(402)
  })

  it('les routes /billing/* et /auth/* ne sont jamais bloquées', async () => {
    expect((await app.inject({ method: 'POST', url: '/auth/logout', headers: h('admin') })).statusCode).not.toBe(402)
    expect((await app.inject({ method: 'GET', url: '/billing/status', headers: h('admin') })).statusCode).not.toBe(402)
  })

  it('super_admin et routes plateforme → jamais 402', async () => {
    const r = await app.inject({ method: 'PUT', url: '/platform/billing/settings', headers: h('super_admin', 'platform'), payload: {} })
    expect(r.statusCode).not.toBe(402)
  })

  it('tenant hors ligne ET verrouillé → 503 (le hors-ligne prime)', async () => {
    tenantStatus = 'suspended'
    const r = await app.inject({ method: 'POST', url: '/employees', headers: h('admin'), payload: {} })
    expect(r.statusCode).toBe(503)
    expect(r.json()).toMatchObject({ offline: true })
  })

  it('facturation désactivée alors que l’état est resté « locked » → POST /employees non bloqué', async () => {
    billingEnabled = false
    const r = await app.inject({ method: 'POST', url: '/employees', headers: h('admin'), payload: {} })
    expect(r.statusCode).not.toBe(402)
  })

  it('les exemptions se lisent sur le chemin, query string retirée (POST /health?x=1 → pas 402)', async () => {
    const r = await app.inject({ method: 'POST', url: '/health?x=1', headers: h('admin') })
    expect(r.statusCode).not.toBe(402)
  })

  it('tenant actif → POST /employees n’est pas bloqué par la facturation', async () => {
    subState = 'active'
    const r = await app.inject({ method: 'POST', url: '/employees', headers: h('admin'), payload: {} })
    expect(r.statusCode).not.toBe(402)
  })

  it('erreur de lecture du verrou → passe (fail-open)', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      if (/JOIN platform\.subscriptions/.test(sql)) throw new Error('db down')
      return { rows: [], rowCount: 0 }
    })
    const r = await app.inject({ method: 'POST', url: '/employees', headers: h('admin'), payload: {} })
    expect(r.statusCode).not.toBe(402)
  })
})
