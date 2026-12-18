/**
 * Facturation côté client (/billing) — statut (bandeau), mes factures, PDF.
 *
 * Isolation : le tenant vient TOUJOURS du jeton ; une facture d'un autre tenant
 * répond 404. Pool simulé par un routeur SQL minimal.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.mock('pg', () => ({
  Pool: vi.fn(function () {
    return { query: queryMock, end: vi.fn(), connect: vi.fn(async () => ({ query: queryMock, release: vi.fn() })) }
  }),
}))

vi.mock('../../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
  getTokenEpoch: vi.fn().mockResolvedValue(0),
  redisLockoutStore: {},
}))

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
import { billingTenantRoutes } from './billing-tenant.routes.js'

const MINE = '22222222-2222-4222-8222-222222222222'
const OTHER = '99999999-9999-4999-8999-999999999999'
const INV = '33333333-3333-4333-8333-333333333333'
const TODAY = '2027-03-01'

const SNAPSHOT = {
  seller: {
    legalName: 'OpenLab Consulting', legalAddress: 'Abidjan', rccm: 'CI-ABJ-1', ncc: '123',
    taxMention: 'TVA non applicable', certificationNote: null,
    bank: { bankName: 'Banque', accountHolder: 'OpenLab', rib: 'RIB', iban: null, swift: null },
  },
  buyer: { name: 'SOTRA', address: 'Abidjan' },
  planType: 'business', tierIndex: null, employeesCounted: 84, label: 'Abonnement Business',
  periodStart: '2027-01-15', periodEnd: '2028-01-15', dueDate: '2027-01-15', amountFcfa: 900_000,
  reference: 'NX-2027-0004',
}

interface Inv { id: string; tenant_id: string; number: string; kind: string; status: string; due_date: string; amount_fcfa: number }
let invoices: Inv[]
let subState: string
let billingEnabled: boolean
let storedPdf: Buffer | null
let sql: string[]

const res = (rows: unknown[], rowCount: number | null = rows.length) => ({ rows, rowCount })

async function route(text: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number | null }> {
  const s = text.replace(/\s+/g, ' ').trim()
  sql.push(s)
  if (/FROM platform\.platform_settings/.test(s)) {
    return res([{
      billing_rccm: 'CI-ABJ-1', billing_ncc: '123', billing_bank_name: 'Banque', billing_account_holder: 'OpenLab',
      billing_rib: 'RIB', billing_iban: null, billing_swift: null, billing_tax_mention: 'TVA non applicable',
      billing_certification_note: null, billing_quarterly_surcharge_pct: 5, billing_issue_days_before: 30,
      billing_trial_issue_days_before: 15, billing_reminder_before_days: 7, billing_reminder_after_days: 7,
      billing_lock_grace_days: 15,
    }])
  }
  if (/FROM platform\.subscriptions WHERE tenant_id = \$1/.test(s)) {
    if (params[0] !== MINE) return res([])
    return res([{
      billing_enabled: billingEnabled, plan_type: 'business', tier_index: null, cycle: 'annual',
      period_start: '2027-01-15', period_end: '2028-01-15', state: subState, employees_counted: 84,
    }])
  }
  if (/FROM platform\.invoices WHERE tenant_id = \$1 AND kind = 'invoice' AND status = 'due'/.test(s)) {
    const due = invoices.filter(i => i.tenant_id === params[0] && i.kind === 'invoice' && i.status === 'due')
      .sort((a, b) => a.due_date.localeCompare(b.due_date))
    return res(due.slice(0, 1).map(i => ({ number: i.number, due_date: i.due_date })))
  }
  if (/FROM platform\.invoices i LEFT JOIN platform\.invoices o ON o\.id = i\.credit_of/.test(s)) {
    const inv = invoices.find(i => i.id === params[0] && (params.length < 2 || i.tenant_id === params[1]))
    return res(inv ? [{ number: inv.number, kind: inv.kind, snapshot: SNAPSHOT, pdf: storedPdf, credit_of_number: null }] : [])
  }
  if (/UPDATE platform\.invoices SET pdf = \$2/.test(s)) {
    storedPdf = params[1] as Buffer
    return res([], 1)
  }
  if (/FROM platform\.invoices i WHERE i\.tenant_id = \$1/.test(s)) {
    return res(invoices.filter(i => i.tenant_id === params[0]).map(i => ({
      id: i.id, number: i.number, kind: i.kind, reason: 'renewal', installment_no: 0,
      period_start: '2027-01-15', period_end: '2028-01-15', due_date: i.due_date, amount_fcfa: i.amount_fcfa,
      status: i.status, credit_of: null, issued_at: '2026-12-16T09:00:00Z', paid_fcfa: '0',
    })))
  }
  return res([], 0)
}

let app: FastifyInstance

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(`${TODAY}T09:00:00Z`))
  app = Fastify()
  await app.register(authPlugin)
  await app.register(billingTenantRoutes, { prefix: '/billing' })
  await app.ready()
})
afterAll(async () => { await app.close(); vi.useRealTimers() })
beforeEach(() => {
  invoices = []
  subState = 'active'
  billingEnabled = true
  storedPdf = null
  sql = []
  queryMock.mockReset().mockImplementation(route)
})

const tok = (role: string, tenantId: string | null = MINE) => app.jwt.sign({
  sub: 'u1', tenantId, schemaName: tenantId ? 'tenant_sotra' : 'platform', role,
  email: 'x@sotra.ci', firstName: 'A', lastName: 'B', employeeId: null,
})
const h = (role: string, tenantId?: string | null) => ({ authorization: `Bearer ${tok(role, tenantId)}` })
const due = (over: Partial<Inv> = {}): Inv => ({
  id: INV, tenant_id: MINE, number: 'NX-2027-0004', kind: 'invoice', status: 'due', due_date: '2027-03-05', amount_fcfa: 900_000, ...over,
})

describe('GET /billing/status', () => {
  const status = async (role = 'employee') => {
    const r = await app.inject({ method: 'GET', url: '/billing/status', headers: h(role) })
    expect(r.statusCode).toBe(200)
    return r.json() as { state: string; invoiceNumber: string | null; dueDate: string | null }
  }

  it('sans facture due → ok', async () => {
    expect(await status()).toEqual({ state: 'ok', invoiceNumber: null, dueDate: null })
  })

  it('facture due dans plus de 7 jours → ok', async () => {
    invoices.push(due({ due_date: '2027-03-09' }))
    expect((await status()).state).toBe('ok')
  })

  it('facture due dans 7 jours ou moins (jour de l’échéance compris) → due_soon', async () => {
    invoices.push(due({ due_date: '2027-03-08' }))
    expect(await status('employee')).toEqual({ state: 'due_soon', invoiceNumber: 'NX-2027-0004', dueDate: '2027-03-08' })
    invoices[0]!.due_date = TODAY
    expect((await status()).state).toBe('due_soon')
  })

  it('facture échue (échéance passée), non verrouillé → overdue', async () => {
    invoices.push(due({ due_date: '2027-02-28' }))
    expect(await status('manager')).toEqual({ state: 'overdue', invoiceNumber: 'NX-2027-0004', dueDate: '2027-02-28' })
  })

  it('abonnement verrouillé → locked avec la facture impayée', async () => {
    subState = 'locked'
    invoices.push(due({ due_date: '2027-01-15' }))
    expect(await status('hr_officer')).toEqual({ state: 'locked', invoiceNumber: 'NX-2027-0004', dueDate: '2027-01-15' })
  })

  it('facturation désactivée → ok même si l’état est resté « locked »', async () => {
    billingEnabled = false
    subState = 'locked'
    invoices.push(due({ due_date: '2027-01-15' }))
    expect(await status()).toEqual({ state: 'ok', invoiceNumber: null, dueDate: null })
  })

  it('facturation désactivée → ok même avec une facture due', async () => {
    billingEnabled = false
    invoices.push(due({ due_date: '2027-02-28' }))
    expect((await status()).state).toBe('ok')
  })

  it('le tenant interrogé est celui du jeton', async () => {
    await status()
    const calls = queryMock.mock.calls as Array<[string, unknown[]?]>
    expect(calls.every(([, p]) => !p || p.length === 0 || p.includes(MINE))).toBe(true)
  })

  it('sans jeton → 401', async () => {
    const r = await app.inject({ method: 'GET', url: '/billing/status' })
    expect(r.statusCode).toBe(401)
  })
})

describe('GET /billing/me', () => {
  it('hr_manager → 403', async () => {
    const r = await app.inject({ method: 'GET', url: '/billing/me', headers: h('hr_manager') })
    expect(r.statusCode).toBe(403)
  })

  it('employee → 403', async () => {
    const r = await app.inject({ method: 'GET', url: '/billing/me', headers: h('employee') })
    expect(r.statusCode).toBe(403)
  })

  it('admin → abonnement, factures sans PDF, coordonnées bancaires et mention fiscale', async () => {
    invoices.push(due())
    invoices.push(due({ id: '55555555-5555-4555-8555-555555555555', tenant_id: OTHER, number: 'NX-2027-0009' }))
    const r = await app.inject({ method: 'GET', url: '/billing/me', headers: h('admin') })
    expect(r.statusCode).toBe(200)
    const body = r.json() as {
      subscription: Record<string, unknown>; invoices: Array<Record<string, unknown>>
      bank: Record<string, unknown>; taxMention: string
    }
    expect(body.subscription).toMatchObject({ planType: 'business', cycle: 'annual', state: 'active', employeesCounted: 84 })
    expect(body.invoices).toHaveLength(1)
    expect(body.invoices[0]).toMatchObject({ id: INV, number: 'NX-2027-0004', amountFcfa: 900_000, paidFcfa: 0, status: 'due' })
    expect(body.invoices[0]).not.toHaveProperty('pdf')
    expect(body.bank).toEqual({ bankName: 'Banque', accountHolder: 'OpenLab', rib: 'RIB', iban: null, swift: null })
    expect(body.taxMention).toBe('TVA non applicable')
    expect(sql.some(q => /FROM platform\.invoices i WHERE i\.tenant_id = \$1/.test(q) && /\bi\.pdf\b/.test(q))).toBe(false)
  })
})

describe('GET /billing/invoices/:id/pdf', () => {
  it('facture d’un autre tenant → 404', async () => {
    invoices.push(due({ tenant_id: OTHER }))
    const r = await app.inject({ method: 'GET', url: `/billing/invoices/${INV}/pdf`, headers: h('admin') })
    expect(r.statusCode).toBe(404)
  })

  it('hr_manager → 403', async () => {
    invoices.push(due())
    const r = await app.inject({ method: 'GET', url: `/billing/invoices/${INV}/pdf`, headers: h('hr_manager') })
    expect(r.statusCode).toBe(403)
  })

  it('admin → PDF (%PDF), pièce jointe nommée d’après le numéro, stocké au premier rendu puis servi depuis la base', async () => {
    invoices.push(due())
    const r = await app.inject({ method: 'GET', url: `/billing/invoices/${INV}/pdf`, headers: h('admin') })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toBe('application/pdf')
    expect(r.headers['content-disposition']).toBe('attachment; filename="NX-2027-0004.pdf"')
    expect(r.rawPayload.subarray(0, 4).toString('latin1')).toBe('%PDF')
    expect(storedPdf).not.toBeNull()
    expect(sql.some(q => /UPDATE platform\.invoices SET pdf = \$2 WHERE id = \$1 AND pdf IS NULL/.test(q))).toBe(true)

    storedPdf = Buffer.from('%PDF-1.3 en base')
    sql = []
    const r2 = await app.inject({ method: 'GET', url: `/billing/invoices/${INV}/pdf`, headers: h('admin') })
    expect(r2.statusCode).toBe(200)
    expect(r2.rawPayload.toString('latin1')).toBe('%PDF-1.3 en base')
    expect(sql.some(q => /UPDATE platform\.invoices SET pdf/.test(q))).toBe(false)
  })

  it('identifiant invalide → 400', async () => {
    const r = await app.inject({ method: 'GET', url: '/billing/invoices/pas-un-uuid/pdf', headers: h('admin') })
    expect(r.statusCode).toBe(400)
  })
})
