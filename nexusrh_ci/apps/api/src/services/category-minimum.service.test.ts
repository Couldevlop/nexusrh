import { describe, it, expect, vi } from 'vitest'
import {
  categoryDisplayLabel, categoryMinimumGate, categoryMinimumMessage, checkCategoryMinimum, effectiveCategoryMinimum,
  legalWeeklyHours, loadTenantCategorySettings, migrateFreeTextCategories, normalizeCategoryValue,
  resolveEmployeeCategory, seniorityCategoryMinimum,
} from './category-minimum.service.js'
import { BEN_2024, CIV_2024, LEGISLATION_PACKS } from './legislation-packs.js'
import { professionalCategoriesSchema, type ProfessionalCategory } from './professional-categories.service.js'
import { categoryLevel } from './termination-rules.service.js'

const GRID: ProfessionalCategory[] = [
  { key: 'cat_5', label: '5e catégorie', minimum: 118_737, countryCode: null },
  { key: 'maitrise', label: 'Agent de maîtrise', minimum: null, countryCode: null },
  { key: 'ben_b', label: 'Catégorie B', minimum: 80_000, countryCode: 'BEN' },
]

describe('Grille de référence du pack CIV-2024', () => {
  const grids = CIV_2024.referenceCategoryGrids ?? []

  it('existe, et seulement pour la Côte d’Ivoire', () => {
    expect(grids.map(g => g.sector)).toEqual(['commerce', 'btp'])
    for (const p of Object.values(LEGISLATION_PACKS)) {
      if (p.countryCode !== 'CIV') expect(p.referenceCategoryGrids).toBeUndefined()
    }
  })

  it('chaque grille est une grille de tenant valide (clés, montants entiers, ≤ 60)', () => {
    for (const g of grids) {
      const asTenant = g.categories.map(c => ({ key: c.key, label: c.label, minimum: c.minimum, countryCode: 'CIV' }))
      expect(professionalCategoriesSchema.safeParse(asTenant).success).toBe(true)
    }
  })

  it('aucun minimum sous le SMIG en vigueur (sinon ce serait une grille d’avant 2023)', () => {
    for (const g of grids) {
      for (const c of g.categories) if (c.minimum !== null) expect(c.minimum).toBeGreaterThanOrEqual(CIV_2024.smigMensuel)
    }
  })

  it('chaque grille est sourcée et datée', () => {
    for (const g of grids) {
      expect(g.effectiveDate).toBe('2023-01-01')
      expect(g.sources.length).toBeGreaterThan(0)
      for (const s of g.sources) expect(s.url).toMatch(/^https:\/\//)
    }
  })

  it('une catégorie non sourcée n’a pas de montant et reste « à vérifier »', () => {
    for (const g of grids) {
      for (const c of g.categories) {
        if (c.minimum === null) expect(c.confidence).toBe('to_verify')
        else expect(c.confidence).not.toBe('to_verify')
      }
    }
  })

  it('BTP : montants publiés = barème officiel 2015 × 1,15 (arrondi)', () => {
    const btp = grids.find(g => g.sector === 'btp')!
    const bareme2015: Record<string, number> = {
      btp_emp_1: 65_400, btp_emp_5: 97_617, btp_m1: 120_715, btp_cadre_1a: 155_475, btp_cadre_3b: 344_127,
    }
    for (const [key, v2015] of Object.entries(bareme2015)) {
      expect(btp.categories.find(c => c.key === key)?.minimum).toBe(Math.round(v2015 * 1.15))
    }
  })

  it('les libellés gardent un niveau lisible pour le préavis (categoryLevel)', () => {
    const btp = grids.find(g => g.sector === 'btp')!.categories
    const com = grids.find(g => g.sector === 'commerce')!.categories
    expect(categoryLevel(com.find(c => c.key === 'com_1a')!.label)).toBe(1)
    expect(categoryLevel(com.find(c => c.key === 'com_5')!.label)).toBe(5)
    expect(categoryLevel(com.find(c => c.key === 'com_6_m1')!.label)).toBe(7)
    expect(categoryLevel(com.find(c => c.key === 'com_9a')!.label)).toBe(8)
    expect(categoryLevel(btp.find(c => c.key === 'btp_emp_5')!.label)).toBe(5)
    expect(categoryLevel(btp.find(c => c.key === 'btp_m1')!.label)).toBe(7)
    expect(categoryLevel(btp.find(c => c.key === 'btp_cadre_1a')!.label)).toBe(8)
  })
})

describe('resolveEmployeeCategory', () => {
  it('reconnaît la clé, puis le libellé exact', () => {
    expect(resolveEmployeeCategory('cat_5', GRID, 'CIV')).toMatchObject({ label: '5e catégorie', minimum: 118_737, outOfGrid: false })
    expect(resolveEmployeeCategory(' 5e catégorie ', GRID, 'CIV').category?.key).toBe('cat_5')
  })
  it('valeur inconnue : affichée telle quelle, signalée hors grille', () => {
    expect(resolveEmployeeCategory('Chef d’équipe', GRID, 'CIV')).toMatchObject({ label: 'Chef d’équipe', minimum: null, outOfGrid: true })
  })
  it('sans grille, rien n’est « hors grille »', () => {
    expect(resolveEmployeeCategory('Chef', [], 'CIV').outOfGrid).toBe(false)
  })
  it('catégorie d’un autre pays : pas de minimum', () => {
    expect(resolveEmployeeCategory('ben_b', GRID, 'CIV')).toMatchObject({ label: 'Catégorie B', minimum: null, outOfGrid: true })
    expect(resolveEmployeeCategory('ben_b', GRID, 'BEN').minimum).toBe(80_000)
  })
  it('vide → aucune catégorie', () => {
    expect(resolveEmployeeCategory('  ', GRID, 'CIV').raw).toBeNull()
    expect(resolveEmployeeCategory(null, GRID, 'CIV').raw).toBeNull()
  })
})

describe('affichage et normalisation', () => {
  it('clé → libellé, texte libre inchangé', () => {
    expect(categoryDisplayLabel('cat_5', GRID)).toBe('5e catégorie')
    expect(categoryDisplayLabel('Ouvrier', GRID)).toBe('Ouvrier')
    expect(categoryDisplayLabel(null, GRID)).toBeNull()
  })
  it('libellé exact → clé ; saisie inconnue conservée', () => {
    expect(normalizeCategoryValue('Agent de maîtrise', GRID)).toBe('maitrise')
    expect(normalizeCategoryValue('cat_5', GRID)).toBe('cat_5')
    expect(normalizeCategoryValue('agent de maîtrise', GRID)).toBe('agent de maîtrise')
  })
})

describe('temps de travail', () => {
  it('durée légale CI = 40 h (heures supp. dès la 41e) ; 40 h par défaut', () => {
    expect(legalWeeklyHours(CIV_2024)).toBe(40)
    expect(legalWeeklyHours({ leaveRules: undefined })).toBe(40)
  })
  it('temps partiel au prorata, plafonné au temps plein, arrondi supérieur', () => {
    expect(effectiveCategoryMinimum(118_737, 20, CIV_2024)).toBe(59_369)
    expect(effectiveCategoryMinimum(118_737, 48, CIV_2024)).toBe(118_737)
    expect(effectiveCategoryMinimum(118_737, '40.0', CIV_2024)).toBe(118_737)
    expect(effectiveCategoryMinimum(118_737, null, CIV_2024)).toBe(118_737)
  })
})

describe('checkCategoryMinimum', () => {
  const run = (baseSalary: number, category: unknown, weeklyHours: unknown = 40) =>
    checkCategoryMinimum({ baseSalary, weeklyHours, category, grid: GRID, pack: CIV_2024 })

  it('sous le minimum → below avec l’écart', () => {
    const c = run(100_000, 'cat_5')
    expect(c).toMatchObject({ status: 'below', required: 118_737, shortfall: 18_737 })
    expect(categoryMinimumMessage(c, 'XOF')).toBe(
      'Salaire de base inférieur au minimum catégoriel : 5e catégorie = 118 737 XOF minimum (manque 18 737 XOF).')
  })
  it('égal au minimum → ok', () => { expect(run(118_737, 'cat_5').status).toBe('ok') })
  it('temps partiel 20 h : 60 000 couvre 59 369', () => { expect(run(60_000, 'cat_5', 20).status).toBe('ok') })
  it('autres statuts', () => {
    expect(run(100_000, 'maitrise').status).toBe('no_minimum')
    expect(run(100_000, 'Inconnue').status).toBe('out_of_grid')
    expect(run(100_000, null).status).toBe('no_category')
    expect(checkCategoryMinimum({ baseSalary: 1, weeklyHours: 40, category: 'x', grid: [], pack: CIV_2024 }).status).toBe('no_grid')
    expect(categoryMinimumMessage(run(200_000, 'cat_5'), 'XOF')).toBeNull()
  })
  it('pays de la filiale : la catégorie béninoise vaut au Bénin', () => {
    expect(checkCategoryMinimum({ baseSalary: 70_000, weeklyHours: 40, category: 'ben_b', grid: GRID, pack: BEN_2024 }).status).toBe('below')
  })
})

describe('seniorityCategoryMinimum', () => {
  it('minimum de la catégorie au temps de travail ; inconnu → null', () => {
    expect(seniorityCategoryMinimum({ professional_category: 'cat_5', weekly_hours: '20.0' }, GRID, CIV_2024)).toBe(59_369)
    expect(seniorityCategoryMinimum({ professional_category: 'maitrise' }, GRID, CIV_2024)).toBeNull()
    expect(seniorityCategoryMinimum({}, GRID, CIV_2024)).toBeNull()
  })
})

describe('accès base', () => {
  it('loadTenantCategorySettings : lecture + repli silencieux', async () => {
    const ok = { query: vi.fn().mockResolvedValue({ rows: [{ professional_categories: GRID.slice(0, 1), category_minimum_blocking: true }] }) }
    expect(await loadTenantCategorySettings(ok, 'tenant_x')).toEqual({ grid: GRID.slice(0, 1), blocking: true })
    const ko = { query: vi.fn().mockRejectedValue(new Error('column does not exist')) }
    expect(await loadTenantCategorySettings(ko, 'tenant_x')).toEqual({ grid: [], blocking: false })
  })
  it('loadTenantCategorySettings strict : l\'échec remonte (paie, rupture), « aucune grille » reste vide', async () => {
    const ko = { query: vi.fn().mockRejectedValue(new Error('column does not exist')) }
    await expect(loadTenantCategorySettings(ko, 'tenant_x', { strict: true })).rejects.toThrow('column does not exist')
    const none = { query: vi.fn().mockResolvedValue({ rows: [{ professional_categories: null, category_minimum_blocking: false }] }) }
    expect(await loadTenantCategorySettings(none, 'tenant_x', { strict: true })).toEqual({ grid: [], blocking: false })
  })
  it('migrateFreeTextCategories : clés et libellés passés en paramètres, schéma validé', async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [{ id: 'a' }, { id: 'b' }] }) }
    expect(await migrateFreeTextCategories(db, 'tenant_x', GRID)).toBe(2)
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('"tenant_x".employees')
    expect(params).toEqual([['cat_5', 'maitrise', 'ben_b'], ['5e catégorie', 'Agent de maîtrise', 'Catégorie B']])
    await expect(migrateFreeTextCategories(db, 'x"; DROP', GRID)).rejects.toThrow()
    expect(await migrateFreeTextCategories(db, 'tenant_x', [])).toBe(0)
  })
})

