/**
 * Rapprochement DISA ↔ déclarations périodiques (P1-2) — test de CONTENU.
 * Tous les littéraux sont calculés à la main (détail en commentaire).
 *
 * Deux salariés, exercice 2025, bulletins aux lignes CNPS explicites :
 *  - A : brut 200 000 → assiette retraite 200 000, AM/PF/AT 75 000 (plafond)
 *        cotisations sal. 12 600 (6,3 %) ; pat. 15 400 + 3 750 + 562 + 1 500 = 21 212
 *  - B : brut 4 000 000 → retraite 3 375 000 (plafond), AM/PF/AT 75 000
 *        cotisations sal. 212 625 ; pat. 259 875 + 3 750 + 562 + 1 500 = 265 687
 * Un mois : brut 4 200 000 · AM/PF/AT 150 000 · retraite 3 575 000 ·
 *           cotisations 12 600 + 21 212 + 212 625 + 265 687 = 512 124.
 */
import { describe, it, expect } from 'vitest'
import { CIV_2024 } from './legislation-packs.js'
import { aggregateDisa, type DisaSlipInput } from './disa-export.js'
import {
  declarationMonthTotals, reconcileDisa, parseMonthTotals,
  type DeclarationSlipDetail, type ReconDeclaration,
} from './cnps-reconciliation.js'

const YEAR = 2025
const m = (n: number) => `${YEAR}-${String(n).padStart(2, '0')}`

function linesFor(gross: number, retraiteBase: number, sal: number, retPat: number) {
  return [
    { code: '2000', base: retraiteBase, amount: sal },
    { code: '3000', base: retraiteBase, amount: retPat },
    { code: '3100', base: 75_000, amount: 3_750 },
    { code: '3200', base: 75_000, amount: 562 },
    { code: '3300', base: 75_000, amount: 1_500 },
  ].map((l) => ({ ...l, gross }))
}

interface Slip { emp: 'a' | 'b'; month: string; gross: number; lines: unknown; sal: number; pat: number }

const slipA = (month: string): Slip => ({ emp: 'a', month, gross: 200_000, lines: linesFor(200_000, 200_000, 12_600, 15_400), sal: 12_600, pat: 21_212 })
const slipB = (month: string, imported = false): Slip => ({
  emp: 'b', month, gross: 4_000_000,
  lines: imported ? [] : linesFor(4_000_000, 3_375_000, 212_625, 259_875), sal: 212_625, pat: 265_687,
})

// Bulletins définitifs de l'exercice ; celui de B en octobre est importé (sans
// lignes) : assiettes recalculées min(brut, plafond) = 75 000 et 3 375 000.
const finalSlips: Slip[] = Array.from({ length: 12 }, (_, i) => i + 1).flatMap((n) => [slipA(m(n)), slipB(m(n), n === 10)])

const toDisa = (s: Slip): DisaSlipInput => ({
  employee_id: s.emp, first_name: s.emp, last_name: s.emp.toUpperCase(), cnps_number: `C-${s.emp}`,
  birth_date: '1990-01-01', hire_date: '2015-01-01', exit_date: null,
  period_id: `p-${s.month}`, period_status: 'closed', month: s.month,
  gross_salary: String(s.gross), total_cnps_sal: String(s.sal), total_cnps_pat: String(s.pat), its: '0',
  lines: s.lines,
})
const toDetail = (s: Slip): DeclarationSlipDetail => ({
  month: s.month, gross_salary: String(s.gross), total_cnps_sal: String(s.sal), total_cnps_pat: String(s.pat), lines: s.lines,
})

const disa = aggregateDisa(finalSlips.map(toDisa), CIV_2024, 0.02, YEAR)
const totalsFor = (slips: Slip[]) => JSON.stringify(declarationMonthTotals(slips.map(toDetail), CIV_2024))
const inMonths = (...ns: number[]) => finalSlips.filter((s) => ns.map(m).includes(s.month))

// Bulletin d'août de A tel qu'il était à la génération de la déclaration T3,
// rectifié ensuite (brut 190 000 → 200 000) : sal. 11 970 ; pat. 14 630 + 5 812 = 20 442.
const augBefore: Slip = { emp: 'a', month: m(8), gross: 190_000, lines: linesFor(190_000, 190_000, 11_970, 14_630), sal: 11_970, pat: 20_442 }

