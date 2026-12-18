/**
 * Facturation des abonnements — routes super_admin (/platform/billing).
 *
 * Pool simulé par un ROUTEUR SQL à état (factures, paiements, abonnement) :
 * l'enchaînement « paiement partiel puis solde » exige que le second appel voie
 * le paiement du premier, ce que des réponses séquentielles ne savent pas faire.
 * `issueInvoice` / `issueCreditNote` (paquet partagé) tournent pour de vrai.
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

const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn() }))
vi.mock('../../utils/audit-log.js', () => ({ auditPlatform: auditMock }))

const { invalidateMock } = vi.hoisted(() => ({ invalidateMock: vi.fn() }))
vi.mock('../../services/billing-lock.service.js', () => ({ invalidateBillingLockCache: invalidateMock }))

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
import { billingAdminRoutes } from './billing-admin.routes.js'

const TENANT = '22222222-2222-4222-8222-222222222222'
const INV = '33333333-3333-4333-8333-333333333333'
const TODAY = '2027-03-01'

interface Inv {
  id: string; kind: 'invoice' | 'credit_note'; status: string; tenant_id: string; reason: string
  installment_no: number; period_start: string; period_end: string; due_date: string; amount_fcfa: number
  number?: string; label?: string
}
interface State {
  invoices: Inv[]
  payments: Array<{ invoice_id: string; amount_fcfa: number }>
  alerts: Array<{ kind: string; message: string }>
  sub: {
    tenant_id: string; billing_enabled: boolean; plan_type: string | null; tier_index: number | null
    negotiated_price_fcfa: number | null; cycle: string; state: string; period_start: string | null; period_end: string | null
  }
  tenantPlan: string
  prices: Record<string, number | null>
  employees: number
  trialEnd: string | null
  sql: string[]
  params: unknown[][]
}
let st: State

function freshState(): State {
  return {
    invoices: [],
    payments: [],
    alerts: [],
    sub: { tenant_id: TENANT, billing_enabled: true, plan_type: null, tier_index: null, negotiated_price_fcfa: null, cycle: 'annual', state: 'pending', period_start: null, period_end: null },
    tenantPlan: 'starter',
    prices: { starter: null, business: null, enterprise: null, public_sector: null },
    employees: 12,
    trialEnd: null,
    sql: [],
    params: [],
  }
}

const SETTINGS_ROW = {
  legal_name: 'OpenLab Consulting', legal_address: 'Abidjan',
  billing_rccm: 'CI-ABJ-1', billing_ncc: '123', billing_bank_name: 'Banque', billing_account_holder: 'OpenLab',
  billing_rib: 'RIB', billing_iban: null, billing_swift: null, billing_tax_mention: 'TVA non applicable',
  billing_certification_note: null, billing_quarterly_surcharge_pct: 5, billing_issue_days_before: 30,
  billing_trial_issue_days_before: 15, billing_reminder_before_days: 7, billing_reminder_after_days: 7,
  billing_lock_grace_days: 15,
}

const res = (rows: unknown[], rowCount: number | null = rows.length) => ({ rows, rowCount })

const PDF_SNAPSHOT = {
  seller: {
    legalName: 'OpenLab Consulting', legalAddress: 'Abidjan', rccm: 'CI-ABJ-1', ncc: '123',
    taxMention: 'TVA non applicable', certificationNote: null,
    bank: { bankName: 'Banque', accountHolder: 'OpenLab', rib: 'RIB', iban: null, swift: null },
  },
  buyer: { name: 'SOTRA', address: 'Abidjan' },
  planType: 'starter', tierIndex: null, employeesCounted: 12, label: 'Abonnement Starter',
  periodStart: '2027-01-15', periodEnd: '2028-01-15', dueDate: '2027-01-15', amountFcfa: 900_000,
  reference: 'NX-2027-0004',
}

async function route(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number | null }> {
  const s = sql.replace(/\s+/g, ' ').trim()
  st.sql.push(s)
  st.params.push(params)
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return res([])
  if (/pg_advisory_xact_lock/.test(s)) return res([{}])
  if (/SELECT 1 FROM platform\.billing_alerts WHERE tenant_id = \$1 AND kind = 'missing_price' AND resolved_at IS NULL/.test(s)) {
    return res(st.alerts.filter(a => a.kind === 'missing_price').map(() => ({ '?column?': 1 })).slice(0, 1))
  }
  if (/INSERT INTO platform\.billing_alerts/.test(s)) {
    st.alerts.push({ kind: String(params[1]), message: String(params[2]) })
    return res([], 1)
  }
  if (/FROM platform\.plan_offers/.test(s)) {
    return res(Object.entries(st.prices).map(([plan_type, price_fcfa]) => ({
      plan_type, price_fcfa, price_unit: 'per_year', is_published: true, is_featured: false, updated_at: null,
    })))
  }
  if (/FROM platform\.enterprise_tiers/.test(s)) {
    return res([{ min_employees: 151, max_employees: null, price_fcfa: st.prices.enterprise }])
  }
  if (/FROM platform\.platform_settings/.test(s)) return res([SETTINGS_ROW])
  if (/\.employees WHERE is_active = true AND deleted_at IS NULL/.test(s)) return res([{ n: st.employees }])
  if (/FROM platform\.tenants t LEFT JOIN platform\.subscriptions s/.test(s)) {
    return res([{
      tenant_id: TENANT, tenant_name: 'SOTRA', tenant_plan_type: st.tenantPlan, billing_enabled: st.sub.billing_enabled,
      plan_type: st.sub.plan_type, tier_index: null, negotiated_price_fcfa: null, cycle: st.sub.cycle,
      period_start: st.sub.period_start, period_end: st.sub.period_end, state: st.sub.state, employees_counted: null,
      billing_email: null, balance_due_fcfa: '0', next_due_date: null,
    }])
  }
  if (/FROM platform\.tenants/.test(s) && !/JOIN/.test(s)) {
    return res([{ id: TENANT, name: 'SOTRA', city: 'Abidjan', schema_name: 'tenant_sotra', status: 'active', plan_type: st.tenantPlan, trial_end: st.trialEnd }])
  }
  // Facture annulée de la période en cours, pas encore remplacée (réémission).
  if (/status = 'cancelled'/.test(s) && /NOT EXISTS/.test(s)) {
    const [tenantId, from, to] = params as [string, string, string]
    const c = st.invoices.filter(i => i.tenant_id === tenantId && i.kind === 'invoice' && i.status === 'cancelled'
      && i.period_start >= from && i.period_start < to
      && !st.invoices.some(o => o.kind === 'invoice' && o.status !== 'cancelled' && o.reason === i.reason && o.period_start === i.period_start))
      .reverse()[0]
    return res(c ? [{ ...c, number: c.number ?? 'NX-2027-0001' }] : [])
  }
  if (/INSERT INTO platform\.subscriptions/.test(s)) {
    // PUT /subscriptions/:tenantId : facturation désactivée → un verrou est levé.
    const prev = st.sub.state
    if (/RETURNING \(SELECT state FROM prev\) AS prev_state/.test(s)) {
      st.sub.billing_enabled = params[1] === true
      if (params[1] === false && /THEN 'active'/.test(s) && st.sub.state === 'locked') st.sub.state = 'active'
      return res([{ prev_state: prev }], 1)
    }
    return res([], 0)
  }
  if (/FROM platform\.subscriptions WHERE tenant_id = \$1 FOR UPDATE/.test(s)) return res([{ ...st.sub }])
  if (/UPDATE platform\.subscriptions/.test(s) && /state = 'active'/.test(s) && /locked_at = NULL/.test(s) && /state = 'locked'/.test(s)) {
    if (st.sub.state !== 'locked') return res([], 0)
    st.sub.state = 'active'
    return res([{ tenant_id: TENANT }], 1)
  }
  if (/UPDATE platform\.subscriptions/.test(s)) {
    st.sub.state = 'active'
    return res([], 1)
  }
  if (/INSERT INTO platform\.invoice_counters/.test(s)) return res([{ last: 7 }])
  if (/SELECT id FROM platform\.invoices WHERE tenant_id = \$1 AND reason = \$2/.test(s)) return res([])
  if (/INSERT INTO platform\.invoices/.test(s)) {
    const id = '44444444-4444-4444-8444-444444444444'
    const isCredit = s.includes("'credit_note'")
    const snapshot = isCredit ? {} : JSON.parse(String(params[8])) as { label?: string }
    st.invoices.push({
      id, kind: isCredit ? 'credit_note' : 'invoice', status: 'due', tenant_id: TENANT,
      reason: String(params[2]), installment_no: Number(params[3]), period_start: String(params[4]),
      period_end: String(params[5]), due_date: String(params[6]), amount_fcfa: Number(params[7]),
      number: String(params[0]), label: snapshot.label,
    })
    return res([{ id }])
  }
  if (/SELECT id, number, amount_fcfa, due_date::text AS due_date FROM platform\.invoices WHERE id = \$1$/.test(s)) {
    const inv = st.invoices.find(i => i.id === params[0])
    return res(inv ? [{ id: inv.id, number: inv.number, amount_fcfa: inv.amount_fcfa, due_date: inv.due_date }] : [])
  }
  if (/FROM platform\.invoices WHERE id = \$1 FOR UPDATE/.test(s)) {
    const inv = st.invoices.find(i => i.id === params[0])
    return res(inv ? [{ ...inv, snapshot: {} }] : [])
  }
  if (/INSERT INTO platform\.invoice_payments/.test(s)) {
    st.payments.push({ invoice_id: String(params[0]), amount_fcfa: Number(params[1]) })
    return res([], 1)
  }
  if (/COUNT\(\*\)::int AS n FROM platform\.invoice_payments/.test(s)) {
    return res([{ n: st.payments.filter(p => p.invoice_id === params[0]).length }])
  }
  if (/SUM\(amount_fcfa\).*FROM platform\.invoice_payments WHERE invoice_id = \$1/.test(s)) {
    return res([{ paid: st.payments.filter(p => p.invoice_id === params[0]).reduce((a, p) => a + p.amount_fcfa, 0) }])
  }
  if (/UPDATE platform\.invoices SET status = 'paid'/.test(s)) {
    const inv = st.invoices.find(i => i.id === params[0])
    if (inv) inv.status = 'paid'
    return res([], 1)
  }
  if (/FROM platform\.invoices i LEFT JOIN platform\.invoices o ON o\.id = i\.credit_of/.test(s)) {
    const inv = st.invoices.find(i => i.id === params[0])
    return res(inv ? [{ number: inv.number ?? 'NX-2027-0001', kind: inv.kind, snapshot: PDF_SNAPSHOT, pdf: null, credit_of_number: null }] : [])
  }
  if (/UPDATE platform\.invoices SET pdf = \$2/.test(s)) return res([], 1)
  if (/FROM platform\.invoices WHERE tenant_id = \$1 AND kind = 'invoice' AND status = 'due'/.test(s)) {
    return res(st.invoices.filter(i => i.tenant_id === params[0] && i.kind === 'invoice' && i.status === 'due')
      .map(i => ({ reason: i.reason, period_start: i.period_start, due_date: i.due_date })))
  }
  return res([], 0)
}

let app: FastifyInstance

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(`${TODAY}T09:00:00Z`))
  app = Fastify()
  await app.register(authPlugin)
  await app.register(billingAdminRoutes, { prefix: '/platform/billing' })
  await app.ready()
})
afterAll(async () => { await app.close(); vi.useRealTimers() })
beforeEach(() => {
  st = freshState()
  queryMock.mockReset().mockImplementation(route)
  auditMock.mockClear()
  invalidateMock.mockClear()
})

const tok = (role: string) => app.jwt.sign({
  sub: role === 'super_admin' ? 'sa1' : 'u1', tenantId: role === 'super_admin' ? null : 't1',
  schemaName: role === 'super_admin' ? 'platform' : 'tenant_x', role,
  email: 'x@y.ci', firstName: 'A', lastName: 'B', employeeId: null,
})
const h = (role: string) => ({ authorization: `Bearer ${tok(role)}` })

/** Facture de 900 000 échue le 2027-01-15 : verrouillable depuis le 2027-01-30 (grâce 15 j). */
function overdueInvoice(over: Partial<Inv> = {}): Inv {
  return {
    id: INV, kind: 'invoice', status: 'due', tenant_id: TENANT, reason: 'renewal', installment_no: 0,
    period_start: '2027-01-15', period_end: '2028-01-15', due_date: '2027-01-15', amount_fcfa: 900_000, ...over,
  }
}

