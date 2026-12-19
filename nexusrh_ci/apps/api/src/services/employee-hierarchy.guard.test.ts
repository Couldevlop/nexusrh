/**
 * Règle « pas de salarié sans hiérarchie » : contrôles de création, de
 * modification, d'archivage et d'import. Base simulée en mémoire (les requêtes
 * sont interprétées par leur forme), sans PostgreSQL.
 */
import { describe, it, expect } from 'vitest'
import {
  checkNewEmployeeManager,
  checkManagerChange,
  checkCanDeactivate,
  planImportHierarchy,
  type HierarchyQueryable,
} from './employee-hierarchy.guard.js'
import { analyzeHierarchy, createsCycle, isTechnicalAdminRecord } from './hierarchy.service.js'

interface Row {
  id: string; first_name: string; last_name: string; manager_id: string | null
  is_active: boolean; deleted_at: string | null; user_id?: string | null; job_title?: string | null
}

/** Mini base : sait répondre aux 3 formes de requête du garde-fou. */
function fakeDb(rows: Row[]): HierarchyQueryable {
  const counted = (r: Row) => r.is_active && !r.deleted_at && !(r.user_id && r.job_title === 'Administrateur RH')
  return {
    query: async <R,>(sql: string, params: unknown[] = []) => {
      if (sql.includes('manager_id IS NULL')) {
        const exclude = params[0] as string | null
        const apex = rows.find((r) => r.manager_id === null && counted(r) && r.id !== exclude)
        return { rows: (apex ? [apex] : []) as R[] }
      }
      if (sql.includes('e.manager_id = $1')) {
        return { rows: rows.filter((r) => r.manager_id === params[0] && r.is_active && !r.deleted_at).map((r) => ({ ...r, visible: true })) as R[] }
      }
      if (sql.includes('e.id = $1')) {
        return { rows: rows.filter((r) => r.id === params[0] && r.is_active && !r.deleted_at) as R[] }
      }
      throw new Error(`requête inattendue : ${sql}`)
    },
  }
}
const row = (id: string, manager_id: string | null, p: Partial<Row> = {}): Row => ({
  id, first_name: id.toUpperCase(), last_name: 'X', manager_id, is_active: true, deleted_at: null, ...p,
})

describe('création d\'un salarié', () => {
  it('le premier salarié (sommet) est accepté sans responsable', async () => {
    expect(await checkNewEmployeeManager(fakeDb([]), 't', null)).toEqual({ ok: true })
  })

  it('la fiche technique « Administrateur RH » ne prend pas la place du sommet', async () => {
    const db = fakeDb([row('adm', null, { user_id: 'u1', job_title: 'Administrateur RH' })])
    expect(await checkNewEmployeeManager(db, 't', null)).toEqual({ ok: true })
  })

  it('sans responsable alors qu\'un sommet existe → 400 MANAGER_REQUIRED avec l\'aide', async () => {
    const v = await checkNewEmployeeManager(fakeDb([row('dg', null)]), 't', null)
    expect(v.ok).toBe(false)
    if (v.ok) return
    expect(v.status).toBe(400)
    expect(v.code).toBe('MANAGER_REQUIRED')
    expect(v.error).toContain('DG X')
    expect(v.error).toContain("Créez d'abord les sommets de la hiérarchie")
  })

  it('responsable actif → accepté ; inactif ou archivé → 400 MANAGER_INVALID', async () => {
    const db = fakeDb([row('dg', null), row('old', 'dg', { is_active: false }), row('gone', 'dg', { deleted_at: '2026-01-01' })])
    expect(await checkNewEmployeeManager(db, 't', 'dg')).toEqual({ ok: true })
    for (const m of ['old', 'gone', 'unknown']) {
      const v = await checkNewEmployeeManager(db, 't', m)
      expect(v.ok ? null : v.code).toBe('MANAGER_INVALID')
    }
  })
})

