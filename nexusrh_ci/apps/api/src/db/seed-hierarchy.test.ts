/**
 * Invariant de hiérarchie des tenants de démonstration (sans base) :
 *   - exactement un sommet actif ;
 *   - zéro salarié actif sans responsable hors sommet ;
 *   - zéro boucle ;
 *   - zéro service sans responsable ;
 *   - au plus 12 subordonnés directs.
 * Le même contrôle a été rejoué sur un PostgreSQL 16 réel après un seed
 * complet (voir le rapport de la PR) ; ici on garde la partie déterministe.
 */
import { describe, it, expect } from 'vitest'
import { planHierarchy, type PlanDepartment, type PlanEmployee } from './seed-hierarchy.js'
import { SOTRA_LEADERS, SOTRA_TEAMS, SOTRA_DEPT_HEADS } from './seed-hierarchy-data.js'
import { analyzeHierarchy, MAX_DIRECT_REPORTS } from '../services/hierarchy.service.js'

function invariants(depts: PlanDepartment[], emps: PlanEmployee[]) {
  const plan = planHierarchy(depts, emps)
  const rows = emps.map((e) => ({ id: e.id, manager_id: plan.managerOf.get(e.id) ?? null, job_title: e.job_title, user_id: e.user_id ?? null }))
  const report = analyzeHierarchy(rows)
  expect(report.roots).toHaveLength(1)
  expect(report.roots[0]).toBe(plan.apexId)
  expect(report.danglingManager).toEqual([])
  expect(report.inCycle).toEqual([])
  expect(report.maxDirects.count).toBeLessThanOrEqual(MAX_DIRECT_REPORTS)
  for (const d of depts) expect(plan.deptManager.get(d.id), `service ${d.name}`).toBeTruthy()
  return { plan, report }
}

/** Reproduit l'organisation SOTRA telle que seed.ts l'insère. */
function sotraOrg() {
  const codes = Object.keys(SOTRA_DEPT_HEADS)
  const depts: PlanDepartment[] = codes.map((c) => ({ id: `d-${c}`, name: c === 'DG' ? 'Direction Générale' : c, code: c, manager_id: null, parent_id: null }))
  const id = new Map<string, string>()
  const emps: PlanEmployee[] = []
  const add = (key: string, dept: string, title: string, manager: string | null, level = 'cadre', salary = 500_000) => {
    const e: PlanEmployee = { id: `e-${key}`, department_id: `d-${dept}`, job_title: title, job_level: level, base_salary: salary, manager_id: manager }
    emps.push(e)
    id.set(key, e.id)
    return e
  }
  for (const l of SOTRA_LEADERS) add(l.key, l.dept, l.title, l.manager ? id.get(l.manager)! : null, l.level, l.salary)
  add('depot', 'EXP', 'Chef de dépôt', id.get('dg')!, 'agent_maitrise', 380_000)
  let n = 0
  const regul: string[] = []
  for (const t of SOTRA_TEAMS) {
    for (let i = 0; i < t.size; i++) {
      const mgrs = t.managers.map((k) => id.get(k)!)
      const e = add(`m${n++}`, t.dept, t.titles[i % t.titles.length]!, mgrs[i % mgrs.length]!, t.level ?? 'employe', 150_000)
      if (t.leadKey) regul.push(e.id)
    }
  }
  // Exploitation : les agents passent sous les 3 régulateurs (seed.ts).
  emps.filter((e) => e.department_id === 'd-EXP' && e.manager_id === id.get('depot') && !regul.includes(e.id))
    .forEach((e, i) => { e.manager_id = regul[i % regul.length]! })
  for (const d of depts) {
    d.manager_id = id.get(SOTRA_DEPT_HEADS[d.code!]!)!
    d.parent_id = d.code === 'DG' ? null : 'd-DG'
  }
  return { depts, emps, id }
}

