import { describe, it, expect } from 'vitest'
import {
  buildPyramid,
  layoutForest,
  toExportTree,
  pyramidLines,
  renderSvg,
  titleRank,
  type DeptRow,
  type EmpRow,
  type PyramidNode,
} from './org-chart.service.js'

const emp = (id: string, p: Partial<EmpRow> = {}): EmpRow => ({
  id, first_name: id, last_name: 'X', job_title: null, department_id: null, manager_id: null, ...p,
})
const dept = (id: string, name: string, p: Partial<DeptRow> = {}): DeptRow => ({
  id, name, code: null, manager_id: null, parent_id: null, ...p,
})

function find(n: PyramidNode, id: string): PyramidNode | null {
  if (n.id === id) return n
  for (const c of n.children) { const f = find(c, id); if (f) return f }
  return null
}
function parentOf(root: PyramidNode, id: string): PyramidNode | null {
  for (const c of root.children) {
    if (c.id === id) return root
    const f = parentOf(c, id)
    if (f) return f
  }
  return null
}
function count(n: PyramidNode, kind: PyramidNode['kind']): number {
  return (n.kind === kind ? 1 : 0) + n.children.reduce((s, c) => s + count(c, kind), 0)
}

/**
 * Jeu comparable à SOTRA en prod : 8 services racines sans parent ni
 * responsable, DG/DAF/DGA sans manager, un « Chef Dépôt » avec 30 directs.
 */
function sotraLike(): { depts: DeptRow[]; emps: EmpRow[] } {
  const depts = [
    dept('dg', 'Direction Générale', { code: 'DG' }),
    dept('expl', 'Exploitation'), dept('fin', 'Finance'), dept('rh', 'Ressources Humaines'),
    dept('it', 'Informatique'), dept('maint', 'Maintenance'), dept('com', 'Commercial'), dept('jur', 'Juridique'),
  ]
  const emps: EmpRow[] = [
    emp('dg1', { job_title: 'Directeur Général', department_id: 'dg', job_level: 'cadre' }),
    emp('dga', { job_title: 'Directeur Général Adjoint', department_id: 'dg', job_level: 'cadre' }),
    emp('daf', { job_title: 'Directeur Administratif et Financier', department_id: 'fin', job_level: 'cadre' }),
    emp('compta', { job_title: 'Comptable', department_id: 'fin', job_level: 'employe' }),
    emp('chef', { job_title: 'Chef Dépôt', department_id: 'expl', job_level: 'agent_maitrise' }),
  ]
  for (let i = 0; i < 30; i++) {
    emps.push(emp(`ch${i}`, { job_title: 'Chauffeur', department_id: 'expl', manager_id: 'chef', job_level: 'ouvrier' }))
  }
  return { depts, emps }
}

describe('titleRank', () => {
  it('ordonne DG > DGA > directeur > chef > exécutant', () => {
    expect(titleRank('Directeur Général')).toBeGreaterThan(titleRank('Directeur Général Adjoint'))
    expect(titleRank('Directeur Général Adjoint')).toBeGreaterThan(titleRank('Directeur Administratif et Financier'))
    expect(titleRank('DAF')).toBeGreaterThan(titleRank('Chef Dépôt'))
    expect(titleRank('Chef Dépôt')).toBeGreaterThan(titleRank('Chauffeur'))
    expect(titleRank(null)).toBe(0)
  })
})

