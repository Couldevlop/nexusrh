import { describe, it, expect } from 'vitest'
import { mergeReferenceGrid, type ReferenceGrid, type ProfessionalCategory } from './ProfessionalCategoriesCard'

const REF: ReferenceGrid = {
  sector: 'commerce', sectorLabel: 'Commerce', scope: 'sectoral', effectiveDate: '2023-01-01', text: 'Arrêté',
  sources: [{ label: 'src', url: 'https://example.org', consultedAt: '2026-12-19' }],
  categories: [
    { key: 'com_1a', label: '1re catégorie A', minimum: 75_000, confidence: 'probable' },
    { key: 'com_5', label: '5e catégorie', minimum: 118_737, confidence: 'probable' },
    { key: 'com_x', label: 'Sans montant', minimum: null, confidence: 'to_verify' },
  ],
}

describe('mergeReferenceGrid', () => {
  it('grille vide : copie toute la référence, catégories sans montant comprises', () => {
    const r = mergeReferenceGrid([], REF, null, 60, false)
    expect(r.next).toEqual([
      { key: 'com_1a', label: '1re catégorie A', minimum: 75_000, countryCode: null },
      { key: 'com_5', label: '5e catégorie', minimum: 118_737, countryCode: null },
      { key: 'com_x', label: 'Sans montant', minimum: null, countryCode: null },
    ])
    expect(r.added).toBe(3)
  })

  it('complète un minimum vide, sans toucher au libellé ni à la clé du tenant', () => {
    const cur: ProfessionalCategory[] = [{ key: 'cinq', label: '5e catégorie', minimum: null, countryCode: null }]
    const r = mergeReferenceGrid(cur, REF, null, 60, false)
    expect(r.next[0]).toEqual({ key: 'cinq', label: '5e catégorie', minimum: 118_737, countryCode: null })
    expect(r.conflicts).toEqual([])
  })

  it('n’écrase jamais un minimum saisi sans confirmation', () => {
    const cur: ProfessionalCategory[] = [{ key: 'com_5', label: '5e cat. maison', minimum: 130_000, countryCode: null }]
    const keep = mergeReferenceGrid(cur, REF, null, 60, false)
    expect(keep.next[0]?.minimum).toBe(130_000)
    expect(keep.conflicts).toEqual(['5e cat. maison'])
    expect(mergeReferenceGrid(cur, REF, null, 60, true).next[0]?.minimum).toBe(118_737)
  })

  it('respecte le plafond de catégories', () => {
    const r = mergeReferenceGrid([], REF, 'CIV', 2, false)
    expect(r.next).toHaveLength(2)
    expect(r.skipped).toBe(1)
    expect(r.next[0]?.countryCode).toBe('CIV')
  })
})