describe('RBAC', () => {
  it('rôle admin de tenant → 403 sur toutes les routes de facturation', async () => {
    for (const [method, url] of [
      ['GET', '/platform/billing/subscriptions'],
      ['GET', '/platform/billing/settings'],
      ['POST', `/platform/billing/subscriptions/${TENANT}/activate`],
      ['POST', `/platform/billing/invoices/${INV}/payments`],
      ['GET', '/platform/billing/alerts'],
      ['POST', `/platform/billing/subscriptions/${TENANT}/reissue`],
    ] as const) {
      const r = await app.inject({ method, url, headers: h('admin'), payload: method === 'POST' ? {} : undefined })
      expect(r.statusCode, `${method} ${url}`).toBe(403)
    }
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('POST /subscriptions/:tenantId/activate', () => {
  it('sans prix → 409 no_price, alerte enregistrée et validée (COMMIT, pas ROLLBACK)', async () => {
    const r = await app.inject({ method: 'POST', url: `/platform/billing/subscriptions/${TENANT}/activate`, headers: h('super_admin') })
    expect(r.statusCode).toBe(409)
    expect(JSON.parse(r.body)).toMatchObject({ reason: 'no_price' })
    expect(st.alerts).toHaveLength(1)
    expect(st.alerts[0]?.kind).toBe('missing_price')
    expect(st.sql).toContain('COMMIT')
    expect(st.sql).not.toContain('ROLLBACK')
    expect(st.invoices).toHaveLength(0)
    expect(st.sub.state).toBe('pending')
  })

  it('sans prix, deux clics : une seule alerte missing_price ouverte', async () => {
    const url = `/platform/billing/subscriptions/${TENANT}/activate`
    expect((await app.inject({ method: 'POST', url, headers: h('super_admin') })).statusCode).toBe(409)
    const again = await app.inject({ method: 'POST', url, headers: h('super_admin') })
    expect(again.statusCode).toBe(409)
    expect(JSON.parse(again.body)).toMatchObject({ reason: 'no_price' })
    expect(st.alerts.filter(a => a.kind === 'missing_price')).toHaveLength(1)
  })

  it('essai expiré il y a 10 jours : période à partir d’aujourd’hui, échéance aujourd’hui + grâce (règle partagée)', async () => {
    st.prices.starter = 300_000
    st.trialEnd = '2027-02-19'
    const r = await app.inject({ method: 'POST', url: `/platform/billing/subscriptions/${TENANT}/activate`, headers: h('super_admin') })
    expect(r.statusCode).toBe(200)
    expect(st.invoices[0]).toMatchObject({ reason: 'first', period_start: TODAY, due_date: '2027-03-16' })
  })

  it('annuel, hors essai : facture first au prix Starter, échéance = aujourd’hui + grâce, état actif', async () => {
    st.prices.starter = 300_000
    const r = await app.inject({ method: 'POST', url: `/platform/billing/subscriptions/${TENANT}/activate`, headers: h('super_admin') })
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(r.body)).toEqual({ invoice: { id: expect.any(String), number: 'NX-2027-0007', amountFcfa: 300_000, dueDate: '2027-03-16' } })
    expect(st.invoices[0]).toMatchObject({ reason: 'first', installment_no: 0, period_start: TODAY, period_end: '2028-03-01' })
    expect(st.sub.state).toBe('active')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'billing.activate' }))
    // L'état vient de passer à « active » : le cache du verrou doit suivre.
    expect(invalidateMock).toHaveBeenCalled()
  })

  it('fin d’essai future, trimestriel : 1re trimestrialité majorée, période et échéance = fin d’essai', async () => {
    st.prices.starter = 300_000
    st.sub.cycle = 'quarterly'
    st.trialEnd = '2027-03-20'
    const r = await app.inject({ method: 'POST', url: `/platform/billing/subscriptions/${TENANT}/activate`, headers: h('super_admin') })
    expect(r.statusCode).toBe(200)
    // 300 000 × 1,05 = 315 000 → 78 750 par trimestre
    expect(JSON.parse(r.body).invoice).toMatchObject({ amountFcfa: 78_750, dueDate: '2027-03-20' })
    // Période couverte par la facture = 1er trimestre ; l'abonnement, lui, court sur un an.
    expect(st.invoices[0]).toMatchObject({ reason: 'first', installment_no: 1, period_start: '2027-03-20', period_end: '2027-06-20', due_date: '2027-03-20' })
    expect(st.invoices[0]?.label).toContain('du 2027-03-20 au 2027-06-20 — trimestre 1/4')
    const subUpdate = st.sql.findIndex(q => /UPDATE platform\.subscriptions SET billing_enabled = true/.test(q))
    expect(st.params[subUpdate]?.slice(3, 5)).toEqual(['2027-03-20', '2028-03-20'])
  })

  it('tenant migré secteur public (abonnement sans plan) : jamais reclassé au comptage', async () => {
    st.prices.starter = 300_000
    st.prices.public_sector = 500_000
    st.tenantPlan = 'public_sector'
    const r = await app.inject({ method: 'POST', url: `/platform/billing/subscriptions/${TENANT}/activate`, headers: h('super_admin') })
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(r.body).invoice).toMatchObject({ amountFcfa: 500_000 })
  })

  it('abonnement déjà actif → 409 already_active, aucune facture', async () => {
    st.prices.starter = 300_000
    st.sub.state = 'active'
    const r = await app.inject({ method: 'POST', url: `/platform/billing/subscriptions/${TENANT}/activate`, headers: h('super_admin') })
    expect(r.statusCode).toBe(409)
    expect(JSON.parse(r.body)).toMatchObject({ reason: 'already_active' })
    expect(st.invoices).toHaveLength(0)
  })
})

