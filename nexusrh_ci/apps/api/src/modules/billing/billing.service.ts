/**
 * Facturation des abonnements — lectures communes (API).
 *
 * Toutes les tables vivent dans `platform`. Le SEUL accès au schéma d'un tenant
 * est le comptage des salariés actifs, après validation stricte du nom de schéma
 * (jamais d'interpolation d'une valeur non contrôlée — OWASP A03).
 */
import { FinanceServiceError, financeClientFromEnv, type FneCertificate, type FneDocumentState } from '@nexusrhci/shared/finance-client'
import type { Pool } from 'pg'
import type { PriceGrid } from '@nexusrhci/shared/billing'
import type { InvoiceSnapshot, Queryable } from '@nexusrhci/shared/billing-store'
import { listEnterpriseTiers, listPlanOffers } from '../platform/plan-offers.service.js'
import { renderInvoicePdf } from './invoice-pdf.js'

const SCHEMA_RE = /^[a-z][a-z0-9_]{0,62}$/

/** Paramètres de facturation (`platform_settings.billing_*`, préfixe retiré, camelCase). */
export interface BillingSettings {
  rccm: string | null
  ncc: string | null
  bankName: string | null
  accountHolder: string | null
  rib: string | null
  iban: string | null
  swift: string | null
  taxMention: string | null
  certificationNote: string | null
  quarterlySurchargePct: number
  issueDaysBefore: number
  trialIssueDaysBefore: number
  reminderBeforeDays: number
  reminderAfterDays: number
  lockGraceDays: number
}

interface SettingsDbRow {
  billing_rccm: string | null
  billing_ncc: string | null
  billing_bank_name: string | null
  billing_account_holder: string | null
  billing_rib: string | null
  billing_iban: string | null
  billing_swift: string | null
  billing_tax_mention: string | null
  billing_certification_note: string | null
  billing_quarterly_surcharge_pct: number | null
  billing_issue_days_before: number | null
  billing_trial_issue_days_before: number | null
  billing_reminder_before_days: number | null
  billing_reminder_after_days: number | null
  billing_lock_grace_days: number | null
}

/** Nombre de salariés actifs d'un tenant. Lève `invalid_schema` si le nom n'est pas sûr. */
export async function countActiveEmployees(pool: Pool, schemaName: string): Promise<number> {
  if (!SCHEMA_RE.test(schemaName)) throw new Error('invalid_schema')
  const { rows } = await pool.query<{ n: number | string }>(
    `SELECT COUNT(*)::int AS n FROM "${schemaName}".employees WHERE is_active = true AND deleted_at IS NULL`,
  )
  return Number(rows[0]?.n ?? 0)
}

/** Grille de prix annuels : offres (plan_offers) + paliers Entreprise. */
export async function loadPriceGrid(client: Queryable): Promise<PriceGrid> {
  // Séquentiel : une connexion de transaction n'exécute qu'une requête à la fois.
  const offers = await listPlanOffers(client)
  const enterpriseTiers = await listEnterpriseTiers(client)
  const price = (t: 'starter' | 'business' | 'public_sector'): number | null =>
    offers.find(o => o.planType === t)?.priceFcfa ?? null
  return { starter: price('starter'), business: price('business'), public_sector: price('public_sector'), enterpriseTiers }
}

/** Paramètres de facturation de la ligne unique de platform_settings (défauts si absente). */
export async function loadBillingSettings(client: Queryable): Promise<BillingSettings> {
  const { rows } = await client.query<SettingsDbRow>(
    `SELECT billing_rccm, billing_ncc, billing_bank_name, billing_account_holder, billing_rib,
            billing_iban, billing_swift, billing_tax_mention, billing_certification_note,
            billing_quarterly_surcharge_pct, billing_issue_days_before, billing_trial_issue_days_before,
            billing_reminder_before_days, billing_reminder_after_days, billing_lock_grace_days
       FROM platform.platform_settings ORDER BY created_at ASC LIMIT 1`,
  )
  const r = rows[0]
  return {
    rccm: r?.billing_rccm ?? null,
    ncc: r?.billing_ncc ?? null,
    bankName: r?.billing_bank_name ?? null,
    accountHolder: r?.billing_account_holder ?? null,
    rib: r?.billing_rib ?? null,
    iban: r?.billing_iban ?? null,
    swift: r?.billing_swift ?? null,
    taxMention: r ? r.billing_tax_mention : 'TVA non applicable',
    certificationNote: r?.billing_certification_note ?? null,
    quarterlySurchargePct: r?.billing_quarterly_surcharge_pct ?? 5,
    issueDaysBefore: r?.billing_issue_days_before ?? 30,
    trialIssueDaysBefore: r?.billing_trial_issue_days_before ?? 15,
    reminderBeforeDays: r?.billing_reminder_before_days ?? 7,
    reminderAfterDays: r?.billing_reminder_after_days ?? 7,
    lockGraceDays: r?.billing_lock_grace_days ?? 15,
  }
}

