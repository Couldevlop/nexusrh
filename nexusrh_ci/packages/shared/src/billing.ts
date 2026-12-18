/**
 * Calculs de facturation des abonnements (fonctions pures, sans horloge ni E/S).
 *
 * Partagé entre l'API, le worker (job billing-daily) et le web. Montants en
 * FCFA entiers ; dates au format `YYYY-MM-DD`, arithmétique en UTC.
 */
import { PLAN_OFFER_LIMITS, PLAN_OFFER_TYPES, type PlanOfferType } from './plan-offers.js'

export type BillingCycle = 'annual' | 'quarterly'

export interface EnterpriseTier {
  minEmployees: number
  maxEmployees: number | null
  priceFcfa: number | null
}

export interface PriceGrid {
  starter: number | null
  business: number | null
  public_sector: number | null
  enterpriseTiers: EnterpriseTier[]
}

export interface ResolvedTier {
  planType: PlanOfferType
  tierIndex: number | null
  annualPriceFcfa: number | null
}

export type NoticeKind = 'before' | 'due' | 'after'

function enterpriseTierIndex(employees: number, tiers: EnterpriseTier[]): number | null {
  if (tiers.length === 0) return null
  const idx = tiers.findIndex(
    (t) => employees >= t.minEmployees && (t.maxEmployees === null || employees <= t.maxEmployees),
  )
  if (idx >= 0) return idx
  // Effectif hors de toute plage : au-delà du dernier palier → le dernier, sinon le premier.
  const last = tiers[tiers.length - 1]
  return last !== undefined && employees > last.minEmployees ? tiers.length - 1 : 0
}

function tierByEmployees(employees: number): PlanOfferType {
  if (employees <= PLAN_OFFER_LIMITS.starter.maxEmployees) return 'starter'
  if (employees <= PLAN_OFFER_LIMITS.business.maxEmployees) return 'business'
  return 'enterprise'
}

export function resolveTier(
  activeEmployees: number,
  grid: PriceGrid,
  currentPlan: PlanOfferType | null,
  negotiatedPriceFcfa: number | null,
): ResolvedTier {
  const planType: PlanOfferType =
    currentPlan === 'public_sector' ? 'public_sector'
      : negotiatedPriceFcfa !== null && currentPlan !== null ? currentPlan
        : tierByEmployees(activeEmployees)

  const tierIndex = planType === 'enterprise' ? enterpriseTierIndex(activeEmployees, grid.enterpriseTiers) : null

  let gridPrice: number | null
  if (planType === 'enterprise') {
    gridPrice = tierIndex === null ? null : (grid.enterpriseTiers[tierIndex]?.priceFcfa ?? null)
  } else {
    gridPrice = grid[planType]
  }
  return { planType, tierIndex, annualPriceFcfa: negotiatedPriceFcfa !== null ? negotiatedPriceFcfa : gridPrice }
}

function rank(t: ResolvedTier): number | null {
  if (t.planType === 'public_sector') return null
  if (t.planType === 'starter') return 0
  if (t.planType === 'business') return 1
  return 2 + (t.tierIndex ?? 0)
}

export function isUpgrade(from: ResolvedTier, to: ResolvedTier): boolean {
  const a = rank(from)
  const b = rank(to)
  if (a === null || b === null) return false
  return b > a
}

export function prorateFcfa(oldAnnual: number, newAnnual: number, daysRemaining: number, periodDays: number): number {
  if (periodDays <= 0) return 0
  return Math.max(0, Math.round(((newAnnual - oldAnnual) * daysRemaining) / periodDays))
}

export function quarterlyInstallments(annualFcfa: number, surchargePct: number): [number, number, number, number] {
  const total = Math.round(annualFcfa * (1 + surchargePct / 100))
  const part = Math.round(total / 4)
  return [part, part, part, total - 3 * part]
}

const MS_DAY = 86_400_000

function parseIso(iso: string): { y: number; m: number; d: number } {
  const [y = NaN, m = NaN, d = NaN] = iso.split('-').map(Number)
  return { y, m, d }
}

function toIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function lastDayOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

