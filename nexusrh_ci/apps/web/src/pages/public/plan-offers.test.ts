/**
 * Le web garde une copie des types d'offres (il ne dépend pas de
 * @nexusrhci/shared). Ce test lit la source partagée et échoue si les deux
 * divergent.
 */
import { describe, it, expect } from 'vitest'
import * as shared from '../../../../../packages/shared/src/plan-offers'
import { PLAN_OFFER_TYPES, PLAN_OFFER_LIMITS } from './plan-offers'

describe('plan-offers (copie web)', () => {
  it('reste identique à packages/shared', () => {
    expect([...PLAN_OFFER_TYPES]).toEqual([...shared.PLAN_OFFER_TYPES])
    expect(PLAN_OFFER_LIMITS).toEqual(shared.PLAN_OFFER_LIMITS)
  })
})