describe('buildPyramid — sommet unique et pyramide malgré des données incomplètes', () => {
  it('le sommet est l\'entreprise, puis la Direction Générale seule', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps, 'SOTRA')
    expect(p.root.kind).toBe('company')
    expect(p.root.name).toBe('SOTRA')
    expect(p.root.children.map((c) => c.id)).toEqual(['d:dg'])
  })

  it('le DG est déduit responsable de la Direction Générale, les services sans parent sont rattachés sous lui (déduit)', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps, 'SOTRA')
    const dgNode = find(p.root, 'e:dg1')
    expect(dgNode?.isHead).toBe(true)
    expect(dgNode?.inferred).toBe(true)
    expect(parentOf(p.root, 'e:dg1')?.id).toBe('d:dg')
    for (const id of ['expl', 'fin', 'rh', 'it', 'maint', 'com', 'jur']) {
      const node = find(p.root, `d:${id}`)
      expect(parentOf(p.root, `d:${id}`)?.id).toBe('e:dg1')
      expect(node?.inferred).toBe(true)
    }
  })

  it('le DGA sans manager est rattaché (déduit) au responsable de son service', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps, 'SOTRA')
    expect(parentOf(p.root, 'e:dga')?.id).toBe('e:dg1')
    expect(find(p.root, 'e:dga')?.inferred).toBe(true)
  })

  it('les liens réels manager_id ne sont pas marqués déduits', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps, 'SOTRA')
    expect(parentOf(p.root, 'e:ch0')?.id).toBe('e:chef')
    expect(find(p.root, 'e:ch0')?.inferred).toBe(false)
    expect(find(p.root, 'e:chef')?.headcount).toBe(30)
  })

  it('un responsable désigné (departments.manager_id) prime sur la déduction', () => {
    const { depts, emps } = sotraLike()
    const withHead = depts.map((d) => (d.id === 'fin' ? { ...d, manager_id: 'compta' } : d))
    const p = buildPyramid(withHead, emps, 'SOTRA')
    expect(parentOf(p.root, 'e:compta')?.id).toBe('d:fin')
    expect(find(p.root, 'e:compta')?.inferred).toBe(false)
    expect(parentOf(p.root, 'e:daf')?.id).toBe('e:compta')
  })

  it('la hiérarchie réelle prime : un service dont le responsable a un manager se place sous ce manager (lien réel)', () => {
    const { depts, emps } = sotraLike()
    const linked = emps.map((e) => (e.id === 'daf' ? { ...e, manager_id: 'dg1' } : e))
    const p = buildPyramid(depts, linked, 'SOTRA')
    expect(parentOf(p.root, 'd:fin')?.id).toBe('e:dg1')
    expect(find(p.root, 'd:fin')?.inferred).toBe(false)
    expect(p.gaps.employeesWithoutManager.map((g) => g.id)).not.toContain('daf')
  })

  it('un chef d\'atelier rattaché au DGA reste sous le DGA avec son service', () => {
    const { depts, emps } = sotraLike()
    const more = [...emps, emp('yao', { job_title: 'Chef atelier', department_id: 'maint', manager_id: 'dga' }),
      emp('meca', { job_title: 'Mécanicien', department_id: 'maint', manager_id: 'yao' })]
    const p = buildPyramid(depts, more, 'SOTRA')
    expect(parentOf(p.root, 'd:maint')?.id).toBe('e:dga')
    expect(parentOf(p.root, 'e:meca')?.id).toBe('e:yao')
  })

  it('chaque salarié actif apparaît une et une seule fois', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps, 'SOTRA')
    expect(count(p.root, 'employee')).toBe(emps.length)
    expect(p.root.headcount).toBe(emps.length)
  })

  it('liste les salariés et services à compléter (le DG, sommet, est exempté)', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps, 'SOTRA')
    const ids = p.gaps.employeesWithoutManager.map((g) => g.id).sort()
    expect(ids).toEqual(['chef', 'compta', 'daf', 'dga'])
    expect(p.gaps.departmentsWithoutManager).toHaveLength(8)
    expect(p.gaps.departmentsWithoutManager.find((d) => d.id === 'fin')?.inferredHeadName).toBe('daf X')
    expect(p.stats.inferredLinks).toBeGreaterThan(0)
  })

  it('sans Direction Générale, les services se rangent sous l\'entreprise (sommet unique)', () => {
    const p = buildPyramid([dept('a', 'Atelier'), dept('b', 'Bureau')], [emp('x', { department_id: 'a' })], 'ACME')
    expect(p.root.children.map((c) => c.id).sort()).toEqual(['d:a', 'd:b'])
  })

  it('un salarié sans service et sans manager se rattache au responsable de la Direction Générale', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, [...emps, emp('free')], 'SOTRA')
    expect(parentOf(p.root, 'e:free')?.id).toBe('e:dg1')
    expect(find(p.root, 'e:free')?.inferred).toBe(true)
  })

  it('résiste aux cycles de manager_id et de parent_id', () => {
    const depts = [dept('a', 'A', { parent_id: 'b' }), dept('b', 'B', { parent_id: 'a' })]
    const emps = [
      emp('x', { department_id: 'a', manager_id: 'y' }),
      emp('y', { department_id: 'a', manager_id: 'z' }),
      emp('z', { department_id: 'a', manager_id: 'y' }),
    ]
    const p = buildPyramid(depts, emps, 'T')
    expect(count(p.root, 'employee')).toBe(3)
    expect(count(p.root, 'department')).toBe(2)
  })

  it('la fiche technique « Administrateur RH » n\'est pas une donnée à compléter', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, [...emps, emp('adm', { job_title: 'Administrateur RH', user_id: 'u1' })], 'SOTRA')
    expect(p.gaps.employeesWithoutManager.map((g) => g.id)).not.toContain('adm')
  })
})

