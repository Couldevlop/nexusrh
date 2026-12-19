/**
 * Rapprochement DISA ↔ déclarations périodiques CNPS d'un exercice (P1-2).
 *
 * La DISA (EN-GIC-11) récapitule l'année ; les déclarations mensuelles ou
 * trimestrielles l'ont déjà déclarée par morceaux. La CNPS rapproche les deux :
 * un écart (mois déclaré avant sa clôture, bulletin rectifié après coup,
 * déclaration manquante) se découvre ici avant le dépôt, pas au contrôle.
 *
 * Lecture seule et pure : aucune écriture, aucun accès base. Les montants sont
 * des FCFA entiers ; un écart = DISA − déclaré (positif : la DISA porte plus
 * que ce qui a été déclaré).
 */
import { slipBases, type DisaMonthTotals } from './disa-export.js'
import type { LegislationPack } from './legislation-packs.js'

/** Montants rapprochés d'un mois (ou d'un groupe de mois). */
export interface ReconAmounts {
  brut: number
  amPfAt: number
  retraite: number
  cotisations: number
}

/** Déclaration périodique enregistrée, telle que lue de `cnps_declarations`. */
export interface ReconDeclaration {
  id: string
  period_type: string | null
  period_month: string | null
  months: unknown
  status: string | null
  masse_salariale: string | number | null
  total_cotisations: string | number | null
  /** Cumuls mensuels écrits à la génération ; NULL = déclaration antérieure. */
  monthly_totals: unknown
}

export type ReconMonthStatus = 'ok' | 'gap' | 'missing' | 'legacy' | 'empty'

export interface ReconMonth {
  month: string
  disa: ReconAmounts & { slips: number }
  /** NULL : aucune déclaration, ou déclaration ancienne (sans cumuls mensuels). */
  declared: (ReconAmounts & { slips: number }) | null
  gap: ReconAmounts | null
  status: ReconMonthStatus
  /** Déclaration retenue pour ce mois. */
  declarationId: string | null
  source: 'monthly' | 'quarterly' | null
  /** Mois couvert à la fois par une déclaration mensuelle et une trimestrielle. */
  overlap: boolean
}

/**
 * Déclaration ancienne (générée avant les cumuls mensuels) : comparée à la
 * maille de la déclaration, brut et cotisations seulement — les assiettes ne
 * sont pas connues. `partial` : une partie de ses mois est couverte par une
 * déclaration mensuelle, la comparaison n'est pas faite (elle serait fausse).
 */
export interface ReconLegacyGroup {
  declarationId: string
  months: string[]
  partial: boolean
  disa: { brut: number; cotisations: number }
  declared: { brut: number; cotisations: number }
  gap: { brut: number; cotisations: number } | null
}

export interface DisaReconciliation {
  year: number
  months: ReconMonth[]
  legacy: ReconLegacyGroup[]
  totals: {
    disa: ReconAmounts
    /** Mois comparables seulement (déclaration avec cumuls mensuels). */
    declared: ReconAmounts
    gap: ReconAmounts
  }
  /** Vrai si tous les mois comparables sont à zéro écart et rien ne manque. */
  balanced: boolean
}

const toInt = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseInt(v, 10) : 0
  return Number.isFinite(n) ? Math.round(n) : 0
}

const zero = (): ReconAmounts => ({ brut: 0, amPfAt: 0, retraite: 0, cotisations: 0 })

const add = (a: ReconAmounts, b: ReconAmounts): ReconAmounts => ({
  brut: a.brut + b.brut, amPfAt: a.amPfAt + b.amPfAt,
  retraite: a.retraite + b.retraite, cotisations: a.cotisations + b.cotisations,
})

const sub = (a: ReconAmounts, b: ReconAmounts): ReconAmounts => ({
  brut: a.brut - b.brut, amPfAt: a.amPfAt - b.amPfAt,
  retraite: a.retraite - b.retraite, cotisations: a.cotisations - b.cotisations,
})

const isZero = (a: ReconAmounts) => a.brut === 0 && a.amPfAt === 0 && a.retraite === 0 && a.cotisations === 0

/** Lecture défensive d'un tableau de cumuls mensuels stocké en jsonb. */
export function parseMonthTotals(raw: unknown): DisaMonthTotals[] | null {
  let v: unknown = raw
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw) } catch { return null }
  }
  if (!Array.isArray(v)) return null
  const out: DisaMonthTotals[] = []
  for (const e of v) {
    if (!e || typeof e !== 'object') continue
    const o = e as Record<string, unknown>
    if (typeof o.month !== 'string') continue
    out.push({
      month: o.month, slips: toInt(o.slips), brut: toInt(o.brut),
      amPfAt: toInt(o.amPfAt), retraite: toInt(o.retraite), cotisations: toInt(o.cotisations),
    })
  }
  return out
}

function parseMonths(raw: unknown): string[] {
  let v: unknown = raw
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw) } catch { return [] }
  }
  return Array.isArray(v) ? v.filter((m): m is string => typeof m === 'string') : []
}

/** Bulletin d'une déclaration périodique (détail lu à la génération). */
export interface DeclarationSlipDetail {
  month: string
  gross_salary: string | number | null
  total_cnps_sal: string | number | null
  total_cnps_pat: string | number | null
  lines: unknown
}

/**
 * Cumuls mensuels d'une déclaration périodique, calculés EXACTEMENT comme
 * ceux de la DISA (`slipBases` : assiettes lues des lignes 2000/3100, repli
 * plafonné pour un bulletin importé) — sinon le rapprochement afficherait des
 * écarts de méthode et non de données.
 */
