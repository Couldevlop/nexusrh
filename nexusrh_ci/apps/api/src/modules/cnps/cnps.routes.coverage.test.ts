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
// Même traitement pour la grille des catégories professionnelles (préavis de
// la cessation, lu sur le libellé) : vide = catégorie stockée telle quelle.
const SANS_GRILLE = /classification_levels|data_classification_categories|professional_categories, category_minimum_blocking/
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

vi.mock('../../utils/schema-migrations.js', () => ({
  ensureTenantSchema: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../services/rns-pdf.js', () => ({
  generateRnsPdf: vi.fn().mockResolvedValue(Buffer.from('FAKE_PDF')),
  listRnsFields:  vi.fn().mockResolvedValue([]),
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
import cnpsRoutes from './cnps.routes.js'

// Mois portant des bulletins de périodes clôturées (validateur : clôture de la période).
const CLOSED_MONTHS = ['2024-01', '2024-02', '2024-03', '2025-04', '2025-05', '2025-06', '2026-01', '2026-02', '2026-03']
const TENANT = 'tenant_sotra'
const UUID_A = '11111111-1111-1111-1111-111111111111'

function tokenFor(app: FastifyInstance, role: string): string {
  return app.jwt.sign({
    sub: 'u-' + role, tenantId: 't1', schemaName: TENANT, role,
    email: `${role}@sotra.ci`, firstName: 'A', lastName: 'B', employeeId: null,
  })
}

function authHeaders(app: FastifyInstance, role: string): { authorization: string } {
  return { authorization: `Bearer ${tokenFor(app, role)}` }
}

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(cnpsRoutes, { prefix: '/cnps' })
  await app.ready()
})

afterAll(async () => { await app.close() })

beforeEach(() => {
  queryMock.mockReset()
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/declarations — liste + validation year/status
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/declarations — liste des déclarations', () => {
  it('refuse un non authentifié (401)', async () => {
    const res = await app.inject({ method: 'GET', url: '/cnps/declarations' })
    expect(res.statusCode).toBe(401)
  })

  it('refuse un employee (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/declarations',
      headers: authHeaders(app, 'employee'),
    })
    expect(res.statusCode).toBe(403)
  })

  it('liste sans filtre → 200', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: 'd1', year: 2024, quarter: 4 }] })
    const res = await app.inject({
      method: 'GET', url: '/cnps/declarations',
      headers: authHeaders(app, 'readonly'),
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data).toHaveLength(1)
  })

  it('liste avec year + status valides → 200', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({
      method: 'GET', url: '/cnps/declarations?year=2024&status=draft',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
  })

  it('refuse year invalide format (400)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/declarations?year=abcd',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toContain('year invalide')
  })

  it('refuse year hors plage (400)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/declarations?year=1999',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse status hors whitelist (400)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/declarations?status=bogus',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toContain('status invalide')
  })
})

// ───────────────────────────────────────────────────────────────────────────
// POST /cnps/declarations/generate — chemins non couverts
// ───────────────────────────────────────────────────────────────────────────
describe('POST /cnps/declarations/generate — branches restantes', () => {
  it('filiale fournie introuvable/inactive → 404', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] }) // tenant
      .mockResolvedValueOnce({ rows: [] }) // legal_entity introuvable
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024, quarter: 1, legalEntityId: UUID_A },
    })
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body).error).toContain('Filiale introuvable')
  })

  it('déclaration déjà soumise → 422', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] }) // tenant
      .mockResolvedValueOnce({ rows: [{ id: 'decl-x', status: 'submitted' }] }) // existing submitted
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate',
      headers: authHeaders(app, 'hr_manager'),
      payload: { year: 2024, quarter: 2 },
    })
    expect(res.statusCode).toBe(422)
    expect(JSON.parse(res.body).error).toContain('déjà soumise')
  })

  it('déclaration existante draft → UPDATE (200)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] }) // tenant
      .mockResolvedValueOnce({ rows: [{ id: 'decl-up', status: 'draft' }] }) // existing draft
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D',
        cnps_number: 'C', nni: 'N',
        total_cnps_sal: '15000', total_cnps_pat: '20000',
        cnps_retraite_sal: '10000', cnps_retraite_pat: '14000',
        cnps_pf_pat: '4000', cnps_at_pat: '2000',
        gross_salary: '200000', net_payable: '170000', closed_slips: '3', closed_months: ['2024-07', '2024-10', '2025-01', '2026-01'],
      }] }) // slipsRes
      .mockResolvedValueOnce({ rows: [] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }) // audit_log
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate',
      headers: authHeaders(app, 'hr_manager'),
      payload: { year: 2024, quarter: 3 },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.data.id).toBe('decl-up')
    expect(body.data.employeesCount).toBe(1)
    // P1-5 — le NNI n'est pas persisté dans `data` (relu à l'export).
    const upd = queryMock.mock.calls.find((c) => String(c[0]).includes('UPDATE "tenant_sotra".cnps_declarations'))!
    const persisted = JSON.parse(String((upd[1] as unknown[])[5])) as Array<Record<string, unknown>>
    expect(persisted[0]).not.toHaveProperty('nni')
    expect(persisted[0]?.employee_id).toBe(UUID_A)
    // P1-2 — cumuls mensuels écrits avec la déclaration (vides : pas de détail mocké).
    expect(String(upd[0])).toContain('monthly_totals = $11')
    expect((upd[1] as unknown[])[10]).toBe('[]')
  })

  it('P1-2 : cumuls mensuels calculés depuis le détail des bulletins clôturés', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] })
      .mockResolvedValueOnce({ rows: [] }) // pas de déclaration existante
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D', cnps_number: 'C', nni: 'N',
        total_cnps_sal: '12600', total_cnps_pat: '21212', cnps_retraite_sal: '0', cnps_retraite_pat: '0',
        cnps_pf_pat: '0', cnps_at_pat: '0', gross_salary: '200000', net_payable: '0', closed_slips: '1',
        closed_months: ['2024-07'],
        closed_detail: [{ month: '2024-07', gross_salary: 200000, total_cnps_sal: 12600, total_cnps_pat: 21212,
          lines: [{ code: '2000', base: 200000, amount: 12600 }, { code: '3100', base: 75000, amount: 3750 }] }],
      }] })
      .mockResolvedValueOnce({ rows: [{ id: 'new-decl' }] }) // INSERT
      .mockResolvedValue({ rows: [] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate', headers: authHeaders(app, 'admin'),
      payload: { year: 2024, quarter: 3 },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).employees[0]).not.toHaveProperty('closed_detail')
    const ins = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO "tenant_sotra".cnps_declarations'))!
    expect(String(ins[0])).toContain('legal_entity_id, monthly_totals)')
    expect(JSON.parse(String((ins[1] as unknown[])[12]))).toEqual([
      { month: '2024-07', slips: 1, brut: 200000, amPfAt: 75000, retraite: 200000, cotisations: 33812 },
    ])
    const sel = queryMock.mock.calls.find((c) => String(c[0]).includes('AS closed_detail'))!
    expect(String(sel[0])).toContain("FILTER (WHERE pp.status = 'closed') AS closed_detail")
  })

  it('SELECT existing échoue → fallback de la requête sans legal_entity (200)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] }) // tenant
      .mockRejectedValueOnce(new Error('colonne legal_entity_id inconnue')) // existing main -> catch
      .mockResolvedValueOnce({ rows: [] }) // existing fallback
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D', cnps_number: 'C', nni: '',
        total_cnps_sal: '1', total_cnps_pat: '1', gross_salary: '1', net_payable: '1',
        closed_slips: '1', closed_months: ['2024-10'],
      }] }) // slipsRes
      .mockResolvedValueOnce({ rows: [{ id: 'decl-fb' }] }) // INSERT
      .mockResolvedValueOnce({ rows: [] }) // audit_log
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024, quarter: 4 },
    })
    expect(res.statusCode).toBe(200)
  })

  it('aucun mois de la période clôturé → 409 NO_CLOSED_PERIOD, rien écrit', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] }) // tenant
      .mockResolvedValueOnce({ rows: [] }) // existing
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D', cnps_number: 'C', nni: '',
        total_cnps_sal: '0', total_cnps_pat: '0', gross_salary: '0', net_payable: '0',
        closed_slips: '0', closed_months: null, unclosed_months: ['2024-10', '2024-11'], unclosed_periods: ['p10', 'p11'],
      }] }) // slipsRes : bulletins de périodes ouvertes seulement
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024, quarter: 4 },
    })
    expect(res.statusCode).toBe(409)
    const body = JSON.parse(res.body)
    expect(body.code).toBe('NO_CLOSED_PERIOD')
    expect(body.closure.openMonths).toEqual(['2024-10', '2024-11'])
    expect(body.closure.emptyMonths).toEqual(['2024-12'])
    const writes = queryMock.mock.calls.filter((c) => /INSERT INTO|UPDATE "/.test(String(c[0])) && !String(c[0]).includes('audit_log'))
    expect(writes).toEqual([])
  })

  it('aucun bulletin du tout → 409 NO_CLOSED_PERIOD', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024, month: '2024-05' },
    })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).closure.emptyMonths).toEqual(['2024-05'])
  })

  it('INSERT principal échoue → fallback INSERT sans legal_entity (200)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] }) // tenant
      .mockResolvedValueOnce({ rows: [] }) // existing
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D',
        cnps_number: 'C', nni: 'N',
        total_cnps_sal: '15000', total_cnps_pat: '20000',
        cnps_retraite_sal: '0', cnps_retraite_pat: '0',
        cnps_pf_pat: '0', cnps_at_pat: '0',
        gross_salary: '200000', net_payable: '170000', closed_slips: '3', closed_months: ['2024-07', '2024-10', '2025-01', '2026-01'],
      }] }) // slipsRes
      .mockRejectedValueOnce(new Error('colonne legal_entity_id inconnue')) // INSERT main -> catch
      .mockResolvedValueOnce({ rows: [{ id: 'decl-ins-fb' }] }) // INSERT fallback
      .mockResolvedValueOnce({ rows: [] }) // audit_log
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024, quarter: 4 },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data.id).toBe('decl-ins-fb')
  })

  it('body manquant → 400 Zod', async () => {
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/generate',
      headers: authHeaders(app, 'admin'),
      payload: {},
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).details).toBeDefined()
  })
})