describe('modification du responsable', () => {
  const db = fakeDb([row('dg', null), row('daf', 'dg'), row('compta', 'daf')])

  it('champ absent → rien à contrôler', async () => {
    expect(await checkManagerChange(db, 't', 'daf', undefined)).toEqual({ ok: true })
  })

  it('retirer le responsable d\'un salarié alors qu\'un sommet existe → refusé', async () => {
    const v = await checkManagerChange(db, 't', 'daf', null)
    expect(v.ok ? null : v.code).toBe('MANAGER_REQUIRED')
  })

  it('fiche héritée déjà sans responsable alors qu\'un sommet existe : null n\'est pas un retrait', async () => {
    const legacy = fakeDb([row('dg', null), row('orphelin', null)])
    expect(await checkManagerChange(legacy, 't', 'orphelin', null)).toEqual({ ok: true })
  })

  it('le sommet lui-même peut rester sans responsable', async () => {
    expect(await checkManagerChange(db, 't', 'dg', null)).toEqual({ ok: true })
  })

  it('soi-même comme responsable → 422 MANAGER_CYCLE', async () => {
    const v = await checkManagerChange(db, 't', 'daf', 'daf')
    expect(v.ok ? null : v.status).toBe(422)
  })
})

describe('archivage / sortie d\'un responsable', () => {
  it('refusé (409) tant que des subordonnés actifs lui sont rattachés, avec la liste', async () => {
    const db = fakeDb([row('dg', null), row('daf', 'dg'), row('compta', 'daf'), row('ancien', 'daf', { is_active: false })])
    const v = await checkCanDeactivate(db, 't', 'daf')
    expect(v.ok).toBe(false)
    if (v.ok) return
    expect(v.status).toBe(409)
    expect(v.code).toBe('HAS_ACTIVE_SUBORDINATES')
    expect(v.employees?.map((e) => e.id)).toEqual(['compta'])
    expect(v.error).toContain('COMPTA X')
  })

  it('appelant à périmètre restreint : seuls ses salariés sont nommés, les autres seulement comptés', async () => {
    const rows = [row('daf', null), row('a', 'daf'), row('b', 'daf'), row('c', 'daf')]
    const site = new Map([['a', 'abj'], ['b', 'bke'], ['c', 'bke']])
    const seen: string[] = []
    const db: HierarchyQueryable = {
      query: async <R,>(sql: string, params: unknown[] = []) => {
        seen.push(sql)
        return { rows: rows.filter((r) => r.manager_id === params[0])
          .map((r) => ({ ...r, visible: site.get(r.id) === 'abj' })) as R[] }
      },
    }
    const v = await checkCanDeactivate(db, 't', 'daf', 'e.site = abj')
    expect(seen[0]).toContain('COALESCE((e.site = abj), false) AS visible')
    expect(v.ok).toBe(false)
    if (v.ok) return
    expect(v.status).toBe(409)
    expect(v.employees).toEqual([{ id: 'a', name: 'A X' }])
    expect(v.hiddenCount).toBe(2)
    expect(v.error).toContain('3 salarié(s) actif(s) : A X, et 2 hors de votre périmètre')
    expect(v.error).not.toContain('B X')
    expect(v.error).not.toContain('C X')
  })

  it('prédicat NULL (salarié sans filiale face à un raf_site) : compté hors périmètre, jamais nommé', async () => {
    const db: HierarchyQueryable = {
      query: async <R,>() => ({ rows: [
        { id: 'v', first_name: 'Awa', last_name: 'K', visible: true },
        { id: 'n', first_name: 'Sansfiliale', last_name: 'Z', visible: null },
        { id: 'u', first_name: 'Sanschamp', last_name: 'Y' },
      ] as R[] }),
    }
    const v = await checkCanDeactivate(db, 't', 'raf', `e.legal_entity_id = 'le-bke'`)
    if (v.ok) throw new Error('attendu : refus')
    expect(v.employees).toEqual([{ id: 'v', name: 'Awa K' }])
    expect(v.hiddenCount).toBe(2)
    expect(v.error).toContain('Awa K, et 2 hors de votre périmètre')
    expect(v.error).not.toContain('Sansfiliale')
    expect(v.error).not.toContain('Sanschamp')
  })

  it('tous hors périmètre : aucun nom, seulement le compte', async () => {
    const db: HierarchyQueryable = {
      query: async <R,>() => ({ rows: [{ id: 'z', first_name: 'Zoé', last_name: 'K', visible: false }] as R[] }),
    }
    const v = await checkCanDeactivate(db, 't', 'daf', 'FALSE')
    if (v.ok) throw new Error('attendu : refus')
    expect(v.employees).toEqual([])
    expect(v.hiddenCount).toBe(1)
    expect(v.error).toContain(': 1 hors de votre périmètre.')
    expect(v.error).not.toContain('Zoé')
  })

  it('accepté sans subordonné actif', async () => {
    const db = fakeDb([row('dg', null), row('daf', 'dg')])
    expect(await checkCanDeactivate(db, 't', 'daf')).toEqual({ ok: true })
  })
})

