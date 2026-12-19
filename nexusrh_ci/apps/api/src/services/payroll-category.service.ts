/**
 * Paie réelle × grille des catégories : entrée « ancienneté » du moteur et
 * anomalies de clôture (salaire sous le minimum catégoriel, minimum non
 * renseigné, prime d'ancienneté saisie à la main…). Fonctions pures : la
 * grille est lue UNE fois par lot (`loadTenantCategorySettings`).
 */
import type { LegislationPack } from './legislation-packs.js'
import type { PayrollResult } from './payroll-engine-ci.js'
import type { ProfessionalCategory } from './professional-categories.service.js'
import type { SeniorityPayrollInput } from './seniority.js'
import { checkCategoryMinimum, seniorityCategoryMinimum } from './category-minimum.service.js'

export type PayrollCategoryAnomalyCode =
  | 'below_category_minimum'
  | 'category_minimum_missing'
  | 'seniority_manual_override'
  | 'seniority_hire_date_missing'
  | 'seniority_rule_to_confirm'

export interface PayrollCategoryAnomaly {
  employeeId: string
  name: string
  code: PayrollCategoryAnomalyCode
  message: string
}

export interface PayrollCategoryEmployee {
  id: string
  first_name?: string | null
  last_name?: string | null
  base_salary: string | number | null
  hire_date: string | null
  professional_category?: string | null
  weekly_hours?: string | number | null
}

/** Entrée du moteur pour la prime d'ancienneté automatique. */
export function payrollSeniorityInput(
  emp: PayrollCategoryEmployee, month: string, grid: readonly ProfessionalCategory[],
  pack: Pick<LegislationPack, 'leaveRules' | 'countryCode'>,
): SeniorityPayrollInput {
  return {
    hireDate: emp.hire_date ? String(emp.hire_date).slice(0, 10) : null,
    payMonth: month,
    categoryMinimum: seniorityCategoryMinimum(emp, grid, pack),
  }
}

const money = (n: number): string => new Intl.NumberFormat('fr-FR').format(n).replace(/\u202F|\u00A0/g, ' ')

/** Anomalies d'un bulletin calculé (non bloquantes, listées à la clôture). */
export function payrollCategoryAnomalies(
  emp: PayrollCategoryEmployee,
  result: Pick<PayrollResult, 'seniority'>,
  grid: readonly ProfessionalCategory[],
  pack: Pick<LegislationPack, 'leaveRules' | 'countryCode' | 'currency'>,
): PayrollCategoryAnomaly[] {
  const name = [emp.first_name, emp.last_name].filter(Boolean).join(' ').trim() || emp.id
  const out: PayrollCategoryAnomaly[] = []
  const add = (code: PayrollCategoryAnomalyCode, message: string) => out.push({ employeeId: emp.id, name, code, message })
  const check = checkCategoryMinimum({
    baseSalary: Number(emp.base_salary ?? 0), weeklyHours: emp.weekly_hours ?? null,
    category: emp.professional_category ?? null, grid, pack,
  })
  if (check.status === 'below' && check.required !== null) {
    add('below_category_minimum', `Salaire de base inférieur au minimum catégoriel (${check.categoryLabel ?? 'catégorie'} : `
      + `${money(check.required)} ${pack.currency}, manque ${money(check.shortfall)}).`)
  }
  const s = result.seniority
  if (s) {
    for (const a of s.anomalies) {
      if (a === 'category_minimum_missing') {
        add(a, `Minimum catégoriel non renseigné : prime d'ancienneté calculée sur le SMIG (${money(s.base)} ${pack.currency}).`)
      } else if (a === 'seniority_manual_override') {
        add(a, `Prime d'ancienneté saisie à la main (${money(s.amount)} ${pack.currency}) au lieu du calcul (${money(s.computedAmount)} ${pack.currency}).`)
      } else if (a === 'seniority_hire_date_missing') {
        add(a, "Date d'embauche absente ou illisible : prime d'ancienneté non calculée.")
      } else {
        add(a, `Prime d'ancienneté non versée d'office : règle du pays à confirmer sur texte officiel (${s.legalSource}). Montant calculé ${money(s.computedAmount)} ${pack.currency} : à saisir à la main si elle s'applique.`)
      }
    }
  }
  return out
}