export function declarationMonthTotals(
  details: readonly DeclarationSlipDetail[], pack: LegislationPack,
): DisaMonthTotals[] {
  const byMonth = new Map<string, DisaMonthTotals>()
  for (const d of details) {
    const b = slipBases(d, pack, 0)
    let m = byMonth.get(d.month)
    if (!m) {
      m = { month: d.month, slips: 0, brut: 0, amPfAt: 0, retraite: 0, cotisations: 0 }
      byMonth.set(d.month, m)
    }
    m.slips += 1
    m.brut += b.gross
    m.amPfAt += b.amPfAt
    m.retraite += b.retraite
    m.cotisations += toInt(d.total_cnps_sal) + toInt(d.total_cnps_pat)
  }
  return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month))
}

/** Rapproche la DISA d'un exercice et les déclarations périodiques de l'année. */
export function reconcileDisa(
  year: number, disaMonthly: readonly DisaMonthTotals[], declarations: readonly ReconDeclaration[],
): DisaReconciliation {
  const disaBy = new Map(disaMonthly.map((m) => [m.month, m]))
  const monthsOfYear = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`)

  const monthly = new Map<string, ReconDeclaration>()
  const quarterly = new Map<string, ReconDeclaration>()
  for (const d of declarations) {
    if (d.period_type === 'monthly' && d.period_month) {
      monthly.set(d.period_month, d)
    } else {
      for (const m of parseMonths(d.months)) if (!quarterly.has(m)) quarterly.set(m, d)
    }
  }

  const declTotals = new Map<string, Map<string, DisaMonthTotals> | null>()
  const totalsOf = (d: ReconDeclaration) => {
    if (!declTotals.has(d.id)) {
      const parsed = parseMonthTotals(d.monthly_totals)
      declTotals.set(d.id, parsed ? new Map(parsed.map((m) => [m.month, m])) : null)
    }
    return declTotals.get(d.id) ?? null
  }

  // Mois où chaque déclaration ancienne est retenue (pour les groupes).
  const legacyMonths = new Map<string, string[]>()
  const months: ReconMonth[] = monthsOfYear.map((month) => {
    const dm = disaBy.get(month)
    const disa = { slips: dm?.slips ?? 0, brut: dm?.brut ?? 0, amPfAt: dm?.amPfAt ?? 0, retraite: dm?.retraite ?? 0, cotisations: dm?.cotisations ?? 0 }
    const mDecl = monthly.get(month)
    const qDecl = quarterly.get(month)
    const decl = mDecl ?? qDecl ?? null
    const base = {
      month, disa,
      declarationId: decl?.id ?? null,
      source: mDecl ? 'monthly' as const : qDecl ? 'quarterly' as const : null,
      overlap: Boolean(mDecl && qDecl),
    }
    if (!decl) {
      return { ...base, declared: null, gap: null, status: disa.slips > 0 ? 'missing' as const : 'empty' as const }
    }
    const totals = totalsOf(decl)
    if (!totals) {
      legacyMonths.set(decl.id, [...(legacyMonths.get(decl.id) ?? []), month])
      return { ...base, declared: null, gap: null, status: 'legacy' as const }
    }
    // Mois absent des cumuls : il n'était pas clôturé à la génération → 0 déclaré.
    const t = totals.get(month)
    const declared = { slips: t?.slips ?? 0, brut: t?.brut ?? 0, amPfAt: t?.amPfAt ?? 0, retraite: t?.retraite ?? 0, cotisations: t?.cotisations ?? 0 }
    const gap = sub(disa, declared)
    return { ...base, declared, gap, status: isZero(gap) ? 'ok' as const : 'gap' as const }
  })

  const legacy: ReconLegacyGroup[] = []
  for (const d of declarations) {
    const used = legacyMonths.get(d.id)
    if (!used) continue
    const all = d.period_type === 'monthly' && d.period_month ? [d.period_month] : parseMonths(d.months)
    const partial = all.some((m) => !used.includes(m))
    const disaPart = used.reduce((acc, m) => {
      const x = disaBy.get(m)
      return { brut: acc.brut + (x?.brut ?? 0), cotisations: acc.cotisations + (x?.cotisations ?? 0) }
    }, { brut: 0, cotisations: 0 })
    const declared = { brut: toInt(d.masse_salariale), cotisations: toInt(d.total_cotisations) }
    legacy.push({
      declarationId: d.id, months: used, partial, disa: disaPart, declared,
      gap: partial ? null : { brut: disaPart.brut - declared.brut, cotisations: disaPart.cotisations - declared.cotisations },
    })
  }

  const disaTotal = months.reduce((acc, m) => add(acc, m.disa), zero())
  const comparable = months.filter((m) => m.declared !== null)
  const declaredTotal = comparable.reduce((acc, m) => add(acc, m.declared ?? zero()), zero())
  const comparableDisa = comparable.reduce((acc, m) => add(acc, m.disa), zero())
  const balanced = months.every((m) => m.status === 'ok' || m.status === 'empty')
    && legacy.every((g) => g.gap !== null && g.gap.brut === 0 && g.gap.cotisations === 0)

  return {
    year, months, legacy,
    totals: { disa: disaTotal, declared: declaredTotal, gap: sub(comparableDisa, declaredTotal) },
    balanced,
  }
}