interface InvoicePdfRow {
  number: string
  kind: 'invoice' | 'credit_note'
  snapshot: unknown
  pdf: Buffer | null
  credit_of_number: string | null
  issued_on: string | null
}

function isSnapshot(v: unknown): v is InvoiceSnapshot {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  return typeof o.seller === 'object' && o.seller !== null
    && typeof o.buyer === 'object' && o.buyer !== null
    && typeof o.amountFcfa === 'number' && typeof o.label === 'string'
}

/** La facture attend sa certification FNE : aucun PDF définitif n'existe encore. */
export class FneNotReadyError extends Error {
  constructor(readonly status: 409 | 503) {
    super('fne_not_ready')
    this.name = 'FneNotReadyError'
  }

  get body(): { error: string; reason: string } {
    return this.status === 409
      ? { error: 'Facture en cours de certification à la DGI. Réessayez dans quelques minutes.', reason: 'fne_pending' }
      : { error: 'Certification DGI momentanément invérifiable. Réessayez dans quelques minutes.', reason: 'fne_unavailable' }
  }
}

/**
 * Certificat FNE à imprimer ; `null` si la pièce n'est pas concernée. Un PDF sans
 * numéro FNE ne doit jamais partir (ni être stocké) pour une pièce qui en exige un :
 * dans le doute, on refuse.
 */
async function certificateOf(invoiceId: string): Promise<FneCertificate | null> {
  let state: FneDocumentState
  try {
    const finance = financeClientFromEnv()
    if (!finance) return null
    state = await finance.documentState(invoiceId)
  } catch (err) {
    if (err instanceof FinanceServiceError) throw new FneNotReadyError(503)
    throw err
  }
  if (state.reference && state.verificationUrl) return { reference: state.reference, verificationUrl: state.verificationUrl }
  if (state.required) throw new FneNotReadyError(409)
  return null
}

/**
 * PDF d'une facture ou d'un avoir : servi depuis `invoices.pdf` s'il a déjà été
 * rendu, sinon rendu depuis l'instantané figé puis stocké (premier rendu
 * uniquement : `AND pdf IS NULL`). Un échec du stockage n'empêche pas de servir
 * le document (`onStoreError`). `tenantId` non nul restreint au tenant du jeton :
 * une facture d'un autre tenant est introuvable (`null` → 404, pas 403).
 */
export async function loadInvoicePdf(
  client: Queryable,
  invoiceId: string,
  tenantId: string | null,
  onStoreError?: (err: unknown) => void,
): Promise<{ number: string; pdf: Buffer } | null> {
  const base = `SELECT i.number, i.kind, i.snapshot, i.pdf, o.number AS credit_of_number,
            (i.issued_at AT TIME ZONE 'UTC')::date::text AS issued_on
       FROM platform.invoices i LEFT JOIN platform.invoices o ON o.id = i.credit_of
      WHERE i.id = $1`
  const { rows } = tenantId === null
    ? await client.query<InvoicePdfRow>(base, [invoiceId])
    : await client.query<InvoicePdfRow>(`${base} AND i.tenant_id = $2`, [invoiceId, tenantId])
  const row = rows[0]
  if (!row) return null
  if (row.pdf && row.pdf.length > 0) return { number: row.number, pdf: Buffer.from(row.pdf) }
  if (!isSnapshot(row.snapshot)) throw new Error('invalid_snapshot')
  const fne = await certificateOf(invoiceId)
  const pdf = await renderInvoicePdf(row.snapshot, row.number, row.kind, {
    fne,
    creditOfNumber: row.credit_of_number,
    issuedOn: row.issued_on,
  })
  try {
    await client.query(`UPDATE platform.invoices SET pdf = $2 WHERE id = $1 AND pdf IS NULL`, [invoiceId, pdf])
  } catch (err) {
    onStoreError?.(err)
  }
  return { number: row.number, pdf }
}
