import { describe, it, expect } from 'vitest'
import { scalarText, errorMessage } from './scalar-text.js'

describe('scalarText — identique à String() sauf pour les objets', () => {
  it.each([
    ['abc'], [''], [0], [-12.5], [75_000], [true], [false], [10n], [null], [undefined],
    [new Date('2026-12-19T08:00:00Z')], [[1, 'a', 2]], [[1, null, undefined, 'a']], [[]],
  ])('%s → même texte que String()', (v) => {
    expect(scalarText(v)).toBe(String(v))
  })

  it('un objet est rendu en JSON, jamais en « [object Object] »', () => {
    expect(scalarText({ code: '2000', amount: 6300 })).toBe('{"code":"2000","amount":6300}')
  })

  it('une référence circulaire ne lève pas', () => {
    const o: Record<string, unknown> = {}
    o['self'] = o
    expect(scalarText(o)).toBe('[object]')
  })
})

describe('errorMessage', () => {
  it('lit le message d’une Error', () => {
    expect(errorMessage(new Error('panne'))).toBe('panne')
  })
  it('rend lisible une valeur levée qui n’est pas une Error', () => {
    expect(errorMessage('texte')).toBe('texte')
    expect(errorMessage({ code: 'E1' })).toBe('{"code":"E1"}')
  })
})
