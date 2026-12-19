import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
// Règle « pas de salarié sans hiérarchie » : neutralisée ici (testée dans
// services/employee-hierarchy.guard.test.ts) pour ne pas décaler les mocks SQL.
vi.mock('../../services/employee-hierarchy.guard.js', async (orig) => ({
  ...(await orig<typeof import('../../services/employee-hierarchy.guard.js')>()),
  checkNewEmployeeManager: vi.fn().mockResolvedValue({ ok: true }),
  checkManagerChange: vi.fn().mockResolvedValue({ ok: true }),
  checkCanDeactivate: vi.fn().mockResolvedValue({ ok: true }),
  activeSubordinates: vi.fn().mockResolvedValue([]),
  findApex: vi.fn().mockResolvedValue(null),
}))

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

vi.mock('../../utils/schema-migrations.js', () => ({
  ensureTenantSchema: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@nexusrhci/shared/crypto', () => ({
  encryptIfPresent: vi.fn((v) => v),
  decryptIfPresent: vi.fn((v) => v),
  decryptStoredValue: vi.fn((v: string | null | undefined) => v ?? null),
}))

import authPlugin from '../../plugins/auth.js'
import employeesRoutes from './employees.routes.js'
import { encryptIfPresent } from '@nexusrhci/shared/crypto'

const TENANT_SCHEMA = 'tenant_sotra'

function tokenFor(app: FastifyInstance, role: string, opts: Partial<{
  sub: string; email: string; employeeId: string
}> = {}) {
  return app.jwt.sign({
    sub: opts.sub ?? 'u-' + role,
    tenantId: 't1',
    schemaName: TENANT_SCHEMA,
    role,
    email: opts.email ?? `${role}@sotra.ci`,
    firstName: 'Test',
    lastName:  'User',
    employeeId: opts.employeeId ?? null,
  })
}

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(employeesRoutes, { prefix: '/employees' })
  await app.ready()
})

afterAll(async () => { await app.close() })

beforeEach(() => {
  queryMock.mockReset()
})

const validEmployee = {
  firstName: 'Marie',
  lastName: 'Konaté',
  email: 'marie.konate@sotra.ci',
  baseSalary: 350000,
  hireDate: '2024-01-15',
  jobTitle: 'Comptable',
  contractType: 'cdi' as const,
}

describe('POST /employees — Zod validation (OWASP A03)', () => {
  it('refuse un body sans firstName/lastName (400)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST',
      url: '/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: { baseSalary: 200000 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un email invalide (400)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST',
      url: '/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validEmployee, email: 'pas-un-email' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un baseSalary < SMIG (75 000 FCFA) avec 422', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST',
      url: '/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validEmployee, baseSalary: 50000 },
    })
    expect(res.statusCode).toBe(422)
    expect(JSON.parse(res.body).error).toContain('SMIG')
  })

  it('accepte un body valide, persiste et logue audit_log employee.created', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] }) // SELECT contexte tenant (pack CIV par défaut, aucun champ perso)
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1', first_name: 'Marie', last_name: 'Konaté' }] })
      .mockResolvedValueOnce({ rows: [] }) // INSERT audit_log

    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST',
      url: '/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: validEmployee,
    })
    expect(res.statusCode).toBe(201)
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('employee.created')
  })

  // ── Erreurs PERSONNALISÉES : aucune 500 brute ne doit remonter ──────────────
  it('email déjà existant (PG 23505) → 409 message personnalisé, pas de 500', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // contexte tenant
    queryMock.mockRejectedValueOnce(
      Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'employees_email_key' }),
    )
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: validEmployee,
    })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).error).toBe('Un employé avec cet email existe déjà.')
  })

  it('chiffrement NNI/IBAN non configuré → 503 message clair, pas de 500 opaque', async () => {
    // Le formulaire envoie un NNI : encryptIfPresent lève l'erreur typée.
    vi.mocked(encryptIfPresent).mockImplementationOnce(() => {
      throw Object.assign(new Error("Le chiffrement des données sensibles (NNI, IBAN) n'est pas configuré sur le serveur. Contactez votre administrateur."), { code: 'ENCRYPTION_UNAVAILABLE', statusCode: 503 })
    })
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validEmployee, nni: 'CI1234567890' },
    })
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body).error).toContain('chiffrement')
    expect(JSON.parse(res.body).code).toBe('ENCRYPTION_UNAVAILABLE')
  })

  it('erreur DB inattendue → 500 message personnalisé (jamais le détail brut)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // contexte tenant
    queryMock.mockRejectedValueOnce(new Error('connection terminated unexpectedly'))
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: validEmployee,
    })
    expect(res.statusCode).toBe(500)
    const body = JSON.parse(res.body)
    expect(body.error).toContain("Impossible d'enregistrer l'employé")
    expect(body.error).not.toContain('connection terminated') // aucune fuite
  })
})

