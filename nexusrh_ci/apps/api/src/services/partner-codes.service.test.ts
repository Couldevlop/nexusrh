import { describe, it, expect } from 'vitest'
import { normalizePartnerCode } from './partner-codes.service.js'

describe('normalizePartnerCode', () => {
  it('canonise en majuscules, refuse les formes invalides', () => {
    expect(normalizePartnerCode(' cab-expert01 ')).toBe('CAB-EXPERT01')
    expect(normalizePartnerCode('ab')).toBeNull()
    expect(normalizePartnerCode('code avec espace')).toBeNull()
    expect(normalizePartnerCode('')).toBeNull()
    expect(normalizePartnerCode(undefined)).toBeNull()
  })
})
