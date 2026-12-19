/**
 * Archivage d'un responsable par un appelant au périmètre RESTREINT : le 409
 * ne nomme que les subordonnés de son périmètre, les autres sont seulement
 * comptés (hors périmètre = invisible, règle produit).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock, SCOPE } = vi.hoisted(() => ({ queryMock: vi.fn(), SCOPE: `e.legal_entity_id = 'le-abj'` }))
vi.mock('pg', () => ({
  Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }),
}))
vi.mock('../../services/redis.js', () => ({
  blacklistToken:     vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
}))
vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
    ai: { apiKey: 'sk-ant-test', model: 'claude-sonnet-4', maxTokens: 1024, temperature: 0.3 },
    mistral: { apiKey: '', model: 'mistral-large', apiUrl: 'https://api.mistral.ai/v1' },
  },
}))
vi.mock('../../utils/schema-migrations.js', () => ({ ensureTenantSchema: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@nexusrhci/shared/crypto', () => ({
  encryptIfPresent: vi.fn((v) => v),
  decryptIfPresent: vi.fn((v) => v),
  decryptStoredValue: vi.fn((v: string | null | undefined) => v ?? null),
}))
// Périmètre restreint (p. ex. RAF de site) : le responsable visé est dans le
// périmètre, une partie de son équipe non.
vi.mock('../../utils/hr-scope.js', async (orig) => ({
  ...(await orig<typeof import('../../utils/hr-scope.js')>()),
  requestHrScope: vi.fn().mockResolvedValue(SCOPE),
  employeeInHrScope: vi.fn().mockResolvedValue(true),
}))

import authPlugin from '../../plugins/auth.js'
import employeesRoutes from './employees.routes.js'

const EMP = '22222222-2222-4222-8222-222222222222'
const IN = '33333333-3333-4333-8333-333333333333'
const OUT1 = '44444444-4444-4444-8444-444444444444'
const OUT2 = '55555555-5555-4555-8555-555555555555'

let app: FastifyInstance
beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(employeesRoutes, { prefix: '/employees' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => { queryMock.mockReset() })

describe('DELETE /employees/:id — responsable avec équipe, appelant à périmètre restreint', () => {
  it('409 : seuls les subordonnés du périmètre sont nommés, les autres comptés', async () => {
    const teamSql: string[] = []
    queryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT first_name, last_name, employee_number')) {
        return { rows: [{ first_name: 'Chef', last_name: 'Site', employee_number: 'M1' }] }
      }
      if (sql.includes('e.manager_id = $1')) {
        teamSql.push(sql)
        return { rows: [
          { id: IN, first_name: 'Awa', last_name: 'Koné', visible: true },
          { id: OUT1, first_name: 'Koffi', last_name: 'Yao', visible: false },
          // Sans filiale : le prédicat de périmètre vaut NULL → hors périmètre.
          { id: OUT2, first_name: 'Paul', last_name: 'Aka', visible: null },
        ] }
      }
      return { rows: [] }
    })
    const token = app.jwt.sign({
      sub: 'u-hr', tenantId: 't1', schemaName: 'tenant_sotra', role: 'hr_manager',
      email: 'rh@sotra.ci', firstName: 'Test', lastName: 'RH', employeeId: null,
    })
    const res = await app.inject({ method: 'DELETE', url: `/employees/${EMP}`, headers: { authorization: `Bearer ${token}` } })
    expect(res.statusCode).toBe(409)
    // Le blocage porte sur l'équipe COMPLÈTE : le périmètre ne filtre que l'affichage.
    expect(teamSql[0]).toContain(`COALESCE((${SCOPE}), false) AS visible`)
    expect(teamSql[0]).not.toContain(`AND ${SCOPE}`)
    const body = JSON.parse(res.body) as { code: string; error: string; employees: Array<{ id: string; name: string }>; hiddenCount: number }
    expect(body.code).toBe('HAS_ACTIVE_SUBORDINATES')
    expect(body.employees).toEqual([{ id: IN, name: 'Awa Koné' }])
    expect(body.hiddenCount).toBe(2)
    expect(body.error).toContain('3 salarié(s) actif(s) : Awa Koné, et 2 hors de votre périmètre')
    for (const leak of ['Koffi', 'Yao', 'Paul', 'Aka', OUT1, OUT2]) expect(res.body).not.toContain(leak)
  })
})
