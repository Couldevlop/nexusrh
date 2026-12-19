/**
 * DASC (EN-GRC-10 v05, récapitulatif préparatoire) — test de CONTENU.
 * Tous les littéraux sont calculés à la main.
 *
 * Exercice 2025, deux salariés, 12 mois de bulletins clôturés :
 *  - A : brut 200 000 — retraite 12 600 (sal.) + 15 400 (pat.) sur 200 000 ;
 *        PF 3 750, AM 562, AT 1 500 sur 75 000 (plafond AM/PF/AT)
 *  - B : brut 4 000 000 — retraite 212 625 + 259 875 sur 3 375 000 (plafond) ;
 *        PF 3 750, AM 562, AT 1 500 sur 75 000. En octobre, bulletin importé
 *        sans lignes : repli floor(assiette × taux) = mêmes montants.
 * Par mois : 512 124 de cotisations (12 600 + 21 212 + 212 625 + 265 687).
 */
import { describe, it, expect } from 'vitest'
import ExcelJS from 'exceljs'
import { CIV_2024 } from './legislation-packs.js'
import { aggregateDisa, type DisaSlipInput } from './disa-export.js'
import { declarationMonthTotals, type ReconDeclaration } from './cnps-reconciliation.js'
import { buildDasc, buildDascXlsx, DASC_FORMAT } from './dasc.js'

const YEAR = 2025
const AT = 0.02
const m = (n: number) => `${YEAR}-${String(n).padStart(2, '0')}`

const lines = (retraiteBase: number, sal: number, retPat: number) => [
  { code: '2000', base: retraiteBase, amount: sal },
  { code: '3000', base: retraiteBase, amount: retPat },
  { code: '3100', base: 75_000, amount: 3_750 },
  { code: '3200', base: 75_000, amount: 562 },
  { code: '3300', base: 75_000, amount: 1_500 },
]

function slip(emp: 'a' | 'b', n: number): DisaSlipInput {
  const isA = emp === 'a'
  return {
    employee_id: emp, first_name: emp, last_name: emp.toUpperCase(), cnps_number: `C-${emp}`,
    birth_date: '1990-01-01', hire_date: '2015-01-01', exit_date: null,
    period_id: `p${n}`, period_status: 'closed', month: m(n),
    gross_salary: isA ? '200000' : '4000000',
    total_cnps_sal: isA ? '12600' : '212625', total_cnps_pat: isA ? '21212' : '265687', its: '0',
    lines: isA ? lines(200_000, 12_600, 15_400) : n === 10 ? [] : lines(3_375_000, 212_625, 259_875),
  }
}

const slips = Array.from({ length: 12 }, (_, i) => i + 1).flatMap((n) => [slip('a', n), slip('b', n)])
const disa = aggregateDisa(slips, CIV_2024, AT, YEAR)
const monthTotals = (...ns: number[]) => JSON.stringify(declarationMonthTotals(
  slips.filter((s) => ns.map(m).includes(s.month)).map((s) => ({
    month: s.month, gross_salary: s.gross_salary, total_cnps_sal: s.total_cnps_sal ?? null,
    total_cnps_pat: s.total_cnps_pat ?? null, lines: s.lines,
  })), CIV_2024))

const quarter = (id: string, q: number, total: number, withTotals = true): ReconDeclaration => {
  const ns = [q * 3 - 2, q * 3 - 1, q * 3]
  return {
    id, period_type: 'quarterly', period_month: null, months: ns.map(m), status: 'submitted',
    masse_salariale: '0', total_cotisations: String(total), monthly_totals: withTotals ? monthTotals(...ns) : null,
  }
}
const monthly = (id: string, n: number, total: number): ReconDeclaration => ({
  id, period_type: 'monthly', period_month: m(n), months: [m(n)], status: 'submitted',
  masse_salariale: '0', total_cotisations: String(total), monthly_totals: monthTotals(n),
})

// Janvier déclaré en mensuel ET dans le T1 ; T2, T3 trimestriels ; T4 non déclaré.
const DECLS = [quarter('q1', 1, 1_536_372), monthly('jan', 1, 512_124), quarter('q2', 2, 1_536_372), quarter('q3', 3, 1_536_372)]
const dasc = buildDasc(YEAR, disa, CIV_2024, AT, DECLS)