// ───────────────────────────────────────────────────────────────────────────
// POST /cnps/declarations/:id/submit
// ───────────────────────────────────────────────────────────────────────────
describe('POST /cnps/declarations/:id/submit', () => {
  it('refuse id non-UUID (400)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/cnps/declarations/not-uuid/submit',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse hr_officer (403)', async () => {
    const res = await app.inject({
      method: 'POST', url: `/cnps/declarations/${UUID_A}/submit`,
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(403)
  })

  it('déclaration introuvable / non-draft → 404', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // UPDATE no row
    const res = await app.inject({
      method: 'POST', url: `/cnps/declarations/${UUID_A}/submit`,
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(404)
  })

  it('soumission OK → 200 + audit', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, year: 2024, quarter: 4, masse_salariale: '200000', total_cotisations: '28000' }] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }) // audit_log
    const res = await app.inject({
      method: 'POST', url: `/cnps/declarations/${UUID_A}/submit`,
      headers: authHeaders(app, 'hr_manager'),
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).message).toContain('soumise')
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('cnps.declaration_submitted')
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/declarations/:id/export — CSV e-CNPS
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/declarations/:id/export — CSV e-CNPS', () => {
  it('refuse id non-UUID (400)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/declarations/not-uuid/export',
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(400)
  })

  it('déclaration introuvable → 404', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({
      method: 'GET', url: `/cnps/declarations/${UUID_A}/export`,
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(404)
  })

  it('export CSV OK → 200 + entête e-CNPS', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{
      year: 2024, quarter: 4,
      data: [{ employee_id: UUID_A, first_name: 'Aïcha', last_name: 'Diallo',
               cnps_number: 'CNPS-1', nni: 'NNI-1',
               gross_salary: '200000', total_cnps_sal: '12600', total_cnps_pat: '15400' }],
      total_cotisations: '28000', employees_count: 1,
    }] })
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, nni: 'CI-NNI-ACTUEL' }] }) // employees (NNI à jour)
    const res = await app.inject({
      method: 'GET', url: `/cnps/declarations/${UUID_A}/export`,
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/csv')
    expect(res.body).toContain('NNI;NOM;PRENOM')
    expect(res.body).toContain('DIALLO')
    // P1-5 — NNI relu de la fiche salarié, jamais celui resté dans `data`.
    expect(res.body).toContain('CI-NNI-ACTUEL;DIALLO')
    expect(res.body).not.toContain('NNI-1;')
  })

  it('P1-5 : ligne héritée sans employee_id → NNI stocké déchiffré, aucune requête employees', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{
      year: 2024, quarter: 4,
      data: [{ first_name: 'A', last_name: 'B', cnps_number: 'C', nni: 'NNI-HERITE',
               gross_salary: '1', total_cnps_sal: '0', total_cnps_pat: '0' }],
      total_cotisations: '0', employees_count: 1,
    }] })
    const res = await app.inject({
      method: 'GET', url: `/cnps/declarations/${UUID_A}/export`, headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('NNI-HERITE;B')
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('.employees WHERE id = ANY'))).toBe(false)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/disa — liste DISA
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/disa — liste DISA annuelles', () => {
  it('refuse employee (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/disa', headers: authHeaders(app, 'employee'),
    })
    expect(res.statusCode).toBe(403)
  })

  it('liste DISA → 200', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] }) // tenant mono-entité
      .mockResolvedValueOnce({ rows: [{ year: 2024 }] })
    const res = await app.inject({
      method: 'GET', url: '/cnps/disa', headers: authHeaders(app, 'readonly'),
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data).toHaveLength(1)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// P1-3 — cycle de vie DISA : draft → filed
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/disa/:year/reconciliation — rapprochement (P1-2)', () => {
  const MONTH = { month: '2024-01', slips: 1, brut: 200000, amPfAt: 75000, retraite: 200000, cotisations: 33812 }

  it.each(['employee', 'manager'])('refuse %s (403)', async (role) => {
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/reconciliation', headers: authHeaders(app, role) })
    expect(res.statusCode).toBe(403)
  })

  it('année invalide → 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/abc/reconciliation', headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(400)
  })

  it('multi-filiales sans filiale → 400', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ has_subsidiaries: true }] })
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/reconciliation', headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(400)
  })

  it('DISA enregistrée : cumuls de la DISA, lecture seule (aucune écriture)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] })
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, status: 'draft', monthly_totals: [MONTH] }] })
      .mockResolvedValueOnce({ rows: [{
        id: 'q1', period_type: 'quarterly', period_month: null, months: ['2024-01', '2024-02', '2024-03'],
        status: 'submitted', masse_salariale: '190000', total_cotisations: '30000',
        monthly_totals: [{ ...MONTH, brut: 190000, retraite: 190000, cotisations: 30000 }],
      }] })
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/reconciliation', headers: authHeaders(app, 'readonly') })
    expect(res.statusCode).toBe(200)
    const { data } = JSON.parse(res.body)
    expect(data.disaSource).toBe('disa')
    expect(data.months[0]).toMatchObject({ status: 'gap', gap: { brut: 10000, amPfAt: 0, retraite: 10000, cotisations: 3812 } })
    expect(data.months[1]).toMatchObject({ status: 'ok' })
    expect(data.months[3]).toMatchObject({ status: 'empty' })
    expect(queryMock.mock.calls.some((c) => /\b(INSERT|UPDATE|DELETE)\b/.test(String(c[0])))).toBe(false)
    const decl = queryMock.mock.calls[2]!
    expect(String(decl[0])).toContain('d.legal_entity_id IS NOT DISTINCT FROM $2::uuid')
    expect(decl[1]).toEqual([2024, null])
  })

  it('DISA absente : cumuls recalculés des bulletins clôturés (lecture par pages)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] })
      .mockResolvedValueOnce({ rows: [] }) // pas de DISA
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D', cnps_number: 'C', birth_date: '1990-01-01',
        hire_date: '2020-01-01', exit_date: null, period_id: 'p1', period_status: 'closed', month: '2024-01',
        gross_salary: '200000', total_cnps_sal: '12600', total_cnps_pat: '21212', its: '0',
        lines: [{ code: '2000', base: 200000, amount: 12600 }, { code: '3100', base: 75000, amount: 3750 }],
      }] })
      .mockResolvedValueOnce({ rows: [] }) // aucune déclaration
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/reconciliation', headers: authHeaders(app, 'hr_officer') })
    expect(res.statusCode).toBe(200)
    const { data } = JSON.parse(res.body)
    expect(data.disaSource).toBe('payslips')
    expect(data.months[0]).toMatchObject({ status: 'missing', disa: { slips: 1, brut: 200000, amPfAt: 75000, retraite: 200000, cotisations: 33812 } })
    expect(String(queryMock.mock.calls[2]![0])).toContain('ORDER BY ps.employee_id, ps.id')
  })

  it('erreur base → 500', async () => {
    queryMock.mockRejectedValueOnce(new Error('boom'))
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/reconciliation', headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(500)
  })
})

