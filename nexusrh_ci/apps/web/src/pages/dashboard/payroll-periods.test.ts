import { describe, expect, it } from 'vitest'
import { computedPeriods, type PayPeriod } from './payroll-periods'

const p = (over: Partial<PayPeriod>): PayPeriod => ({
  month: '2026-11', parent_period_id: null, total_gross: '100', total_net: '80', total_cnps: '10', ...over,
})

describe('computedPeriods', () => {
  it('ignore le mois ouvert sans bulletin (sinon 0 FCFA et -100 %)', () => {
    const r = computedPeriods([p({ month: '2026-12', total_gross: null }), p({})])
    expect(r.map((x) => x.month)).toEqual(['2026-11'])
  })
  it('ne compte pas deux fois les déclinaisons de filiale', () => {
    const r = computedPeriods([p({}), p({ parent_period_id: 'x' }), p({ parent_period_id: 'x' })])
    expect(r).toHaveLength(1)
  })
})
