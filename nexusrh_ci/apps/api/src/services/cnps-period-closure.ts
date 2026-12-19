/**
 * Clôture des mois d'une période déclarative CNPS (mois ou trimestre).
 *
 * Une déclaration périodique, comme la DISA, ne retient que les bulletins des
 * périodes de paie CLÔTURÉES : une période ouverte n'est pas définitive. Ce
 * module décrit, mois par mois, ce qui sera réellement déclaré, pour que
 * l'écran prévienne AVANT la génération et que l'API refuse (409) une
 * déclaration dont aucun mois n'est clôturé.
 *
 * Module PUR : les ensembles de mois sont lus par les routes (agrégats
 * `FILTER (WHERE pp.status = 'closed')` de la même requête que la génération),
 * de sorte que l'avertissement et le refus ne peuvent pas diverger.
 */

/**
 * - `closed`  : tous les bulletins du mois sont dans une période clôturée ;
 * - `partial` : une partie seulement (les autres seront exclus) ;
 * - `open`    : des bulletins, aucun clôturé (mois entièrement exclu) ;
 * - `none`    : aucun bulletin sur le mois.
 */
export type MonthClosureStatus = 'closed' | 'partial' | 'open' | 'none'

export interface MonthClosure {
  month: string
  status: MonthClosureStatus
}

export interface PeriodClosure {
  months: MonthClosure[]
  /** Nombre de mois de la période (1 en mensuel, 3 en trimestriel). */
  totalMonths: number
  /** Mois entièrement clôturés. */
  closedMonths: string[]
  /** Mois dont une partie des bulletins seulement est clôturée. */
  partialMonths: string[]
  /** Mois avec des bulletins, aucun clôturé : exclus de la déclaration. */
  openMonths: string[]
  /** Mois sans aucun bulletin. */
  emptyMonths: string[]
  /** Au moins un bulletin clôturé : la déclaration peut être générée. */
  anyClosed: boolean
  /** Tous les mois de la période sont entièrement clôturés. */
  complete: boolean
}

/** Code d'erreur (409) : aucun mois de la période n'est clôturé. */
export const NO_CLOSED_PERIOD = 'NO_CLOSED_PERIOD'

/**
 * @param months      mois AAAA-MM de la période, dans l'ordre
 * @param closedSet   mois portant au moins un bulletin de période clôturée
 * @param unclosedSet mois portant au moins un bulletin de période non clôturée
 */
export function periodClosure(
  months: readonly string[],
  closedSet: Iterable<string> | null | undefined,
  unclosedSet: Iterable<string> | null | undefined,
): PeriodClosure {
  const closed = new Set(closedSet ?? [])
  const unclosed = new Set(unclosedSet ?? [])
  const rows: MonthClosure[] = months.map((month) => {
    const c = closed.has(month)
    const u = unclosed.has(month)
    const status: MonthClosureStatus = c && u ? 'partial' : c ? 'closed' : u ? 'open' : 'none'
    return { month, status }
  })
  const pick = (s: MonthClosureStatus) => rows.filter((r) => r.status === s).map((r) => r.month)
  const closedMonths = pick('closed')
  const partialMonths = pick('partial')
  return {
    months: rows,
    totalMonths: rows.length,
    closedMonths,
    partialMonths,
    openMonths: pick('open'),
    emptyMonths: pick('none'),
    anyClosed: closedMonths.length + partialMonths.length > 0,
    complete: rows.length > 0 && closedMonths.length === rows.length,
  }
}

/** Mois AAAA-MM d'un trimestre (1 à 4) de l'année. */
export function quarterMonths(year: number, quarter: number): string[] {
  const out: string[] = []
  for (let m = (quarter - 1) * 3 + 1; m <= quarter * 3; m++) out.push(`${year}-${String(m).padStart(2, '0')}`)
  return out
}

/** Libellé lisible des mois exclus, pour les messages d'erreur de l'API. */
export function closureMessage(c: PeriodClosure): string {
  const missing = [...c.openMonths, ...c.emptyMonths].sort()
  return `Aucun mois de la période n'est clôturé (${missing.join(', ') || 'aucune paie'}) — `
    + 'clôturez la paie avant de générer la déclaration : seuls les bulletins des périodes clôturées sont déclarés'
}