describe('import : responsable par email, lignes refusées avec leur numéro', () => {
  it('base vide : la première ligne sans responsable devient le sommet, la suivante est refusée', () => {
    const plan = planImportHierarchy([
      { line: 2, email: 'dg@x.ci', managerEmail: null },
      { line: 3, email: 'daf@x.ci', managerEmail: null },
    ], new Map(), false)
    expect([...plan.roots]).toEqual([2])
    expect(plan.errors.get(3)).toMatch(/^Ligne 3 : responsable manquant/)
  })

  it('un responsable peut être l\'email d\'une ligne PRÉCÉDENTE du fichier, ou un salarié en base', () => {
    const plan = planImportHierarchy([
      { line: 2, email: 'daf@x.ci', managerEmail: 'dg@x.ci' },
      { line: 3, email: 'compta@x.ci', managerEmail: 'DAF@x.ci' },
    ], new Map([['dg@x.ci', { id: 'dg', hasManager: false }]]), true)
    expect(plan.errors.size).toBe(0)
  })

  it('référence à une ligne SUIVANTE ou inconnue → ligne refusée', () => {
    const plan = planImportHierarchy([
      { line: 2, email: 'compta@x.ci', managerEmail: 'daf@x.ci' },
      { line: 3, email: 'daf@x.ci', managerEmail: 'dg@x.ci' },
    ], new Map([['dg@x.ci', { id: 'dg', hasManager: false }]]), true)
    expect(plan.errors.get(2)).toMatch(/^Ligne 2 : responsable daf@x\.ci introuvable/)
    expect(plan.errors.has(3)).toBe(false)
  })

  it('soi-même comme responsable → refusé ; fiche existante déjà rattachée sans colonne → conservée', () => {
    const plan = planImportHierarchy([
      { line: 2, email: 'a@x.ci', managerEmail: 'a@x.ci' },
      { line: 3, email: 'b@x.ci', managerEmail: null },
    ], new Map([['dg@x.ci', { id: 'dg', hasManager: false }], ['b@x.ci', { id: 'b', hasManager: true }]]), true)
    expect(plan.errors.get(2)).toContain('son propre responsable')
    expect(plan.errors.has(3)).toBe(false)
  })
})

describe('analyse de hiérarchie (invariants)', () => {
  it('compte les racines, détecte les cycles et le maximum de directs', () => {
    const r = analyzeHierarchy([
      { id: 'dg', manager_id: null }, { id: 'a', manager_id: 'dg' }, { id: 'b', manager_id: 'dg' },
      { id: 'x', manager_id: 'y' }, { id: 'y', manager_id: 'x' }, { id: 'o', manager_id: 'parti' },
      { id: 'adm', manager_id: null, user_id: 'u', job_title: 'Administrateur RH' },
    ])
    expect(r.roots.sort()).toEqual(['dg', 'o'])
    expect(r.danglingManager).toEqual(['o'])
    expect(r.inCycle.sort()).toEqual(['x', 'y'])
    expect(r.maxDirects).toEqual({ managerId: 'dg', count: 2 })
    expect(r.technical).toEqual(['adm'])
  })

  it('createsCycle / isTechnicalAdminRecord', () => {
    const m = new Map<string, string | null>([['a', 'b'], ['b', null]])
    expect(createsCycle('b', 'a', m)).toBe(true)
    expect(createsCycle('c', 'a', m)).toBe(false)
    expect(isTechnicalAdminRecord({ user_id: 'u', job_title: 'Administrateur RH' })).toBe(true)
    expect(isTechnicalAdminRecord({ user_id: null, job_title: 'Administrateur RH' })).toBe(false)
  })
})
