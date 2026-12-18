import { describe, it, expect } from 'vitest'
import {
  resolveTier, isUpgrade, prorateFcfa, quarterlyInstallments, addYears, addDays, daysBetween,
  quarterStarts, formatInvoiceNumber, dueNotice, lockOn, lockGraceFor, firstInvoiceSchedule, billingPlanOf,
  type PriceGrid,
} from './billing.js'

const grid: PriceGrid = {
  starter: 300_000, business: 900_000, public_sector: 1_200_000,
  enterpriseTiers: [
    { minEmployees: 151, maxEmployees: 500, priceFcfa: 2_000_000 },
    { minEmployees: 501, maxEmployees: 1000, priceFcfa: 3_500_000 },
    { minEmployees: 1001, maxEmployees: null, priceFcfa: 6_000_000 },
  ],
}

describe('resolveTier', () => {
  it('résout la tranche selon les effectifs', () => {
    expect(resolveTier(30, grid, null, null)).toEqual({ planType: 'starter', tierIndex: null, annualPriceFcfa: 300_000 })
    expect(resolveTier(31, grid, null, null).planType).toBe('business')
    expect(resolveTier(150, grid, null, null).planType).toBe('business')
    expect(resolveTier(151, grid, null, null)).toEqual({ planType: 'enterprise', tierIndex: 0, annualPriceFcfa: 2_000_000 })
    expect(resolveTier(501, grid, null, null).tierIndex).toBe(1)
    expect(resolveTier(5000, grid, null, null).tierIndex).toBe(2)
  })
  it('ne reclasse jamais le secteur public', () => {
    expect(resolveTier(900, grid, 'public_sector', null)).toEqual({ planType: 'public_sector', tierIndex: null, annualPriceFcfa: 1_200_000 })
  })
  it('prix négocié : plan courant conservé', () => {
    expect(resolveTier(400, grid, 'business', 750_000)).toEqual({ planType: 'business', tierIndex: null, annualPriceFcfa: 750_000 })
    expect(resolveTier(10, grid, null, 100_000)).toEqual({ planType: 'starter', tierIndex: null, annualPriceFcfa: 100_000 })
  })
  it('prix non renseigné → null', () => {
    expect(resolveTier(10, { ...grid, starter: null }, null, null).annualPriceFcfa).toBeNull()
  })
})

describe('isUpgrade', () => {
  it('compare les paliers', () => {
    expect(isUpgrade(resolveTier(30, grid, null, null), resolveTier(31, grid, null, null))).toBe(true)
    expect(isUpgrade(resolveTier(600, grid, null, null), resolveTier(200, grid, null, null))).toBe(false)
    expect(isUpgrade(resolveTier(200, grid, null, null), resolveTier(600, grid, null, null))).toBe(true)
    expect(isUpgrade(resolveTier(200, grid, null, null), resolveTier(200, grid, null, null))).toBe(false)
  })
  it('secteur public jamais', () => {
    const pub = resolveTier(10, grid, 'public_sector', null)
    expect(isUpgrade(pub, resolveTier(600, grid, null, null))).toBe(false)
    expect(isUpgrade(resolveTier(10, grid, null, null), pub)).toBe(false)
  })
})

describe('montants', () => {
  it('prorata', () => {
    expect(prorateFcfa(300_000, 900_000, 219, 365)).toBe(360_000)
    expect(prorateFcfa(900_000, 300_000, 100, 365)).toBe(0)
  })
  it('échéancier trimestriel', () => {
    expect(quarterlyInstallments(1_000_000, 5)).toEqual([262_500, 262_500, 262_500, 262_500])
    expect(quarterlyInstallments(1_000_001, 0).reduce((a, b) => a + b, 0)).toBe(1_000_001)
    const q = quarterlyInstallments(1_000_003, 5)
    expect(q.reduce((a, b) => a + b, 0)).toBe(Math.round(1_000_003 * 1.05))
  })
})

describe('dates', () => {
  it('addYears / addDays / daysBetween', () => {
    expect(addYears('2028-02-29', 1)).toBe('2029-02-28')
    expect(addYears('2027-03-15', 1)).toBe('2028-03-15')
    expect(addDays('2027-12-30', 3)).toBe('2028-01-02')
    expect(addDays('2027-03-20', -7)).toBe('2027-03-13')
    expect(daysBetween('2027-01-01', '2028-01-01')).toBe(365)
    expect(daysBetween('2027-01-02', '2027-01-01')).toBe(-1)
  })
  it('quarterStarts', () => {
    expect(quarterStarts('2027-11-15')).toEqual(['2027-11-15', '2028-02-15', '2028-05-15', '2028-08-15'])
    expect(quarterStarts('2027-11-30')).toEqual(['2027-11-30', '2028-02-29', '2028-05-30', '2028-08-30'])
  })
  it('lockOn', () => {
    expect(lockOn('2027-03-20', 15)).toBe('2027-04-04')
  })
})

