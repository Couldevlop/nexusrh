import { describe, it, expect } from 'vitest'
import { issueInvoice, issueCreditNote, type IssueInput, type Queryable } from './billing-store.js'

interface Logged { text: string; params: unknown[] }

/** Faux Queryable en mémoire : journalise, garde les factures et le compteur. */
function fakeDb(opts: { counter?: number; payments?: number; invoice?: Record<string, unknown> } = {}) {
  const log: Logged[] = []
  const invoices: Record<string, unknown>[] = opts.invoice ? [opts.invoice] : []
  let counter = opts.counter ?? 0
  const db: Queryable = {
    async query<R = unknown>(text: string, params: unknown[] = []) {
      log.push({ text, params })
      if (text.includes('INSERT INTO platform.invoice_counters')) {
        counter += 1
        return { rows: [{ last: counter }] as R[], rowCount: 1 }
      }
      if (text.includes('FROM platform.platform_settings')) {
        return { rows: [{ billing_rccm: 'CI-ABJ-1', billing_tax_mention: 'TVA non applicable' }] as R[], rowCount: 1 }
      }
      if (text.includes('FROM platform.tenants')) {
        return { rows: [{ name: 'SOTRA', city: 'Abidjan' }] as R[], rowCount: 1 }
      }
      if (text.includes('FROM platform.invoices') && text.includes('installment_no = $4')) {
        const found = invoices.filter(i => i['kind'] === 'invoice' && i['status'] !== 'cancelled')
        return { rows: found as R[], rowCount: found.length }
      }
      if (text.includes('INSERT INTO platform.invoices')) {
        const row = { id: `inv-${invoices.length + 1}`, kind: 'invoice', status: 'due' }
        invoices.push(row)
        return { rows: [{ id: row.id }] as R[], rowCount: 1 }
      }
      if (text.includes('FROM platform.invoices WHERE id')) {
        return { rows: invoices as R[], rowCount: invoices.length }
      }
      if (text.includes('FROM platform.invoice_payments')) {
        return { rows: [{ n: opts.payments ?? 0 }] as R[], rowCount: 1 }
      }
      return { rows: [] as R[], rowCount: 0 }
    },
  }
  return { db, log }
}

const input: IssueInput = {
  tenantId: 't1', reason: 'first', installmentNo: 0,
  periodStart: '2028-01-01', periodEnd: '2028-12-31', dueDate: '2028-01-01',
  amountFcfa: 1_200_000, planType: 'business', tierIndex: null, employeesCounted: 120,
  label: 'Abonnement Business 2028', today: '2027-12-31',
}

const origin = {
  id: 'inv-1', kind: 'invoice', status: 'due', tenant_id: 't1', amount_fcfa: 100,
  period_start: '2028-01-01', period_end: '2028-12-31', due_date: '2028-01-01',
  installment_no: 0, snapshot: {},
}

describe('issueInvoice', () => {
  it('prix nul : alerte missing_price et aucune facture', async () => {
    const { db, log } = fakeDb()
    const res = await issueInvoice(db, { ...input, amountFcfa: null })
    expect(res).toEqual({ status: 'skipped', reason: 'no_price' })
    expect(log.some(l => l.text.includes('INSERT INTO platform.billing_alerts') && l.params.includes('missing_price'))).toBe(true)
    expect(log.some(l => l.text.includes('invoice_counters'))).toBe(false)
  })

  it('montant zéro : ignoré sans alerte', async () => {
    const { db, log } = fakeDb()
    expect(await issueInvoice(db, { ...input, amountFcfa: 0 })).toEqual({ status: 'skipped', reason: 'zero_amount' })
    expect(log.some(l => l.text.includes('billing_alerts'))).toBe(false)
  })

  it("numéro NX-2027-0007 : année d'émission, compteur à 7", async () => {
    const { db } = fakeDb({ counter: 6 })
    const res = await issueInvoice(db, input)
    expect(res).toMatchObject({ status: 'issued', number: 'NX-2027-0007' })
  })

  it('même entrée deux fois : exists, sans toucher au compteur', async () => {
    const { db, log } = fakeDb()
    const first = await issueInvoice(db, input)
    expect(first.status).toBe('issued')
    const before = log.filter(l => l.text.includes('invoice_counters')).length
    const second = await issueInvoice(db, input)
    expect(second.status).toBe('exists')
    expect(log.filter(l => l.text.includes('invoice_counters')).length).toBe(before)
  })

  it("verrou consultatif pris avant la vérification d'existence", async () => {
    const { db, log } = fakeDb()
    await issueInvoice(db, input)
    const lock = log.findIndex(l => l.text.includes('pg_advisory_xact_lock'))
    const check = log.findIndex(l => l.text.includes('installment_no = $4'))
    expect(lock).toBeGreaterThanOrEqual(0)
    expect(lock).toBeLessThan(check)
  })
})

describe('issueInvoice — montant invalide', () => {
  it.each([-5, 1.5, Number.NaN])('lève invalid_amount pour %s', async (amountFcfa) => {
    const { db } = fakeDb()
    await expect(issueInvoice(db, { ...input, amountFcfa })).rejects.toThrow('invalid_amount')
  })
})

describe('issueCreditNote', () => {
  it('rejette not_cancellable si un paiement existe', async () => {
    const { db } = fakeDb({ payments: 1, invoice: origin })
    await expect(issueCreditNote(db, 'inv-1', '2028-02-01')).rejects.toThrow('not_cancellable')
  })

  it('rejette not_cancellable sur une facture déjà annulée', async () => {
    const { db } = fakeDb({ invoice: { ...origin, status: 'cancelled' } })
    await expect(issueCreditNote(db, 'inv-1', '2028-02-01')).rejects.toThrow('not_cancellable')
  })

  it("émet un avoir AV- et annule l'origine", async () => {
    const { db, log } = fakeDb({ invoice: origin })
    const res = await issueCreditNote(db, 'inv-1', '2028-02-01')
    expect(res.number).toBe('AV-2028-0001')
    expect(log.some(l => l.text.includes("status = 'cancelled'"))).toBe(true)
  })
})
