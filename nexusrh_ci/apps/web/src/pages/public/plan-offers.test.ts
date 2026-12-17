/**
 * Le web garde une copie des types d'offres (il ne dépend pas de
 * @nexusrhci/shared). Ce test lit la source partagée et échoue si les deux
 * divergent.
 */
import { describe, it, expect } from 'vitest'
import * as shared from '../../../../../packages/shared/src/plan-offers'
import type * as sharedBilling from '../../../../../packages/shared/src/billing'
import { PLAN_OFFER_TYPES, PLAN_OFFER_LIMITS, type EnterpriseTier, type PublicPlan } from './plan-offers'

describe('plan-offers (copie web)', () => {
  it('reste identique à packages/shared', () => {
    expect([...PLAN_OFFER_TYPES]).toEqual([...shared.PLAN_OFFER_TYPES])
    expect(PLAN_OFFER_LIMITS).toEqual(shared.PLAN_OFFER_LIMITS)
  })

  it('EnterpriseTier et PublicPlan.fromPrice restent compatibles avec packages/shared', () => {
    const tier: EnterpriseTier = { minEmployees: 151, maxEmployees: null, priceFcfa: null }
    const sharedTier: sharedBilling.EnterpriseTier = tier
    const back: EnterpriseTier = sharedTier
    expect(back).toEqual(tier)
    const plan: PublicPlan = { planType: 'enterprise', priceFcfa: 1, priceUnit: 'per_year', fromPrice: true, featured: false, maxUsers: 1, maxEmployees: 1 }
    const sharedPlan: shared.PublicPlan = plan
    const planBack: PublicPlan = sharedPlan
    expect(planBack.fromPrice).toBe(true)
  })
})
