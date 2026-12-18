/**
 * « Demandes et inscriptions » (/platform/leads) — super_admin uniquement.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }) }))

vi.mock('../../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
  getTokenEpoch: vi.fn().mockResolvedValue(0),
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

import authPlugin from '../../plugins/auth.js'
import { leadsRoutes } from './leads.routes.js'

const ID = '11111111-1111-4111-8111-111111111111'
const AGENCY = '22222222-2222-4222-8222-222222222222'
let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(leadsRoutes, { prefix: '/platform/leads' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => {
  queryMock.mockReset().mockResolvedValue({ rows: [] })
  auditMock.mockClear()
})

const tok = (role: string) => app.jwt.sign({
  sub: role === 'super_admin' ? 'sa1' : 'u1', tenantId: role === 'super_admin' ? null : 't1',
  schemaName: role === 'super_admin' ? 'platform' : 'tenant_x', role,
  email: 'x@y.ci', firstName: 'A', lastName: 'B', employeeId: null,
})
const h = (role: string) => ({ authorization: `Bearer ${tok(role)}` })

describe('RBAC', () => {
  it.each([
    ['GET', '/platform/leads/signups'], ['GET', '/platform/leads/demos'], ['GET', '/platform/leads/partner-codes'],
    ['POST', '/platform/leads/partner-codes'], ['PATCH', `/platform/leads/partner-codes/${ID}`],
    ['PATCH', `/platform/leads/signups/${ID}`], ['PATCH', `/platform/leads/demos/${ID}`],
  ])('%s %s : 401 sans jeton, 403 pour un admin de tenant', async (method, url) => {
    const m = method as 'GET' | 'POST' | 'PATCH'
    expect((await app.inject({ method: m, url, payload: method === 'GET' ? undefined : {} })).statusCode).toBe(401)
    expect((await app.inject({ method: m, url, headers: h('admin'), payload: method === 'GET' ? undefined : {} })).statusCode).toBe(403)
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('GET /signups', () => {
  it('statut affiché calculé : en attente expirée = abandonnée ; code partenaire brut et résolu', async () => {
    const past = new Date(Date.now() - 3600_000).toISOString()
    const future = new Date(Date.now() + 3600_000).toISOString()
    const base = {
      company: 'ACME', country_code: 'CIV', city: 'Abidjan', headcount: '1-20', first_name: 'A', last_name: 'B',
      email: 'a@acme.ci', phone: null, plan: 'starter', partner_code_raw: 'CAB-01', partner_code: 'CAB-01',
      partner_label: 'Cabinet', tenant_id: null, tenant_slug: null, created_at: past, confirmed_at: null, contacted_at: null,
    }
    queryMock.mockResolvedValueOnce({ rows: [
      { ...base, id: '1', status: 'pending', expires_at: future },
      { ...base, id: '2', status: 'pending', expires_at: past },
      { ...base, id: '3', status: 'created', expires_at: past, tenant_id: 't', tenant_slug: 'acme' },
    ] })
    const res = await app.inject({ method: 'GET', url: '/platform/leads/signups', headers: h('super_admin') })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as { data: Array<{ status: string; partnerCode: string; tenantSlug: string | null }> }
    expect(body.data.map(d => d.status)).toEqual(['email_pending', 'abandoned', 'created'])
    expect(body.data[2]!.tenantSlug).toBe('acme')
    // Ni jeton ni empreinte ne sortent.
    expect(res.body).not.toContain('token')
  })

  it('erreur base → 500 générique', async () => {
    queryMock.mockRejectedValueOnce(new Error('relation x does not exist'))
    const res = await app.inject({ method: 'GET', url: '/platform/leads/signups', headers: h('super_admin') })
    expect(res.statusCode).toBe(500)
    expect(res.body).not.toContain('relation')
  })
})

describe('PATCH contacté', () => {
  it('marque une démo contactée et trace l’action', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: ID, contacted_at: '2026-12-18T10:00:00Z' }] })
    const res = await app.inject({ method: 'PATCH', url: `/platform/leads/demos/${ID}`, headers: h('super_admin'), payload: { contacted: true } })
    expect(res.statusCode).toBe(200)
    expect(String(queryMock.mock.calls[0]![0])).toContain('UPDATE platform.demo_requests')
    expect(queryMock.mock.calls[0]![1]).toEqual([ID, true, 'sa1'])
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'demo_request.contacted' }))
  })
  it('inscription inconnue → 404 ; identifiant non UUID ou corps invalide → 400', async () => {
    expect((await app.inject({ method: 'PATCH', url: `/platform/leads/signups/${ID}`, headers: h('super_admin'), payload: { contacted: true } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'PATCH', url: '/platform/leads/signups/abc', headers: h('super_admin'), payload: { contacted: true } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PATCH', url: `/platform/leads/signups/${ID}`, headers: h('super_admin'), payload: { contacted: 'yes' } })).statusCode).toBe(400)
  })
})

describe('Codes partenaires', () => {
  it('création : code canonisé en majuscules, cabinet vérifié, audit', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ x: 1 }] }) // cabinet existe
      .mockResolvedValueOnce({ rows: [] })         // pas de doublon
      .mockResolvedValueOnce({ rows: [{ id: ID }] })
    const res = await app.inject({
      method: 'POST', url: '/platform/leads/partner-codes', headers: h('super_admin'),
      payload: { code: 'cab-expert', label: 'Cabinet Expertise', agencyId: AGENCY },
    })
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body).data.code).toBe('CAB-EXPERT')
    expect(queryMock.mock.calls[2]![1]).toEqual(['CAB-EXPERT', 'Cabinet Expertise', AGENCY, null, null, 'sa1'])
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'partner_code.created' }))
  })
  it('doublon → 409 ; cabinet inconnu → 400 ; code invalide → 400', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ x: 1 }] })
    expect((await app.inject({ method: 'POST', url: '/platform/leads/partner-codes', headers: h('super_admin'), payload: { code: 'ABC', label: 'Libre' } })).statusCode).toBe(409)
    queryMock.mockResolvedValueOnce({ rows: [] })
    expect((await app.inject({ method: 'POST', url: '/platform/leads/partner-codes', headers: h('super_admin'), payload: { code: 'ABC', label: 'Libre', agencyId: AGENCY } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/platform/leads/partner-codes', headers: h('super_admin'), payload: { code: 'a b', label: 'Libre' } })).statusCode).toBe(400)
  })
  it('modification : seules les colonnes autorisées, valeurs paramétrées', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: ID }] })
    const res = await app.inject({ method: 'PATCH', url: `/platform/leads/partner-codes/${ID}`, headers: h('super_admin'), payload: { isActive: false } })
    expect(res.statusCode).toBe(200)
    expect(String(queryMock.mock.calls[0]![0])).toContain('SET is_active = $2')
    expect(queryMock.mock.calls[0]![1]).toEqual([ID, false])
    expect((await app.inject({ method: 'PATCH', url: `/platform/leads/partner-codes/${ID}`, headers: h('super_admin'), payload: { code: 'X' } })).statusCode).toBe(400)
  })
})
