import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
// Les routes d'export consultent d'abord la grille de classification du
// tenant. Ces deux lectures sont court-circuitées ICI, au niveau du mock `pg`,
// et non ajoutées en tête de chaque test : les bancs de ce fichier enchaînent
// des `mockResolvedValueOnce` dans l'ordre des requêtes métier, et faire
// consommer deux réponses de plus à chaque chaîne les aurait tous décalés.
// Grille vide = aucune politique appliquée, donc comportement historique —
// l'application de la grille est vérifiée par
// `modules/classification/classification-enforcement.test.ts`.
const SANS_GRILLE = /classification_levels|data_classification_categories/
vi.mock('pg', () => ({
  Pool: vi.fn(function () { return ({
    query: (sql: string, params?: unknown[]) =>
      SANS_GRILLE.test(String(sql)) ? Promise.resolve({ rows: [] }) : queryMock(sql, params),
    end: vi.fn(),
  }) }),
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
    ai: { apiKey: '', model: 'test', maxTokens: 1024, temperature: 0.3 },
    mistral: { apiKey: '', model: 'test', apiUrl: 'https://test' },
  },
}))

vi.mock('../../utils/schema-migrations.js', () => ({
  ensureTenantSchema: vi.fn().mockResolvedValue(undefined),
}))

import authPlugin from '../../plugins/auth.js'
import payrollRoutes from './payroll.routes.js'

const TENANT = 'tenant_sotra'
const EMP_A = '11111111-1111-1111-1111-111111111111'
const EMP_B = '22222222-2222-2222-2222-222222222222'

function tokenFor(app: FastifyInstance, role: string, opts: Partial<{
  sub: string; email: string; employeeId: string
}> = {}) {
  return app.jwt.sign({
    sub: opts.sub ?? 'u-' + role,
    tenantId: 't1',
    schemaName: TENANT,
    role,
    email: opts.email ?? `${role}@sotra.ci`,
    firstName: 'Test',
    lastName: 'User',
    employeeId: opts.employeeId ?? null,
  })
}

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(payrollRoutes, { prefix: '/payroll' })
  await app.ready()
})

afterAll(async () => { await app.close() })

beforeEach(() => { queryMock.mockReset() })

const validSim = {
  baseSalary: 250000,
  workedDays: 26,
  workingDaysMonth: 26,
  atRate: 0.02,
  maritalStatus: 'single' as const,
  childrenCount: 0,
  variableElements: { PRIME_TRANSPORT: 30000 },
}

describe('POST /payroll/simulate — Zod (OWASP A03)', () => {
  it('refuse baseSalary > 50M (400)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validSim, baseSalary: 999_999_999 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse atRate > 0.1 (400)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validSim, atRate: 0.5 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse workedDays > workingDaysMonth (400 cohérence métier)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validSim, workedDays: 31, workingDaysMonth: 26 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse maritalStatus hors énum (400)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validSim, maritalStatus: 'pacs_libre' as never },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un readonly de simuler (403)', async () => {
    const token = tokenFor(app, 'readonly')
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: validSim,
    })
    expect(res.statusCode).toBe(403)
  })

  it('simulation hr_manager renvoie net + audit log', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // INSERT audit_log

    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: validSim,
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.meta.mode).toBe('simulation')
    expect(body.meta.persistedAt).toBeNull()
    expect(body.data.netPayable).toBeGreaterThan(0)
    expect(body.data.currency).toBe('XOF')
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('payroll.simulated')
  })

  it('simulation enrichit les lines avec formulaHuman (axe 1 explainer)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // audit

    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: validSim,
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    const salaryLine = body.data.lines.find((l: { code: string }) => l.code === '1000')
    expect(salaryLine.formulaHuman).toContain('Salaire')
    expect(salaryLine.category).toBe('salary')
    expect(salaryLine.legalReference).toContain('Code')
  })
})