describe('GET /cnps/disa/:year/dasc — DASC préparatoire (P1-1)', () => {
  const SLIP = {
    employee_id: UUID_A, first_name: 'A', last_name: 'D', cnps_number: 'C', birth_date: '1990-01-01',
    hire_date: '2020-01-01', exit_date: null, period_id: 'p1', period_status: 'closed', month: '2024-01',
    gross_salary: '200000', total_cnps_sal: '12600', total_cnps_pat: '21212', its: '0',
    lines: [
      { code: '2000', base: 200000, amount: 12600 }, { code: '3000', base: 200000, amount: 15400 },
      { code: '3100', base: 75000, amount: 3750 }, { code: '3200', base: 75000, amount: 562 },
      { code: '3300', base: 75000, amount: 1500 },
    ],
  }

  it.each(['readonly', 'employee', 'manager'])('refuse %s (403)', async (role) => {
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/dasc', headers: authHeaders(app, role) })
    expect(res.statusCode).toBe(403)
  })

  it('format invalide → 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/dasc?format=pdf', headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(400)
  })

  it('multi-filiales sans filiale → 400', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ has_subsidiaries: true }] })
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/dasc', headers: authHeaders(app, 'hr_officer') })
    expect(res.statusCode).toBe(400)
  })

  it('JSON : régimes depuis les lignes, déclaré depuis les déclarations, n° CNPS de la filiale', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'SOTRA', cnps_number: 'CI-SIEGE', has_subsidiaries: true }] })
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, name: 'SOTRA Abidjan', cnps_number: 'CI-ABJ', country_code: 'CIV', legislation_pack_code: 'CIV-2024', at_rate: '0.02' }] })
      .mockResolvedValueOnce({ rows: [SLIP] })
      .mockResolvedValueOnce({ rows: [{
        id: 'jan', period_type: 'monthly', period_month: '2024-01', months: ['2024-01'], status: 'submitted',
        masse_salariale: '200000', total_cotisations: '33000', monthly_totals: null,
      }] })
    const res = await app.inject({
      method: 'GET', url: `/cnps/disa/2024/dasc?legalEntityId=${UUID_A}`, headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    const { data } = JSON.parse(res.body)
    expect(data.preparatory).toBe(true)
    expect(data.employer).toEqual({ name: 'SOTRA Abidjan', cnpsNumber: 'CI-ABJ' })
    expect(data.regimes.map((r: { code: string; cotisations: number }) => [r.code, r.cotisations])).toEqual([
      ['AM', 562], ['PF', 3750], ['AT', 1500], ['RETRAITE', 28000],
    ])
    // 562 + 3 750 + 1 500 + 28 000 = 33 812 dus ; 33 000 déclarés → 812
    expect(data.totals).toMatchObject({ dues: 33812, declarees: 33000, complement: 812, paiements: null, solde: null })
    const page = queryMock.mock.calls[2]!
    expect(String(page[0])).toContain('ps.legal_entity_id = $2')
    expect(queryMock.mock.calls.some((c) => /\b(INSERT|UPDATE|DELETE)\b/.test(String(c[0])) && !String(c[0]).includes('audit_log'))).toBe(false)
  })

  it('XLSX : classeur téléchargé, audit cnps.dasc_xlsx_exported', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'SOTRA', cnps_number: 'CI-T', has_subsidiaries: false }] })
      .mockResolvedValueOnce({ rows: [SLIP] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValue({ rows: [] })
    const res = await app.inject({ method: 'GET', url: '/cnps/disa/2024/dasc?format=xlsx', headers: authHeaders(app, 'hr_manager') })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('spreadsheetml')
    expect(res.headers['content-disposition']).toContain('DASC_2024_CNPS_preparatoire.xlsx')
    expect(res.rawPayload.subarray(0, 2).toString()).toBe('PK')
    const audit = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(audit?.[1]?.[1]).toBe('cnps.dasc_xlsx_exported')
  })
})

describe('POST /cnps/disa/:id/file — DISA déposée (P1-3)', () => {
  const ROW = { format: 'EN-GIC-11-v04', employee_id: UUID_A, numero_ordre: 1 }

  it.each(['hr_officer', 'readonly', 'manager', 'employee'])('refuse %s (403)', async (role) => {
    const res = await app.inject({ method: 'POST', url: `/cnps/disa/${UUID_A}/file`, headers: authHeaders(app, role) })
    expect(res.statusCode).toBe(403)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('id non UUID → 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/cnps/disa/abc/file', headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(400)
  })

  it('introuvable → 404', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({ method: 'POST', url: `/cnps/disa/${UUID_A}/file`, headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(404)
  })

  it('déjà déposée → 409 DISA_FILED, aucune écriture', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: UUID_A, year: 2024, status: 'filed', data: [ROW], legal_entity_id: null }] })
    const res = await app.inject({ method: 'POST', url: `/cnps/disa/${UUID_A}/file`, headers: authHeaders(app, 'hr_manager') })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).code).toBe('DISA_FILED')
    expect(queryMock).toHaveBeenCalledTimes(1)
  })

  it('ancien format → 409 DISA_OBSOLETE_FORMAT', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: UUID_A, year: 2023, status: 'generated', data: [{ nom: 'X' }], legal_entity_id: null }] })
    const res = await app.inject({ method: 'POST', url: `/cnps/disa/${UUID_A}/file`, headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).code).toBe('DISA_OBSOLETE_FORMAT')
  })

  it('draft → filed : date et auteur enregistrés, audit cnps.disa_filed', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, year: 2024, status: 'draft', data: [ROW], legal_entity_id: null }] })
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, year: 2024, status: 'filed', filed_at: '2025-03-10T10:00:00Z', filed_by: 'u-1' }] })
      .mockResolvedValue({ rows: [] }) // audit
    const res = await app.inject({ method: 'POST', url: `/cnps/disa/${UUID_A}/file`, headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data.status).toBe('filed')
    const upd = queryMock.mock.calls[1]!
    expect(String(upd[0])).toContain("SET status = 'filed', filed_at = now(), filed_by = $2")
    expect(String(upd[0])).toContain("d.status IS DISTINCT FROM 'filed'")
    expect((upd[1] as unknown[])[0]).toBe(UUID_A)
    const audit = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(audit?.[1]?.[1]).toBe('cnps.disa_filed')
  })

  it('déposée entre-temps (UPDATE sans ligne) → 409', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, year: 2024, status: 'draft', data: [ROW], legal_entity_id: null }] })
      .mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({ method: 'POST', url: `/cnps/disa/${UUID_A}/file`, headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(409)
  })

  it('colonnes filed_* absentes (schéma non migré) → 500, jamais un dépôt sans trace', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, year: 2024, status: 'draft', data: [ROW], legal_entity_id: null }] })
      .mockRejectedValueOnce(new Error('column "filed_at" does not exist'))
    const res = await app.inject({ method: 'POST', url: `/cnps/disa/${UUID_A}/file`, headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(500)
  })
})