describe('DASC — bloc régimes (TOTAL III)', () => {
  it('taux, salaires soumis et cotisations annuelles par régime', () => {
    expect(dasc.format).toBe(DASC_FORMAT)
    expect(dasc.effectif).toBe(2)
    expect(dasc.regimes).toEqual([
      // 150 000 × 12 = 1 800 000 d'assiette AM/PF/AT
      { code: 'AM', label: 'Assurance maternité', taux: 0.0075, salairesSoumis: 1_800_000, cotisations: 13_488 },     // 1 124 × 12
      { code: 'PF', label: 'Prestations familiales', taux: 0.05, salairesSoumis: 1_800_000, cotisations: 90_000 },   // 7 500 × 12
      { code: 'AT', label: 'Accidents du travail', taux: 0.02, salairesSoumis: 1_800_000, cotisations: 36_000 },     // 3 000 × 12
      // 3 575 000 × 12 = 42 900 000 ; (225 225 + 275 275) × 12 = 6 006 000
      { code: 'RETRAITE', label: 'Régime général de retraite', taux: 0.14, salairesSoumis: 42_900_000, cotisations: 6_006_000 },
    ])
    // 13 488 + 90 000 + 36 000 + 6 006 000 = 6 145 488 = 512 124 × 12
    expect(dasc.totals.dues).toBe(6_145_488)
  })
})

describe('DASC — bloc périodes (TOTAL I) et solde', () => {
  it('janvier compté une fois : T1 réduit à février-mars grâce à ses cumuls mensuels', () => {
    expect(dasc.periods.map((p) => [p.label, p.months, p.cotisationsDeclarees])).toEqual([
      ['2025-01', [m(1)], 512_124],
      ['T1 2025', [m(2), m(3)], 1_024_248],   // 1 536 372 − 512 124
      ['T2 2025', [m(4), m(5), m(6)], 1_536_372],
      ['T3 2025', [m(7), m(8), m(9)], 1_536_372],
    ])
    expect(dasc.overlapMonths).toEqual([m(1)])
    expect(dasc.unresolvedOverlapMonths).toEqual([])
    expect(dasc.undeclaredMonths).toEqual([m(10), m(11), m(12)])
  })

  it('TOTAL I 4 609 116 ; IV = III − I = 1 536 372 ; paiements, V et solde à compléter', () => {
    expect(dasc.totals).toEqual({
      declarees: 4_609_116,            // 9 × 512 124
      paiements: null,
      dues: 6_145_488,
      complement: 1_536_372,           // le T4 non déclaré
      resteAPayer: null,
      solde: null,
    })
  })

  it('trimestrielle entièrement couverte par des mensuelles : écartée', () => {
    const d = buildDasc(YEAR, disa, CIV_2024, AT, [
      quarter('q1', 1, 1_536_372), monthly('jan', 1, 512_124), monthly('feb', 2, 512_124), monthly('mar', 3, 512_124),
    ])
    expect(d.periods.map((p) => p.declarationId)).toEqual(['jan', 'feb', 'mar'])
    expect(d.totals.declarees).toBe(1_536_372)
  })

  it('trimestrielle ancienne (sans cumuls) recouverte : double compte signalé, pas masqué', () => {
    const d = buildDasc(YEAR, disa, CIV_2024, AT, [quarter('q1', 1, 1_536_372, false), monthly('jan', 1, 512_124)])
    expect(d.unresolvedOverlapMonths).toEqual([m(1)])
    expect(d.totals.declarees).toBe(2_048_496)
  })
})

describe('DASC — classeur Excel', () => {
  it('blocs du formulaire, totaux en formules avec résultats, mention préparatoire', async () => {
    const buf = await buildDascXlsx(dasc, { name: 'SOTRA', cnpsNumber: 'CI-123', generatedAt: new Date('2026-02-01T00:00:00Z') })
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as ArrayBuffer)
    const ws = wb.getWorksheet('DASC')!
    const rows: unknown[][] = []
    ws.eachRow((r) => rows.push((r.values as unknown[]).slice(1)))
    const find = (label: string) => rows.find((r) => r[0] === label)
    expect(String(rows[1]?.[0])).toContain('RÉCAPITULATIF PRÉPARATOIRE')
    expect(find('N° CNPS employeur')?.[1]).toBe('CI-123')
    expect(find('T1 2025')?.[2]).toBe(1_024_248)
    const cell = (label: string, col: number) => find(label)?.[col] as { formula: string; result: number }
    expect(cell('TOTAL I — cotisations déclarées', 2)).toMatchObject({ result: 4_609_116 })
    expect(cell('TOTAL I — cotisations déclarées', 2).formula).toMatch(/^SUM\(C\d+:C\d+\)$/)
    expect(cell('TOTAL III — cotisations annuelles dues', 3)).toMatchObject({ result: 6_145_488 })
    expect(cell('TOTAL IV = III − I', 3)).toMatchObject({ result: 1_536_372 })
    expect(cell('SOLDE = IV + V', 3).formula).toMatch(/^D\d+\+C\d+$/)
    expect(find('Régime général de retraite')?.slice(1)).toEqual([0.14, 42_900_000, 6_006_000])
    expect(rows.some((r) => String(r[0]).startsWith('Mois sans déclaration périodique : 2025-10, 2025-11, 2025-12'))).toBe(true)
  })
})