describe('POST /invoices/:id/payments', () => {
  const pay = (amountFcfa: number) => app.inject({
    method: 'POST', url: `/platform/billing/invoices/${INV}/payments`, headers: h('super_admin'),
    payload: { amountFcfa, receivedOn: TODAY, note: 'virement' },
  })

  it('500 000 sur 900 000 → reste due et verrouillé ; puis 400 000 → paid et déverrouillage', async () => {
    st.invoices.push(overdueInvoice())
    st.sub.state = 'locked'

    const r1 = await pay(500_000)
    expect(r1.statusCode).toBe(200)
    expect(JSON.parse(r1.body)).toMatchObject({ status: 'due', paidFcfa: 500_000, balanceFcfa: 400_000, unlocked: false })
    expect(st.invoices[0]?.status).toBe('due')
    expect(st.sub.state).toBe('locked')
    expect(invalidateMock).not.toHaveBeenCalled()
    // Verrou de ligne AVANT l'écriture du paiement (sérialise contre l'avoir).
    const lockAt = st.sql.findIndex(q => /FROM platform\.invoices WHERE id = \$1 FOR UPDATE/.test(q))
    const insertAt = st.sql.findIndex(q => /INSERT INTO platform\.invoice_payments/.test(q))
    expect(lockAt).toBeGreaterThanOrEqual(0)
    expect(lockAt).toBeLessThan(insertAt)

    const r2 = await pay(400_000)
    expect(r2.statusCode).toBe(200)
    expect(JSON.parse(r2.body)).toMatchObject({ status: 'paid', paidFcfa: 900_000, balanceFcfa: 0, unlocked: true })
    expect(st.invoices[0]?.status).toBe('paid')
    expect(st.sub.state).toBe('active')
    expect(invalidateMock).toHaveBeenCalledTimes(1)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'billing.unlock' }))
    // Abonnement verrouillé AVANT la lecture des factures dues (pointages concurrents sérialisés).
    const lastIndex = (re: RegExp): number => st.sql.map(q => re.test(q)).lastIndexOf(true)
    const subLockAt = lastIndex(/FROM platform\.subscriptions WHERE tenant_id = \$1 FOR UPDATE/)
    const dueReadAt = lastIndex(/FROM platform\.invoices WHERE tenant_id = \$1 AND kind = 'invoice' AND status = 'due'/)
    expect(subLockAt).toBeGreaterThanOrEqual(0)
    expect(subLockAt).toBeLessThan(dueReadAt)
    expect(st.alerts).toHaveLength(0)
  })

  it('reste verrouillé si une AUTRE facture due a dépassé sa grâce', async () => {
    st.invoices.push(overdueInvoice())
    st.invoices.push(overdueInvoice({ id: '55555555-5555-4555-8555-555555555555', due_date: '2027-02-01', reason: 'installment', installment_no: 2 }))
    st.sub.state = 'locked'
    const r = await pay(900_000)
    expect(JSON.parse(r.body)).toMatchObject({ status: 'paid', unlocked: false })
    expect(st.sub.state).toBe('locked')
    expect(invalidateMock).not.toHaveBeenCalled()
  })

  it('trop-perçu → paid et alerte overpayment', async () => {
    st.invoices.push(overdueInvoice())
    const r = await pay(1_000_000)
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(r.body)).toMatchObject({ status: 'paid' })
    expect(st.alerts.map(a => a.kind)).toEqual(['overpayment'])
  })

  it('facture annulée par avoir → 409, aucun paiement enregistré', async () => {
    st.invoices.push(overdueInvoice({ status: 'cancelled' }))
    const r = await pay(500_000)
    expect(r.statusCode).toBe(409)
    expect(st.payments).toHaveLength(0)
    expect(st.sql).toContain('ROLLBACK')
  })

  it('avoir → 409', async () => {
    st.invoices.push(overdueInvoice({ kind: 'credit_note', status: 'issued' }))
    const r = await pay(500_000)
    expect(r.statusCode).toBe(409)
    expect(st.payments).toHaveLength(0)
  })

  it('montant non entier ou nul → 400', async () => {
    st.invoices.push(overdueInvoice())
    expect((await pay(0)).statusCode).toBe(400)
    expect((await pay(10.5)).statusCode).toBe(400)
    expect(st.payments).toHaveLength(0)
  })

  it('facture inconnue → 404', async () => {
    const r = await pay(500_000)
    expect(r.statusCode).toBe(404)
  })
})

