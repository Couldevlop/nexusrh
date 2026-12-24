import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const EMP = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const db = vi.hoisted(() => ({
  hasSubsidiaries: false, status: 'open' as string | null, fail: false,
  calls: [] as Array<{ sql: string; params?: unknown[] }>,
}))
const query = vi.hoisted(() => async (sql: string, params?: unknown[]) => {
  const emp = '11111111-1111-4111-8111-111111111111'
  db.calls.push({ sql, params })
  if (sql.includes('platform.tenants')) {
    if (db.fail) throw new Error('db down')
    return { rows: [{ id: 't1', has_subsidiaries: db.hasSubsidiaries, at_rate: '0.02', default_country_code: 'CIV' }] }
  }
  if (sql.includes('payroll_rules')) return { rows: [{ formula: 'VAR:C_P01', label: 'Prime de salissure' }, { formula: 'VAR:PRIME_PANIER', label: 'Panier' }] }
  if (sql.includes('SELECT id, status')) return { rows: db.status ? [{ id: 'p1', status: db.status }] : [] }
  if (sql.startsWith('SELECT employee_id')) return { rows: [{ employee_id: emp, rule_code: 'C_P01', amount: '5000' }] }
  if (sql.includes('employees')) return { rows: [{ id: emp }] }
  return { rows: [] }
})
vi.mock('pg', () => ({
  Pool: vi.fn(function () { return { query, end: vi.fn(), connect: async () => ({ query, release: vi.fn() }) } }),
}))
vi.mock('../../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined), isTokenBlacklisted: vi.fn().mockResolvedValue(false),
}))
vi.mock('../../config.js', () => ({
  config: { env: 'test', jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' }, database: { url: 'postgresql://test' } },
}))
vi.mock('../../utils/schema-migrations.js', () => ({ ensureTenantSchema: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/final-payslip.service.js', () => ({
  loadPayrollPopulation: vi.fn(async (_s: string, _m: string, o?: { employeeId?: string }) =>
    [{ id: '11111111-1111-4111-8111-111111111111', first_name: 'Awa', last_name: 'Koné', base_salary: '200000' }]
      .filter(e => !o?.employeeId || e.id === o.employeeId)),
}))

const { loadHabContextMock } = vi.hoisted(() => ({ loadHabContextMock: vi.fn() }))
vi.mock('../../services/habilitation.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/habilitation.service.js')>()), loadHabContext: loadHabContextMock,
}))

import authPlugin from '../../plugins/auth.js'
import payrollVariablesRoutes from './payroll-variables.routes.js'

let app: FastifyInstance
const auth = (role: string, employeeId: string | null = null) => ({
  authorization: `Bearer ${app.jwt.sign({ sub: 'u1', tenantId: 't1', schemaName: 'tenant_sotra', role, email: 'x@x.ci', firstName: 'A', lastName: 'B', employeeId })}`,
})
beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(payrollVariablesRoutes, { prefix: '/payroll' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => { loadHabContextMock.mockReset().mockResolvedValue(null); Object.assign(db, { hasSubsidiaries: false, status: 'open', fail: false, calls: [] }) })

const get = (month = '2026-12', role = 'hr_manager') =>
  app.inject({ method: 'GET', url: `/payroll/periods/${month}/variables`, headers: auth(role) })
const put = (values: Record<string, number>, id = EMP, headers = auth('hr_manager')) =>
  app.inject({ method: 'PUT', url: `/payroll/periods/2026-12/variables/${id}`, headers, payload: { values } })
const wrote = () => db.calls.some(c => /(INTO|FROM) "tenant_sotra"\.variable_elements/.test(c.sql))

describe('GET /payroll/periods/:month/variables', () => {
  it('rend les rubriques standard et celles du client, avec les montants saisis', async () => {
    const { data } = (await get()).json<{ data: { editable: boolean; codes: Array<{ code: string }>; rows: unknown[] } }>()
    expect(data.editable).toBe(true)
    const codes = data.codes.map(c => c.code)
    expect(codes).toContain('HEURES_SUPP_NORM')
    expect(codes).toContain('C_P01')
    expect(codes.filter(c => c === 'PRIME_PANIER')).toHaveLength(1)
    expect(data.rows).toEqual([{ id: EMP, name: 'Awa Koné', values: { C_P01: 5000 } }])
  })
  it('clôture lancée → lecture seule ; aucune période → saisie possible', async () => {
    db.status = 'pending_validation'
    expect((await get()).json<{ data: { editable: boolean } }>().data.editable).toBe(false)
    db.status = null
    expect((await get()).json<{ data: { editable: boolean } }>().data.editable).toBe(true)
  })
  it('refuse les filiales (409), un mois invalide (400), les autres rôles (403) ; base en panne → 500', async () => {
    db.hasSubsidiaries = true
    expect((await get()).statusCode).toBe(409)
    db.hasSubsidiaries = false
    expect((await get('2026-13')).statusCode).toBe(400)
    for (const role of ['hr_officer', 'manager', 'employee', 'readonly']) expect((await get('2026-12', role)).statusCode).toBe(403)
    db.fail = true
    expect((await get()).statusCode).toBe(500)
  })
})

describe('PUT /payroll/periods/:month/variables/:employeeId', () => {
  it('enregistre les montants non nuls dans une transaction', async () => {
    const res = await put({ C_P01: 7000, PRIME_RENDEMENT: 0, HEURES_SUPP_NORM: 12000 })
    expect(res.statusCode).toBe(200)
    expect(res.json<{ data: { values: unknown } }>().data.values).toEqual({ HEURES_SUPP_NORM: 12000, C_P01: 7000 })
    expect(db.calls.some(c => c.sql.includes('FOR UPDATE'))).toBe(true)
    expect(db.calls.some(c => c.sql === 'COMMIT')).toBe(true)
    expect(wrote()).toBe(true)
  })
  it('clôture lancée → 409, rien n\'est écrit', async () => {
    for (const s of ['pending_validation', 'closed']) {
      db.status = s
      expect((await put({ C_P01: 7000 })).statusCode).toBe(409)
    }
    expect(wrote()).toBe(false)
    expect(db.calls.some(c => c.sql === 'ROLLBACK')).toBe(true)
  })
  it('refuse rubrique inconnue, décimales, montants négatifs et identifiant invalide (400)', async () => {
    expect((await put({ INCONNU: 1 })).statusCode).toBe(400)
    expect((await put({ C_P01: 1.5 })).statusCode).toBe(400)
    expect((await put({ C_P01: -1 })).statusCode).toBe(400)
    expect((await put({ C_P01: 1 }, 'abc')).statusCode).toBe(400)
    expect(wrote()).toBe(false)
  })
  it('refuse sa propre fiche (403), un salarié hors paie (404) et une entreprise à filiales (409)', async () => {
    loadHabContextMock.mockResolvedValueOnce({
      userId: 'u1', subgroupId: 'sg', kind: 'siege', legalEntityId: null, permissions: new Set(['payroll:configure']),
      allEntities: true, sensitive: true, manageHabilitations: false, headOfficeEntityIds: [], selfEmployeeId: EMP,
    })
    expect((await put({ C_P01: 1 }, EMP, auth('hr_manager', EMP))).statusCode).toBe(403)
    expect((await put({ C_P01: 1 }, OTHER)).statusCode).toBe(404)
    db.hasSubsidiaries = true
    expect((await put({ C_P01: 1 })).statusCode).toBe(409)
    expect(wrote()).toBe(false)
  })
})