const DECLS: ReconDeclaration[] = [
  // T1 : conforme
  { id: 'q1', period_type: 'quarterly', period_month: null, months: [m(1), m(2), m(3)], status: 'submitted',
    masse_salariale: '12600000', total_cotisations: '1536372', monthly_totals: totalsFor(inMonths(1, 2, 3)) },
  // T2 : générée AVANT la clôture de juin → juin absent des cumuls
  { id: 'q2', period_type: 'quarterly', period_month: null, months: [m(4), m(5), m(6)], status: 'submitted',
    masse_salariale: '8400000', total_cotisations: '1024248', monthly_totals: totalsFor(inMonths(4, 5)) },
  // Juillet déclaré deux fois (mensuel + T3) : le mensuel est retenu, jamais la somme
  { id: 'jul', period_type: 'monthly', period_month: m(7), months: [m(7)], status: 'submitted',
    masse_salariale: '4200000', total_cotisations: '512124', monthly_totals: totalsFor(inMonths(7)) },
  { id: 'q3', period_type: 'quarterly', period_month: null, months: [m(7), m(8), m(9)], status: 'draft',
    masse_salariale: '12590000', total_cotisations: '1534972',
    monthly_totals: totalsFor([...inMonths(7, 9), augBefore, slipB(m(8))]) },
  // T4 : déclaration ancienne, sans cumuls mensuels (et en jsonb nul)
  { id: 'q4', period_type: 'quarterly', period_month: null, months: JSON.stringify([m(10), m(11), m(12)]), status: 'submitted',
    masse_salariale: '12600000', total_cotisations: '1536372', monthly_totals: null },
]

const r = reconcileDisa(YEAR, disa.monthly, DECLS)
const byMonth = (n: number) => r.months.find((x) => x.month === m(n))!

describe('Rapprochement — cumuls DISA par mois', () => {
  it('chaque mois : 2 bulletins, 4 200 000 brut, 150 000 AM/PF/AT, 3 575 000 retraite, 512 124 cotisations', () => {
    for (let n = 1; n <= 12; n++) {
      expect(byMonth(n).disa).toEqual({ slips: 2, brut: 4_200_000, amPfAt: 150_000, retraite: 3_575_000, cotisations: 512_124 })
    }
  })
})

describe('Rapprochement — mois par mois', () => {
  it('T1 conforme : écart nul', () => {
    for (const n of [1, 2, 3]) {
      expect(byMonth(n)).toMatchObject({ status: 'ok', source: 'quarterly', declarationId: 'q1', overlap: false })
      expect(byMonth(n).gap).toEqual({ brut: 0, amPfAt: 0, retraite: 0, cotisations: 0 })
    }
  })

  it('juin, non clôturé à la génération du T2 : tout le mois en écart', () => {
    expect(byMonth(6).declared).toEqual({ slips: 0, brut: 0, amPfAt: 0, retraite: 0, cotisations: 0 })
    expect(byMonth(6).gap).toEqual({ brut: 4_200_000, amPfAt: 150_000, retraite: 3_575_000, cotisations: 512_124 })
    expect(byMonth(6).status).toBe('gap')
    expect(byMonth(5).status).toBe('ok')
  })

  it('juillet déclaré en mensuel ET en trimestriel : chevauchement signalé, mensuel retenu, jamais additionné', () => {
    expect(byMonth(7)).toMatchObject({ source: 'monthly', declarationId: 'jul', overlap: true, status: 'ok' })
    expect(byMonth(7).declared?.brut).toBe(4_200_000)
  })

  it('août rectifié après la déclaration : 10 000 de brut et de retraite, 1 400 de cotisations', () => {
    // DISA 512 124 − déclaré (11 970 + 20 442 + 212 625 + 265 687 = 510 724) = 1 400
    expect(byMonth(8).gap).toEqual({ brut: 10_000, amPfAt: 0, retraite: 10_000, cotisations: 1_400 })
    expect(byMonth(8)).toMatchObject({ status: 'gap', source: 'quarterly', declarationId: 'q3', overlap: false })
  })

  it('T4 ancien : mois en « legacy », assiettes non comparées', () => {
    for (const n of [10, 11, 12]) {
      expect(byMonth(n)).toMatchObject({ status: 'legacy', declared: null, gap: null, declarationId: 'q4' })
    }
  })

  it('octobre : bulletin importé sans lignes, assiettes recalculées identiques des deux côtés', () => {
    const oct = declarationMonthTotals(inMonths(10).map(toDetail), CIV_2024)
    expect(oct).toEqual([{ month: m(10), slips: 2, brut: 4_200_000, amPfAt: 150_000, retraite: 3_575_000, cotisations: 512_124 }])
  })
})