describe('PATCH /employees/:id — IDOR + Zod (OWASP A01 + A03)', () => {
  it('un employee NE PEUT PAS modifier un autre employé (403)', async () => {
    const token = tokenFor(app, 'employee', { employeeId: 'emp-self' })
    const res = await app.inject({
      method: 'PATCH',
      url: '/employees/22222222-2222-2222-2222-222222222222',
      headers: { authorization: `Bearer ${token}` },
      payload: { phone: '+225 0102030405' },
    })
    expect(res.statusCode).toBe(403)
    expect(JSON.parse(res.body).error).toContain('propre profil')
  })

  it('refuse un id non-UUID (400)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'PATCH',
      url: '/employees/not-a-uuid',
      headers: { authorization: `Bearer ${token}` },
      payload: { phone: '+225 0102030405' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('un employee peut modifier son propre profil (champs self uniquement)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-self', phone: '+225 0102030405' }] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }) // INSERT audit_log

    const token = tokenFor(app, 'employee', { employeeId: '11111111-1111-1111-1111-111111111111' })
    const res = await app.inject({
      method: 'PATCH',
      url: '/employees/11111111-1111-1111-1111-111111111111',
      headers: { authorization: `Bearer ${token}` },
      payload: { phone: '+225 0102030405', baseSalary: 999999 }, // baseSalary doit être ignoré
    })
    expect(res.statusCode).toBe(200)
    // L'UPDATE SQL ne doit contenir QUE phone (baseSalary filtré par EMPLOYEE_SELF_FIELDS)
    const updateCall = queryMock.mock.calls.find((c) => String(c[0]).includes('UPDATE'))
    expect(String(updateCall?.[0])).toContain('phone')
    expect(String(updateCall?.[0])).not.toContain('base_salary')
  })

  it('un hr_manager peut modifier baseSalary, audit_log trace les champs', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ base_salary: 350000 }] }) // SELECT ancien salaire (EMP-010)
      .mockResolvedValueOnce({ rows: [] }) // SELECT contexte tenant (pack CIV par défaut, aucun champ perso)
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1', base_salary: 400000 }] }) // UPDATE RETURNING
      .mockResolvedValueOnce({ rows: [] }) // INSERT hr_events (salaire 350k -> 400k)
      .mockResolvedValueOnce({ rows: [] }) // INSERT audit_log

    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'PATCH',
      url: '/employees/11111111-1111-1111-1111-111111111111',
      headers: { authorization: `Bearer ${token}` },
      payload: { baseSalary: 400000 },
    })
    expect(res.statusCode).toBe(200)
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('employee.updated')
    const changes = JSON.parse(auditCall?.[1]?.[4] as string)
    expect(changes.modifiedFields).toContain('base_salary')
    expect(changes.bySelf).toBe(false)
  })

  it('modification vers un email déjà pris (23505) → 409 personnalisé, pas de 500', async () => {
    queryMock.mockRejectedValueOnce(
      Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'employees_email_key' }),
    )
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'PATCH',
      url: '/employees/11111111-1111-1111-1111-111111111111',
      headers: { authorization: `Bearer ${token}` },
      payload: { email: 'doublon@sotra.ci' },
    })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).error).toBe('Un employé avec cet email existe déjà.')
  })

  it('refuse baseSalary < SMIG (422)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ base_salary: 350000, legal_entity_id: null, custom_fields: {} }] })
      .mockResolvedValueOnce({ rows: [] }) // contexte tenant → pack CIV (SMIG 75 000)
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'PATCH',
      url: '/employees/11111111-1111-1111-1111-111111111111',
      headers: { authorization: `Bearer ${token}` },
      payload: { baseSalary: 50000 },
    })
    expect(res.statusCode).toBe(422)
    expect(queryMock.mock.calls.some((c) => String(c[0]).startsWith('UPDATE'))).toBe(false)
  })
})

