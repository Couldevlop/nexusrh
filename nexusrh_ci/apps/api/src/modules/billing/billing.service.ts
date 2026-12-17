/**
 * Facturation des abonnements — lectures communes (API).
 *
 * Toutes les tables vivent dans `platform`. Le SEUL accès au schéma d'un tenant
 * est le comptage des salariés actifs, après validation stricte du nom de schéma
 * (jamais d'interpolation d'une valeur non contrôlée — OWASP A03).
 */
import type { Pool } from 'pg'
import { lockOn, type PriceGrid } from '@nexusrhci/shared/billing'
import type { Queryable } from '@nexusrhci/shared/billing-store'
import { listEnterpriseTiers, listPlanOffers } from '../platform/plan-offers.service.js'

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
    `SELECT COUNT(*)::int AS n FROM "${schemaName}".employees WHERE status = 'active'`,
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

/**
 * Date à partir de laquelle une facture due verrouille le tenant.
 * Grâce applicable : 0 pour la facture `first` née d'une fin d'essai — reconnue
 * à son échéance égale au début de période (l'activation hors essai, elle, fixe
 * l'échéance à aujourd'hui + grâce) — sinon `billing_lock_grace_days`.
 */
export function invoiceLockDate(
  inv: { reason: string; period_start: string; due_date: string },
  lockGraceDays: number,
): string {
  const trialFirst = inv.reason === 'first' && inv.due_date === inv.period_start
  return lockOn(inv.due_date, trialFirst ? 0 : lockGraceDays)
}
