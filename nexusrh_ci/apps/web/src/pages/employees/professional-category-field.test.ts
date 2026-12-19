import { describe, it, expect } from 'vitest'
import { categoryFieldState, requiredMinimum, type GridCategory } from './ProfessionalCategoryField'

const GRID: GridCategory[] = [
  { key: 'com_5', label: '5e catégorie', minimum: 118_737, countryCode: null },
  { key: 'maitrise', label: 'Agent de maîtrise', minimum: null, countryCode: null },
]

describe('categoryFieldState', () => {
  it('clé ou libellé exact reconnus', () => {
    expect(categoryFieldState('com_5', GRID).category?.key).toBe('com_5')
    expect(categoryFieldState('Agent de maîtrise', GRID).category?.key).toBe('maitrise')
  })
  it('valeur libre existante : signalée hors grille, jamais perdue', () => {
    expect(categoryFieldState('Chef d’équipe', GRID)).toEqual({ category: null, outOfGrid: true })
    expect(categoryFieldState('', GRID)).toEqual({ category: null, outOfGrid: false })
  })
})

describe('requiredMinimum', () => {
  it('temps plein, partiel, au-delà de la durée légale', () => {
    expect(requiredMinimum(118_737, '40', 40)).toBe(118_737)
    expect(requiredMinimum(118_737, '20', 40)).toBe(59_369)
    expect(requiredMinimum(118_737, 48, 40)).toBe(118_737)
  })
  it('pas de minimum ou durée légale inconnue : aucune indication', () => {
    expect(requiredMinimum(null, '40', 40)).toBeNull()
    expect(requiredMinimum(118_737, '40', undefined)).toBeNull()
  })
})
