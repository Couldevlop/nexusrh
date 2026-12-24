import { describe, it, expect } from 'vitest'
import { VARIABLE_ELEMENTS_SQL, customItemsFromRows, treatmentFromRows } from './payroll-variable-elements.js'
import { calculatePayrollCI } from './payroll-engine-ci.js'

describe('treatmentFromRows — paramétrage tenant des rubriques', () => {
  it('ignore les rubriques sans paramétrage (règle du pack)', () => {
    expect(treatmentFromRows([{ rule_code: 'PRIME_RENDEMENT', amount: '50000' }])).toBeUndefined()
    expect(treatmentFromRows([{ rule_code: 'ICP', amount: '1', subject_social: null, subject_tax: null }])).toBeUndefined()
  })

  it('ne retient que les champs renseignés', () => {
    expect(treatmentFromRows([
      { rule_code: 'PRIME_RENDEMENT', amount: '50000', subject_social: null, subject_tax: false },
      { rule_code: 'ICP', amount: '35000', subject_social: true, subject_tax: true },
    ])).toEqual({ PRIME_RENDEMENT: { tax: false }, ICP: { social: true, tax: true } })
  })

  it('un champ seul garde l\'autre du pack : rendement non imposable mais cotisable', () => {
    const variableTreatment = treatmentFromRows([{ rule_code: 'PRIME_RENDEMENT', amount: '50000', subject_tax: false }])
    const r = calculatePayrollCI({
      baseSalary: 200_000, workedDays: 26, workingDaysMonth: 26, atRate: 0.02,
      maritalStatus: 'single', childrenCount: 0,
      variableElements: { PRIME_RENDEMENT: 50_000 }, variableTreatment,
    })
    expect(r.cnpsRetraiteSal).toBe(15_750)   // 250 000 × 6,3 %
    expect(r.baseImposable).toBe(200_000)
  })

  it('rubriques du client : gain dans le brut et les assiettes, retenue sur le net seul', () => {
    const base = {
      baseSalary: 200_000, workedDays: 26, workingDaysMonth: 26, atRate: 0.02,
      maritalStatus: 'single' as const, childrenCount: 0, variableElements: {},
    }
    const row = (rule_code: string, amount: string, item_type: string, subject: boolean | null = null) =>
      ({ rule_code, amount, item_type, item_code: rule_code, item_label: rule_code, subject_social: subject, subject_tax: subject })
    const items = customItemsFromRows([row('C_P01', '50000', 'earning'), row('C_R01', '10000', 'deduction'), row('PRIME_PANIER', '1', 'earning')])
    expect(items.map(i => i.code)).toEqual(['C_P01', 'C_R01'])
    const ref = calculatePayrollCI(base)
    const gain = calculatePayrollCI({ ...base, customItems: items.slice(0, 1) })
    expect(gain.grossSalary).toBe(ref.grossSalary + 50_000)
    expect(gain.cnpsRetraiteSal).toBe(15_750) // 250 000 × 6,3 %
    expect(gain.baseImposable).toBe(250_000)
    const both = calculatePayrollCI({ ...base, customItems: items })
    expect(both.netPayable).toBe(gain.netPayable - 10_000)
    expect(both.baseImposable).toBe(250_000)
    const exempt = calculatePayrollCI({ ...base, customItems: customItemsFromRows([row('C_P01', '50000', 'earning', false)]) })
    expect(exempt.baseImposable).toBe(200_000)
    expect(exempt.netPayable).toBe(ref.netPayable + 50_000)
  })

  it('la requête joint la rubrique par sa formule VAR:<code> dans le schéma du tenant', () => {
    const sql = VARIABLE_ELEMENTS_SQL('tenant_x')
    expect(sql).toContain('"tenant_x".variable_elements ve')
    expect(sql).toContain('"tenant_x".payroll_rules')
    expect(sql).toContain("'VAR:' || ve.rule_code")
  })
})
