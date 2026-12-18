/**
 * Émission de factures et d'avoirs (schéma `platform`).
 *
 * Les fonctions exigent un CLIENT pg (pas un pool) déjà dans une transaction ouverte
 * par l'appelant : le verrou consultatif transactionnel et le compteur n'ont de sens
 * que sur une même connexion, jusqu'au COMMIT. Elles ne gèrent ni BEGIN ni COMMIT.
 * L'idempotence repose sur la clé (tenant, motif, début de période, n° d'échéance) :
 * un verrou consultatif transactionnel sérialise les émissions concurrentes de la
 * même clé, puis l'existence est vérifiée AVANT d'allouer un numéro — ainsi une
 * émission redondante ne consomme jamais de numéro (séquence sans trou).
 */
import type { PlanOfferType } from './plan-offers.js'
import { formatInvoiceNumber } from './billing.js'

export interface Queryable {
  query<R = unknown>(text: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>
}

export interface InvoiceSnapshot {
  seller: {
    legalName: string | null
    legalAddress: string | null
    rccm: string | null
    ncc: string | null
    taxMention: string | null
    certificationNote: string | null
    bank: {
      bankName: string | null
      accountHolder: string | null
      rib: string | null
      iban: string | null
      swift: string | null
    }
  }
  buyer: { name: string; address: string | null }
  planType: PlanOfferType
  tierIndex: number | null
  employeesCounted: number
  label: string
  periodStart: string
  periodEnd: string
  dueDate: string
  amountFcfa: number
  reference: string
}

export interface IssueInput {
  tenantId: string
  reason: 'first' | 'renewal' | 'installment' | 'upgrade'
  installmentNo: number
  periodStart: string
  periodEnd: string
  dueDate: string
  amountFcfa: number | null
  planType: PlanOfferType
  tierIndex: number | null
  employeesCounted: number
  label: string
  today: string
}

export type IssueResult =
  | { status: 'issued'; invoiceId: string; number: string }
  | { status: 'exists'; invoiceId: string }
  | { status: 'skipped'; reason: 'no_price' | 'zero_amount' }

interface SettingsRow {
  legal_name: string | null
  legal_address: string | null
  billing_rccm: string | null
  billing_ncc: string | null
  billing_bank_name: string | null
  billing_account_holder: string | null
  billing_rib: string | null
  billing_iban: string | null
  billing_swift: string | null
  billing_tax_mention: string | null
  billing_certification_note: string | null
}

interface TenantRow { name: string; city: string | null }

interface InvoiceRow {
  id: string
  kind: 'invoice' | 'credit_note'
  status: string
  tenant_id: string
  reason: string
  installment_no: number
  period_start: string
  period_end: string
  due_date: string
  amount_fcfa: number
  snapshot: unknown
}

/** Année civile d'une date ISO `AAAA-MM-JJ`. */
function yearOf(isoDate: string): number {
  return Number(isoDate.slice(0, 4))
}

async function nextNumber(client: Queryable, kind: 'invoice' | 'credit_note', today: string): Promise<string> {
  const year = yearOf(today)
  const res = await client.query<{ last: number }>(
    `INSERT INTO platform.invoice_counters (kind, year, last) VALUES ($1, $2, 1)
     ON CONFLICT (kind, year) DO UPDATE SET last = platform.invoice_counters.last + 1
     RETURNING last`,
    [kind, year],
  )
  const seq = res.rows[0]?.last
  if (typeof seq !== 'number') throw new Error('counter_unavailable')
  return formatInvoiceNumber(kind, year, seq)
}

async function buildSnapshot(client: Queryable, input: IssueInput, amountFcfa: number, number: string): Promise<InvoiceSnapshot> {
  const settings = (await client.query<SettingsRow>(
    `SELECT legal_name, legal_address, billing_rccm, billing_ncc, billing_bank_name,
            billing_account_holder, billing_rib, billing_iban, billing_swift,
            billing_tax_mention, billing_certification_note
       FROM platform.platform_settings ORDER BY created_at ASC LIMIT 1`,
  )).rows[0]
  const tenant = (await client.query<TenantRow>(
    `SELECT name, city FROM platform.tenants WHERE id = $1`, [input.tenantId],
  )).rows[0]
  if (!tenant) throw new Error('tenant_not_found')
  return {
    seller: {
      legalName: settings?.legal_name ?? null,
      legalAddress: settings?.legal_address ?? null,
      rccm: settings?.billing_rccm ?? null,
      ncc: settings?.billing_ncc ?? null,
      taxMention: settings?.billing_tax_mention ?? null,
      certificationNote: settings?.billing_certification_note ?? null,
      bank: {
        bankName: settings?.billing_bank_name ?? null,
        accountHolder: settings?.billing_account_holder ?? null,
        rib: settings?.billing_rib ?? null,
        iban: settings?.billing_iban ?? null,
        swift: settings?.billing_swift ?? null,
      },
    },
    buyer: { name: tenant.name, address: tenant.city ?? null },
    planType: input.planType,
    tierIndex: input.tierIndex,
    employeesCounted: input.employeesCounted,
    label: input.label,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    dueDate: input.dueDate,
    amountFcfa,
    reference: number,
  }
}

/**
 * Émet une facture (statut `due`) ou renvoie la facture existante pour la même
 * clé d'idempotence. À appeler dans une transaction ouverte par l'appelant.
 */
export async function issueInvoice(client: Queryable, input: IssueInput): Promise<IssueResult> {
  if (input.amountFcfa === null) {
    await client.query(
      `INSERT INTO platform.billing_alerts (tenant_id, kind, message) VALUES ($1, $2, $3)`,
      [input.tenantId, 'missing_price',
        `Prix non renseigné pour l'offre ${input.planType}${input.tierIndex !== null ? ` (palier ${input.tierIndex + 1})` : ''} : aucune facture émise pour la période ${input.periodStart}.`],
    )
    return { status: 'skipped', reason: 'no_price' }
  }
  if (!Number.isInteger(input.amountFcfa) || input.amountFcfa < 0) {
    throw new Error(`invalid_amount: ${String(input.amountFcfa)}`)
  }
  if (input.amountFcfa === 0) return { status: 'skipped', reason: 'zero_amount' }
  const amountFcfa = input.amountFcfa

  const key = `${input.tenantId}|${input.reason}|${input.periodStart}|${input.installmentNo}`
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`invoice:${key}`])

  const existing = await client.query<{ id: string }>(
    `SELECT id FROM platform.invoices
      WHERE tenant_id = $1 AND reason = $2 AND period_start = $3 AND installment_no = $4
        AND kind = 'invoice' AND status <> 'cancelled'
      LIMIT 1`,
    [input.tenantId, input.reason, input.periodStart, input.installmentNo],
  )
  const found = existing.rows[0]
  if (found) return { status: 'exists', invoiceId: found.id }

  const number = await nextNumber(client, 'invoice', input.today)
  const snapshot = await buildSnapshot(client, input, amountFcfa, number)
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO platform.invoices
       (number, kind, tenant_id, reason, installment_no, period_start, period_end, due_date,
        amount_fcfa, status, snapshot)
     VALUES ($1, 'invoice', $2, $3, $4, $5, $6, $7, $8, 'due', $9::jsonb)
     RETURNING id`,
    [number, input.tenantId, input.reason, input.installmentNo, input.periodStart, input.periodEnd,
      input.dueDate, amountFcfa, JSON.stringify(snapshot)],
  )
  const id = inserted.rows[0]?.id
  if (!id) throw new Error('invoice_insert_failed')
  return { status: 'issued', invoiceId: id, number }
}

/**
 * Annule une facture par un avoir de même montant (statut `issued`). Refusé
 * (`not_cancellable`) si l'origine est déjà annulée, est un avoir ou porte des paiements.
 */
export async function issueCreditNote(
  client: Queryable,
  invoiceId: string,
  today: string,
): Promise<{ number: string; creditNoteId: string }> {
  const orig = (await client.query<InvoiceRow>(
    `SELECT id, kind, status, tenant_id, reason, installment_no, period_start::text AS period_start,
            period_end::text AS period_end, due_date::text AS due_date, amount_fcfa, snapshot
       FROM platform.invoices WHERE id = $1 FOR UPDATE`,
    [invoiceId],
  )).rows[0]
  if (!orig) throw new Error('not_found')
  if (orig.kind !== 'invoice' || orig.status === 'cancelled') throw new Error('not_cancellable')

  const pay = await client.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM platform.invoice_payments WHERE invoice_id = $1`, [invoiceId],
  )
  if ((pay.rows[0]?.n ?? 0) > 0) throw new Error('not_cancellable')

  const number = await nextNumber(client, 'credit_note', today)
  const snap = (typeof orig.snapshot === 'object' && orig.snapshot !== null ? orig.snapshot : {}) as Record<string, unknown>
  const creditSnapshot = { ...snap, reference: number, creditOf: invoiceId }
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO platform.invoices
       (number, kind, tenant_id, reason, installment_no, period_start, period_end, due_date,
        amount_fcfa, status, credit_of, snapshot)
     VALUES ($1, 'credit_note', $2, 'credit', $3, $4, $5, $6, $7, 'issued', $8, $9::jsonb)
     RETURNING id`,
    [number, orig.tenant_id, orig.installment_no, orig.period_start, orig.period_end, orig.due_date,
      orig.amount_fcfa, invoiceId, JSON.stringify(creditSnapshot)],
  )
  const creditNoteId = inserted.rows[0]?.id
  if (!creditNoteId) throw new Error('credit_note_insert_failed')
  await client.query(`UPDATE platform.invoices SET status = 'cancelled' WHERE id = $1`, [invoiceId])
  return { number, creditNoteId }
}