describe('SOTRA — organisation de démo alignée sur la production', () => {
  it('respecte les invariants et le seed n’a rien à compléter', () => {
    const { depts, emps } = sotraOrg()
    const { plan } = invariants(depts, emps)
    for (const e of emps) expect(plan.managerOf.get(e.id), e.job_title ?? e.id).toBe(e.manager_id)
    for (const d of depts) {
      expect(plan.deptManager.get(d.id)).toBe(d.manager_id)
      expect(plan.deptParent.get(d.id)).toBe(d.parent_id)
    }
  })

  it('Nadège Coulibaly au sommet, 8 subordonnés directs nommés', () => {
    const { emps, id } = sotraOrg()
    const directs = emps.filter((e) => e.manager_id === id.get('dg')).map((e) => e.job_title)
    expect(directs.sort()).toEqual([
      'Chef de dépôt', 'Conseillère juridique', 'DAF', 'DRH', 'DSI',
      'Directeur Général Adjoint', 'Directeur Général SOTRA Bouaké', 'Secrétaire de direction',
    ].sort())
    expect(SOTRA_LEADERS[0]).toMatchObject({ firstName: 'Nadège', lastName: 'Coulibaly', manager: null })
  })

  it('atelier et sécurité sous le DGA ; développeurs sous le chef de projet IT ; DG Bouaké sous la DG', () => {
    const { emps, id } = sotraOrg()
    const by = (title: string) => emps.filter((e) => e.job_title === title)
    expect(by('Chef atelier')[0]!.manager_id).toBe(id.get('dga'))
    expect(by('Chef sécurité')[0]!.manager_id).toBe(id.get('dga'))
    for (const dev of by('Développeur')) expect(dev.manager_id).toBe(id.get('cpit'))
    for (const m of by('Mécanicien')) expect(m.manager_id).toBe(id.get('atelier'))
    expect(by('Directeur Général SOTRA Bouaké')[0]!.manager_id).toBe(id.get('dg'))
  })

  it('Exploitation : 3 régulateurs sous le chef de dépôt, chacun ≤ 12 agents', () => {
    const { emps, id } = sotraOrg()
    const regul = emps.filter((e) => e.job_title === 'Régulateur')
    expect(regul).toHaveLength(3)
    for (const r of regul) {
      expect(r.manager_id).toBe(id.get('depot'))
      const team = emps.filter((e) => e.manager_id === r.id).length
      expect(team).toBeGreaterThan(0)
      expect(team).toBeLessThanOrEqual(MAX_DIRECT_REPORTS)
    }
  })

  it('sommets insérés avant leurs subordonnés ; aucun intitulé d’encadrement tiré au hasard', () => {
    const seen = new Set<string>()
    for (const l of SOTRA_LEADERS) {
      if (l.manager) expect(seen.has(l.manager), l.key).toBe(true)
      seen.add(l.key)
    }
    const leaderTitles = /directeur|directrice|\bdg\b|\bdaf\b|\bdrh\b|\bdsi\b|chef|responsable/i
    for (const t of SOTRA_TEAMS) for (const title of t.titles) expect(title).not.toMatch(leaderTitles)
    // Kouassi (employe@sotra.ci) : 1re équipe, Direction Générale, cadre (offres internes).
    expect(SOTRA_TEAMS[0]).toMatchObject({ dept: 'DG', size: 1 })
    expect(SOTRA_TEAMS[0]!.salaryRange![0]).toBeGreaterThanOrEqual(300_000)
  })
})