describe('POST /cnps/disa/generate — DISA déposée non régénérable (P1-3)', () => {
  it('statut filed lu avec le tenant → 409 DISA_FILED avant toute lecture des bulletins', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ has_subsidiaries: false, cnps_number: 'CI-T', disa_status: 'filed' }] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate', headers: authHeaders(app, 'admin'), payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).code).toBe('DISA_FILED')
    expect(queryMock).toHaveBeenCalledTimes(1)
    const [sql, params] = queryMock.mock.calls[0]!
    expect(String(sql)).toContain('d.legal_entity_id IS NOT DISTINCT FROM $3::uuid')
    expect(params).toEqual([TENANT, 2024, null])
  })

  it('statut generated (seed de démo) ou draft → régénérable', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false, cnps_number: 'CI-T', disa_status: 'generated' }] })
      .mockResolvedValueOnce({ rows: [] }) // bulletins
      .mockResolvedValue({ rows: [] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate', headers: authHeaders(app, 'admin'), payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(200)
  })

  it('upsert gardé : déposée entre la lecture et l\'écriture (0 ligne) → 409, rien n\'est écrasé', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false, cnps_number: 'CI-T' }] })
      .mockResolvedValueOnce({ rows: [] }) // bulletins
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // upsert bloqué par WHERE status <> filed
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate', headers: authHeaders(app, 'admin'), payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(409)
    const ups = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO "tenant_sotra".disa_records'))!
    expect(String(ups[0])).toContain("WHERE disa_records.status IS DISTINCT FROM 'filed'")
  })

  it('repli ON CONFLICT (year) gardé lui aussi', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false, cnps_number: 'CI-T' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error('no unique constraint'))
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate', headers: authHeaders(app, 'admin'), payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(409)
    const fb = queryMock.mock.calls.filter((c) => String(c[0]).includes('ON CONFLICT (year) DO UPDATE'))
    expect(fb).toHaveLength(1)
    expect(String(fb[0]![0])).toContain("WHERE disa_records.status IS DISTINCT FROM 'filed'")
  })
})

// ───────────────────────────────────────────────────────────────────────────
// POST /cnps/disa/generate — branches restantes
// ───────────────────────────────────────────────────────────────────────────
describe('POST /cnps/disa/generate — branches restantes', () => {
  it('refuse body invalide Zod (400)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 'x' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse employee (403)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate',
      headers: authHeaders(app, 'employee'),
      payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(403)
  })

  it('has_subsidiaries=true sans legalEntityId → 400', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ has_subsidiaries: true }] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toContain('legalEntityId requis')
  })

  it('filiale introuvable → 404', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false }] }) // tenant
      .mockResolvedValueOnce({ rows: [] }) // legal_entity introuvable
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024, legalEntityId: UUID_A },
    })
    expect(res.statusCode).toBe(404)
  })

  it('avec legalEntityId valide → 200', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: true }] }) // tenant
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, cnps_number: 'CI-FIL' }] }) // legal_entity valide
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D', cnps_number: 'C',
        birth_date: '1990-01-01', hire_date: '2020-01-01', exit_date: null,
        period_id: 'p1', period_status: 'closed', month: '2024-01',
        gross_salary: '1200000', total_cnps_sal: '75600', its: '12000', lines: [],
      }] }) // empsRes
      .mockResolvedValueOnce({ rows: [] }) // INSERT/UPDATE
      .mockResolvedValueOnce({ rows: [] }) // audit
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024, legalEntityId: UUID_A },
    })
    expect(res.statusCode).toBe(200)
  })

  it('P1-4 : n° CNPS employeur du tenant manquant → 422 EMPLOYER_CNPS_MISSING, aucun bulletin lu', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ has_subsidiaries: false, cnps_number: '  ' }] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate', headers: authHeaders(app, 'admin'), payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(422)
    const body = JSON.parse(res.body)
    expect(body.code).toBe('EMPLOYER_CNPS_MISSING')
    expect(body.error).toContain('Paramètres → Entreprise')
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('pay_slips'))).toBe(false)
  })

  it('P1-4 : filiale sans n° CNPS → 422, le n° du siège ne la remplace pas', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: true, cnps_number: 'CI-SIEGE' }] })
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, name: 'Bouaké', cnps_number: null }] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate', headers: authHeaders(app, 'admin'),
      payload: { year: 2024, legalEntityId: UUID_A },
    })
    expect(res.statusCode).toBe(422)
    expect(JSON.parse(res.body).error).toContain('« Bouaké »')
  })

  it('P1-4 : salariés sans n° CNPS / sans date de naissance listés, DISA produite', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false, cnps_number: 'CI-T' }] })
      .mockResolvedValueOnce({ rows: [
        { employee_id: 'e1', first_name: 'Awa', last_name: 'Koné', cnps_number: '', birth_date: null,
          hire_date: '2020-01-01', exit_date: null, period_id: 'p1', period_status: 'closed', month: '2024-01',
          gross_salary: '100000', total_cnps_sal: '0', its: '0', lines: [] },
        { employee_id: 'e2', first_name: 'Yao', last_name: 'Bamba', cnps_number: 'C2', birth_date: '1980-02-02',
          hire_date: '2020-01-01', exit_date: null, period_id: 'p1', period_status: 'closed', month: '2024-01',
          gross_salary: '100000', total_cnps_sal: '0', its: '0', lines: [] },
      ] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate', headers: authHeaders(app, 'admin'), payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(200)
    const { data } = JSON.parse(res.body)
    expect(data.employerCnps).toBe('CI-T')
    expect(data.checks.missingCnps).toEqual([{ employee_id: 'e1', nom: 'KONÉ', prenoms: 'Awa' }])
    expect(data.checks.missingBirthDate).toEqual([{ employee_id: 'e1', nom: 'KONÉ', prenoms: 'Awa' }])
    // P1-2 — cumuls mensuels enregistrés avec la DISA (base du rapprochement).
    const ups = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO "tenant_sotra".disa_records'))!
    expect(JSON.parse(String((ups[1] as unknown[])[7]))).toEqual([
      { month: '2024-01', slips: 2, brut: 200000, amPfAt: 150000, retraite: 200000, cotisations: 0 },
    ])
  })

  it('INSERT disa principal échoue → fallback INSERT (200)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ has_subsidiaries: false, cnps_number: 'CI-T' }] }) // tenant
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D', cnps_number: 'C',
        birth_date: '1990-01-01', hire_date: '2020-01-01', exit_date: null,
        period_id: 'p1', period_status: 'closed', month: '2024-01',
        gross_salary: '1200000', total_cnps_sal: '75600', its: '12000', lines: [],
      }] }) // empsRes
      .mockRejectedValueOnce(new Error('colonne legal_entity_id inconnue')) // INSERT main -> catch
      .mockResolvedValueOnce({ rows: [] }) // INSERT fallback
      .mockResolvedValueOnce({ rows: [] }) // audit
    const res = await app.inject({
      method: 'POST', url: '/cnps/disa/generate',
      headers: authHeaders(app, 'admin'),
      payload: { year: 2024 },
    })
    expect(res.statusCode).toBe(200)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/declarations/:id/neva — XML NEVA
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/declarations/:id/neva — branches restantes', () => {
  it('refuse hr_officer (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: `/cnps/declarations/${UUID_A}/neva`,
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(403)
  })

  it('déclaration introuvable → 404', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({
      method: 'GET', url: `/cnps/declarations/${UUID_A}/neva`,
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(404)
  })

  it('échappe les caractères XML spéciaux & tenant absent', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{
        year: 2024, quarter: 4,
        data: [{ nni: 'N&1', last_name: 'O<Brien>', first_name: 'A&B',
                 cnps_number: 'C', gross_salary: '200000', total_cnps_sal: '12600', total_cnps_pat: '15400' }],
        total_cotisations_salariales: '12600', total_cotisations_patronales: '15400',
        total_cotisations: '28000', masse_salariale: '200000', employees_count: 1,
      }] })
      .mockResolvedValueOnce({ rows: [] }) // tenant absent
      .mockResolvedValueOnce({ rows: [] }) // audit
    const res = await app.inject({
      method: 'GET', url: `/cnps/declarations/${UUID_A}/neva`,
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('&amp;')
    expect(res.body).toContain('&lt;')
    expect(res.body).toContain('&gt;')
  })
})