describe('categoryMinimumGate (création / modification de fiche)', () => {
  const ctx = (blocking: boolean) => ({ categoryGrid: GRID, categoryMinimumBlocking: blocking, legislation: { legislationPack: CIV_2024 } })
  it('avertissement par défaut, jamais bloquant', () => {
    const g = categoryMinimumGate(ctx(false), { baseSalary: 100_000, weeklyHours: 40, category: 'cat_5' })
    expect(g.blocked).toBe(false)
    expect(g.warning).toContain('118 737 XOF')
  })
  it('bloquant si le tenant l’a activé', () => {
    expect(categoryMinimumGate(ctx(true), { baseSalary: 100_000, weeklyHours: 40, category: 'cat_5' }).blocked).toBe(true)
  })
  it('conforme, hors grille ou sans minimum : ni avertissement ni blocage', () => {
    for (const category of ['cat_5', 'Inconnue', 'maitrise', null]) {
      const g = categoryMinimumGate(ctx(true), { baseSalary: 200_000, weeklyHours: 40, category })
      expect(g.warning).toBeNull()
      expect(g.blocked).toBe(false)
    }
    expect(categoryMinimumGate(ctx(true), { baseSalary: 1, weeklyHours: 40, category: 'Inconnue' }).blocked).toBe(false)
  })
})
