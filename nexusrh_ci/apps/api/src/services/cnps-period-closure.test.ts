import { describe, it, expect } from 'vitest'
import { closureMessage, periodClosure, quarterMonths } from './cnps-period-closure.js'

describe('periodClosure — clôture des mois d\'une période déclarative', () => {
  const T1 = quarterMonths(2025, 1)

  it('trimestre entièrement clôturé → complet', () => {
    const c = periodClosure(T1, T1, [])
    expect(c.complete).toBe(true)
    expect(c.anyClosed).toBe(true)
    expect(c.closedMonths).toEqual(['2025-01', '2025-02', '2025-03'])
    expect(c.totalMonths).toBe(3)
  })

  it('un mois ouvert, un mois sans paie → partiel, génération possible', () => {
    const c = periodClosure(T1, ['2025-01'], ['2025-02'])
    expect(c.months).toEqual([
      { month: '2025-01', status: 'closed' },
      { month: '2025-02', status: 'open' },
      { month: '2025-03', status: 'none' },
    ])
    expect(c.anyClosed).toBe(true)
    expect(c.complete).toBe(false)
    expect(c.openMonths).toEqual(['2025-02'])
    expect(c.emptyMonths).toEqual(['2025-03'])
  })

  it('mois à la fois clôturé et non clôturé → partial (bulletins non clôturés exclus)', () => {
    const c = periodClosure(['2025-05'], ['2025-05'], ['2025-05'])
    expect(c.partialMonths).toEqual(['2025-05'])
    expect(c.anyClosed).toBe(true)
    expect(c.complete).toBe(false)
  })

  it('aucun mois clôturé → génération refusée, message listant les mois', () => {
    const c = periodClosure(T1, null, ['2025-01', '2025-02'])
    expect(c.anyClosed).toBe(false)
    expect(closureMessage(c)).toContain('2025-01, 2025-02, 2025-03')
  })

  it('les mois hors période sont ignorés', () => {
    const c = periodClosure(['2025-05'], ['2025-04', '2025-06'], undefined)
    expect(c.anyClosed).toBe(false)
    expect(c.emptyMonths).toEqual(['2025-05'])
  })

  it('quarterMonths : T4 → octobre à décembre', () => {
    expect(quarterMonths(2024, 4)).toEqual(['2024-10', '2024-11', '2024-12'])
  })
})