// ───────────────────────────────────────────────────────────────────────────
// POST /cnps/events/cessation
// ───────────────────────────────────────────────────────────────────────────
describe('POST /cnps/events/cessation', () => {
  it('refuse body invalide (400)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/cnps/events/cessation',
      headers: authHeaders(app, 'admin'),
      payload: { employeeId: 'not-uuid', exitDate: 'bad', reason: 'unknown' },
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toContain('cessation invalides')
  })

  it('refuse hr_officer (403)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/cnps/events/cessation',
      headers: authHeaders(app, 'hr_officer'),
      payload: { employeeId: UUID_A, exitDate: '2024-12-31', reason: 'resignation' },
    })
    expect(res.statusCode).toBe(403)
  })

  it('employé introuvable → 404', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({
      method: 'POST', url: '/cnps/events/cessation',
      headers: authHeaders(app, 'admin'),
      payload: { employeeId: UUID_A, exitDate: '2024-12-31', reason: 'resignation' },
    })
    expect(res.statusCode).toBe(404)
  })

  it('cessation < 1 an ancienneté → préavis 1 mois (30 j), indemnité 0', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{
        id: UUID_A, first_name: 'Jean', last_name: 'Kouassi',
        cnps_number: 'C', nni: 'N',
        hire_date: '2024-06-01', base_salary: '300000',
      }] }) // employee
      .mockResolvedValueOnce({ rows: [] }) // INSERT hr_events
      .mockResolvedValueOnce({ rows: [] }) // UPDATE employees
    const res = await app.inject({
      method: 'POST', url: '/cnps/events/cessation',
      headers: authHeaders(app, 'admin'),
      payload: { employeeId: UUID_A, exitDate: '2024-12-31', reason: 'resignation' },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.droitsLegaux.preavisJours).toBe(30)
    expect(body.droitsLegaux.indemniteLicenciement).toBe(0)
  })

  it('licenciement à 4 ans (mensuel cat. 1–5) → préavis 1 mois, indemnité > 0', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{
        id: UUID_A, first_name: 'Jean', last_name: 'Kouassi',
        cnps_number: 'C', nni: 'N',
        hire_date: '2021-01-01', base_salary: '300000',
      }] }) // employee
      .mockResolvedValueOnce({ rows: [] }) // INSERT
      .mockResolvedValueOnce({ rows: [] }) // UPDATE
    const res = await app.inject({
      method: 'POST', url: '/cnps/events/cessation',
      headers: authHeaders(app, 'hr_manager'),
      payload: { employeeId: UUID_A, exitDate: '2024-12-31', reason: 'dismissal', comment: 'faute' },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    // Décret 96-200 : 1 mois jusqu'à 6 ans d'ancienneté (payés au mois, cat. 1 à 5).
    expect(body.droitsLegaux.preavisJours).toBe(30)
    expect(body.droitsLegaux.preavisMois).toBe(1)
    // 01/01/2021 → 31/12/2024 (jour de sortie inclus) = 48 mois complets : 4 ans à 30 %.
    expect(body.cessation.ancienneteMois).toBe(48)
    expect(body.droitsLegaux.indemniteLicenciement).toBe(360_000)
  })

  it('départ à la retraite à 14 ans → préavis 3 mois (90 j) et indemnité de départ', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{
        id: UUID_A, first_name: 'Jean', last_name: 'Kouassi',
        cnps_number: 'C', nni: 'N',
        hire_date: '2010-01-01', base_salary: '600000',
      }] }) // employee
      .mockResolvedValueOnce({ rows: [] }) // INSERT
      .mockResolvedValueOnce({ rows: [] }) // UPDATE
    const res = await app.inject({
      method: 'POST', url: '/cnps/events/cessation',
      headers: authHeaders(app, 'admin'),
      payload: { employeeId: UUID_A, exitDate: '2024-12-31', reason: 'retirement' },
    })
    expect(res.statusCode).toBe(200)
    const droits = JSON.parse(res.body).droitsLegaux
    expect(droits.preavisJours).toBe(90)
    expect(droits.indemniteLicenciement).toBeGreaterThan(0)
  })

  it('cadre (6e catégorie et au-delà) → 3 mois dès l\'embauche ; démission → pas d\'indemnité', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{
        id: UUID_A, first_name: 'Awa', last_name: 'Koné',
        cnps_number: 'C', nni: 'N',
        hire_date: '2024-01-01', base_salary: '900000', professional_category: 'Cadre (C1)',
      }] }) // employee
      .mockResolvedValueOnce({ rows: [] }) // contexte tenant (pack CI par défaut)
      .mockResolvedValueOnce({ rows: [] }) // INSERT
      .mockResolvedValueOnce({ rows: [] }) // UPDATE
    const res = await app.inject({
      method: 'POST', url: '/cnps/events/cessation',
      headers: authHeaders(app, 'admin'),
      payload: { employeeId: UUID_A, exitDate: '2024-12-31', reason: 'resignation' },
    })
    expect(res.statusCode).toBe(200)
    const droits = JSON.parse(res.body).droitsLegaux
    expect(droits.preavisMois).toBe(3)
    expect(droits.preavisCategorie).toMatch(/6e catégorie/)
    expect(droits.indemniteLicenciement).toBe(0)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/summary
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/summary — récapitulatif annuel', () => {
  it('refuse year hors plage (400)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/summary?year=1800',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse employee (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/summary',
      headers: authHeaders(app, 'employee'),
    })
    expect(res.statusCode).toBe(403)
  })

  it('récap OK → totaux agrégés (200)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [
      { month: '2024-01', gross: '1000000', cnps_sal: '63000', cnps_pat: '77000', its: '50000', net: '850000' },
      { month: '2024-02', gross: '1000000', cnps_sal: '63000', cnps_pat: '77000', its: '50000', net: '850000' },
    ] })
    const res = await app.inject({
      method: 'GET', url: '/cnps/summary?year=2024',
      headers: authHeaders(app, 'readonly'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.totals.gross).toBe(2000000)
    expect(body.year).toBe(2024)
  })

  it('récap sans year → année courante par défaut', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({
      method: 'GET', url: '/cnps/summary',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/validate/:year/:quarter
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/validate/:year/:quarter — validateur pré-DSN', () => {
  it('refuse year/quarter invalides (400)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/validate/1800/4',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse quarter hors plage (400)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/validate/2024/9',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(400)
  })

  it('détecte tous les blocages : pas de CNPS employeur, pas de bulletins, employés sans CNPS/NNI, sous SMIG', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: null }] }) // tenant sans cnps
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }] }) // slipCount 0
      .mockResolvedValueOnce({ rows: [{ id: 'e1', first_name: 'A', last_name: 'X' }] }) // no cnps
      .mockResolvedValueOnce({ rows: [{ id: 'e2', first_name: 'B', last_name: 'Y' }] }) // no nni
      .mockResolvedValueOnce({ rows: [{ id: 'e3', first_name: 'C', last_name: 'Z', net: '50000' }] }) // below smig
    const res = await app.inject({
      method: 'GET', url: '/cnps/validate/2024/1',
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.valid).toBe(false)
    expect(body.summary.blocking).toBeGreaterThan(0)
    const codes = body.errors.map((e: { code: string }) => e.code)
    expect(codes).toContain('CNPS_EMPLOYER_MISSING')
    expect(codes).toContain('NO_PAYSLIPS')
    expect(codes).toContain('EMPLOYEE_NO_CNPS')
    expect(codes).toContain('EMPLOYEE_NO_NNI')
  })

  it('déclaration valide passée (deadline dépassée) → warning DEADLINE_PASSED', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'CI-123' }] }) // tenant ok
      .mockResolvedValueOnce({ rows: [{ cnt: '10', closed_months: CLOSED_MONTHS }] }) // slipCount > 0
      .mockResolvedValueOnce({ rows: [] }) // no cnps missing
      .mockResolvedValueOnce({ rows: [] }) // no nni missing
      .mockResolvedValueOnce({ rows: [] }) // below smig none
    const res = await app.inject({
      method: 'GET', url: '/cnps/validate/2020/1',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.valid).toBe(true)
    expect(body.summary.message).toContain('prête')
    const wcodes = body.warnings.map((w: { code: string }) => w.code)
    expect(wcodes).toContain('DEADLINE_PASSED')
  })

  it('deadline à moins de 5 jours → warning DEADLINE_SOON', async () => {
    // On fige "aujourd'hui" au 11 avril : pour T1 (jan-mar), la deadline est le
    // 15 avril (mois M+1 du dernier mois du trimestre) → 4 jours restants.
    const fixedNow = new Date(2025, 3, 11, 12, 0, 0) // 2025-04-11
    vi.useFakeTimers()
    vi.setSystemTime(fixedNow)
    try {
      queryMock
        .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'CI-123' }] })
        .mockResolvedValueOnce({ rows: [{ cnt: '5', closed_months: CLOSED_MONTHS }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
      const res = await app.inject({
        method: 'GET', url: '/cnps/validate/2025/1',
        headers: authHeaders(app, 'admin'),
      })
      expect(res.statusCode).toBe(200)
      const body = JSON.parse(res.body)
      const wcodes = body.warnings.map((w: { code: string }) => w.code)
      expect(wcodes).toContain('DEADLINE_SOON')
      expect(wcodes).not.toContain('DEADLINE_PASSED')
    } finally {
      vi.useRealTimers()
    }
  })

  it('déclaration future (deadline non dépassée) → pas de DEADLINE_PASSED', async () => {
    const nextYear = new Date().getFullYear() + 1
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'CI-123' }] })
      .mockResolvedValueOnce({ rows: [{ cnt: '5', closed_months: CLOSED_MONTHS }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({
      method: 'GET', url: `/cnps/validate/${nextYear}/4`,
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    const wcodes = body.warnings.map((w: { code: string }) => w.code)
    expect(wcodes).not.toContain('DEADLINE_PASSED')
  })

  it('bulletins présents mais aucun mois clôturé → blocage NO_CLOSED_PERIOD', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'CI-123' }] })
      .mockResolvedValueOnce({ rows: [{ cnt: '0', all_cnt: '8', closed_months: null, unclosed_months: ['2024-01'] }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({ method: 'GET', url: '/cnps/validate/2024/1', headers: authHeaders(app, 'admin') })
    const body = JSON.parse(res.body)
    expect(body.valid).toBe(false)
    const codes = body.errors.map((e: { code: string }) => e.code)
    expect(codes).toContain('NO_CLOSED_PERIOD')
    expect(codes).not.toContain('NO_PAYSLIPS')
    expect(body.closure.openMonths).toEqual(['2024-01'])
  })

  it('trimestre partiellement clôturé → avertissement UNCLOSED_MONTHS, contrôles bornés aux périodes clôturées', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'CI-123' }] })
      .mockResolvedValueOnce({ rows: [{ cnt: '4', all_cnt: '6', closed_months: ['2024-01', '2024-02'], unclosed_months: ['2024-03'] }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    const res = await app.inject({ method: 'GET', url: '/cnps/validate/2024/1', headers: authHeaders(app, 'admin') })
    const body = JSON.parse(res.body)
    expect(body.valid).toBe(true)
    const w = body.warnings.find((x: { code: string }) => x.code === 'UNCLOSED_MONTHS')
    expect(w.message).toContain('2/3')
    expect(w.message).toContain('2024-03')
    const noCnpsSql = String(queryMock.mock.calls[2]?.[0])
    expect(noCnpsSql).toContain("ppc.status = 'closed'")
  })
})

