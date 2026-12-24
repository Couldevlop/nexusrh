import { describe, expect, it } from 'vitest'
import { meetsMinimumWage } from './minimum-wage.js'

describe('meetsMinimumWage — le SMIG se compare au salaire de base brut', () => {
  it('accepte un salaire égal au minimum, même si le net tombe en dessous', () => {
    expect(meetsMinimumWage(75_000, 40, 75_000)).toBe(true)
    expect(meetsMinimumWage(75_000, undefined, 75_000)).toBe(true)
  })
  it('refuse un franc de moins', () => {
    expect(meetsMinimumWage(74_999, 40, 75_000)).toBe(false)
  })
  it('ramène un temps partiel à 40 h', () => {
    expect(meetsMinimumWage(37_500, 20, 75_000)).toBe(true)
    expect(meetsMinimumWage(37_000, 20, 75_000)).toBe(false)
  })
  it('ne pénalise pas une durée supérieure à 40 h', () => {
    expect(meetsMinimumWage(75_000, 48, 75_000)).toBe(true)
  })
})
