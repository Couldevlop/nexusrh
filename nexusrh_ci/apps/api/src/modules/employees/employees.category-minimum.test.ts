/**
 * Minimum catégoriel à la saisie de la fiche salarié (POST / PATCH /employees) :
 * avertissement par défaut, 409 seulement si le tenant a activé le mode
 * bloquant ; un libellé exact de la grille est enregistré sous sa clé.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock, insertMock, tenantCtx } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  insertMock: vi.fn(),
  tenantCtx: { blocking: false },
}))
vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: queryMock, end: vi.fn(), connect: vi.fn() } }) }))
vi.mock('../../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined),
  blacklistTokenSafe: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
  setTokenEpoch: vi.fn().mockResolvedValue(undefined),
  getTokenEpoch: vi.fn().mockResolvedValue(0),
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
vi.mock('../../services/habilitation.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/habilitation.service.js')>()
  return { ...actual, loadHabContext: vi.fn().mockResolvedValue(null) }
})
vi.mock('../../services/employee-tenant-context.service.js', async () => {
  const { CIV_2024 } = await import('../../services/legislation-packs.js')
  return {
    loadEmployeeTenantContext: vi.fn(async () => ({
      legislation: { legislationPack: CIV_2024 },
      customFields: [],
      categoryGrid: [
        { key: 'com_5', label: '5e catégorie', minimum: 118_737, countryCode: null },
        { key: 'maitrise', label: 'Agent de maîtrise', minimum: null, countryCode: null },
      ],
      categoryMinimumBlocking: tenantCtx.blocking,
    })),
  }
})
vi.mock('../../services/employee-create.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/employee-create.service.js')>()
  return { ...actual, insertEmployeeRecord: insertMock }
})

import authPlugin from '../../plugins/auth.js'
import employeesRoutes from './employees.routes.js'

const SCHEMA = 'tenant_cat'
const ID = 'bbbbbbbb-1111-4222-8333-444444444444'
const ROW = { id: ID, first_name: 'Awa', last_name: 'Koné', base_salary: '100000', professional_category: 'com_5' }
let current: { base_salary: string; professional_category: string | null; weekly_hours: string | null }

let app: FastifyInstance
const call = (method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) => app.inject({
  method, url, payload,
  headers: { authorization: `Bearer ${app.jwt.sign({ sub: 'u-rh', tenantId: 't1', schemaName: SCHEMA, role: 'hr_manager', email: 'rh@t.ci', firstName: 'A', lastName: 'B', employeeId: null })}` },
})

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(employeesRoutes, { prefix: '/employees' })
  await app.ready()
})
afterAll(async () => { await app.close() })

beforeEach(() => {
  tenantCtx.blocking = false
  current = { base_salary: '150000', professional_category: 'com_5', weekly_hours: '40.0' }
  insertMock.mockReset()
  insertMock.mockResolvedValue({ ...ROW })
  queryMock.mockReset()
  queryMock.mockImplementation(async (rawSql: string) => {
    const sql = String(rawSql).replace(/\s+/g, ' ')
    if (/SELECT base_salary, legal_entity_id, custom_fields, professional_category, weekly_hours/.test(sql)) {
      return { rows: [{ ...current, legal_entity_id: null, custom_fields: {} }], rowCount: 1 }
    }
    if (/^UPDATE "tenant_cat"\.employees/.test(sql)) return { rows: [{ ...ROW }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  })
})

const updates = () => queryMock.mock.calls.filter(c => /^\s*UPDATE "tenant_cat"\.employees/.test(String(c[0])))

describe('POST /employees — minimum catégoriel', () => {
  it('sous le minimum, mode avertissement : créé (201) + avertissement ; libellé exact enregistré sous sa clé', async () => {
    const res = await call('POST', '/employees', { firstName: 'Awa', lastName: 'Koné', baseSalary: 100_000, professionalCategory: '5e catégorie' })
    expect(res.statusCode).toBe(201)
    expect(res.json().categoryMinimumWarning).toContain('118 737')
    expect(insertMock).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(insertMock.mock.calls[0])).toContain('"professionalCategory":"com_5"')
  })
  it('sous le minimum, mode bloquant : 409 BELOW_CATEGORY_MINIMUM, aucune fiche créée', async () => {
    tenantCtx.blocking = true
    const res = await call('POST', '/employees', { firstName: 'Awa', lastName: 'Koné', baseSalary: 100_000, professionalCategory: 'com_5' })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('BELOW_CATEGORY_MINIMUM')
    expect(insertMock).not.toHaveBeenCalled()
  })
  it('temps partiel 20 h : minimum proratisé (59 369), 100 000 passe sans avertissement même en mode bloquant', async () => {
    tenantCtx.blocking = true
    const res = await call('POST', '/employees', { firstName: 'Awa', lastName: 'Koné', baseSalary: 100_000, professionalCategory: 'com_5', weeklyHours: 20 })
    expect(res.statusCode).toBe(201)
    expect(res.json().categoryMinimumWarning).toBeUndefined()
  })
})

describe('PATCH /employees/:id — minimum catégoriel (valeurs effectives : nouvelle ?? actuelle)', () => {
  it('baisse du salaire seul sous le minimum de la catégorie ACTUELLE, mode bloquant : 409, aucune écriture', async () => {
    tenantCtx.blocking = true
    const res = await call('PATCH', `/employees/${ID}`, { baseSalary: 100_000 })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('BELOW_CATEGORY_MINIMUM')
    expect(updates()).toHaveLength(0)
  })
  it('changement de catégorie seul vers une catégorie plus haute que le salaire ACTUEL : avertissement', async () => {
    current = { base_salary: '100000', professional_category: null, weekly_hours: '40.0' }
    const res = await call('PATCH', `/employees/${ID}`, { professionalCategory: 'com_5' })
    expect(res.statusCode).toBe(200)
    expect(res.json().categoryMinimumWarning).toContain('118 737')
  })
  it('modification sans rapport (intitulé de poste) sur une fiche déjà sous le minimum : jamais bloquée', async () => {
    tenantCtx.blocking = true
    current = { base_salary: '100000', professional_category: 'com_5', weekly_hours: '40.0' }
    const res = await call('PATCH', `/employees/${ID}`, { jobTitle: 'Comptable' })
    expect(res.statusCode).toBe(200)
    expect(res.json().categoryMinimumWarning).toBeUndefined()
  })
})