describe('GET /cnps/declarations/closure — clôture de la période avant génération', () => {
  it('refuse employee (403)', async () => {
    const res = await app.inject({ method: 'GET', url: '/cnps/declarations/closure?year=2024&quarter=1', headers: authHeaders(app, 'employee') })
    expect(res.statusCode).toBe(403)
  })

  it('refuse quarter ET month (400), month d\'une autre année (400)', async () => {
    const both = await app.inject({ method: 'GET', url: '/cnps/declarations/closure?year=2024&quarter=1&month=2024-02', headers: authHeaders(app, 'admin') })
    expect(both.statusCode).toBe(400)
    const other = await app.inject({ method: 'GET', url: '/cnps/declarations/closure?year=2024&month=2023-02', headers: authHeaders(app, 'admin') })
    expect(other.statusCode).toBe(400)
  })

  it('trimestre : mois clôturés / ouverts / vides, filtré filiale', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ closed_months: ['2024-04'], unclosed_months: ['2024-05'] }] })
    const res = await app.inject({
      method: 'GET', url: `/cnps/declarations/closure?year=2024&quarter=2&legalEntityId=${UUID_A}`,
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(200)
    const { data } = JSON.parse(res.body)
    expect(data.closedMonths).toEqual(['2024-04'])
    expect(data.openMonths).toEqual(['2024-05'])
    expect(data.emptyMonths).toEqual(['2024-06'])
    expect(data.anyClosed).toBe(true)
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('ps.legal_entity_id = $2')
    expect(params).toEqual([['2024-04', '2024-05', '2024-06'], UUID_A])
  })

  it('mensuel sans bulletin clôturé → anyClosed false', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ closed_months: null, unclosed_months: null }] })
    const res = await app.inject({ method: 'GET', url: '/cnps/declarations/closure?year=2024&month=2024-07', headers: authHeaders(app, 'admin') })
    expect(JSON.parse(res.body).data).toMatchObject({ anyClosed: false, totalMonths: 1, emptyMonths: ['2024-07'] })
  })

  it('erreur SQL → 500', async () => {
    queryMock.mockRejectedValueOnce(new Error('boom'))
    const res = await app.inject({ method: 'GET', url: '/cnps/declarations/closure?year=2024&month=2024-07', headers: authHeaders(app, 'admin') })
    expect(res.statusCode).toBe(500)
  })
})