function addMonths(iso: string, months: number): string {
  const { y, m, d } = parseIso(iso)
  const total = y * 12 + (m - 1) + months
  const ny = Math.floor(total / 12)
  const nm = (total % 12) + 1
  const nd = Math.min(d, lastDayOfMonth(ny, nm))
  return toIso(Date.UTC(ny, nm - 1, nd))
}

export function addYears(isoDate: string, n: number): string {
  return addMonths(isoDate, n * 12)
}

export function addDays(isoDate: string, n: number): string {
  const { y, m, d } = parseIso(isoDate)
  return toIso(Date.UTC(y, m - 1, d) + n * MS_DAY)
}

export function daysBetween(fromIso: string, toIso_: string): number {
  const a = parseIso(fromIso)
  const b = parseIso(toIso_)
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / MS_DAY)
}

export function quarterStarts(periodStart: string): [string, string, string, string] {
  return [periodStart, addMonths(periodStart, 3), addMonths(periodStart, 6), addMonths(periodStart, 9)]
}

export function formatInvoiceNumber(kind: 'invoice' | 'credit_note', year: number, seq: number): string {
  return `${kind === 'invoice' ? 'NX' : 'AV'}-${year}-${String(seq).padStart(4, '0')}`
}

/**
 * Rappel à envoyer : le palier atteint le plus avancé (seuil, pas égalité),
 * s'il n'a pas déjà été envoyé. Un palier antérieur sauté n'est jamais rejoué.
 */
export function dueNotice(
  dueDate: string,
  today: string,
  beforeDays: number,
  afterDays: number,
  alreadySent: readonly NoticeKind[],
): NoticeKind | null {
  const thresholds: Array<[NoticeKind, string]> = [
    ['before', addDays(dueDate, -beforeDays)],
    ['due', dueDate],
    ['after', addDays(dueDate, afterDays)],
  ]
  let reached: NoticeKind | null = null
  for (const [kind, date] of thresholds) {
    if (date <= today) reached = kind
  }
  if (reached === null || alreadySent.includes(reached)) return null
  return reached
}

export function lockOn(dueDate: string, graceDays: number): string {
  return addDays(dueDate, graceDays)
}

/**
 * Délai de grâce applicable avant le verrouillage pour une facture due.
 * 0 pour la facture `first` née d'une fin d'essai — reconnue à son échéance égale
 * au début de période (l'activation hors essai, elle, fixe l'échéance à
 * aujourd'hui + grâce) — sinon `graceDays` (`billing_lock_grace_days`).
 */
export function lockGraceFor(reason: string, dueDate: string, periodStart: string, graceDays: number): number {
  return reason === 'first' && dueDate === periodStart ? 0 : graceDays
}

/**
 * Plan courant servant au classement. Celui de l'abonnement fait foi ; s'il est
 * absent (tenants migrés : `subscriptions.plan_type` NULL), un tenant créé en
 * secteur public le reste — il n'est JAMAIS reclassé au comptage des salariés.
 * Partagé entre `/activate` (API) et la conversion d'essai du worker.
 */
export function billingPlanOf(subPlan: string | null, tenantPlan: string | null): PlanOfferType | null {
  if (subPlan !== null && (PLAN_OFFER_TYPES as readonly string[]).includes(subPlan)) return subPlan as PlanOfferType
  return tenantPlan === 'public_sector' ? 'public_sector' : null
}

export interface FirstInvoiceSchedule {
  periodStart: string
  dueDate: string
}

/**
 * Début de période et échéance de la PREMIÈRE facture d'un abonnement.
 *
 * Essai encore en cours (`trialEnd` strictement après aujourd'hui) : la période
 * démarre à la fin de l'essai, échéance le même jour. Essai absent ou déjà échu :
 * la période démarre aujourd'hui — jamais rétroactive — avec une échéance à
 * aujourd'hui + `lockGraceDays`, pour qu'une conversion tardive ne verrouille
 * pas le tenant dès son émission. Règle unique de `/activate` et du worker.
 */
export function firstInvoiceSchedule(today: string, trialEnd: string | null, lockGraceDays: number): FirstInvoiceSchedule {
  if (trialEnd !== null && trialEnd > today) return { periodStart: trialEnd, dueDate: trialEnd }
  return { periodStart: today, dueDate: addDays(today, lockGraceDays) }
}