describe('planHierarchy — complète une organisation partielle', () => {
  const dept = (id: string, name: string, extra: Partial<PlanDepartment> = {}): PlanDepartment =>
    ({ id, name, code: null, manager_id: null, parent_id: null, ...extra })
  const emp = (id: string, d: string | null, title: string, salary = 200_000, manager: string | null = null, extra: Partial<PlanEmployee> = {}): PlanEmployee =>
    ({ id, department_id: d, job_title: title, job_level: null, base_salary: salary, manager_id: manager, ...extra })

  it('aucun rattachement : sommet = le DG, chaque service a son responsable, sous la DG', () => {
    const depts = [dept('dg', 'Direction Générale'), dept('rh', 'RH'), dept('it', 'Informatique'), dept('vide', 'Service vide')]
    const emps = [
      emp('a', 'rh', 'Chargée RH', 200_000), emp('ceo', 'dg', 'Directeur Général', 1_500_000),
      emp('drh', 'rh', 'DRH', 900_000), emp('sec', 'dg', 'Secrétaire', 300_000), emp('dev', 'it', 'Développeur', 400_000),
      emp('sans', null, 'Chauffeur', 120_000),
    ]
    const { plan } = invariants(depts, emps)
    expect(plan.apexId).toBe('ceo')
    expect(plan.managerOf.get('a')).toBe('drh')
    expect(plan.managerOf.get('drh')).toBe('ceo')
    expect(plan.managerOf.get('sec')).toBe('ceo')
    expect(plan.managerOf.get('dev')).toBe('ceo')     // seul membre : responsable de son service, sous la DG
    expect(plan.managerOf.get('sans')).toBe('ceo')    // sans service : sous le sommet
    expect(plan.deptManager.get('vide')).toBe('ceo')  // service vide : relève du sommet
    expect(plan.deptParent.get('rh')).toBe('dg')
    expect(plan.deptParent.get('dg')).toBeNull()
  })

  it('conserve les rattachements explicites valides', () => {
    const depts = [dept('dg', 'Direction Générale')]
    const emps = [emp('ceo', 'dg', 'Directeur Général', 1_500_000), emp('dga', 'dg', 'DGA', 1_000_000, 'ceo'), emp('x', 'dg', 'Assistant', 300_000, 'dga')]
    const { plan } = invariants(depts, emps)
    expect(plan.managerOf.get('x')).toBe('dga')
  })

  it('plus de 12 subordonnés : des relais d’équipe sont nommés', () => {
    const depts = [dept('dg', 'Direction Générale'), dept('exp', 'Exploitation')]
    const emps = [emp('ceo', 'dg', 'Directeur Général', 1_500_000), emp('chef', 'exp', 'Chef de dépôt', 400_000, 'ceo')]
    for (let i = 0; i < 30; i++) emps.push(emp(`c${i}`, 'exp', 'Conducteur', 100_000 + i, 'chef'))
    const { report, plan } = invariants(depts, emps)
    expect(report.directs.get('chef')).toBe(3)
    expect(plan.managerOf.get('c29')).toBe('chef') // les mieux payés deviennent relais
  })

  it('casse une boucle et ignore la fiche technique de l’administrateur', () => {
    const depts = [dept('dg', 'Direction Générale'), dept('fin', 'Finance')]
    const emps = [
      emp('ceo', 'dg', 'Directeur Général', 1_500_000),
      emp('a', 'fin', 'Comptable', 200_000, 'b'), emp('b', 'fin', 'Comptable', 210_000, 'a'),
      emp('adm', null, 'Administrateur RH', 0, null, { user_id: 'u1' }),
    ]
    const { plan, report } = invariants(depts, emps)
    expect(plan.managerOf.has('adm')).toBe(false)
    expect(report.technical).toEqual(['adm'])
  })

  it('responsable désigné inactif (absent des actifs) : remplacé', () => {
    const depts = [dept('dg', 'Direction Générale', { manager_id: 'parti' }), dept('rh', 'RH', { manager_id: 'parti' })]
    const emps = [emp('ceo', 'dg', 'Directeur Général', 1_500_000), emp('r', 'rh', 'Chargé RH', 200_000, 'parti')]
    const { plan } = invariants(depts, emps)
    expect(plan.deptManager.get('dg')).toBe('ceo')
    expect(plan.deptManager.get('rh')).toBe('r')
    expect(plan.managerOf.get('r')).toBe('ceo')
  })
})