describe('GET /cnps/summary — périodes clôturées seulement', () => {
  it('sommes FILTER clôturées, mois non clôturés signalés', async () => {
    queryMock.mockResolvedValueOnce({ rows: [
      { month: '2024-01', gross: '1000', cnps_sal: '63', cnps_pat: '77', its: '5', net: '850', unclosed_slips: '0' },
      { month: '2024-02', gross: '0', cnps_sal: '0', cnps_pat: '0', its: '0', net: '0', unclosed_slips: '3' },
    ] })
    const res = await app.inject({ method: 'GET', url: '/cnps/summary?year=2024', headers: authHeaders(app, 'admin') })
    const body = JSON.parse(res.body)
    expect(body.totals.gross).toBe(1000)
    expect(body.unclosedMonths).toEqual(['2024-02'])
    expect(body.data[1]).not.toHaveProperty('unclosed_slips')
    const sql = String(queryMock.mock.calls[0]?.[0])
    expect(sql).toContain("FILTER (WHERE pp.status = 'closed')")
    expect(sql).toContain('LEFT JOIN "tenant_sotra".pay_periods pp')
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/rns/fields
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/rns/fields', () => {
  it('refuse hr_officer (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/fields',
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(403)
  })

  it('aucun champ AcroForm → message PDF plat', async () => {
    const rnsPdf = await import('../../services/rns-pdf.js')
    vi.mocked(rnsPdf.listRnsFields).mockResolvedValueOnce([])
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/fields',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.hasAcroForm).toBe(false)
    expect(body.message).toContain('PDF plat')
  })

  it('champs détectés → message remplissable', async () => {
    const rnsPdf = await import('../../services/rns-pdf.js')
    vi.mocked(rnsPdf.listRnsFields).mockResolvedValueOnce(['NOM', 'PRENOM'])
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/fields',
      headers: authHeaders(app, 'hr_manager'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.hasAcroForm).toBe(true)
    expect(body.fields).toHaveLength(2)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/rns/:year/pdf — branches restantes
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/rns/:year/pdf — branches restantes', () => {
  it('tenant introuvable → 404', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // tenant absent
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/2024/pdf',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body).error).toContain('Tenant introuvable')
  })

  it('aucun employé → 404', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'C', city: 'Abidjan',
        cnps_affiliation_date: '01/01/2020', address: 'Abidjan, CI' }] })
      .mockResolvedValueOnce({ rows: [] }) // aucun employé
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/2024/pdf',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body).error).toContain('Aucun employé')
  })

  it('avec employeeId filtré → PDF OK + suffixe nom', async () => {
    const rnsPdf = await import('../../services/rns-pdf.js')
    vi.mocked(rnsPdf.generateRnsPdf).mockResolvedValueOnce(Buffer.from('OK'))
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'C', city: 'Abidjan',
        cnps_affiliation_date: '01/01/2020', address: 'Abidjan, CI' }] })
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, first_name: 'A', last_name: 'KOUASSI', cnps_number: 'C',
        hire_date: '2020-01-01', exit_date: '2024-06-01', annual_salary: 1000000, months_worked: 6 }] })
      .mockResolvedValueOnce({ rows: [
        // Bulletins clôturés de janvier à juin : brut 4 000 000, retraite plafonnée à 3 375 000.
        ...[1, 2, 3, 4, 5, 6].map((n) => ({
          employee_id: UUID_A, first_name: 'A', last_name: 'KOUASSI', cnps_number: 'C', birth_date: '1990-01-01',
          hire_date: '2020-01-01', exit_date: '2024-06-01', period_id: `p${n}`, period_status: 'closed',
          month: `2024-0${n}`, gross_salary: '4000000', total_cnps_sal: '0', total_cnps_pat: '0', its: '0',
          lines: [{ code: '2000', base: 3375000, amount: 212625 }, { code: '3100', base: 75000, amount: 3750 }],
        })),
        // Juillet non clôturé : écarté
        { employee_id: UUID_A, first_name: 'A', last_name: 'KOUASSI', cnps_number: 'C', birth_date: '1990-01-01',
          hire_date: '2020-01-01', exit_date: '2024-06-01', period_id: 'p7', period_status: 'open',
          month: '2024-07', gross_salary: '4000000', total_cnps_sal: '0', total_cnps_pat: '0', its: '0', lines: [] },
      ] }) // bulletins (accumulateur DISA)
      .mockResolvedValueOnce({ rows: [] }) // audit
    const res = await app.inject({
      method: 'GET', url: `/cnps/rns/2024/pdf?employeeId=${UUID_A}`,
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-disposition']).toContain('KOUASSI')
    // P1-6 — date d'affiliation du tenant, période réelle, assiette soumise, mois clôturés.
    const [employer, emps] = vi.mocked(rnsPdf.generateRnsPdf).mock.calls.at(-1)!
    expect(employer.affiliationDate).toBe('01/01/2020')
    expect(emps[0]).toMatchObject({
      annualSalary: 20_250_000, // 6 × 3 375 000 (et non 6 × 4 000 000 de brut)
      monthsWorked: 6, periodFrom: '01/01/2024', periodTo: '01/06/2024',
    })
    const tenantSql = String(queryMock.mock.calls[0]![0])
    expect(tenantSql).toContain("TO_CHAR(cnps_affiliation_date, 'DD/MM/YYYY')")
    expect(tenantSql).not.toContain('created_at')
    const page = queryMock.mock.calls.find((c) => String(c[0]).includes('ORDER BY ps.employee_id, ps.id'))!
    // OWASP A03 : le salarié est un paramètre LIÉ, jamais interpolé dans le SQL.
    expect(String(page[0])).not.toContain(UUID_A)
    expect(String(page[0])).toMatch(/ps\.employee_id = \$\d+::uuid/)
    expect(page[1]).toContain(UUID_A)
  })

  it('P1-6 : filiale sans date d\'affiliation → case vide, jamais celle du siège', async () => {
    const rnsPdf = await import('../../services/rns-pdf.js')
    vi.mocked(rnsPdf.generateRnsPdf).mockResolvedValueOnce(Buffer.from('OK'))
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, name: 'Filiale', cnps_number: 'CI-F', country_code: 'CIV',
        legislation_pack_code: 'CIV-2024', cnps_affiliation_date: null }] }) // filiale
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'C', city: 'Abidjan',
        cnps_affiliation_date: '01/01/1990', address: 'Abidjan, CI' }] })
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, first_name: 'A', last_name: 'B', cnps_number: 'C',
        hire_date: '2024-03-15', exit_date: null, annual_salary: 0, months_worked: 0 }] })
      .mockResolvedValueOnce({ rows: [] }) // aucun bulletin clôturé
      .mockResolvedValue({ rows: [] })
    const res = await app.inject({
      method: 'GET', url: `/cnps/rns/2024/pdf?legalEntityId=${UUID_A}`, headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    const [employer, emps] = vi.mocked(rnsPdf.generateRnsPdf).mock.calls.at(-1)!
    expect(employer.affiliationDate).toBe('')
    expect(employer.cnpsNumber).toBe('CI-F')
    expect(emps[0]).toMatchObject({ annualSalary: 0, monthsWorked: 0, periodFrom: '15/03/2024', periodTo: '31/12/2024' })
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/rns/:year/export — CSV RNS
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/rns/:year/export — CSV RNS', () => {
  it('refuse year hors plage (400)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/1800/export',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse employee (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/2024/export',
      headers: authHeaders(app, 'employee'),
    })
    expect(res.statusCode).toBe(403)
  })

  it('aucun bulletin → 404', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'C', rccm: 'R', dgi_number: 'D' }] })
      .mockResolvedValueOnce({ rows: [] }) // aucun employé
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/2024/export',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(404)
  })

  it('export CSV RNS OK → 200 + totaux + audit', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'C', rccm: 'R', dgi_number: 'D' }] })
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'Aïcha', last_name: 'Diallo',
        cnps_number: 'C', nni: 'N', job_title: 'Dev',
        hire_date: '2024-02-01', exit_date: null,
        mois_travailles: '11', salaire_brut_annuel: '2200000',
        cotis_sal_annuelle: '138600', cotis_pat_annuelle: '169400', its_annuel: '110000',
      }] })
      .mockResolvedValueOnce({ rows: Array.from({ length: 11 }, (_, i) => ({
        employee_id: UUID_A, first_name: 'Aïcha', last_name: 'Diallo', cnps_number: 'C', birth_date: '1990-01-01',
        hire_date: '2024-02-01', exit_date: null, period_id: `p${i}`, period_status: 'closed',
        month: `2024-${String(i + 2).padStart(2, '0')}`, gross_salary: '200000', total_cnps_sal: '12600',
        total_cnps_pat: '15400', its: '10000',
        lines: [{ code: '2000', base: 200000, amount: 12600 }, { code: '3100', base: 75000, amount: 3750 }],
      })) }) // bulletins clôturés (accumulateur DISA)
      .mockResolvedValueOnce({ rows: [] }) // audit
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/2024/export',
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/csv')
    expect(res.body).toContain('RELEVÉ NOMINATIF')
    // P1-6 — période réelle, assiettes soumises (11 × 75 000 et 11 × 200 000),
    // total aligné colonne par colonne sous l'en-tête.
    const lines = res.body.replace('\uFEFF', '').split('\r\n')
    const header = lines.find((l) => l.startsWith('NNI;'))!.split(';')
    expect(header).toEqual([
      'NNI', 'NOM', 'PRENOM', 'N_CNPS', 'POSTE', 'PERIODE_DU', 'PERIODE_AU', 'MOIS_TRAVAILLES',
      'SALAIRE_BRUT_ANNUEL', 'SALAIRE_SOUMIS_AM_PF_AT', 'SALAIRE_SOUMIS_RETRAITE',
      'COTIS_SAL_ANNUELLE', 'COTIS_PAT_ANNUELLE', 'ITS_ANNUEL', 'TOTAL_PRELEVEMENTS_SAL',
    ])
    const row = lines.find((l) => l.includes('DIALLO'))!.split(';')
    expect(row.slice(5)).toEqual(['01/02/2024', '31/12/2024', '11', '2200000', '825000', '2200000', '138600', '169400', '110000', '248600'])
    const total = lines.find((l) => l.startsWith('TOTAL GÉNÉRAL'))!.split(';')
    expect(total).toHaveLength(header.length)
    const col = (name: string) => total[header.indexOf(name)]
    expect(col('MOIS_TRAVAILLES')).toBe('')
    expect(col('SALAIRE_BRUT_ANNUEL')).toBe('2200000')
    expect(col('SALAIRE_SOUMIS_AM_PF_AT')).toBe('825000')
    expect(col('SALAIRE_SOUMIS_RETRAITE')).toBe('2200000')
    expect(col('TOTAL_PRELEVEMENTS_SAL')).toBe('248600')
    const agg = queryMock.mock.calls[1]!
    expect(String(agg[0])).toContain("ppc.status = 'closed'")
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('cnps.rns_csv_exported')
  })

  it('export CSV RNS avec tenant absent → 200 (fallbacks vides)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] }) // tenant absent
      .mockResolvedValueOnce({ rows: [{
        employee_id: UUID_A, first_name: 'A', last_name: 'D',
        cnps_number: 'C', nni: 'N', job_title: 'Dev',
        mois_travailles: '12', salaire_brut_annuel: '2400000',
        cotis_sal_annuelle: '151200', cotis_pat_annuelle: '184800', its_annuel: '120000',
      }] })
      .mockResolvedValueOnce({ rows: [] }) // bulletins clôturés (accumulateur DISA)
      .mockResolvedValueOnce({ rows: [] }) // audit
    const res = await app.inject({
      method: 'GET', url: '/cnps/rns/2024/export',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/disa/:year/export — branches restantes
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/disa/:year/export — branches restantes', () => {
  it('DISA non générée → 404', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ name: 'Sotra', cnps_number: 'C', dgi_number: 'D' }] }) // tenant
      .mockResolvedValueOnce({ rows: [] }) // disa absente
    const res = await app.inject({
      method: 'GET', url: '/cnps/disa/2024/export',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body).error).toContain('non générée')
  })

  it('export DISA avec tenant absent → 200', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] }) // tenant absent
      .mockResolvedValueOnce({ rows: [{
        data: [{ format: 'EN-GIC-11-v04', employee_id: UUID_A, numero_ordre: 1,
                 nom: 'D', prenoms: 'A', cnps_number: 'C', annee_naissance: '1990',
                 date_embauche: '01/01/2020', date_depart: '', type_salarie: 'M',
                 duree_travaillee: 12, salaire_brut_annuel: 1200000,
                 salaire_soumis_am_pf_at: 900000, salaire_soumis_retraite: 1200000,
                 codes_branches: '1-2-3-4', observations: '' }],
        year: 2024, employees_count: 1,
        masse_salariale: '1200000', total_cnps: '75600', total_its: '12000',
      }] })
      .mockResolvedValueOnce({ rows: [] }) // audit
    const res = await app.inject({
      method: 'GET', url: '/cnps/disa/2024/export',
      headers: authHeaders(app, 'hr_officer'),
    })
    expect(res.statusCode).toBe(200)
    // CSV données seules : en-tête EN-GIC-11 en première ligne, ni préambule ni TOTAL
    expect(res.body.replace(/^\uFEFF/, '').split('\r\n')[0]).toMatch(/^N_ORDRE;NOM;PRENOMS;N_CNPS;/)
    expect(res.body).not.toContain('TOTAL')
  })

  it('refuse employee (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/disa/2024/export',
      headers: authHeaders(app, 'employee'),
    })
    expect(res.statusCode).toBe(403)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// GET /cnps/audit-conformite — audit 360°
