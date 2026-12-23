import { describe, it, expect, vi } from 'vitest'
import { FinanceServiceError, type FinanceClient } from '@nexusrhci/shared/finance-client'
import { certificationGate } from './fne-gate.js'

const gate = (documentState: () => Promise<unknown>, productionActivated = async () => true) => {
  const state = vi.fn(documentState)
  return { state, held: certificationGate(() => ({ documentState: state, productionActivated }) as unknown as FinanceClient) }
}

describe('annonce d’une facture soumise à la certification FNE', () => {
  it('sans service finance, rien n’est retenu', async () => {
    expect(await certificationGate(() => null)('i')).toBe(false)
  })
  it('retient la facture tant qu’elle n’a pas de numéro FNE', async () => {
    expect(await gate(async () => ({ required: true, reference: null })).held('i')).toBe(true)
    expect(await gate(async () => ({ required: true, reference: 'FNE-1' })).held('i')).toBe(false)
    expect(await gate(async () => ({ required: false, reference: null })).held('i')).toBe(false)
  })
  it('facture pas encore visible du service : retenue seulement si la production est active', async () => {
    const unseen = async () => { throw new FinanceServiceError(404, 'NOT_FOUND') }
    expect(await gate(unseen, async () => true).held('i')).toBe(true)
    expect(await gate(unseen, async () => false).held('i')).toBe(false)
  })
  it('panne : tout est retenu, sans rappeler le service à chaque facture', async () => {
    const { held, state } = gate(async () => { throw new FinanceServiceError(503, 'UNAVAILABLE') })
    expect(await held('a')).toBe(true)
    expect(await held('b')).toBe(true)
    expect(state).toHaveBeenCalledTimes(1)
    expect(await certificationGate(() => { throw new Error('clé absente') })('c')).toBe(true)
  })
})