describe('POST /invoices/:id/credit-note', () => {
  it('facture payée → 409 (avoir refusé)', async () => {
    st.invoices.push(overdueInvoice({ status: 'paid' }))
    st.payments.push({ invoice_id: INV, amount_fcfa: 900_000 })
    const r = await app.inject({ method: 'POST', url: `/platform/billing/invoices/${INV}/credit-note`, headers: h('super_admin') })
    expect(r.statusCode).toBe(409)
    expect(st.invoices.filter(i => i.kind === 'credit_note')).toHaveLength(0)
    expect(st.sql).toContain('ROLLBACK')
  })

  it('facture due sans paiement → avoir émis', async () => {
    st.invoices.push(overdueInvoice())
    const r = await app.inject({ method: 'POST', url: `/platform/billing/invoices/${INV}/credit-note`, headers: h('super_admin') })
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(r.body)).toMatchObject({ number: 'AV-2027-0007' })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'billing.credit_note' }))
  })
})

describe('POST /subscriptions/:tenantId/reissue', () => {
  const reissue = () => app.inject({ method: 'POST', url: `/platform/billing/subscriptions/${TENANT}/reissue`, headers: h('super_admin') })
  function activeSub(): void {
    st.sub = { ...st.sub, state: 'active', plan_type: 'starter', period_start: '2027-02-01', period_end: '2028-02-01' }
  }

  it('facture first annulée par avoir → facture de remplacement, même période, prix courant', async () => {
    activeSub()
    st.prices.starter = 300_000
    st.invoices.push(overdueInvoice({ status: 'cancelled', reason: 'first', period_start: '2027-02-01', period_end: '2028-02-01', due_date: '2027-02-16', amount_fcfa: 250_000, number: 'NX-2027-0003' }))
    const r = await reissue()
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(r.body).invoice).toMatchObject({ number: 'NX-2027-0007', amountFcfa: 300_000 })
    const repl = st.invoices.find(i => i.status === 'due')
    expect(repl).toMatchObject({ reason: 'first', installment_no: 0, period_start: '2027-02-01', period_end: '2028-02-01' })
    // Échéance laissée au client : jamais antérieure à aujourd'hui + grâce.
    expect(repl?.due_date).toBe('2027-03-16')
    expect(repl?.label).toContain('NX-2027-0003')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'billing.reissue', changes: expect.objectContaining({ replaces: INV }) }))
  })

  it('trimestriel : la trimestrialité annulée est réémise avec son numéro et sa période', async () => {
    activeSub()
    st.sub.cycle = 'quarterly'
    st.prices.starter = 300_000
    st.invoices.push(overdueInvoice({ status: 'cancelled', reason: 'installment', installment_no: 2, period_start: '2027-05-01', period_end: '2027-08-01', due_date: '2027-05-01', amount_fcfa: 78_750 }))
    const r = await reissue()
    expect(r.statusCode).toBe(200)
    expect(st.invoices.find(i => i.status === 'due')).toMatchObject({ reason: 'installment', installment_no: 2, period_start: '2027-05-01', period_end: '2027-08-01', amount_fcfa: 78_750 })
  })

  it('aucune facture annulée à remplacer → 409', async () => {
    activeSub()
    st.prices.starter = 300_000
    const r = await reissue()
    expect(r.statusCode).toBe(409)
    expect(JSON.parse(r.body)).toMatchObject({ reason: 'nothing_to_reissue' })
  })

  it('facture annulée déjà remplacée → 409 (pas de doublon)', async () => {
    activeSub()
    st.prices.starter = 300_000
    st.invoices.push(overdueInvoice({ status: 'cancelled', reason: 'first', period_start: '2027-02-01' }))
    st.invoices.push(overdueInvoice({ id: '66666666-6666-4666-8666-666666666666', reason: 'first', period_start: '2027-02-01' }))
    const r = await reissue()
    expect(r.statusCode).toBe(409)
    expect(st.invoices).toHaveLength(2)
  })

  it('abonnement non actif → 409', async () => {
    const r = await reissue()
    expect(r.statusCode).toBe(409)
    expect(JSON.parse(r.body)).toMatchObject({ reason: 'not_active' })
  })
})