describe('buildPyramid — mise à jour après mouvement / réorganisation', () => {
  it('un changement de manager_id déplace le salarié dans l\'arbre', () => {
    const { depts, emps } = sotraLike()
    const before = buildPyramid(depts, emps, 'SOTRA')
    expect(parentOf(before.root, 'e:ch1')?.id).toBe('e:chef')
    const moved = emps.map((e) => (e.id === 'ch1' ? { ...e, manager_id: 'ch0' } : e))
    const after = buildPyramid(depts, moved, 'SOTRA')
    expect(parentOf(after.root, 'e:ch1')?.id).toBe('e:ch0')
    expect(find(after.root, 'e:chef')?.headcount).toBe(30)
  })

  it('un changement de department_id déplace le salarié vers son nouveau service', () => {
    const { depts, emps } = sotraLike()
    const moved = emps.map((e) => (e.id === 'compta' ? { ...e, department_id: 'rh' } : e))
    const p = buildPyramid(depts, moved, 'SOTRA')
    expect(find(p.root, 'e:compta')?.departmentName).toBe('Ressources Humaines')
    expect(parentOf(p.root, 'e:compta')?.id).toBe('d:rh')
  })

  it('un salarié retiré des actifs disparaît (la requête filtre is_active / deleted_at)', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps.filter((e) => e.id !== 'ch2'), 'SOTRA')
    expect(find(p.root, 'e:ch2')).toBeNull()
  })

  it('un nouveau parent_id de service réorganise la pyramide', () => {
    const { depts, emps } = sotraLike()
    const reorg = depts.map((d) => (d.id === 'jur' ? { ...d, parent_id: 'fin' } : d))
    const p = buildPyramid(reorg, emps, 'SOTRA')
    expect(parentOf(p.root, 'd:jur')?.id).toBe('e:daf')
    expect(find(p.root, 'd:jur')?.inferred).toBe(false)
  })
})

describe('layoutForest — ramifications visibles, jamais une ligne droite', () => {
  it('les feuilles sont empilées en colonnes compactes sous leur chef', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps, 'SOTRA')
    const layout = layoutForest(toExportTree<PyramidNode>([p.root], pyramidLines, 'SOTRA', (n) => n.inferred))
    const chauffeurs = layout.nodes.filter((n) => n.id.startsWith('e:ch') && n.id !== 'e:chef')
    expect(chauffeurs).toHaveLength(30)
    // Feuilles empilées : 3 colonnes au plus, jamais une rangée.
    const columns = new Set(chauffeurs.map((n) => n.x))
    expect(columns.size).toBeLessThanOrEqual(3)
    expect(new Set(chauffeurs.map((n) => n.y)).size).toBeGreaterThanOrEqual(10)
    expect(chauffeurs.every((n) => n.compact)).toBe(true)
    // Aucun chevauchement de boîtes
    for (let i = 0; i < layout.nodes.length; i++) {
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const a = layout.nodes[i]!; const b = layout.nodes[j]!
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
        expect(overlap, `${a.id} / ${b.id}`).toBe(false)
      }
    }
  })

  it('un rattachement déduit est dessiné en pointillés (SVG)', () => {
    const { depts, emps } = sotraLike()
    const p = buildPyramid(depts, emps, 'SOTRA')
    const layout = layoutForest(toExportTree<PyramidNode>([p.root], pyramidLines, 'SOTRA', (n) => n.inferred))
    expect(layout.edges.some((e) => e.dashed)).toBe(true)
    expect(layout.edges.some((e) => e.kind === 'drop' && !e.dashed)).toBe(true)
    expect(renderSvg(layout, 'Organigramme pyramidal')).toContain('stroke-dasharray')
  })

  it('plusieurs racines sont regroupées sous un sommet unique', () => {
    const forest = [{ id: 'a', children: [] }, { id: 'b', children: [] }]
    const tree = toExportTree(forest, (n) => [n.id], 'Entreprise')
    expect(tree).toHaveLength(1)
    expect(tree[0]?.children).toHaveLength(2)
  })
})

describe('layoutForest — encadrants', () => {
  it('une rangée de plus de 4 encadrants se replie sur plusieurs lignes', () => {
    const mk = (id: string, kids: number) => ({ id, children: Array.from({ length: kids }, (_, i) => ({ id: `${id}-${i}`, children: [] })) })
    const root = { id: 'root', children: Array.from({ length: 9 }, (_, i) => mk(`m${i}`, 2)) }
    const layout = layoutForest([root])
    const managers = layout.nodes.filter((n) => /^m\d$/.test(n.id))
    expect(new Set(managers.map((n) => n.y)).size).toBeGreaterThan(1)
    for (const y of new Set(managers.map((n) => n.y))) expect(managers.filter((n) => n.y === y).length).toBeLessThanOrEqual(4)
  })
})