describe('DELETE /employees/:id — audit log + UUID validation (OWASP A09)', () => {
  it('refuse un id non-UUID (400)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'DELETE',
      url: '/employees/not-uuid',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(400)
  })

  it('404 si l\'employé n\'existe pas ou est déjà archivé', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // SELECT snapshot vide
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'DELETE',
      url: '/employees/11111111-1111-1111-1111-111111111111',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(404)
  })

  it('archive correctement + trace audit_log employee.archived avec snapshot', async () => {
    // Défaut absorbant : cascade contrats + audit_log (best-effort) renvoient {rows:[]}.
    queryMock.mockResolvedValue({ rows: [] })
    queryMock
      .mockResolvedValueOnce({ rows: [{ first_name: 'Marie', last_name: 'Konaté', email: 'm@x.ci', job_title: 'Comptable' }] }) // snapshot
      .mockResolvedValueOnce({ rows: [] }) // UPDATE soft delete employé
      .mockResolvedValueOnce({ rows: [] }) // UPDATE users (désactivation du compte lié)
      .mockResolvedValueOnce({ rows: [] }) // UPDATE contracts (cascade rupture des contrats actifs)

    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'DELETE',
      url: '/employees/11111111-1111-1111-1111-111111111111',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('employee.archived')
    const changes = JSON.parse(auditCall?.[1]?.[4] as string)
    expect(changes.firstName).toBe('Marie')
    expect(changes.lastName).toBe('Konaté')
    // Le compte de connexion lié doit être désactivé (login coupé pour le collaborateur supprimé)
    const userDeactivate = queryMock.mock.calls.find(
      (c) => /UPDATE .*\.users SET is_active = false[\s\S]*WHERE employee_id/.test(String(c[0])),
    )
    expect(userDeactivate).toBeDefined()
  })

  it('refuse DELETE par un hr_officer (admin/hr_manager uniquement, 403)', async () => {
    const token = tokenFor(app, 'hr_officer')
    const res = await app.inject({
      method: 'DELETE',
      url: '/employees/11111111-1111-1111-1111-111111111111',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(403)
  })
})

describe('GET /employees — scope manager équipe directe (OWASP A01, RBA-005)', () => {
  const MGR_EMP = '427dfb30-73b4-4209-a26a-54f1e91f32a8'
  it('manager : filtre via employeeId du token (pas de re-lookup email)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ c: 3 }] })                          // COUNT
      .mockResolvedValueOnce({ rows: [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }] }) // liste
    const token = tokenFor(app, 'manager', { employeeId: MGR_EMP })
    const res = await app.inject({
      method: 'GET', url: '/employees?limit=200',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.total).toBe(3)
    // le filtre doit porter sur manager_id = employeeId du token
    const countCall = queryMock.mock.calls[0]
    expect(String(countCall?.[0])).toContain('manager_id')
    expect(countCall?.[1]).toContain(MGR_EMP)
  })

  it('manager sans employeeId ni dossier → équipe vide (fail-closed)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // lookup email → aucun dossier
    const token = tokenFor(app, 'manager', {}) // employeeId null
    const res = await app.inject({
      method: 'GET', url: '/employees',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data).toEqual([])
  })
})