describe('PUT /subscriptions/:tenantId — désactivation de la facturation', () => {
  const put = (billingEnabled: boolean) => app.inject({
    method: 'PUT', url: `/platform/billing/subscriptions/${TENANT}`, headers: h('super_admin'),
    payload: { billingEnabled, cycle: 'annual', billingEmail: null, negotiatedPriceFcfa: null, publicSector: false },
  })

  it('tenant verrouillé + facturation désactivée → déverrouillé, cache vidé, levée tracée', async () => {
    st.sub.state = 'locked'
    const r = await put(false)
    expect(r.statusCode).toBe(200)
    expect(st.sub.state).toBe('active')
    expect(invalidateMock).toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'billing.unlock', entityId: TENANT }))
  })

  it('tenant verrouillé + facturation maintenue → reste verrouillé, aucune levée tracée', async () => {
    st.sub.state = 'locked'
    const r = await put(true)
    expect(r.statusCode).toBe(200)
    expect(st.sub.state).toBe('locked')
    expect(auditMock).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'billing.unlock' }))
  })
})

describe('Paramètres et divers', () => {
  it('GET /subscriptions expose le plan du tenant (écart secteur public visible)', async () => {
    st.tenantPlan = 'public_sector'
    const r = await app.inject({ method: 'GET', url: '/platform/billing/subscriptions', headers: h('super_admin') })
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(r.body)[0]).toMatchObject({ tenantId: TENANT, tenantPlanType: 'public_sector', planType: null })
  })

  it('PUT /settings : mention fiscale vide → « TVA non applicable »', async () => {
    const payload = {
      rccm: null, ncc: null, bankName: null, accountHolder: null, rib: null, iban: null, swift: null,
      taxMention: '  ', certificationNote: null, quarterlySurchargePct: 5, issueDaysBefore: 30,
      trialIssueDaysBefore: 15, reminderBeforeDays: 7, reminderAfterDays: 7, lockGraceDays: 15,
    }
    const r = await app.inject({ method: 'PUT', url: '/platform/billing/settings', headers: h('super_admin'), payload })
    expect(r.statusCode).toBe(200)
    const at = st.sql.findIndex(q => /UPDATE platform\.platform_settings/.test(q))
    expect(st.params[at]?.[7]).toBe('TVA non applicable')
    const r2 = await app.inject({ method: 'PUT', url: '/platform/billing/settings', headers: h('super_admin'), payload: { ...payload, taxMention: null } })
    expect(r2.statusCode).toBe(200)
    const at2 = st.sql.map(q => /UPDATE platform\.platform_settings/.test(q)).lastIndexOf(true)
    expect(st.params[at2]?.[7]).toBe('TVA non applicable')
  })

  it('GET /settings → champs billing_* en camelCase', async () => {
    const r = await app.inject({ method: 'GET', url: '/platform/billing/settings', headers: h('super_admin') })
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(r.body)).toMatchObject({ rccm: 'CI-ABJ-1', taxMention: 'TVA non applicable', lockGraceDays: 15, quarterlySurchargePct: 5 })
  })

  it('PUT /settings refuse un délai > 90 et une majoration > 50', async () => {
    const base = {
      rccm: null, ncc: null, bankName: null, accountHolder: null, rib: null, iban: null, swift: null,
      taxMention: 'TVA non applicable', certificationNote: null, quarterlySurchargePct: 5, issueDaysBefore: 30,
      trialIssueDaysBefore: 15, reminderBeforeDays: 7, reminderAfterDays: 7, lockGraceDays: 15,
    }
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/platform/billing/settings', headers: h('super_admin'), payload })
    expect((await put({ ...base, lockGraceDays: 91 })).statusCode).toBe(400)
    expect((await put({ ...base, quarterlySurchargePct: 51 })).statusCode).toBe(400)
    expect((await put({ ...base, extra: 1 })).statusCode).toBe(400)
    const ok = await put(base)
    expect(ok.statusCode).toBe(200)
    expect(st.sql.some(q => /ON CONFLICT \(singleton\) DO NOTHING/.test(q))).toBe(true)
    expect(st.sql.some(q => /ORDER BY created_at ASC LIMIT 1/.test(q) && /UPDATE platform\.platform_settings/.test(q))).toBe(true)
  })

  it('GET /invoices/:id/pdf → PDF de n’importe quel tenant, rendu depuis l’instantané et stocké', async () => {
    st.invoices.push(overdueInvoice({ number: 'NX-2027-0004' }))
    const r = await app.inject({ method: 'GET', url: `/platform/billing/invoices/${INV}/pdf`, headers: h('super_admin') })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toBe('application/pdf')
    expect(r.headers['content-disposition']).toBe('attachment; filename="NX-2027-0004.pdf"')
    expect(r.rawPayload.subarray(0, 4).toString('latin1')).toBe('%PDF')
    const at = st.sql.findIndex(q => /LEFT JOIN platform\.invoices o ON o\.id = i\.credit_of/.test(q))
    expect(st.params[at]).toEqual([INV])
    expect(st.sql.some(q => /UPDATE platform\.invoices SET pdf = \$2 WHERE id = \$1 AND pdf IS NULL/.test(q))).toBe(true)
  })

  it('GET /invoices/:id/pdf → 404 si la facture n’existe pas', async () => {
    const r = await app.inject({ method: 'GET', url: `/platform/billing/invoices/${INV}/pdf`, headers: h('super_admin') })
    expect(r.statusCode).toBe(404)
  })

  it('GET /invoices refuse un statut inconnu', async () => {
    const r = await app.inject({ method: 'GET', url: '/platform/billing/invoices?status=foo', headers: h('super_admin') })
    expect(r.statusCode).toBe(400)
  })
})
