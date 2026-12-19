/**
 * Prime d'ancienneté automatique (rubrique 1100) en paie réelle.
 *
 * Valeurs attendues calculées à la main à partir de la règle du pack CIV-2024
 * (CCI 1977 art. 55 : 2 % à 2 ans révolus, +1 % par année, plafond 25 %,
 * assiette = minimum de la catégorie du salarié).
 */
import { describe, it, expect } from 'vitest'
import { calculatePayrollCI, type PayrollContext } from './payroll-engine-ci.js'
import { BEN_2024, CIV_2024, type LegislationPack } from './legislation-packs.js'
import { computeAutomaticSeniority } from './seniority.js'

const base = (over: Partial<PayrollContext> = {}): PayrollContext => ({
  baseSalary: 200_000, workedDays: 26, workingDaysMonth: 26, atRate: 0.02,
  maritalStatus: 'single', childrenCount: 0, variableElements: {},
  ...over,
})
const line = (ctx: PayrollContext, code: string): number | undefined =>
  calculatePayrollCI(ctx).lines.find(l => l.code === code)?.amount

describe('Sans entrée `seniority` : comportement historique inchangé', () => {
  it('aucune ligne 1100 sans élément variable', () => {
    const r = calculatePayrollCI(base())
    expect(r.lines.find(l => l.code === '1100')).toBeUndefined()
    expect(r.seniority).toBeUndefined()
  })
  it('l’élément variable saisi reste porté tel quel', () => {
    expect(line(base({ variableElements: { PRIME_ANCIENNETE: 15_000 } }), '1100')).toBe(15_000)
  })
})

describe('Calcul automatique (CIV-2024, assiette = minimum catégoriel)', () => {
  const seniority = { hireDate: '2020-03-15', payMonth: '2026-11', categoryMinimum: 100_000 }

  it('6 ans révolus → 6 % de 100 000 = 6 000', () => {
    const r = calculatePayrollCI(base({ seniority }))
    expect(r.lines.find(l => l.code === '1100')?.amount).toBe(6_000)
    expect(r.seniority).toMatchObject({ source: 'rule', years: 6, rate: 0.06, base: 100_000, baseSource: 'category_minimum', amount: 6_000, anomalies: [] })
    // Soumise CNPS + ITS comme une saisie manuelle : brut 206 000.
    expect(r.grossSalary).toBe(206_000)
    expect(r.cnpsRetraiteSal).toBe(12_978)
    expect(r.its).toBe(20_960)
  })

  it('frontière des 2 ans : 24 mois révolus → 2 %, 23 mois → rien', () => {
    expect(line(base({ seniority: { ...seniority, hireDate: '2024-11-30' } }), '1100')).toBe(2_000)
    const r = calculatePayrollCI(base({ seniority: { ...seniority, hireDate: '2024-12-01' } }))
    expect(r.lines.find(l => l.code === '1100')).toBeUndefined()
    expect(r.seniority).toMatchObject({ source: 'none', years: 1, rate: 0, amount: 0 })
  })

  it('plafond de 25 % (36 ans d’ancienneté)', () => {
    expect(line(base({ seniority: { ...seniority, hireDate: '1990-01-01' } }), '1100')).toBe(25_000)
  })

  it('prorata identique au salaire de base (13 jours sur 26)', () => {
    const r = calculatePayrollCI(base({ workedDays: 13, seniority }))
    expect(r.lines.find(l => l.code === '1000')?.amount).toBe(100_000)
    expect(r.lines.find(l => l.code === '1100')?.amount).toBe(3_000)
    expect(r.seniority?.fullAmount).toBe(6_000)
  })

  it('prorata arrondi à l’entier inférieur : 6 000 × 7/23 = 1 826,08 → 1 826', () => {
    expect(line(base({ workedDays: 7, workingDaysMonth: 23, seniority }), '1100')).toBe(1_826)
  })

  it('un PRIME_ANCIENNETE saisi prime sur le calcul, dérogation tracée', () => {
    const r = calculatePayrollCI(base({ seniority, variableElements: { PRIME_ANCIENNETE: 10_000 } }))
    expect(r.lines.find(l => l.code === '1100')?.amount).toBe(10_000)
    expect(r.seniority).toMatchObject({ source: 'manual', computedAmount: 6_000, amount: 10_000 })
    expect(r.seniority?.anomalies).toContain('seniority_manual_override')
  })

  it('un PRIME_ANCIENNETE à 0 n’est pas une saisie : le calcul s’applique', () => {
    expect(line(base({ seniority, variableElements: { PRIME_ANCIENNETE: 0 } }), '1100')).toBe(6_000)
  })

  it('catégorie sans minimum → base SMIG du pack (75 000 × 6 % = 4 500), anomalie', () => {
    const r = calculatePayrollCI(base({ seniority: { ...seniority, categoryMinimum: null } }))
    expect(r.lines.find(l => l.code === '1100')?.amount).toBe(4_500)
    expect(r.seniority).toMatchObject({ baseSource: 'smig_fallback', base: 75_000 })
    expect(r.seniority?.anomalies).toEqual(['category_minimum_missing'])
  })

  it('pas d’anomalie « minimum manquant » quand l’ancienneté ne donne rien', () => {
    const r = calculatePayrollCI(base({ seniority: { hireDate: '2026-01-10', payMonth: '2026-11', categoryMinimum: null } }))
    expect(r.seniority?.anomalies).toEqual([])
  })

  it('date d’embauche absente ou postérieure au mois : aucune prime, jamais d’exception', () => {
    const r1 = calculatePayrollCI(base({ seniority: { ...seniority, hireDate: null } }))
    expect(r1.lines.find(l => l.code === '1100')).toBeUndefined()
    expect(r1.seniority?.anomalies).toContain('seniority_hire_date_missing')
    const r2 = calculatePayrollCI(base({ seniority: { ...seniority, hireDate: '2027-02-01' } }))
    expect(r2.seniority?.source).toBe('none')
  })

  it('accepte une date d’embauche horodatée (colonne date sérialisée)', () => {
    expect(line(base({ seniority: { ...seniority, hireDate: '2020-03-15T00:00:00.000Z' } }), '1100')).toBe(6_000)
  })

  it('bulletin de solde seul (0 jour) : prime nulle', () => {
    const r = calculatePayrollCI(base({ workedDays: 0, seniority }))
    expect(r.lines.find(l => l.code === '1100')).toBeUndefined()
  })
})

