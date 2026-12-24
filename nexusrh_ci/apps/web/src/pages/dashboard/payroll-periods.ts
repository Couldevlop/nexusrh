/**
 * Lecture des périodes de paie pour le tableau de bord.
 *
 * Un groupe multi-filiales a, pour un même mois, une période consolidée et une
 * déclinaison par filiale : ne garder que la période consolidée évite de compter
 * deux fois. Les mois ouverts dont aucun bulletin n'est calculé n'ont pas de
 * montant : les afficher donnerait « 0 FCFA » et une tendance de -100 %.
 */
export interface PayPeriod {
  month: string
  parent_period_id?: string | null
  total_gross: string | null
  total_net: string | null
  total_cnps: string | null
  total_its?: string | null
  employee_count?: number
}

/** Mois réellement calculés, du plus récent au plus ancien, un par mois. */
export function computedPeriods(periods: readonly PayPeriod[]): PayPeriod[] {
  return periods.filter((p) => !p.parent_period_id && parseInt(p.total_gross ?? '0') > 0)
}