describe('POST /payroll/simulate — RBAC IDOR (OWASP A01)', () => {
  it('employee NE PEUT PAS simuler sur un autre employé (403)', async () => {
    const token = tokenFor(app, 'employee', { employeeId: EMP_A })
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validSim, employee_id: EMP_B },
    })
    expect(res.statusCode).toBe(403)
  })

  it('employee PEUT simuler sur son propre employeeId', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // audit

    const token = tokenFor(app, 'employee', { employeeId: EMP_A })
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validSim, employee_id: EMP_A },
    })
    expect(res.statusCode).toBe(200)
  })

  it('manager NE PEUT PAS simuler sur un employé hors équipe (403)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // pas équipe

    const token = tokenFor(app, 'manager', { email: 'mgr@sotra.ci' })
    const res = await app.inject({
      method: 'POST', url: '/payroll/simulate',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validSim, employee_id: EMP_B },
    })
    expect(res.statusCode).toBe(403)
  })
})

describe('GET /payroll/payslips/:id/transparency — UUID validation', () => {
  it('refuse un id non-UUID (400)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'GET', url: '/payroll/payslips/not-uuid/transparency',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(400)
  })
})

describe('GET /payroll/livre-de-paie/:year/export — anti-injection CSV (OWASP A03)', () => {
  it('neutralise une formule CSV injectée via job_title (=HYPERLINK)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'CI-CNPS-1', rccm: 'CI-RCCM-1' }] }) // tenant
      .mockResolvedValueOnce({ rows: [{
        month: '2026-01', first_name: 'Jean', last_name: 'Yao',
        cnps_number: 'C1', nni: 'N1',
        job_title: '=HYPERLINK("http://evil.test","clique-ici")',
        department_name: 'RH', contract_type: 'cdi',
        base_salary: 100000, gross_salary: 100000,
        cnps_retraite_sal: 0, cnps_pf_pat: 0, cnps_at_pat: 0, cnps_retraite_pat: 0,
        total_cnps_sal: 0, total_cnps_pat: 0, its: 0,
        net_payable: 100000, employer_cost: 100000,
        indemnite_absence: 0, payment_method: 'bank_transfer',
      }] }) // rows

    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'GET', url: '/payroll/livre-de-paie/2026/export',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
    const csv = res.body.replace(/^\uFEFF/, '')

    // Le champ dangereux ne doit JAMAIS apparaître en tête de cellule avec un '='
    // brut (ce qui exécuterait la formule à l'ouverture dans Excel) : il doit
    // être préfixé d'une apostrophe (neutralisation) puis quoté (contient des ").
    expect(csv).toContain("'=HYPERLINK")
    expect(csv).not.toMatch(/;=HYPERLINK/)
    expect(csv).toContain('"\'=HYPERLINK(""http://evil.test"",""clique-ici"")"')
  })

  it('export normal (sans caractère dangereux) reste inchangé', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'CI-CNPS-1', rccm: 'CI-RCCM-1' }] })
      .mockResolvedValueOnce({ rows: [{
        month: '2026-01', first_name: 'Jean', last_name: 'Yao',
        cnps_number: 'C1', nni: 'N1',
        job_title: 'Comptable', department_name: 'RH', contract_type: 'cdi',
        base_salary: 100000, gross_salary: 100000,
        cnps_retraite_sal: 0, cnps_pf_pat: 0, cnps_at_pat: 0, cnps_retraite_pat: 0,
        total_cnps_sal: 0, total_cnps_pat: 0, its: 0,
        net_payable: 100000, employer_cost: 100000,
        indemnite_absence: 0, payment_method: 'bank_transfer',
      }] })

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'GET', url: '/payroll/livre-de-paie/2026/export',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
    const csv = res.body.replace(/^\uFEFF/, '')
    expect(csv).toContain('Yao;Jean;C1;N1;Comptable;RH;cdi')
    expect(csv).toContain('Virement bancaire')
    // Total du mois sous ses bulletins, comme annoncé à l'écran.
    expect(csv.split('\n').at(-1)).toMatch(/^TOTAL 2026-01;1 bulletin\(s\);;;;;;;100000;100000;/)
  })
})