// ───────────────────────────────────────────────────────────────────────────
describe('GET /cnps/audit-conformite — audit conformité 360°', () => {
  it('refuse employee (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/cnps/audit-conformite',
      headers: authHeaders(app, 'employee'),
    })
    expect(res.statusCode).toBe(403)
  })

  function mockAuditQueries(opts: {
    tenant?: Record<string, unknown> | null
    emps?: Array<Record<string, unknown>>
    decls?: Array<Record<string, unknown>>
    cotis?: Record<string, unknown>
    monthly?: Array<Record<string, unknown>>
    mobile?: Array<Record<string, unknown>>
  }): void {
    queryMock
      .mockResolvedValueOnce({ rows: opts.tenant === null ? [] : [opts.tenant ?? { name: 'Sotra', cnps_number: 'C', dgi_number: 'D', rccm: 'R', at_rate: '0.030' }] }) // tenant
      .mockResolvedValueOnce({ rows: opts.emps ?? [] }) // emps
      .mockResolvedValueOnce({ rows: opts.decls ?? [] }) // declarations
      .mockResolvedValueOnce({ rows: [opts.cotis ?? { masse: '1000000', cnps_sal: '63000', cnps_pat: '77000', its: '50000', net: '810000', nb: '5', nb_plaf_retraite: '0', nb_plaf_atpf: '4' }] }) // cotis
      .mockResolvedValueOnce({ rows: opts.monthly ?? [{ month: '2024-01', nb: '5', masse: '1000000', cnps_sal: '63000', cnps_pat: '77000', its: '50000', net: '810000' }] }) // monthly
      .mockResolvedValueOnce({ rows: opts.mobile ?? [{ provider: 'wave', cnt: '3' }] }) // mobile
  }

  it('tenant conforme sans anomalies → statut conforme', async () => {
    const futureYear = new Date().getFullYear() + 2
    mockAuditQueries({
      emps: [{
        id: 'e1', first_name: 'A', last_name: 'D', job_title: 'Dev',
        nni: 'N', cnps_number: 'C', hire_date: '2020-01-01', exit_date: null,
        mobile_money_provider: 'wave', mobile_money_phone: '+2250700000000',
        contract_type: 'cdi', department_name: 'IT',
        net_payable: '300000', gross_salary: '350000', mois_ref: `${futureYear}-01`,
      }],
    })
    const res = await app.inject({
      method: 'GET', url: `/cnps/audit-conformite?year=${futureYear}`,
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.statut).toBe('conforme')
    expect(body.scoreConformite).toBe(100)
  })

  it('tenant sans CNPS/DGI/RCCM + employés incomplets → non_conforme avec anomalies', async () => {
    mockAuditQueries({
      tenant: { name: 'Sotra', cnps_number: '', dgi_number: '', rccm: '', at_rate: '0.020' },
      emps: [{
        id: 'e1', first_name: 'A', last_name: 'D', job_title: 'Dev',
        nni: '', cnps_number: '', hire_date: '2020-01-01', exit_date: null,
        mobile_money_provider: null, mobile_money_phone: null,
        contract_type: 'cdi', department_name: '',
        net_payable: '50000', gross_salary: '50000', base_salary: '50000', mois_ref: '2024-01',
      }],
    })
    const res = await app.inject({
      method: 'GET', url: '/cnps/audit-conformite?year=2024',
      headers: authHeaders(app, 'hr_manager'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.statut).toBe('non_conforme')
    const codes = body.anomalies.map((a: { code: string }) => a.code)
    expect(codes).toContain('EMP_CNPS_MISSING')
    expect(codes).toContain('EMP_NO_NNI')
    expect(codes).toContain('EMP_NO_CNPS')
    expect(codes).toContain('BELOW_SMIG')
    expect(codes).toContain('NO_MOBILE')
    expect(codes).toContain('DECL_MISSING')
  })

  it('déclaration en brouillon échue → anomalie DECL_DRAFT', async () => {
    mockAuditQueries({
      decls: [
        { quarter: 1, status: 'draft', total_cotisations: '100000', employees_count: 5 },
        { quarter: 2, status: 'submitted', total_cotisations: '100000', employees_count: 5 },
      ],
    })
    const res = await app.inject({
      method: 'GET', url: '/cnps/audit-conformite?year=2020',
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    const codes = body.anomalies.map((a: { code: string }) => a.code)
    expect(codes).toContain('DECL_DRAFT')
    expect(body.kpis.declarationsSoumises).toBe(1)
  })

  it('checks désactivés via query (?checkCnps=false…) → seulement avertissements', async () => {
    mockAuditQueries({
      tenant: { name: 'Sotra', cnps_number: 'C', dgi_number: '', rccm: 'R', at_rate: '0.020' },
      emps: [{
        id: 'e1', first_name: 'A', last_name: 'D', job_title: 'Dev',
        nni: '', cnps_number: '', hire_date: '2020-01-01', exit_date: null,
        mobile_money_provider: null, mobile_money_phone: null,
        contract_type: 'cdi', department_name: '',
        net_payable: '50000', gross_salary: '50000', mois_ref: '2024-01',
      }],
      decls: [
        { quarter: 1, status: 'submitted', total_cotisations: '1', employees_count: 1 },
        { quarter: 2, status: 'submitted', total_cotisations: '1', employees_count: 1 },
        { quarter: 3, status: 'submitted', total_cotisations: '1', employees_count: 1 },
        { quarter: 4, status: 'submitted', total_cotisations: '1', employees_count: 1 },
      ],
    })
    const futureYear = new Date().getFullYear() + 2
    const res = await app.inject({
      method: 'GET',
      url: `/cnps/audit-conformite?year=${futureYear}&checkCnps=false&checkSmig=false&checkMobile=false&checkDecl=false&checkPlafonds=false`,
      headers: authHeaders(app, 'admin'),
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    // checkEmployeur reste actif : DGI manquant → avertissement
    expect(body.statut).toBe('avertissements')
    expect(body.resume.bloquants).toBe(0)
  })
})
