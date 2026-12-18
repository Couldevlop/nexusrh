/**
 * GET /me/data-export — droit d'accès et de portabilité (loi CI n° 2013-450,
 * art. 29 et 38 ; étude ARTCI du 18/12/2026, écart E-02).
 *
 * Invariants : l'identité vient UNIQUEMENT du jeton (aucun paramètre ne désigne
 * la personne — pas d'IDOR possible) ; NNI et IBAN déchiffrés, jamais un
 * cryptogramme ; aucun secret (hash de mot de passe, MFA) ni octet de fichier ;
 * sections des modules désactivés absentes ; export journalisé ; no-store.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock, modulesMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  modulesMock: vi.fn(),
}))
vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }) }))
vi.mock('../../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
}))
vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
  },
}))
vi.mock('../../services/tenant-modules.service.js', async (orig) => ({
  ...(await orig<typeof import('../../services/tenant-modules.service.js')>()),
  getModulesForSchema: modulesMock,
}))
vi.mock('@nexusrhci/shared/crypto', () => ({
  decryptStoredValue: (v: string | null) => (v === null ? null : v.startsWith('enc:') ? v.slice(4) : v),
}))

import authPlugin from '../../plugins/auth.js'
import dataExportRoutes from './data-export.routes.js'

const SCHEMA = 'tenant_sotra'
const ME = '33333333-3333-4333-8333-333333333333'
const MY_EMP = '44444444-4444-4444-8444-444444444444'

let app: FastifyInstance
beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(dataExportRoutes, { prefix: '/me' })
  await app.ready()
})
afterAll(async () => { await app.close() })

function token(employeeId: string | null, role = 'employee'): string {
  return app.jwt.sign({ sub: ME, tenantId: 't1', schemaName: SCHEMA, role, email: 'employe@sotra.ci', firstName: 'A', lastName: 'B', employeeId })
}

function wire(): void {
  queryMock.mockImplementation((sql: string) => {
    const s = String(sql)
    if (s.includes('.users')) return Promise.resolve({ rows: [{ id: ME, email: 'employe@sotra.ci', first_name: 'Awa', last_name: 'Kone', role: 'employee', password_hash: 'x', mfa_secret: 'y' }] })
    if (s.includes('.employees')) return Promise.resolve({ rows: [{ id: MY_EMP, first_name: 'Awa', nni: 'enc:CI123', iban: 'enc:CI93XXX', cv: Buffer.from('x') }] })
    if (s.includes('.contracts')) return Promise.resolve({ rows: [{ id: 'c1', type: 'cdi' }] })
    if (s.includes('.absences')) return Promise.resolve({ rows: [{ id: 'ab1' }] })
    if (s.includes('.expense_reports')) return Promise.resolve({ rows: [{ id: 'er1' }] })
    if (s.includes('.expense_lines')) return Promise.resolve({ rows: [{ id: 'el1', report_id: 'er1', receipt_bytes: Buffer.from('img') }] })
    if (s.includes('.pay_slips')) return Promise.resolve({ rows: [{ id: 'p1', month: '2026-11' }] })
    if (s.includes('.employee_documents')) return Promise.resolve({ rows: [{ id: 'd1', file_name: 'contrat.pdf' }] })
    return Promise.resolve({ rows: [] })
  })
}

beforeEach(() => {
  queryMock.mockReset()
  modulesMock.mockReset()
  modulesMock.mockResolvedValue({ contracts: true, absences: true, expenses: true, training: true, careers: true, payroll: true })
})

describe('GET /me/data-export', () => {
  it('sans jeton → 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/me/data-export' })
    expect(res.statusCode).toBe(401)
  })

  it('renvoie un JSON téléchargeable, no-store, avec NNI et IBAN déchiffrés', async () => {
    wire()
    const res = await app.inject({ method: 'GET', url: '/me/data-export', headers: { authorization: `Bearer ${token(MY_EMP)}` } })
    expect(res.statusCode).toBe(200)
    expect(String(res.headers['content-disposition'])).toMatch(/attachment; filename="mes-donnees-.*\.json"/)
    expect(String(res.headers['cache-control'])).toContain('no-store')
    const body = res.json()
    expect(body.profile.nni).toBe('CI123')
    expect(body.profile.iban).toBe('CI93XXX')
    expect(body.contracts).toHaveLength(1)
    expect(body.payslips[0].month).toBe('2026-11')
    expect(body.documents[0].file_name).toBe('contrat.pdf')
    expect(body.legalBasis).toMatch(/2013-450/)
  })

  it('aucun secret ni octet de fichier dans l\'export', async () => {
    wire()
    const res = await app.inject({ method: 'GET', url: '/me/data-export', headers: { authorization: `Bearer ${token(MY_EMP)}` } })
    const raw = res.body
    expect(raw).not.toContain('password_hash')
    expect(raw).not.toContain('mfa_secret')
    expect(raw).not.toContain('receipt_bytes')
    expect(res.json().profile.cv).toBeUndefined()
  })

  it('IDOR : toutes les requêtes sont bornées à l\'identité du jeton, un paramètre est ignoré', async () => {
    wire()
    await app.inject({ method: 'GET', url: '/me/data-export?employeeId=55555555-5555-4555-8555-555555555555', headers: { authorization: `Bearer ${token(MY_EMP)}` } })
    const calls = queryMock.mock.calls.filter((c) => !String(c[0]).includes('audit_log'))
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) {
      const params = (c[1] ?? []) as unknown[]
      expect(params).not.toContain('55555555-5555-4555-8555-555555555555')
      expect(params.some((p) => p === ME || p === MY_EMP)).toBe(true)
    }
  })

  it('module désactivé → section absente (null), requête jamais faite', async () => {
    wire()
    modulesMock.mockResolvedValue({ contracts: true, absences: true, expenses: false, training: true, careers: true, payroll: false })
    const res = await app.inject({ method: 'GET', url: '/me/data-export', headers: { authorization: `Bearer ${token(MY_EMP)}` } })
    const body = res.json()
    expect(body.expenses).toBeNull()
    expect(body.payslips).toBeNull()
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('.pay_slips'))).toBe(false)
  })

  it('compte sans fiche salarié : seul le compte est exporté', async () => {
    wire()
    const base = queryMock.getMockImplementation() as (sql: string, p?: unknown[]) => Promise<unknown>
    queryMock.mockImplementation((sql: string, p?: unknown[]) =>
      String(sql).includes('.employees WHERE email') ? Promise.resolve({ rows: [] }) : base(sql, p))
    const res = await app.inject({ method: 'GET', url: '/me/data-export', headers: { authorization: `Bearer ${token(null, 'hr_manager')}` } })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.account.email).toBe('employe@sotra.ci')
    expect(body.profile).toBeNull()
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('.contracts'))).toBe(false)
  })

  it('jeton sans employeeId : fiche retrouvée par l\'email DU JETON (repli des routes self-service)', async () => {
    wire()
    const res = await app.inject({ method: 'GET', url: '/me/data-export', headers: { authorization: `Bearer ${token(null)}` } })
    expect(res.statusCode).toBe(200)
    const lookup = queryMock.mock.calls.find((c) => String(c[0]).includes('.employees WHERE email'))
    expect(lookup?.[1]).toEqual(['employe@sotra.ci'])
    expect(res.json().profile.nni).toBe('CI123')
  })

  it('toute colonne chiffrée est rendue en clair, pas seulement NNI/IBAN ; compte en liste fermée', async () => {
    wire()
    const base = queryMock.getMockImplementation() as (sql: string, p?: unknown[]) => Promise<unknown>
    queryMock.mockImplementation((sql: string, p?: unknown[]) =>
      String(sql).includes('.contracts') ? Promise.resolve({ rows: [{ id: 'c1', bank_ref: 'enc:SECRETCLAIR' }] }) : base(sql, p))
    const res = await app.inject({ method: 'GET', url: '/me/data-export', headers: { authorization: `Bearer ${token(MY_EMP)}` } })
    expect(res.json().contracts[0].bank_ref).toBe('SECRETCLAIR')
    const usersSql = String(queryMock.mock.calls.find((c) => String(c[0]).includes('.users'))?.[0])
    expect(usersSql).not.toContain('SELECT *')
  })

  it('colonne inexistante (42703) → 500, jamais une section vide en silence', async () => {
    wire()
    const base = queryMock.getMockImplementation() as (sql: string, p?: unknown[]) => Promise<unknown>
    queryMock.mockImplementation((sql: string, p?: unknown[]) =>
      String(sql).includes('.absences') ? Promise.reject(Object.assign(new Error('col'), { code: '42703' })) : base(sql, p))
    const res = await app.inject({ method: 'GET', url: '/me/data-export', headers: { authorization: `Bearer ${token(MY_EMP)}` } })
    expect(res.statusCode).toBe(500)
  })

  it('journalise l\'export (sections seulement, aucune donnée)', async () => {
    wire()
    await app.inject({ method: 'GET', url: '/me/data-export', headers: { authorization: `Bearer ${token(MY_EMP)}` } })
    const audit = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(audit?.[1]).toContain('privacy.data_export')
    expect(JSON.stringify(audit?.[1])).not.toContain('CI123')
  })
})
