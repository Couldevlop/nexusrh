/**
 * Tâche quotidienne de facturation — exécutée contre une base SIMULÉE en mémoire
 * (abonnements, factures, rappels, alertes, audit) qui fait tourner le VRAI
 * `issueInvoice` du paquet partagé : seule une base à état peut prouver que deux
 * exécutions le même jour n'émettent ni facture ni e-mail en double.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Pool } from 'pg'

vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../redis.js', () => ({ createClient: vi.fn() }))

import { runBillingDaily } from './billing-daily.js'
import { daysBetween } from '@nexusrhci/shared/billing'

// ── Base simulée ────────────────────────────────────────────────────────────

interface Sub {
  tenant_id: string
  billing_enabled: boolean
  plan_type: string | null
  tier_index: number | null
  negotiated_price_fcfa: number | null
  cycle: 'annual' | 'quarterly'
  period_start: string | null
  period_end: string | null
  billing_email: string | null
  employees_counted: number | null
  state: 'pending' | 'active' | 'locked'
  locked_at: string | null
}
interface Tenant { id: string; name: string; city: string | null; schema_name: string; status: string; trial_end: string | null; plan_type?: string | null }
interface Invoice {
  id: string; number: string; kind: string; tenant_id: string; reason: string; installment_no: number
  period_start: string; period_end: string; due_date: string; amount_fcfa: number; status: string; snapshot: unknown
}
interface Alert { id: string; tenant_id: string | null; kind: string; message: string; resolved_at: string | null }
interface State {
  settings: Record<string, unknown>
  offers: Record<string, number | null>
  tiers: Array<{ min_employees: number; max_employees: number | null; price_fcfa: number | null }>
  tenants: Tenant[]
  employees: Record<string, number | 'boom'>
  admins: Record<string, string | null>
  platformUsers: Array<{ email: string; role: string; is_active: boolean }>
  subs: Sub[]
  invoices: Invoice[]
  notices: Array<{ invoice_id: string; notice: string }>
  alerts: Alert[]
  audit: Array<{ action: string; entity: string; entity_id: string | null; changes: unknown }>
  counters: Record<string, number>
  digestDays: string[]
  seq: number
}

function baseState(): State {
  return {
    settings: {
      legal_name: 'OpenLab Consulting', legal_address: 'Cocody, Abidjan', billing_rccm: 'CI-ABJ-1', billing_ncc: '123',
      billing_bank_name: 'Banque Atlantique', billing_account_holder: 'OpenLab Consulting', billing_rib: 'CI000 01234 <b>',
      billing_iban: null, billing_swift: 'ATCICIAB', billing_tax_mention: 'TVA non applicable', billing_certification_note: null,
      billing_quarterly_surcharge_pct: 5, billing_issue_days_before: 30, billing_trial_issue_days_before: 15,
      billing_reminder_before_days: 7, billing_reminder_after_days: 7, billing_lock_grace_days: 15,
    },
    offers: { starter: 300_000, business: 900_000, enterprise: null, public_sector: 1_200_000 },
    tiers: [
      { min_employees: 151, max_employees: 500, price_fcfa: 2_000_000 },
      { min_employees: 501, max_employees: 1000, price_fcfa: 3_500_000 },
      { min_employees: 1001, max_employees: null, price_fcfa: 6_000_000 },
    ],
    tenants: [], employees: {}, admins: {},
    platformUsers: [{ email: 'boss@openlab.ci', role: 'super_admin', is_active: true }],
    subs: [], invoices: [], notices: [], alerts: [], audit: [], counters: {}, digestDays: [], seq: 0,
  }
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

class FakeDb {
  constructor(public s: State) {}
  private saved: State | null = null

  id(prefix: string): string {
    this.s.seq += 1
    return `${prefix}-0000-0000-0000-${String(this.s.seq).padStart(12, '0')}`
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    const q = norm(text)
    const p = params
    const s = this.s
    const out = (rows: unknown[], rowCount = rows.length) => ({ rows, rowCount })
    const sub = (tid: unknown) => s.subs.find(x => x.tenant_id === tid)

    if (q === 'BEGIN') { this.saved = structuredClone(s); return out([]) }
    if (q === 'COMMIT') { this.saved = null; return out([]) }
    if (q === 'ROLLBACK') { if (this.saved) this.s = this.saved; this.saved = null; return out([]) }
    if (q.startsWith('CREATE TABLE IF NOT EXISTS')) return out([])
    if (q.includes('pg_advisory_xact_lock')) return out([])

    if (q.includes('FROM platform.platform_settings')) return out([s.settings])
    if (q.includes('FROM platform.plan_offers')) {
      return out(Object.entries(s.offers).map(([plan_type, price_fcfa]) => ({ plan_type, price_fcfa })))
    }
    if (q.includes('FROM platform.enterprise_tiers')) return out(s.tiers)

    // Liste des abonnements facturables
    if (q.includes('FROM platform.subscriptions s JOIN platform.tenants t') && q.includes('ORDER BY t.schema_name')) {
      const rows = s.subs.filter(x => x.billing_enabled).map(x => {
        const t = s.tenants.find(tt => tt.id === x.tenant_id) as Tenant
        return { tenant_id: x.tenant_id, schema_name: t.schema_name, billing_email: x.billing_email }
      }).sort((a, b) => a.schema_name.localeCompare(b.schema_name))
      return out(rows)
    }
    // Ligne verrouillée de l'abonnement
    if (q.includes('FROM platform.subscriptions s JOIN platform.tenants t') && q.includes('FOR UPDATE OF s')) {
      const x = sub(p[0])
      if (!x || !x.billing_enabled) return out([])
      const t = s.tenants.find(tt => tt.id === x.tenant_id) as Tenant
      return out([{ ...x, tenant_status: t.status, tenant_plan: t.plan_type ?? null, trial_end: t.trial_end }])
    }

    let m = /FROM "([a-z0-9_]+)"\.employees WHERE is_active = true AND deleted_at IS NULL/.exec(q)
    if (m) {
      const n = s.employees[m[1] as string]
      if (n === 'boom') throw new Error('relation does not exist')
      return out([{ n: n ?? 0 }])
    }
    m = /SELECT email FROM "([a-z0-9_]+)"\.users WHERE role = 'admin' AND is_active = true/.exec(q)
    if (m) {
      const e = s.admins[m[1] as string]
      return out(e ? [{ email: e }] : [])
    }

    // ── issueInvoice (paquet partagé) ──
    if (q.startsWith('SELECT id FROM platform.invoices WHERE tenant_id = $1 AND reason = $2 AND period_start = $3 AND installment_no = $4')) {
      return out(s.invoices.filter(i => i.tenant_id === p[0] && i.reason === p[1] && i.period_start === p[2]
        && i.installment_no === p[3] && i.kind === 'invoice' && i.status !== 'cancelled').slice(0, 1).map(i => ({ id: i.id })))
    }
    if (q.startsWith('INSERT INTO platform.invoice_counters')) {
      const k = `${String(p[0])}|${String(p[1])}`
      s.counters[k] = (s.counters[k] ?? 0) + 1
      return out([{ last: s.counters[k] }])
    }
    if (q.startsWith('SELECT name, city FROM platform.tenants')) {
      return out(s.tenants.filter(t => t.id === p[0]).map(t => ({ name: t.name, city: t.city })))
    }
    if (q.startsWith('INSERT INTO platform.invoices')) {
      const id = this.id('inv')
      s.invoices.push({
        id, number: p[0] as string, kind: 'invoice', tenant_id: p[1] as string, reason: p[2] as string,
        installment_no: p[3] as number, period_start: p[4] as string, period_end: p[5] as string, due_date: p[6] as string,
        amount_fcfa: p[7] as number, status: 'due', snapshot: JSON.parse(p[8] as string),
      })
      return out([{ id }])
    }
    if (q.startsWith('INSERT INTO platform.billing_alerts (tenant_id, kind, message) VALUES')) {
      s.alerts.push({ id: this.id('alr'), tenant_id: p[0] as string, kind: p[1] as string, message: p[2] as string, resolved_at: null })
      return out([], 1)
    }

    // ── SQL propre au job ──
    if (q.startsWith('SELECT 1 FROM platform.billing_alerts')) {
      return out(s.alerts.filter(a => a.tenant_id === p[0] && a.kind === p[1] && a.resolved_at === null).slice(0, 1).map(() => ({ '?column?': 1 })))
    }
    if (q.startsWith('SELECT id FROM platform.invoices') && q.includes('FOR UPDATE')) {
      return out(s.invoices.filter(i => i.tenant_id === p[0] && i.kind === 'invoice' && i.status === 'due').map(i => ({ id: i.id })))
    }
    if (q.startsWith('SELECT 1 FROM platform.invoices') && q.includes("reason = 'first'")) {
      return out(s.invoices.filter(i => i.tenant_id === p[0] && i.kind === 'invoice' && i.reason === 'first' && i.status !== 'cancelled').slice(0, 1))
    }
    if (q.startsWith('SELECT installment_no AS n FROM platform.invoices')) {
      return out(s.invoices.filter(i => i.tenant_id === p[0] && i.kind === 'invoice' && i.reason === 'installment'
        && i.period_start > (p[1] as string) && i.period_start < (p[2] as string) && i.status !== 'cancelled')
        .map(i => ({ n: i.installment_no })))
    }
    if (q.startsWith('SELECT installment_no FROM platform.invoices')) {
      return out(s.invoices.filter(i => i.tenant_id === p[0] && i.kind === 'invoice' && (i.reason === 'first' || i.reason === 'renewal')
        && i.period_start === p[1] && i.status !== 'cancelled').sort((a, b) => b.installment_no - a.installment_no).slice(0, 1)
        .map(i => ({ installment_no: i.installment_no })))
    }
    if (q.startsWith('SELECT snapshot FROM platform.invoices')) {
      return out(s.invoices.filter(i => i.tenant_id === p[0] && i.kind === 'invoice' && i.reason === 'renewal'
        && i.period_start === p[1] && i.status !== 'cancelled').slice(0, 1).map(i => ({ snapshot: i.snapshot })))
    }
    if (q.startsWith('SELECT id, number, reason')) {
      return out(s.invoices.filter(i => i.tenant_id === p[0] && i.kind === 'invoice' && i.status === 'due')
        .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.number.localeCompare(b.number)))
    }
    if (q.startsWith('SELECT notice FROM platform.billing_notices')) {
      return out(s.notices.filter(n => n.invoice_id === p[0]).map(n => ({ notice: n.notice })))
    }
    if (q.startsWith('INSERT INTO platform.billing_notices')) {
      if (s.notices.some(n => n.invoice_id === p[0] && n.notice === p[1])) return out([], 0)
      s.notices.push({ invoice_id: p[0] as string, notice: p[1] as string })
      return out([{ invoice_id: p[0] }])
    }
    if (q.startsWith('DELETE FROM platform.billing_notices')) {
      const before = s.notices.length
      s.notices = s.notices.filter(n => !(n.invoice_id === p[0] && n.notice === p[1]))
      return out([], before - s.notices.length)
    }
    if (q.startsWith('UPDATE platform.subscriptions SET employees_counted')) {
      const x = sub(p[0]); if (x) x.employees_counted = p[1] as number
      return out([], x ? 1 : 0)
    }
    if (q.startsWith('UPDATE platform.subscriptions SET plan_type')) {
      const x = sub(p[0])
      if (x) { x.plan_type = p[1] as string; x.tier_index = p[2] as number | null; x.period_start = p[3] as string; x.period_end = p[4] as string }
      return out([], x ? 1 : 0)
    }
    if (q.startsWith("UPDATE platform.subscriptions SET state = 'active'")) {
      const x = sub(p[0]); if (x) x.state = 'active'
      return out([], x ? 1 : 0)
    }
    if (q.startsWith("UPDATE platform.subscriptions SET state = 'locked'")) {
      const x = sub(p[0]); if (x) { x.state = 'locked'; x.locked_at = 'now' }
      return out([], x ? 1 : 0)
    }
    if (q.startsWith('INSERT INTO platform.audit_log')) {
      s.audit.push({ action: p[0] as string, entity: p[1] as string, entity_id: (p[2] as string | null) ?? null, changes: JSON.parse(p[3] as string) })
      return out([], 1)
    }
    // ── Récapitulatif des alertes ──
    if (q.startsWith('INSERT INTO platform.billing_digest_runs')) {
      if (s.digestDays.includes(p[0] as string)) return out([], 0)
      s.digestDays.push(p[0] as string)
      return out([{ day: p[0] }])
    }
    if (q.startsWith('DELETE FROM platform.billing_digest_runs')) {
      s.digestDays = s.digestDays.filter(d => d !== p[0])
      return out([], 1)
    }
    if (q.startsWith('SELECT kind, message') && q.includes('FROM platform.billing_alerts')) {
      return out(s.alerts.filter(a => a.resolved_at === null).map(a => ({ kind: a.kind, message: a.message })))
    }
    if (q.startsWith('SELECT email FROM platform.platform_users')) {
      return out(s.platformUsers.filter(u => u.role === 'super_admin' && u.is_active).map(u => ({ email: u.email })))
    }
    throw new Error(`SQL non simulé : ${q}`)
  }
}

function fakePool(db: FakeDb): Pool {
  const client = { query: (t: string, p?: unknown[]) => db.query(t, p), release: () => undefined }
  return { query: (t: string, p?: unknown[]) => db.query(t, p), connect: async () => client } as unknown as Pool
}

interface Mail { to: string; subject: string; html: string }
function mailer() {
  const sent: Mail[] = []
  const send = vi.fn(async (to: string, subject: string, html: string) => { sent.push({ to, subject, html }) })
  return { sent, send }
}

function addTenant(s: State, slug: string, over: Partial<Sub> = {}, tenant: Partial<Tenant> = {}): string {
  const id = `${slug}-tid`
  s.tenants.push({ id, name: `Client ${slug}`, city: 'Abidjan', schema_name: `tenant_${slug}`, status: 'active', trial_end: null, ...tenant })
  s.subs.push({
    tenant_id: id, billing_enabled: true, plan_type: 'starter', tier_index: null, negotiated_price_fcfa: null, cycle: 'annual',
    period_start: '2026-04-01', period_end: '2027-04-01', billing_email: `compta@${slug}.ci`, employees_counted: null,
    state: 'active', locked_at: null, ...over,
  })
  s.employees[`tenant_${slug}`] = 10
  return id
}

function addInvoice(s: State, over: Partial<Invoice>): Invoice {
  s.seq += 1
  const inv: Invoice = {
    id: `inv-old-${s.seq}`, number: `NX-2027-${String(900 + s.seq)}`, kind: 'invoice', tenant_id: '', reason: 'renewal',
    installment_no: 0, period_start: '2027-03-01', period_end: '2028-03-01', due_date: '2027-03-01', amount_fcfa: 300_000,
    status: 'due',
    snapshot: { reference: 'x', seller: { bank: { bankName: 'Banque Atlantique', accountHolder: 'OpenLab', rib: 'CI000', iban: null, swift: null } } },
    ...over,
  }
  s.invoices.push(inv)
  return inv
}

let s: State
beforeEach(() => { s = baseState() })

describe('runBillingDaily', () => {
  it('deux exécutions le même jour : une seule facture, un seul e-mail', async () => {
    addTenant(s, 'acme')
    const db = new FakeDb(s)
    const m = mailer()

    const r1 = await runBillingDaily(fakePool(db), '2027-03-02', m.send)
    const r2 = await runBillingDaily(fakePool(db), '2027-03-02', m.send)

    expect(r1.issued).toBe(1)
    expect(r2.issued).toBe(0)
    expect(r1.errors + r2.errors).toBe(0)
    const renewals = db.s.invoices.filter(i => i.reason === 'renewal')
    expect(renewals).toHaveLength(1)
    expect(renewals[0]).toMatchObject({ period_start: '2027-04-01', period_end: '2028-04-01', due_date: '2027-04-01', amount_fcfa: 300_000 })
    expect(m.sent).toHaveLength(1)
    expect(m.sent[0]?.to).toBe('compta@acme.ci')
    expect(db.s.notices).toEqual([{ invoice_id: renewals[0]?.id, notice: 'issued' }])
  })

  it('le courriel d’émission porte la référence, le montant, l’échéance et les coordonnées bancaires échappées', async () => {
    addTenant(s, 'acme')
    const db = new FakeDb(s)
    const m = mailer()
    await runBillingDaily(fakePool(db), '2027-03-02', m.send)
    const mail = m.sent[0] as Mail
    const number = db.s.invoices[0]?.number as string
    expect(mail.subject).toContain(number)
    expect(mail.html).toContain('300 000 FCFA')
    expect(mail.html).toContain('01/04/2027')
    expect(mail.html).toContain('Banque Atlantique')
    expect(mail.html).toContain('CI000 01234 &lt;b&gt;')
    expect(mail.html).not.toContain('<b>')
    expect(mail.html).toContain(`Indiquez la référence ${number} dans le libellé de votre virement`)
    expect(mail.html).toContain('/settings?tab=billing')
  })

  it('essai à 15 jours de sa fin : facture first d’échéance = fin d’essai, abonnement activé', async () => {
    const tid = addTenant(s, 'neo',
      { plan_type: null, period_start: null, period_end: null, state: 'pending' },
      { status: 'trial', trial_end: '2027-01-31' })
    const db = new FakeDb(s)
    const m = mailer()

    const before = await runBillingDaily(fakePool(db), '2027-01-15', m.send)
    expect(before.issued).toBe(0)

    const r = await runBillingDaily(fakePool(db), '2027-01-16', m.send)
    expect(r.issued).toBe(1)
    const inv = db.s.invoices.find(i => i.tenant_id === tid)
    expect(inv).toMatchObject({ reason: 'first', installment_no: 0, period_start: '2027-01-31', period_end: '2028-01-31', due_date: '2027-01-31', amount_fcfa: 300_000 })
    expect(db.s.subs[0]).toMatchObject({ state: 'active', plan_type: 'starter', period_start: '2027-01-31', period_end: '2028-01-31', employees_counted: 10 })
    expect(db.s.audit.map(a => a.action)).toContain('billing.invoice.issue')
  })

  it('essai trimestriel : la première facture est la 1re trimestrialité (même clé que l’activation API)', async () => {
    addTenant(s, 'neo',
      { plan_type: null, period_start: null, period_end: null, state: 'pending', cycle: 'quarterly' },
      { status: 'trial', trial_end: '2027-01-31' })
    const db = new FakeDb(s)
    await runBillingDaily(fakePool(db), '2027-01-16', mailer().send)
    // 300 000 × 1,05 = 315 000 → 78 750 par trimestre
    expect(db.s.invoices[0]).toMatchObject({
      reason: 'first', installment_no: 1, amount_fcfa: 78_750, due_date: '2027-01-31', period_start: '2027-01-31', period_end: '2027-04-30',
    })
    // L'abonnement, lui, couvre l'année.
    expect(db.s.subs[0]).toMatchObject({ period_start: '2027-01-31', period_end: '2028-01-31' })
  })

  it('31 salariés sur Starter, 219 jours restants sur 365 : complément de 360 000 et passage en Business', async () => {
    const tid = addTenant(s, 'grow', { period_start: '2026-06-01', period_end: '2027-06-01' })
    s.employees['tenant_grow'] = 31
    const today = '2026-10-25'
    expect(daysBetween(today, '2027-06-01')).toBe(219)
    expect(daysBetween('2026-06-01', '2027-06-01')).toBe(365)
    const db = new FakeDb(s)

    const r = await runBillingDaily(fakePool(db), today, mailer().send)
    expect(r.issued).toBe(1)
    const inv = db.s.invoices.find(i => i.tenant_id === tid)
    expect(inv).toMatchObject({ reason: 'upgrade', amount_fcfa: 360_000, period_start: today, period_end: '2027-06-01' })
    expect(db.s.subs[0]).toMatchObject({ plan_type: 'business', period_start: '2026-06-01', period_end: '2027-06-01' })
    expect(db.s.audit.map(a => a.action)).toContain('billing.plan.change')

    // Rejouer : plus de dépassement, aucune nouvelle facture.
    const again = await runBillingDaily(fakePool(db), today, mailer().send)
    expect(again.issued).toBe(0)
  })

  it('essai expiré il y a 10 jours : première facture datée du jour, échéance + grâce, aucun verrouillage au 1er passage', async () => {
    const tid = addTenant(s, 'late',
      { plan_type: null, period_start: null, period_end: null, state: 'pending' },
      { status: 'trial', trial_end: '2027-01-21' })
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2027-01-31', mailer().send)
    expect(r.issued).toBe(1)
    expect(r.locked).toBe(0)
    const inv = db.s.invoices.find(i => i.tenant_id === tid)
    expect(inv).toMatchObject({ reason: 'first', period_start: '2027-01-31', period_end: '2028-01-31', due_date: '2027-02-15' })
    expect(db.s.subs[0]).toMatchObject({ state: 'active', period_start: '2027-01-31', period_end: '2028-01-31' })
  })

  it('tenant secteur public migré (abonnement sans plan) : converti en secteur public, jamais classé par effectif', async () => {
    addTenant(s, 'mairie',
      { plan_type: null, period_start: null, period_end: null, state: 'pending' },
      { status: 'trial', trial_end: '2027-01-31', plan_type: 'public_sector' })
    s.employees['tenant_mairie'] = 10
    const db = new FakeDb(s)
    await runBillingDaily(fakePool(db), '2027-01-16', mailer().send)
    expect(db.s.invoices[0]).toMatchObject({ reason: 'first', amount_fcfa: 1_200_000 })
    expect(db.s.subs[0]?.plan_type).toBe('public_sector')
  })

  it('abonnement facturable resté en attente hors essai : une seule alerte pending_activation, aucune facture', async () => {
    addTenant(s, 'paid', { plan_type: null, period_start: null, period_end: null, state: 'pending' })
    const db = new FakeDb(s)
    const r1 = await runBillingDaily(fakePool(db), '2027-01-16', mailer().send)
    const r2 = await runBillingDaily(fakePool(db), '2027-01-17', mailer().send)
    expect(r1.issued + r2.issued).toBe(0)
    expect(r1.alerts).toBe(1)
    expect(r2.alerts).toBe(0)
    expect(db.s.alerts.filter(a => a.kind === 'pending_activation')).toHaveLength(1)
    expect(db.s.subs[0]?.state).toBe('pending')
  })

  it('prix non renseigné : aucune facture, une seule alerte même en rejouant', async () => {
    s.offers['starter'] = null
    addTenant(s, 'neo',
      { plan_type: null, period_start: null, period_end: null, state: 'pending' },
      { status: 'trial', trial_end: '2027-01-31' })
    const db = new FakeDb(s)

    const r1 = await runBillingDaily(fakePool(db), '2027-01-16', mailer().send)
    expect(r1.issued).toBe(0)
    expect(r1.alerts).toBe(1)
    expect(db.s.invoices).toHaveLength(0)
    expect(db.s.alerts.filter(a => a.kind === 'missing_price')).toHaveLength(1)
    expect(db.s.subs[0]?.state).toBe('pending')

    const r2 = await runBillingDaily(fakePool(db), '2027-01-17', mailer().send)
    expect(r2.alerts).toBe(0)
    expect(db.s.alerts.filter(a => a.kind === 'missing_price')).toHaveLength(1)
  })

  it('facture échue depuis 16 jours (grâce 15) : abonnement verrouillé', async () => {
    const tid = addTenant(s, 'late', { period_start: '2027-03-01', period_end: '2028-03-01' })
    addInvoice(s, { tenant_id: tid, due_date: '2027-03-01' })
    s.notices.push({ invoice_id: s.invoices[0]?.id as string, notice: 'issued' })
    const db = new FakeDb(s)

    const r = await runBillingDaily(fakePool(db), '2027-03-17', mailer().send)
    expect(r.locked).toBe(1)
    expect(db.s.subs[0]).toMatchObject({ state: 'locked', locked_at: 'now' })
    expect(db.s.audit.map(a => a.action)).toContain('billing.lock')

    const again = await runBillingDaily(fakePool(db), '2027-03-17', mailer().send)
    expect(again.locked).toBe(0)
  })

  it('échue depuis 15 jours seulement : pas encore verrouillé', async () => {
    const tid = addTenant(s, 'late', { period_start: '2027-03-01', period_end: '2028-03-01' })
    addInvoice(s, { tenant_id: tid, due_date: '2027-03-01' })
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2027-03-15', mailer().send)
    expect(r.locked).toBe(0)
    expect(db.s.subs[0]?.state).toBe('active')
  })

  it('première facture née d’un essai : verrouillage dès l’échéance (grâce 0)', async () => {
    const tid = addTenant(s, 'neo', { period_start: '2027-01-31', period_end: '2028-01-31' }, { status: 'trial', trial_end: '2027-01-31' })
    addInvoice(s, { tenant_id: tid, reason: 'first', period_start: '2027-01-31', period_end: '2028-01-31', due_date: '2027-01-31' })
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2027-01-31', mailer().send)
    expect(r.locked).toBe(1)
  })

  it('rappel J manqué la veille : « due » envoyé, pas « before »', async () => {
    const tid = addTenant(s, 'late', { period_start: '2027-03-20', period_end: '2028-03-20' })
    const inv = addInvoice(s, { tenant_id: tid, period_start: '2027-03-20', period_end: '2028-03-20', due_date: '2027-03-20' })
    s.notices.push({ invoice_id: inv.id, notice: 'issued' })
    const db = new FakeDb(s)
    const m = mailer()

    const r = await runBillingDaily(fakePool(db), '2027-03-21', m.send)
    expect(r.reminders).toBe(1)
    expect(m.sent).toHaveLength(1)
    expect(db.s.notices.map(n => n.notice).sort()).toEqual(['due', 'issued'])
    expect(m.sent[0]?.html).toContain(inv.number)
  })

  it('sans e-mail de facturation : repli sur l’admin du tenant', async () => {
    const tid = addTenant(s, 'late', { billing_email: null, period_start: '2027-03-20', period_end: '2028-03-20' })
    s.admins['tenant_late'] = 'admin@late.ci'
    addInvoice(s, { tenant_id: tid, period_start: '2027-03-20', period_end: '2028-03-20', due_date: '2027-03-20' })
    const db = new FakeDb(s)
    const m = mailer()
    await runBillingDaily(fakePool(db), '2027-03-10', m.send)
    expect(m.sent.map(x => x.to)).toEqual(['admin@late.ci'])
  })

  it('aucun destinataire : rien n’est envoyé ni inscrit, une alerte no_recipient (une seule)', async () => {
    const tid = addTenant(s, 'late', { billing_email: null, period_start: '2027-03-20', period_end: '2028-03-20' })
    addInvoice(s, { tenant_id: tid, period_start: '2027-03-20', period_end: '2028-03-20', due_date: '2027-03-20' })
    const db = new FakeDb(s)
    const m = mailer()
    const r1 = await runBillingDaily(fakePool(db), '2027-03-10', m.send)
    const r2 = await runBillingDaily(fakePool(db), '2027-03-11', m.send)
    // Le récapitulatif quotidien part au super_admin ; aucun e-mail n'est adressé au client.
    expect(m.sent.filter(x => x.to !== 'boss@openlab.ci')).toHaveLength(0)
    expect(db.s.notices).toHaveLength(0)
    expect(r1.alerts + r2.alerts).toBe(1)
    expect(db.s.alerts.filter(a => a.kind === 'no_recipient')).toHaveLength(1)
  })

  it('envoi en échec : le rappel n’est pas consommé, il repart à l’exécution suivante', async () => {
    const tid = addTenant(s, 'acme', { period_start: '2027-03-20', period_end: '2028-03-20' })
    addInvoice(s, { tenant_id: tid, period_start: '2027-03-20', period_end: '2028-03-20', due_date: '2027-03-20' })
    const db = new FakeDb(s)
    const failing = vi.fn(async () => { throw new Error('smtp down') })
    await runBillingDaily(fakePool(db), '2027-03-10', failing)
    expect(db.s.notices).toHaveLength(0)
    const m = mailer()
    await runBillingDaily(fakePool(db), '2027-03-10', m.send)
    expect(m.sent.filter(x => x.to === 'compta@acme.ci')).toHaveLength(1)
  })

  it('un tenant en erreur n’arrête pas les suivants', async () => {
    addTenant(s, 'aaa')
    s.employees['tenant_aaa'] = 'boom'
    addTenant(s, 'bbb')
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2027-03-02', mailer().send)
    expect(r.errors).toBe(1)
    expect(r.issued).toBe(1)
    expect(db.s.invoices.map(i => i.tenant_id)).toEqual(['bbb-tid'])
  })

  it('renouvellement : la baisse ne s’applique qu’au renouvellement, puis la période avance d’un an', async () => {
    const tid = addTenant(s, 'down', { plan_type: 'business', period_start: '2026-04-01', period_end: '2027-04-01' })
    s.employees['tenant_down'] = 12
    const db = new FakeDb(s)
    await runBillingDaily(fakePool(db), '2027-03-02', mailer().send)
    const renewal = db.s.invoices.find(i => i.tenant_id === tid && i.reason === 'renewal')
    expect(renewal).toMatchObject({ amount_fcfa: 300_000, period_start: '2027-04-01' })
    // Avant l'échéance : l'offre en cours reste Business.
    expect(db.s.subs[0]?.plan_type).toBe('business')

    await runBillingDaily(fakePool(db), '2027-04-01', mailer().send)
    expect(db.s.subs[0]).toMatchObject({ plan_type: 'starter', period_start: '2027-04-01', period_end: '2028-04-01' })
    expect(db.s.invoices.filter(i => i.reason === 'renewal')).toHaveLength(1)
  })

  it('trimestriel : échéance n° 2 émise 30 jours avant son trimestre, échéance = début du trimestre', async () => {
    const tid = addTenant(s, 'qtr', { cycle: 'quarterly', period_start: '2027-01-31', period_end: '2028-01-31' })
    addInvoice(s, { tenant_id: tid, reason: 'first', installment_no: 1, period_start: '2027-01-31', period_end: '2028-01-31', due_date: '2027-01-31', status: 'paid', amount_fcfa: 78_750 })
    const db = new FakeDb(s)
    const early = await runBillingDaily(fakePool(db), '2027-03-30', mailer().send)
    expect(early.issued).toBe(0)
    const r = await runBillingDaily(fakePool(db), '2027-03-31', mailer().send)
    expect(r.issued).toBe(1)
    expect(db.s.invoices.find(i => i.tenant_id === tid && i.reason !== 'first')).toMatchObject({
      reason: 'installment', installment_no: 2, period_start: '2027-04-30', period_end: '2027-07-31', due_date: '2027-04-30', amount_fcfa: 78_750,
    })
  })

  it('trimestriel : complément = différence des trimestrialités au prorata du trimestre en cours', async () => {
    const tid = addTenant(s, 'qtr', { cycle: 'quarterly', period_start: '2027-01-01', period_end: '2028-01-01' })
    addInvoice(s, { tenant_id: tid, reason: 'renewal', installment_no: 1, period_start: '2027-01-01', period_end: '2028-01-01', due_date: '2027-01-01', status: 'paid', amount_fcfa: 78_750 })
    s.employees['tenant_qtr'] = 31
    const db = new FakeDb(s)
    // T1 = 01/01 → 01/04 (90 jours) ; le 15/02 il reste 45 jours.
    // Starter 315 000 → 78 750 ; Business 945 000 → 236 250 ; (236 250 − 78 750) × 45 / 90 = 78 750
    await runBillingDaily(fakePool(db), '2027-02-15', mailer().send)
    const up = db.s.invoices.find(i => i.reason === 'upgrade')
    expect(up).toMatchObject({ amount_fcfa: 78_750, period_start: '2027-02-15', period_end: '2027-04-01' })
    expect(db.s.subs[0]?.plan_type).toBe('business')
  })

  it('modalité passée en trimestriel en cours d’année annuelle : aucune trimestrialité avant le renouvellement', async () => {
    const tid = addTenant(s, 'switch', { cycle: 'quarterly', period_start: '2027-01-31', period_end: '2028-01-31' })
    addInvoice(s, { tenant_id: tid, reason: 'first', installment_no: 0, period_start: '2027-01-31', period_end: '2028-01-31', due_date: '2027-01-31', status: 'paid' })
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2027-04-15', mailer().send)
    expect(r.issued).toBe(0)
    // Au renouvellement, la nouvelle modalité s'applique : 1re trimestrialité.
    await runBillingDaily(fakePool(db), '2028-01-01', mailer().send)
    expect(db.s.invoices.find(i => i.reason === 'renewal')).toMatchObject({
      installment_no: 1, amount_fcfa: 78_750, period_start: '2028-01-31', period_end: '2028-04-30',
    })
  })

  it('prix négocié : pas de reclassement automatique ni de complément', async () => {
    const tid = addTenant(s, 'deal', { plan_type: 'enterprise', tier_index: 0, negotiated_price_fcfa: 1_500_000 })
    s.employees['tenant_deal'] = 600
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2026-10-25', mailer().send)
    expect(r.issued).toBe(0)
    expect(db.s.invoices.filter(i => i.tenant_id === tid)).toHaveLength(0)
    expect(db.s.subs[0]).toMatchObject({ plan_type: 'enterprise', tier_index: 0 })
    expect(db.s.audit.map(a => a.action)).not.toContain('billing.plan.change')
  })

  it('secteur public au-delà de 500 salariés : une alerte, jamais de reclassement', async () => {
    addTenant(s, 'pub', { plan_type: 'public_sector' })
    s.employees['tenant_pub'] = 501
    const db = new FakeDb(s)
    const r1 = await runBillingDaily(fakePool(db), '2026-10-25', mailer().send)
    const r2 = await runBillingDaily(fakePool(db), '2026-10-26', mailer().send)
    expect(r1.alerts + r2.alerts).toBe(1)
    expect(db.s.alerts.filter(a => a.kind === 'public_sector_over_limit')).toHaveLength(1)
    expect(db.s.subs[0]?.plan_type).toBe('public_sector')
    expect(db.s.invoices).toHaveLength(0)
  })

  it('montant nul au renouvellement : aucune facture, une alerte (une seule), la période avance quand même', async () => {
    s.offers['starter'] = 0
    addTenant(s, 'free')
    const db = new FakeDb(s)
    const r1 = await runBillingDaily(fakePool(db), '2027-03-02', mailer().send)
    const r2 = await runBillingDaily(fakePool(db), '2027-03-03', mailer().send)
    expect(db.s.invoices).toHaveLength(0)
    expect(r1.alerts + r2.alerts).toBe(1)
    expect(db.s.alerts.filter(a => a.kind === 'zero_amount')).toHaveLength(1)

    await runBillingDaily(fakePool(db), '2027-04-01', mailer().send)
    expect(db.s.subs[0]).toMatchObject({ plan_type: 'starter', period_start: '2027-04-01', period_end: '2028-04-01' })
    expect(db.s.alerts.filter(a => a.kind === 'zero_amount')).toHaveLength(1)
  })

  it('montant nul en fin d’essai : aucune facture, une alerte, l’essai reste à convertir', async () => {
    s.offers['starter'] = 0
    addTenant(s, 'neo',
      { plan_type: null, period_start: null, period_end: null, state: 'pending' },
      { status: 'trial', trial_end: '2027-01-31' })
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2027-01-16', mailer().send)
    expect(r.alerts).toBe(1)
    expect(db.s.invoices).toHaveLength(0)
    expect(db.s.subs[0]?.state).toBe('pending')
    // Prix corrigé : la facture part à l'exécution suivante.
    db.s.offers['starter'] = 300_000
    const r2 = await runBillingDaily(fakePool(db), '2027-01-17', mailer().send)
    expect(r2.issued).toBe(1)
  })

  it('trimestriel : un complément inclut la différence pleine des trimestrialités déjà émises', async () => {
    const tid = addTenant(s, 'qtr', { cycle: 'quarterly', period_start: '2027-01-01', period_end: '2028-01-01' })
    addInvoice(s, { tenant_id: tid, reason: 'renewal', installment_no: 1, period_start: '2027-01-01', period_end: '2027-04-01', due_date: '2027-01-01', status: 'paid', amount_fcfa: 78_750 })
    addInvoice(s, { tenant_id: tid, reason: 'installment', installment_no: 2, period_start: '2027-04-01', period_end: '2027-07-01', due_date: '2027-04-01', amount_fcfa: 78_750 })
    s.employees['tenant_qtr'] = 31
    const db = new FakeDb(s)
    // T1 : 20 jours restants sur 90 → (236 250 − 78 750) × 20 / 90 = 35 000 ; T2 déjà émis : + 157 500
    await runBillingDaily(fakePool(db), '2027-03-12', mailer().send)
    const up = db.s.invoices.find(i => i.reason === 'upgrade')
    expect(up).toMatchObject({ amount_fcfa: 192_500, period_start: '2027-03-12', period_end: '2027-07-01' })
    // Le trimestre suivant non encore émis l'est au nouveau prix.
    await runBillingDaily(fakePool(db), '2027-06-01', mailer().send)
    expect(db.s.invoices.find(i => i.reason === 'installment' && i.installment_no === 3)).toMatchObject({ amount_fcfa: 236_250 })
  })

  it('rappel après échéance d’un compte déjà verrouillé : « est en lecture seule »', async () => {
    const tid = addTenant(s, 'neo', { period_start: '2027-01-31', period_end: '2028-01-31' }, { status: 'trial', trial_end: '2027-01-31' })
    const inv = addInvoice(s, { tenant_id: tid, reason: 'first', period_start: '2027-01-31', period_end: '2028-01-31', due_date: '2027-01-31' })
    s.notices.push({ invoice_id: inv.id, notice: 'issued' })
    const db = new FakeDb(s)
    const m = mailer()
    await runBillingDaily(fakePool(db), '2027-02-07', m.send)
    const mail = m.sent.find(x => x.to === 'compta@neo.ci') as Mail
    expect(mail.html).toContain('est en lecture seule')
    expect(mail.html).not.toContain('passera en lecture seule')
  })

  it('prix effacé après émission : la facture existante ne déclenche pas d’alerte de prix manquant', async () => {
    const tid = addTenant(s, 'acme')
    addInvoice(s, { tenant_id: tid, period_start: '2027-04-01', period_end: '2028-04-01', due_date: '2027-04-01' })
    s.offers['starter'] = null
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2027-03-10', mailer().send)
    expect(r.alerts).toBe(0)
    expect(db.s.alerts.filter(a => a.kind === 'missing_price')).toHaveLength(0)
  })

  it('facturation désactivée : rien n’est fait', async () => {
    addTenant(s, 'off', { billing_enabled: false })
    const db = new FakeDb(s)
    const r = await runBillingDaily(fakePool(db), '2027-03-02', mailer().send)
    expect(r).toEqual({ issued: 0, reminders: 0, locked: 0, alerts: 0, errors: 0 })
  })

  it('alertes non résolues : un seul récapitulatif par jour aux super_admin actifs', async () => {
    s.alerts.push({ id: 'a1', tenant_id: null, kind: 'missing_price', message: 'Prix <absent>', resolved_at: null })
    s.platformUsers.push({ email: 'old@openlab.ci', role: 'super_admin', is_active: false })
    const db = new FakeDb(s)
    const m = mailer()
    await runBillingDaily(fakePool(db), '2027-03-02', m.send)
    await runBillingDaily(fakePool(db), '2027-03-02', m.send)
    expect(m.sent.map(x => x.to)).toEqual(['boss@openlab.ci'])
    expect(m.sent[0]?.html).toContain('Prix &lt;absent&gt;')
    expect(db.s.audit.map(a => a.action)).toContain('billing.alerts.digest')

    await runBillingDaily(fakePool(db), '2027-03-03', m.send)
    expect(m.sent).toHaveLength(2)
  })
})
