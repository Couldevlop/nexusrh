import { describe, it, expect, vi } from 'vitest'

vi.mock('../db/pool.js', () => ({ pool: { query: vi.fn() } }))
import { calculatePayrollCI } from './payroll-engine-ci.js'
import { CIV_2024 } from './legislation-packs.js'
import { payrollCategoryAnomalies, payrollSeniorityInput } from './payroll-category.service.js'
import { computeRafReadiness, variablesFingerprint } from './raf-readiness.service.js'
import type { ProfessionalCategory } from './professional-categories.service.js'

const GRID: ProfessionalCategory[] = [
  { key: 'com_5', label: '5e catégorie', minimum: 118_737, countryCode: null },
  { key: 'maitrise', label: 'Agent de maîtrise', minimum: null, countryCode: null },
]
const emp = (over: Record<string, unknown> = {}) => ({
  id: 'e1', first_name: 'Awa', last_name: 'Koné', base_salary: '150000', hire_date: '2016-06-01',
  professional_category: 'com_5', weekly_hours: '40.0', ...over,
})
const run = (e: ReturnType<typeof emp>, variableElements: Record<string, number> = {}) => calculatePayrollCI({
  baseSalary: Number(e.base_salary), workedDays: 26, workingDaysMonth: 26, atRate: 0.02,
  maritalStatus: 'single', childrenCount: 0, variableElements,
  seniority: payrollSeniorityInput(e, '2026-11', GRID, CIV_2024),
})

describe('payrollSeniorityInput + moteur', () => {
  it('10 ans révolus × minimum 118 737 → 10 % = 11 874 (arrondi au franc)', () => {
    // 2016-06 → 2026-11 : 125 mois = 10 ans ; 2 % + 8 × 1 % = 10 % ; 118 737 × 0,10 = 11 873,7 → 11 874.
    expect(run(emp()).lines.find(l => l.code === '1100')?.amount).toBe(11_874)
  })
  it('temps partiel 20 h : base 59 369 → 5 937', () => {
    expect(run(emp({ weekly_hours: '20' })).lines.find(l => l.code === '1100')?.amount).toBe(5_937)
  })
})

describe('payrollCategoryAnomalies', () => {
  it('salaire sous le minimum catégoriel', () => {
    const e = emp({ base_salary: '100000' })
    const a = payrollCategoryAnomalies(e, run(e), GRID, CIV_2024)
    expect(a.map(x => x.code)).toEqual(['below_category_minimum'])
    expect(a[0]?.message).toContain('118 737 XOF')
    expect(a[0]?.name).toBe('Awa Koné')
  })
  it('minimum non renseigné → prime sur le SMIG signalée', () => {
    const e = emp({ professional_category: 'maitrise' })
    expect(payrollCategoryAnomalies(e, run(e), GRID, CIV_2024).map(x => x.code)).toEqual(['category_minimum_missing'])
  })
  it('prime saisie à la main : dérogation listée', () => {
    const e = emp()
    const a = payrollCategoryAnomalies(e, run(e, { PRIME_ANCIENNETE: 5_000 }), GRID, CIV_2024)
    expect(a.map(x => x.code)).toEqual(['seniority_manual_override'])
    expect(a[0]?.message).toContain('11 874')
  })
  it('dossier conforme : aucune anomalie', () => {
    const e = emp()
    expect(payrollCategoryAnomalies(e, run(e), GRID, CIV_2024)).toEqual([])
  })
})

describe('préparation RAF — minimum catégoriel', () => {
  const base = {
    first_name: 'A', last_name: 'B', marital_status: 'single', children_count: 0, cnps_number: '1',
    payment_method: 'mobile_money', mobile_money_phone: '+2250701020304',
  }
  const readiness = (blocking: boolean, over: Record<string, unknown>) => computeRafReadiness({
    employees: [{ id: 'e1', base_salary: '100000', professional_category: 'com_5', weekly_hours: 40, ...base, ...over }],
    variables: [],
    validations: [{ employee_id: 'e1', mode: 'none', variables_hash: variablesFingerprint({}), validated_at: null, validated_by: null }],
    pack: CIV_2024,
    categories: { grid: GRID, blocking },
  })
  it('avertissement par défaut, la soumission reste possible', () => {
    const r = readiness(false, {})
    expect(r.ready).toBe(true)
    expect(r.employees[0]?.warnings).toContain('below_category_minimum')
    expect(r.belowCategoryMinimum).toEqual([{ id: 'e1', name: 'A B' }])
  })
  it('mode bloquant : dossier non conforme', () => {
    const r = readiness(true, {})
    expect(r.ready).toBe(false)
    expect(r.employees[0]?.missing).toContain('below_category_minimum')
  })
  it('minimum inconnu : avertissement « prime sur le SMIG »', () => {
    expect(readiness(true, { professional_category: 'maitrise' }).employees[0]?.warnings).toContain('category_minimum_missing')
  })
  it('sans grille : aucun contrôle (comportement antérieur)', () => {
    const r = computeRafReadiness({
      employees: [{ id: 'e1', base_salary: '100000', professional_category: 'com_5', ...base }],
      variables: [], validations: [], pack: CIV_2024,
    })
    expect(r.employees[0]?.warnings).toEqual([])
  })
})