describe('numérotation', () => {
  it('formatInvoiceNumber', () => {
    expect(formatInvoiceNumber('invoice', 2027, 42)).toBe('NX-2027-0042')
    expect(formatInvoiceNumber('credit_note', 2027, 12345)).toBe('AV-2027-12345')
  })
})

describe('dueNotice', () => {
  it('déclenche par seuil, sans rejouer les paliers sautés', () => {
    expect(dueNotice('2027-03-20', '2027-03-12', 7, 7, [])).toBeNull()
    expect(dueNotice('2027-03-20', '2027-03-13', 7, 7, [])).toBe('before')
    expect(dueNotice('2027-03-20', '2027-03-13', 7, 7, ['before'])).toBeNull()
    expect(dueNotice('2027-03-20', '2027-03-25', 7, 7, [])).toBe('due')
    expect(dueNotice('2027-03-20', '2027-03-27', 7, 7, [])).toBe('after')
    expect(dueNotice('2027-03-20', '2027-03-27', 7, 7, ['before', 'due'])).toBe('after')
    expect(dueNotice('2027-03-20', '2027-03-27', 7, 7, ['before', 'due', 'after'])).toBeNull()
    expect(dueNotice('2027-03-20', '2027-03-28', 7, 7, ['after'])).toBeNull()
  })
})

describe('lockGraceFor', () => {
  it('grâce nulle pour la première facture née d’une fin d’essai (échéance = début de période)', () => {
    expect(lockGraceFor('first', '2027-01-31', '2027-01-31', 15)).toBe(0)
  })
  it('grâce paramétrée pour une première facture d’activation hors essai', () => {
    expect(lockGraceFor('first', '2027-02-15', '2027-01-31', 15)).toBe(15)
  })
  it('grâce paramétrée pour les autres motifs, même si l’échéance tombe au début de période', () => {
    expect(lockGraceFor('renewal', '2027-01-31', '2027-01-31', 15)).toBe(15)
    expect(lockGraceFor('installment', '2027-04-30', '2027-04-30', 10)).toBe(10)
    expect(lockGraceFor('upgrade', '2027-03-01', '2027-02-01', 15)).toBe(15)
  })
})

describe('firstInvoiceSchedule', () => {
  it('essai en cours : période et échéance à la fin de l’essai', () => {
    expect(firstInvoiceSchedule('2027-01-10', '2027-01-25', 15)).toEqual({ periodStart: '2027-01-25', dueDate: '2027-01-25' })
  })
  it('essai échu : période à partir d’aujourd’hui, échéance aujourd’hui + grâce (jamais rétroactive)', () => {
    expect(firstInvoiceSchedule('2027-01-10', '2026-12-31', 15)).toEqual({ periodStart: '2027-01-10', dueDate: '2027-01-25' })
  })
  it('essai qui finit aujourd’hui ou absent : même règle que l’activation hors essai', () => {
    expect(firstInvoiceSchedule('2027-01-10', '2027-01-10', 15)).toEqual({ periodStart: '2027-01-10', dueDate: '2027-01-25' })
    expect(firstInvoiceSchedule('2027-01-10', null, 7)).toEqual({ periodStart: '2027-01-10', dueDate: '2027-01-17' })
  })
  it('essai échu : aucune date de verrouillage atteinte le jour de l’émission', () => {
    const s = firstInvoiceSchedule('2027-01-10', '2026-12-31', 15)
    expect(lockOn(s.dueDate, lockGraceFor('first', s.dueDate, s.periodStart, 15)) > '2027-01-10').toBe(true)
  })
})

describe('billingPlanOf', () => {
  it('le plan de l’abonnement fait foi', () => {
    expect(billingPlanOf('business', 'public_sector')).toBe('business')
  })
  it('abonnement sans plan : un tenant secteur public le reste, sinon aucun plan', () => {
    expect(billingPlanOf(null, 'public_sector')).toBe('public_sector')
    expect(billingPlanOf(null, 'trial')).toBeNull()
    expect(billingPlanOf('inconnu', null)).toBeNull()
  })
})