describe('Autres pays', () => {
  it('pack à assiette « salaire de base » (Bénin) : le minimum catégoriel est ignoré', () => {
    const rule = BEN_2024.seniorityBonus!
    expect(rule.base).toBe('base_salary')
    const out = computeAutomaticSeniority({
      rule, seniority: { hireDate: '2016-01-01', payMonth: '2026-11', categoryMinimum: 90_000 },
      baseSalary: 200_000, smig: BEN_2024.smigMensuel, workedDays: 26, workingDaysMonth: 26, manualAmount: undefined,
    })
    expect(out.baseSource).toBe('base_salary')
    expect(out.base).toBe(200_000)
    expect(out.anomalies).not.toContain('category_minimum_missing')
  })

  it('pack sans règle d’ancienneté : aucun calcul, aucune ligne', () => {
    const sansRegle: LegislationPack = { ...CIV_2024, seniorityBonus: undefined }
    const r = calculatePayrollCI(base({
      legislationPack: sansRegle,
      seniority: { hireDate: '2010-01-01', payMonth: '2026-11', categoryMinimum: 100_000 },
    }))
    expect(r.seniority).toBeUndefined()
    expect(r.lines.find(l => l.code === '1100')).toBeUndefined()
  })

  it('règle « à confirmer » : la prime est calculée et signalée, jamais versée d\'office', () => {
    const rule = { ...CIV_2024.seniorityBonus!, confidence: 'to_confirm' as const }
    const out = computeAutomaticSeniority({
      rule, seniority: { hireDate: '2020-03-15', payMonth: '2026-11', categoryMinimum: 100_000 },
      baseSalary: 200_000, smig: 75_000, workedDays: 26, workingDaysMonth: 26, manualAmount: undefined,
    })
    expect(out.computedAmount).toBe(6_000)
    expect(out.amount).toBe(0)
    expect(out.source).toBe('none')
    expect(out.anomalies).toContain('seniority_rule_to_confirm')
    // Saisie manuelle : elle prime, comme pour une règle confirmée
    const manual = computeAutomaticSeniority({
      rule, seniority: { hireDate: '2020-03-15', payMonth: '2026-11', categoryMinimum: 100_000 },
      baseSalary: 200_000, smig: 75_000, workedDays: 26, workingDaysMonth: 26, manualAmount: 4_000,
    })
    expect(manual.amount).toBe(4_000)
    expect(manual.source).toBe('manual')
  })
})
