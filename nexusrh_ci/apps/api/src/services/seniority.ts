/**
 * Ancienneté — briques de calcul pures, partagées par le simulateur
 * (payroll-simulator.service) et le moteur de paie (payroll-engine-ci).
 * Fichier sans dépendance vers l'un ou l'autre : le simulateur importe déjà le
 * moteur, un import inverse serait circulaire.
 */
import type { SeniorityBonusRule } from './legislation-packs.js'

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MONTH_RE = /^(\d{4})-(\d{2})$/

/** Années et mois révolus entre l'embauche et le dernier jour du mois de paie. */
export function completedYears(hireDate: string, payMonth: string): { years: number; months: number } {
  const h = DATE_RE.exec(hireDate)
  const p = MONTH_RE.exec(payMonth)
  if (!h || !p) throw new RangeError('Format de date invalide (attendu AAAA-MM-JJ / AAAA-MM)')
  const hy = Number(h[1]), hm = Number(h[2]), hd = Number(h[3])
  const py = Number(p[1]), pm = Number(p[2])
  if (pm < 1 || pm > 12 || hm < 1 || hm > 12) throw new RangeError('Mois invalide (attendu 1 à 12)')
  if (hd < 1 || hd > new Date(Date.UTC(hy, hm, 0)).getUTCDate()) {
    throw new RangeError("Date d'embauche inexistante")
  }
  // Évalué au dernier jour du mois de paie : le jour anniversaire est toujours
  // atteint (un 29 février en année non bissextile compte le 28), donc seul
  // l'écart de mois civils compte.
  const total = (py - hy) * 12 + (pm - hm)
  if (total < 0) {
    throw new RangeError("La date d'embauche est postérieure à la fin du mois de paie")
  }
  return { years: Math.floor(total / 12), months: total % 12 }
}

/** Taux d'ancienneté pour un nombre d'années révolues. */
export function seniorityRate(rule: SeniorityBonusRule, years: number): number {
  const steps = rule.steps
  let idx = -1
  for (let i = 0; i < steps.length; i++) {
    if (years >= steps[i]!.years) idx = i
  }
  if (idx < 0) return 0
  const step = steps[idx]!
  let rate = step.rate
  if (idx === steps.length - 1) rate += rule.incrementPerYear * (years - step.years)
  if (rule.maxRate !== null) rate = Math.min(rate, rule.maxRate)
  return Math.round(rate * 10000) / 10000
}

/**
 * Entrée du calcul automatique de la prime d'ancienneté en paie réelle
 * (`PayrollContext.seniority`). Absente = comportement historique : la prime
 * n'existe que si un élément variable PRIME_ANCIENNETE est saisi.
 */
export interface SeniorityPayrollInput {
  /** Date d'embauche AAAA-MM-JJ (NULL = inconnue → aucune prime, anomalie). */
  hireDate: string | null
  /** Mois de paie AAAA-MM : l'ancienneté s'apprécie au dernier jour du mois. */
  payMonth: string
  /**
   * Minimum de la catégorie du salarié, déjà rapporté à son temps de travail
   * (FCFA entier). NULL = catégorie absente de la grille ou sans minimum : la
   * base retombe sur le SMIG du pack, avec une anomalie.
   */
  categoryMinimum: number | null
}

export type SeniorityAnomalyCode =
  /** Catégorie sans minimum dans la grille du tenant : base = SMIG du pack. */
  | 'category_minimum_missing'
  /** Élément variable saisi pour le mois : il prime sur le calcul (dérogation tracée). */
  | 'seniority_manual_override'
  /** Date d'embauche absente ou illisible : aucune prime calculée. */
  | 'seniority_hire_date_missing'
  /** Règle du pack à confirmer sur texte officiel (confidence `to_confirm`). */
  | 'seniority_rule_to_confirm'

