/**
 * Modèle de bulletin : versions par mois d'effet et blocs obligatoires.
 * Un changement de modèle ne doit jamais modifier la présentation d'un bulletin
 * déjà clôturé ; la règle est tenue par le serveur, pas par l'écran.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock, renderMock } = vi.hoisted(() => ({ queryMock: vi.fn(), renderMock: vi.fn() }))
vi.mock('pg', () => ({
  Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }),
}))
vi.mock('../../services/redis.js', () => ({
  blacklistToken:     vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
  setTokenEpoch:      vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../config.js', () => ({
  config: {
    env: 'test', apiUrl: 'https://api.test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
    ai: { apiKey: '', model: 'test', maxTokens: 1024, temperature: 0.3 },
    mistral: { apiKey: '', model: 'test', apiUrl: 'https://test' },
  },
}))
vi.mock('../../utils/schema-migrations.js', () => ({ ensureTenantSchema: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../db/provisioning.js', () => ({ provisionTenantSchema: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./payslip-pdf.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./payslip-pdf.js')>(), renderPayslipPdf: renderMock,
}))

import authPlugin from '../../plugins/auth.js'
import settingsRoutes from '../settings/settings.routes.js'
import payrollRoutes from './payroll.routes.js'
import {
  nextMonth, resolvePayslipTemplateConfig, withMandatoryBlocks, withNewPayslipModel,
} from './payslip-template.service.js'

const color = (stored: unknown, month: string, country = 'CIV') =>
  resolvePayslipTemplateConfig(stored, country, month).accentColor

describe('versions du modèle', () => {
  it('config sans version (existante) : vaut pour tous les mois, surcharge pays comprise', () => {
    const cfg = { accentColor: '#000001', byCountry: { SEN: { accentColor: '#000002' } } }
    expect(color(cfg, '2020-01')).toBe('#000001')
    expect(color(cfg, '2020-01', 'SEN')).toBe('#000002')
    expect(resolvePayslipTemplateConfig(null, 'CIV', '2026-01')).toEqual({})
  })

  it('chaque mois garde le modèle en vigueur, surcharge pays comprise', () => {
    let s: unknown = { accentColor: '#aaaaaa', byCountry: { SEN: { accentColor: '#abcdef' } } }
    s = withNewPayslipModel(s, { accentColor: '#bbbbbb' }, '2026-03')
    s = withNewPayslipModel(s, { accentColor: '#cccccc' }, '2026-06')
    expect(['2026-02', '2026-03', '2026-05', '2026-06', '2027-01'].map((m) => color(s, m)))
      .toEqual(['#aaaaaa', '#bbbbbb', '#bbbbbb', '#cccccc', '#cccccc'])
    expect(color(s, '2026-02', 'SEN')).toBe('#abcdef')
    expect(color(s, '2026-03', 'SEN')).toBe('#bbbbbb')
  })

  it('tenant jamais personnalisé : les anciens bulletins gardent le modèle standard', () => {
    const s = withNewPayslipModel({}, { accentColor: '#bbbbbb' }, '2026-03')
    expect(resolvePayslipTemplateConfig(s, 'CIV', '2026-02')).toEqual({})
  })

  it('enregistrer deux fois pour le même mois, ou avancer le mois, remplace sans empiler', () => {
    let s = withNewPayslipModel({ accentColor: '#aaaaaa' }, { accentColor: '#bbbbbb' }, '2026-06')
    s = withNewPayslipModel(s, { accentColor: '#cccccc' }, '2026-06')
    expect(s.history).toHaveLength(1)
    s = withNewPayslipModel(s, { accentColor: '#dddddd' }, '2026-04')
    expect(s.history).toHaveLength(1)
    expect(['2026-03', '2026-04', '2026-06'].map((m) => color(s, m))).toEqual(['#aaaaaa', '#dddddd', '#dddddd'])
  })

  it('nextMonth passe l’année', () => {
    expect([nextMonth('2026-09'), nextMonth('2026-12')]).toEqual(['2026-10', '2027-01'])
  })
})

describe('blocs obligatoires', () => {
  const ids = (b: Array<{ id: string }>) => b.map((x) => x.id)
  it('réactive sur place, complète et dédoublonne en gardant l’ordre choisi', () => {
    const out = withMandatoryBlocks([{ id: 'net', enabled: false }, { id: 'freeText', text: 'x' }, { id: 'identity' }, { id: 'net' }])
    expect(ids(out)).toEqual(['net', 'freeText', 'identity', 'table', 'recap'])
    expect(out.filter((b) => b.id !== 'freeText').every((b) => b.enabled)).toBe(true)
    expect(ids(withMandatoryBlocks([]))).toEqual(['identity', 'table', 'recap', 'net'])
  })
})

// ── Routes : petite base simulée (un tenant, une dernière paie clôturée) ──────
const EMP = '11111111-1111-1111-1111-111111111111'
const SLIP = '33333333-3333-3333-3333-333333333333'
let stored: Record<string, unknown> = {}
let lastClosed: string | null = '2026-10'
let slipMonth = '2026-09'
let concurrentWrite = false

async function fakeDb(sqlIn: unknown, paramsIn?: unknown) {
  const sql = String(sqlIn)
  const params = (paramsIn as unknown[] | undefined) ?? []
  if (sql.includes('UPDATE platform.tenants SET payslip_config')) {
    if (concurrentWrite || JSON.stringify(JSON.parse(String(params[2]))) !== JSON.stringify(stored)) return { rows: [], rowCount: 0 }
    stored = JSON.parse(String(params[0])) as Record<string, unknown>
    return { rows: [], rowCount: 1 }
  }
  if (sql.includes('MAX(month)')) {
    expect(sql).toContain(`"tenant_sotra".pay_periods WHERE status = 'closed'`)
    return { rows: [{ month: lastClosed }] }
  }
  if (sql.includes('payslip_config')) {
    return { rows: [{ name: 'SOTRA', payslip_config: stored, primary_color: null, has_subsidiaries: false, default_country_code: 'CIV' }] }
  }
  if (sql.includes('ps.id = $1 AND ps.employee_id = $2')) {
    return { rows: [{ month: slipMonth, base_salary: '1', gross_salary: '1', net_payable: '1', total_cnps_sal: '0', its: '0',
      employer_cost: '1', total_deductions: '0', lines: [], currency: 'XOF', payment_method: null, payment_reference: null,
      generated_at: null, first_name: 'A', last_name: 'B', job_title: null, cnps_number: null, nni: null }] }
  }
  if (sql.includes('SELECT ps.lines FROM')) {
    // Seuls les bulletins publiés de l'année, jusqu'au mois affiché.
    expect(sql).toContain('pp.status = $4')
    expect(params).toEqual([EMP, `${slipMonth.slice(0, 4)}-%`, slipMonth, 'closed'])
    return { rows: [{ lines: [{ code: '1000', amount: 100 }] }, { lines: JSON.stringify([{ code: '1000', amount: 50 }]) }] }
  }
  if (sql.includes('.departments d')) return { rows: [{ name: 'Comptabilité' }] }
  if (sql.includes('SUM(ps.gross_salary)')) return { rows: [{ g: '0', c: '0', i: '0', n: '0' }] }
  return { rows: [] }
}

let app: FastifyInstance
beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(settingsRoutes, { prefix: '/settings' })
  await app.register(payrollRoutes, { prefix: '/payroll' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => {
  queryMock.mockReset().mockImplementation(fakeDb)
  renderMock.mockReset().mockResolvedValue(new Uint8Array([37, 80, 68, 70]))
  stored = { accentColor: '#aaaaaa' }
  lastClosed = '2026-10'
  slipMonth = '2026-09'
  concurrentWrite = false
})

const auth = (role: string) => ({
  authorization: `Bearer ${app.jwt.sign({
    sub: 'u-' + role, tenantId: 't1', schemaName: 'tenant_sotra', role,
    email: `${role}@sotra.ci`, firstName: 'T', lastName: 'U', employeeId: role === 'employee' ? EMP : null,
  })}`,
})
const put = (payload: Record<string, unknown>, role = 'admin') =>
  app.inject({ method: 'PUT', url: '/settings/payslip-template', headers: auth(role), payload })
async function pdfColor(month: string): Promise<unknown> {
  slipMonth = month
  const res = await app.inject({ method: 'GET', url: `/payroll/my-payslips/${SLIP}/pdf`, headers: auth('employee') })
  expect(res.statusCode).toBe(200)
  return (renderMock.mock.lastCall![0] as { template: { accentColor: unknown } }).template.accentColor
}

describe('PUT /settings/payslip-template', () => {
  it('sans mois : s’applique après la dernière clôture ; le bulletin clôturé garde son modèle', async () => {
    const res = await put({ accentColor: '#bbbbbb' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ data: { ok: true, effectiveFrom: '2026-11' } })
    expect(await pdfColor('2026-10')).toBe('#aaaaaa')
    expect(await pdfColor('2026-11')).toBe('#bbbbbb')
  })

  it('refuse un mois déjà clôturé sans rien écrire', async () => {
    const res = await put({ accentColor: '#bbbbbb', effectiveMonth: '2026-10' })
    expect(res.statusCode).toBe(400)
    expect((res.json() as { error: string }).error).toContain('2026-11')
    expect(stored).toEqual({ accentColor: '#aaaaaa' })
  })

  it('sans mois : conserve un mois d’effet déjà programmé', async () => {
    await put({ accentColor: '#bbbbbb', effectiveMonth: '2027-01' })
    expect((await put({ accentColor: '#cccccc' })).json()).toEqual({ data: { ok: true, effectiveFrom: '2027-01' } })
    expect(await pdfColor('2026-12')).toBe('#aaaaaa')
  })

  it('aucune paie clôturée : le modèle vaut pour tous les mois', async () => {
    lastClosed = null
    expect((await put({ accentColor: '#bbbbbb' })).json()).toEqual({ data: { ok: true, effectiveFrom: null } })
    expect(stored).toEqual({ accentColor: '#bbbbbb' })
  })

  it('le client ne peut pas envoyer l’historique, ni un mois mal formé', async () => {
    for (const bad of [{ history: [] }, { effectiveFrom: '2020-01' }, { effectiveMonth: '2026-13' }]) {
      expect((await put(bad)).statusCode).toBe(400)
    }
    expect(stored).toEqual({ accentColor: '#aaaaaa' })
  })

  it('modification simultanée : 409, rien n’est écrasé', async () => {
    concurrentWrite = true
    expect((await put({ accentColor: '#bbbbbb' })).statusCode).toBe(409)
    expect(stored).toEqual({ accentColor: '#aaaaaa' })
  })

  it('enregistre toujours le net à payer, au niveau groupe et pays', async () => {
    const blocks = [{ id: 'identity', enabled: true }, { id: 'net', enabled: false }]
    expect((await put({ blocks, byCountry: { SEN: { blocks } } })).statusCode).toBe(200)
    const s = stored as { blocks: Array<{ id: string; enabled: boolean }>; byCountry: { SEN: { blocks: Array<{ id: string; enabled: boolean }> } } }
    for (const b of [s.blocks, s.byCountry.SEN.blocks]) {
      expect(b.filter((x) => x.enabled).map((x) => x.id).sort()).toEqual(['identity', 'net', 'recap', 'table'])
    }
  })

  it('réglages de présentation : enregistrés, complétés, et utilisés par le bulletin du salarié', async () => {
    const opts = { tableStyle: 'grid', headerStyle: 'light', logoPosition: 'right', textSize: 'large', cumulsLayout: 'columns' }
    const res = await put({ ...opts, columns: ['code', 'rate'], lineLabels: { 1000: 'Appointements' } })
    expect(res.statusCode).toBe(200)
    const columns = ['code', 'label', 'rate', 'gain', 'deduction']
    expect(stored).toMatchObject({ ...opts, columns, lineLabels: { 1000: 'Appointements' } })
    await pdfColor('2026-11')
    const { template } = renderMock.mock.lastCall![0] as { template: Record<string, unknown> & { lineLabels: Map<string, string> } }
    expect(template).toMatchObject({ ...opts, columns })
    expect(template.lineLabels.get('1000')).toBe('Appointements')
    // Bulletin d'un mois clôturé : aucun de ces réglages.
    await pdfColor('2026-10')
    expect((renderMock.mock.lastCall![0] as { template: Record<string, unknown> }).template).toMatchObject({ columns: null, tableStyle: undefined })
  })

  it('service et cumul par rubrique : lus seulement si le modèle les affiche', async () => {
    const seen = () => queryMock.mock.calls.map((c) => String(c[0])).filter((q) => /ps\.lines FROM|\.departments d/.test(q))
    await pdfColor('2026-11')
    expect(seen()).toEqual([])
    expect((await put({ columns: ['label', 'employerRate', 'cumul'], showEmployeeDetails: true, showSubtotals: true })).statusCode).toBe(200)
    expect(stored.columns).toEqual(['label', 'employerRate', 'employer', 'cumul', 'gain', 'deduction'])
    await pdfColor('2026-11')
    const data = renderMock.mock.lastCall![0] as {
      employee: Record<string, unknown>; lineCumuls: Map<string, number>; template: Record<string, unknown>
    }
    expect(data.employee.department).toBe('Comptabilité')
    expect([...data.lineCumuls]).toEqual([['1000', 150]])
    expect(data.template).toMatchObject({ showEmployeeDetails: true, showSubtotals: true })
  })

  it('refuse un réglage inconnu ou un intitulé vide, trop long ou au code invalide', async () => {
    for (const bad of [
      { columns: ['salaire'] }, { tableStyle: 'x' }, { textSize: 12 }, { lineLabels: { 1000: '  ' } },
      { lineLabels: { 1000: 'x'.repeat(61) } }, { lineLabels: { 'a b': 'x' } },
      { lineLabels: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [String(i), 'x'])) },
    ]) expect((await put(bad)).statusCode, JSON.stringify(bad).slice(0, 60)).toBe(400)
    expect(stored).toEqual({ accentColor: '#aaaaaa' })
  })

  it('réservé à l’admin', async () => {
    for (const role of ['hr_manager', 'hr_officer', 'employee']) expect((await put({}, role)).statusCode).toBe(403)
  })
})

describe('GET et aperçu', () => {
  it('GET : modèle courant et mois autorisé, sans l’historique', async () => {
    await put({ accentColor: '#bbbbbb' })
    const { data } = (await app.inject({ method: 'GET', url: '/settings/payslip-template', headers: auth('hr_manager') }))
      .json() as { data: Record<string, unknown> }
    expect(data).toMatchObject({ effectiveFrom: '2026-11', minEffectiveMonth: '2026-11', config: { accentColor: '#bbbbbb' } })
    expect(JSON.stringify(data)).not.toContain('history')
    expect(data.rubrics).toEqual(expect.arrayContaining([{ code: '1000', label: 'Salaire de base' }]))
  })

  it('aperçu : pays affiché dans le constructeur, sinon pays par défaut', async () => {
    const preview = async (payload: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url: '/settings/payslip-template/preview', headers: auth('admin'), payload })
      expect(res.statusCode).toBe(200)
      return renderMock.mock.lastCall![0] as Record<string, unknown>
    }
    expect(await preview({ country: 'SEN' })).toMatchObject({ country: 'SEN', countryLabel: 'Sénégal', caisseLabel: 'IPRES + CSS' })
    expect(await preview({})).toMatchObject({ country: 'CIV', caisseLabel: 'CNPS' })
    // Corps complet envoyé par l'écran : aucune clé refusée.
    const body = {
      accentColor: '#E85D04', logoAssetId: null, showBaseColumn: true, showCodeColumn: true, showEmployerCost: true,
      showAnnualCumuls: true, footerText: null, blocks: [{ id: 'identity', enabled: true }, { id: 'freeText', enabled: false, text: '' }],
      columns: ['label', 'base', 'employerRate', 'employer', 'rate', 'deduction', 'gain', 'cumul'], tableStyle: 'grid',
      headerStyle: 'light', logoPosition: 'left', textSize: 'normal', cumulsLayout: 'columns', lineLabels: {},
      showEmployeeDetails: true, showSubtotals: true,
    }
    expect(await preview(body)).toMatchObject({ template: { columns: body.columns, showSubtotals: true } })
    expect((await put(body)).statusCode).toBe(200)
  })
})
