/**
 * GET/PUT /settings/recruitment-privacy — durée de conservation des candidatures
 * non retenues et contact « données personnelles » affiché aux candidats
 * (loi CI n° 2013-450, art. 16, 28, 43 ; étude ARTCI du 18/12/2026, écart B-04).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.hoisted(() => { process.env['EMAIL_WAIT_MS'] = '50' })
vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }) }))
vi.mock('../../services/redis.js', () => ({
  blacklistToken:     vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
  setTokenEpoch:      vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../db/provisioning.js', () => ({ provisionTenantSchema: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/email.js', () => ({
  sendEmployeeWelcomeEmail: vi.fn().mockResolvedValue({ sent: true }),
  sendTestEmail:            vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@nexusrhci/shared/ssrf-guard', () => ({
  isSafeOutboundUrl:      vi.fn(async () => ({ ok: true as const })),
  assertSafeOutboundUrl:  vi.fn(async (raw: string) => new URL(raw)),
  assertSafeOutboundHost: vi.fn(async () => undefined),
  SsrfBlockedError:       class extends Error {},
}))
vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
  },
}))

import authPlugin from '../../plugins/auth.js'
import settingsRoutes from './settings.routes.js'

const TENANT = 'tenant_sotra'
let app: FastifyInstance
const token = (role: string) => app.jwt.sign({
  sub: `u-${role}`, tenantId: 't1', schemaName: TENANT, role,
  email: `${role}@sotra.ci`, firstName: 'A', lastName: 'B', employeeId: null,
})
const call = (method: 'GET' | 'PUT', role: string, payload?: unknown) =>
  app.inject({ method, url: '/settings/recruitment-privacy', headers: { authorization: `Bearer ${token(role)}` }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) })

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(settingsRoutes, { prefix: '/settings' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => { queryMock.mockReset().mockResolvedValue({ rows: [], rowCount: 0 }) })

describe('lecture', () => {
  it('admin et hr_manager lisent ; défaut 24 mois si non renseigné', async () => {
    queryMock.mockResolvedValue({ rows: [{ application_retention_months: null, recruitment_privacy_contact: null }], rowCount: 1 })
    for (const role of ['admin', 'hr_manager']) {
      const res = await call('GET', role)
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json().data).toEqual({ retentionMonths: 24, isDefault: true, contactEmail: null, defaultMonths: 24, minMonths: 1, maxMonths: 120 })
    }
  })
  it('employee refusé (403)', async () => {
    expect((await call('GET', 'employee')).statusCode).toBe(403)
  })
})

describe('écriture', () => {
  it('réservée à l\'admin — hr_manager refusé (403)', async () => {
    expect((await call('PUT', 'hr_manager', { retentionMonths: 12 })).statusCode).toBe(403)
  })
  it('admin enregistre durée et contact, journalisé', async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 't1' }], rowCount: 1 })
    const res = await call('PUT', 'admin', { retentionMonths: 12, contactEmail: 'dpo@sotra.ci' })
    expect(res.statusCode, res.body).toBe(200)
    const upd = queryMock.mock.calls.find((c) => String(c[0]).includes('UPDATE platform.tenants'))
    expect(String(upd?.[0])).toContain('application_retention_months')
    expect(upd?.[1]).toEqual([12, 'dpo@sotra.ci', TENANT])
    const audit = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(audit?.[1]).toContain('settings.recruitment_privacy_updated')
  })
  it('null = retour au défaut (24 mois)', async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 't1' }], rowCount: 1 })
    const res = await call('PUT', 'admin', { retentionMonths: null, contactEmail: null })
    expect(res.statusCode).toBe(200)
    const upd = queryMock.mock.calls.find((c) => String(c[0]).includes('UPDATE platform.tenants'))
    expect(upd?.[1]).toEqual([null, null, TENANT])
  })
  it('durée hors bornes ou e-mail invalide → 400', async () => {
    expect((await call('PUT', 'admin', { retentionMonths: 0 })).statusCode).toBe(400)
    expect((await call('PUT', 'admin', { retentionMonths: 121 })).statusCode).toBe(400)
    expect((await call('PUT', 'admin', { retentionMonths: 12, contactEmail: 'pas un email' })).statusCode).toBe(400)
  })
})