describe('Rapprochement — déclaration ancienne comparée à sa maille', () => {
  it('T4 : brut 12 600 000 et cotisations 1 536 372 des deux côtés → écart nul', () => {
    expect(r.legacy).toEqual([{
      declarationId: 'q4', months: [m(10), m(11), m(12)], partial: false,
      disa: { brut: 12_600_000, cotisations: 1_536_372 },
      declared: { brut: 12_600_000, cotisations: 1_536_372 },
      gap: { brut: 0, cotisations: 0 },
    }])
  })

  it('ancienne trimestrielle en partie couverte par une mensuelle : pas de comparaison (partial)', () => {
    const rr = reconcileDisa(YEAR, disa.monthly, [
      { ...DECLS[4]!, id: 'old', months: [m(1), m(2), m(3)] },
      { id: 'jan', period_type: 'monthly', period_month: m(1), months: [m(1)], status: 'draft',
        masse_salariale: '4200000', total_cotisations: '512124', monthly_totals: totalsFor(inMonths(1)) },
    ])
    expect(rr.legacy).toEqual([expect.objectContaining({ declarationId: 'old', months: [m(2), m(3)], partial: true, gap: null })])
    expect(rr.months.find((x) => x.month === m(1))).toMatchObject({ status: 'ok', overlap: true })
  })
})

describe('Rapprochement — totaux', () => {
  it('DISA 50 400 000 ; comparables T1–T3 : 37 800 000 contre 33 590 000 déclarés → 4 210 000', () => {
    expect(r.totals.disa.brut).toBe(50_400_000)
    // 9 mois × 4 200 000 = 37 800 000 ; déclaré = 37 800 000 − 4 200 000 (juin) − 10 000 (août)
    expect(r.totals.declared.brut).toBe(33_590_000)
    expect(r.totals.gap).toEqual({
      brut: 4_210_000, amPfAt: 150_000, retraite: 3_585_000, cotisations: 513_524,
    })
    expect(r.balanced).toBe(false)
  })

  it('mois sans déclaration : « missing » ; mois vide : « empty » ; tout conforme → balanced', () => {
    const rr = reconcileDisa(YEAR, disa.monthly.filter((x) => x.month <= m(2)), [DECLS[0]!])
    expect(rr.months.find((x) => x.month === m(3))).toMatchObject({ status: 'gap' })
    const ok = reconcileDisa(YEAR, disa.monthly.filter((x) => x.month <= m(3)), [DECLS[0]!])
    expect(ok.balanced).toBe(true)
    expect(ok.months.find((x) => x.month === m(4))).toMatchObject({ status: 'empty', declared: null })
    const missing = reconcileDisa(YEAR, disa.monthly, [DECLS[0]!])
    expect(missing.months.find((x) => x.month === m(4))).toMatchObject({ status: 'missing', declarationId: null })
    expect(missing.balanced).toBe(false)
  })
})

describe('parseMonthTotals', () => {
  it('jsonb texte, tableau, valeurs invalides', () => {
    expect(parseMonthTotals(null)).toBeNull()
    expect(parseMonthTotals('pas du json')).toBeNull()
    expect(parseMonthTotals({})).toBeNull()
    expect(parseMonthTotals('[{"month":"2025-01","slips":"2","brut":10}]')).toEqual([
      { month: '2025-01', slips: 2, brut: 10, amPfAt: 0, retraite: 0, cotisations: 0 },
    ])
    expect(parseMonthTotals([null, { brut: 1 }])).toEqual([])
  })
})