export interface SeniorityPayrollOutcome {
  /** rule = calculée ; manual = élément variable saisi ; none = rien à payer ou calcul impossible. */
  source: 'rule' | 'manual' | 'none'
  years: number
  rate: number
  /** Assiette retenue (mois complet). */
  base: number
  baseSource: 'category_minimum' | 'smig_fallback' | 'base_salary'
  /** Montant de la règle pour un mois complet. */
  fullAmount: number
  /** Montant de la règle après prorata des jours (= ligne 1100 si source = rule). */
  computedAmount: number
  /** Montant porté au bulletin (saisie manuelle si elle existe). */
  amount: number
  legalSource: string
  confidence: SeniorityBonusRule['confidence']
  anomalies: SeniorityAnomalyCode[]
}

/**
 * Prime d'ancienneté du mois selon la règle du pack.
 *
 *  - assiette : minimum catégoriel (`base: 'category_minimum'`, CCI CI art. 55)
 *    ou salaire de base (`base: 'base_salary'`) ; minimum inconnu → SMIG du
 *    pack, signalé ;
 *  - taux : années révolues au dernier jour du mois de paie ;
 *  - prorata : même formule que le salaire de base du moteur
 *    (`floor(montant × jours travaillés / jours ouvrables)`), pour une entrée,
 *    une sortie ou une absence en cours de mois ;
 *  - un montant manuel (> 0) prime toujours sur le calcul.
 *
 * Ne lève jamais : une date inexploitable rend `source: 'none'` et une
 * anomalie (la clôture de paie n'est pas transactionnelle, une exception au
 * milieu du lot laisserait des bulletins à moitié écrits).
 */
export function computeAutomaticSeniority(input: {
  rule: SeniorityBonusRule
  seniority: SeniorityPayrollInput
  baseSalary: number
  smig: number
  workedDays: number
  workingDaysMonth: number
  manualAmount: number | undefined
}): SeniorityPayrollOutcome {
  const { rule, seniority, baseSalary, smig, workedDays, workingDaysMonth, manualAmount } = input
  const anomalies: SeniorityAnomalyCode[] = []
  let baseSource: SeniorityPayrollOutcome['baseSource']
  let base: number
  if (rule.base === 'base_salary') {
    baseSource = 'base_salary'
    base = Math.max(0, Math.floor(baseSalary))
  } else if (seniority.categoryMinimum !== null && seniority.categoryMinimum > 0) {
    baseSource = 'category_minimum'
    base = Math.floor(seniority.categoryMinimum)
  } else {
    baseSource = 'smig_fallback'
    base = Math.max(0, Math.floor(smig))
    anomalies.push('category_minimum_missing')
  }

  let years = 0
  let readable = false
  if (seniority.hireDate) {
    try {
      years = completedYears(seniority.hireDate.slice(0, 10), seniority.payMonth).years
      readable = true
    } catch { readable = false }
  }
  if (!readable) anomalies.push('seniority_hire_date_missing')

  const rate = readable ? seniorityRate(rule, years) : 0
  const fullAmount = Math.round(rate * base)
  const computedAmount = workingDaysMonth > 0 && workedDays < workingDaysMonth
    ? Math.floor(fullAmount * (Math.max(0, workedDays) / workingDaysMonth))
    : fullAmount
  if (rule.confidence === 'to_confirm' && computedAmount > 0) anomalies.push('seniority_rule_to_confirm')

  const manual = manualAmount !== undefined && manualAmount > 0 ? Math.floor(manualAmount) : null
  if (manual !== null) anomalies.push('seniority_manual_override')
  // Règle non confirmée sur texte officiel : la prime est CALCULÉE et signalée,
  // mais jamais versée d'office (la paie ne verse pas d'argent sur une règle
  // non vérifiée). Le RH la saisit à la main s'il l'applique.
  const payable = rule.confidence === 'confirmed'
  const source: SeniorityPayrollOutcome['source'] = manual !== null ? 'manual' : payable && computedAmount > 0 ? 'rule' : 'none'
  return {
    source, years, rate, base, baseSource, fullAmount, computedAmount,
    amount: manual ?? (payable ? computedAmount : 0),
    legalSource: rule.source, confidence: rule.confidence,
    // Base SMIG signalée seulement si elle sert : sans ancienneté suffisante, rien à signaler.
    anomalies: anomalies.filter(a => a !== 'category_minimum_missing' || computedAmount > 0),
  }
}
