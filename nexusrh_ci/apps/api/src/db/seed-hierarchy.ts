/**
 * Hiérarchie des tenants de démonstration — plan PUR + application en base.
 *
 * Utilisé par le seed (4 tenants), le scénario Woyaa, le tenant de démo créé
 * par le super_admin (seedDemoTenant) et le seed PME de test. Il ne s'exécute
 * QUE dans ces générateurs : le seed de production tourne en mode
 * préservation et ne rejoue jamais son corps, et aucune migration n'appelle
 * ce module (la hiérarchie réelle d'un client n'est jamais réécrite).
 *
 * Objectif, vérifié par le test d'invariant (seed-hierarchy.test.ts) :
 *   - un seul sommet actif par tenant (le DG) ;
 *   - tout autre salarié actif a un responsable actif, sans boucle ;
 *   - chaque service a un responsable (departments.manager_id) et pend du
 *     service de la direction générale (parent_id) ;
 *   - au plus MAX_DIRECT_REPORTS subordonnés directs par responsable.
 *
 * Les rattachements déjà posés (et valides) sont conservés : le plan ne fait
 * que COMPLÉTER — un responsable explicite du seed n'est jamais déplacé, sauf
 * pour casser une boucle ou désengorger un responsable au-delà du plafond.
 */
import type { Pool } from 'pg'
import { MAX_DIRECT_REPORTS, analyzeHierarchy, isTechnicalAdminRecord } from '../services/hierarchy.service.js'
import { ADMIN_EMPLOYEE_JOB_TITLE } from './admin-employee.js'
import { titleRank } from '../modules/org-chart/org-chart.service.js'

export interface PlanEmployee {
  id: string
  department_id: string | null
  job_title: string | null
  job_level?: string | null
  base_salary?: number | null
  manager_id: string | null
  user_id?: string | null
}

export interface PlanDepartment {
  id: string
  name: string
  code?: string | null
  manager_id: string | null
  parent_id: string | null
}

export interface HierarchyPlan {
  apexId: string | null
  /** Responsable final de chaque salarié planifié (null pour le sommet). */
  managerOf: Map<string, string | null>
  deptManager: Map<string, string>
  deptParent: Map<string, string | null>
}

const LEVEL_RANK: Record<string, number> = { cadre: 4, agent_maitrise: 3, employe: 2, ouvrier: 1 }

function score(e: PlanEmployee): number {
  return titleRank(e.job_title) * 10_000_000_000 + (LEVEL_RANK[e.job_level ?? ''] ?? 0) * 1_000_000_000 + (e.base_salary ?? 0)
}

/** Meilleur candidat (rang du poste, niveau, salaire ; ordre d'origine en cas d'égalité). */
function best(list: PlanEmployee[]): PlanEmployee | undefined {
  let top: PlanEmployee | undefined
  for (const e of list) if (!top || score(e) > score(top)) top = e
  return top
}

function isDgDepartment(d: PlanDepartment): boolean {
  const n = d.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  return (d.code ?? '').toUpperCase() === 'DG' || n.includes('direction generale') || n === 'direction'
}

/**
 * Calcule la hiérarchie complète d'un tenant. `emps` = salariés ACTIFS ; les
 * fiches techniques d'administrateur sont ignorées (ni sommet, ni subordonné).
 */
export function planHierarchy(depts: PlanDepartment[], allEmps: PlanEmployee[]): HierarchyPlan {
  const emps = allEmps.filter((e) => !isTechnicalAdminRecord(e))
  const byId = new Map(emps.map((e) => [e.id, e]))
  const managerOf = new Map<string, string | null>()
  for (const e of emps) {
    managerOf.set(e.id, e.manager_id && e.manager_id !== e.id && byId.has(e.manager_id) ? e.manager_id : null)
  }
  const deptById = new Map(depts.map((d) => [d.id, d]))
  const members = new Map<string, PlanEmployee[]>()
  for (const e of emps) {
    if (!e.department_id || !deptById.has(e.department_id)) continue
    const list = members.get(e.department_id) ?? []
    list.push(e)
    members.set(e.department_id, list)
  }

  // 1. Sommet : le mieux placé des salariés sans responsable (à défaut, de tous).
  const unmanaged = emps.filter((e) => managerOf.get(e.id) === null)
  const apex = best(unmanaged.length > 0 ? unmanaged : emps)
  const apexId = apex?.id ?? null
  if (apexId) managerOf.set(apexId, null)

  // 2. Service de direction générale : celui du sommet, sinon le premier « DG ».
  const dgDept = (apex?.department_id ? deptById.get(apex.department_id) : undefined) ?? depts.find(isDgDepartment)

  // 3. Responsable de chaque service : désigné et actif, sinon le mieux placé
  //    des membres rattachés hors du service (ou sans responsable), sinon le
  //    mieux placé des membres ; un service vide relève du sommet.
  const deptManager = new Map<string, string>()
  for (const d of depts) {
    const list = members.get(d.id) ?? []
    if (d.manager_id && byId.has(d.manager_id)) { deptManager.set(d.id, d.manager_id); continue }
    if (dgDept && d.id === dgDept.id && apexId) { deptManager.set(d.id, apexId); continue }
    const outward = list.filter((e) => {
      const m = managerOf.get(e.id)
      return m === null || m === undefined || byId.get(m)?.department_id !== d.id
    })
    const head = best(outward.length > 0 ? outward : list)
    const chosen = head?.id ?? apexId
    if (chosen) deptManager.set(d.id, chosen)
  }

  // 4. Services : tous pendent de la direction générale (sauf lien existant valide).
  const deptParent = new Map<string, string | null>()
  for (const d of depts) {
    if (dgDept && d.id === dgDept.id) { deptParent.set(d.id, null); continue }
    const parentOk = d.parent_id && deptById.has(d.parent_id) && d.parent_id !== d.id
    deptParent.set(d.id, parentOk ? d.parent_id : dgDept?.id ?? null)
  }
  // Boucle de services → rattachement direct à la direction générale.
  for (const d of depts) {
    const seen = new Set<string>([d.id])
    let cur = deptParent.get(d.id) ?? null
    while (cur) {
      if (seen.has(cur)) { deptParent.set(d.id, dgDept && dgDept.id !== d.id ? dgDept.id : null); break }
      seen.add(cur)
      cur = deptParent.get(cur) ?? null
    }
  }

  // 5. Salariés sans responsable : le responsable de leur service ; un
  //    responsable de service relève du responsable du service parent.
  const parentHead = (deptId: string | null | undefined, self: string): string | null => {
    let cur = deptId ? deptParent.get(deptId) ?? null : null
    const seen = new Set<string>()
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const h = deptManager.get(cur)
      if (h && h !== self) return h
      cur = deptParent.get(cur) ?? null
    }
    return apexId && apexId !== self ? apexId : null
  }
  for (const e of emps) {
    if (e.id === apexId || managerOf.get(e.id) !== null) continue
    const head = e.department_id ? deptManager.get(e.department_id) : undefined
    managerOf.set(e.id, head && head !== e.id ? head : parentHead(e.department_id, e.id))
  }

  // 6. Boucles : le maillon rencontré est rattaché au responsable de son
  //    service parent (à défaut, au sommet).
  for (const e of emps) {
    const seen = new Set<string>()
    let cur: string | null = e.id
    while (cur) {
      if (seen.has(cur)) {
        const node = byId.get(cur)
        managerOf.set(cur, cur === apexId ? null : parentHead(node?.department_id, cur))
        break
      }
      seen.add(cur)
      cur = managerOf.get(cur) ?? null
    }
  }

  // 7. Plafond de subordonnés directs : on nomme des relais (chefs d'équipe)
  //    parmi les subordonnés « simples » et on leur répartit les autres.
  const isDeptHead = new Set(deptManager.values())
  for (let guard = 0; guard < emps.length; guard++) {
    const directs = new Map<string, string[]>()
    for (const [id, m] of managerOf) if (m) directs.set(m, [...(directs.get(m) ?? []), id])
    const over = [...directs.entries()].find(([, list]) => list.length > MAX_DIRECT_REPORTS)
    if (!over) break
    const [, list] = over
    const plain = list.filter((id) => !isDeptHead.has(id) && !directs.has(id))
    const fixed = list.length - plain.length
    const room = Math.max(1, MAX_DIRECT_REPORTS - fixed)
    const sorted = plain.map((id) => byId.get(id)!).sort((a, b) => score(b) - score(a))
    const leadCount = Math.min(room, Math.max(1, Math.ceil(sorted.length / MAX_DIRECT_REPORTS)))
    const leads = sorted.slice(0, leadCount)
    const rest = sorted.slice(leadCount)
    if (leads.length === 0) break
    rest.forEach((e, i) => managerOf.set(e.id, leads[i % leads.length]!.id))
  }

  return { apexId, managerOf, deptManager, deptParent }
}

/**
 * Applique le plan au schéma d'un tenant de démonstration : ne modifie que ce
 * qui change. À n'appeler QUE depuis un générateur de démo.
 */
export async function applySeedHierarchy(pool: Pool, schema: string): Promise<HierarchyPlan> {
  const s = `"${schema}"`
  const depts = (await pool.query<PlanDepartment>(
    `SELECT id, name, code, manager_id, parent_id FROM ${s}.departments ORDER BY created_at NULLS LAST, name`,
  )).rows
  const emps = (await pool.query<PlanEmployee & { base_salary: string | number | null }>(
    `SELECT id, department_id, job_title, job_level, base_salary, manager_id, user_id
       FROM ${s}.employees
      WHERE is_active = true AND deleted_at IS NULL
      ORDER BY created_at NULLS LAST, id`,
  )).rows.map((e) => ({ ...e, base_salary: e.base_salary === null ? null : Number(e.base_salary) }))
  const plan = planHierarchy(depts, emps)

  for (const e of emps) {
    if (isTechnicalAdminRecord(e)) continue
    const next = plan.managerOf.get(e.id) ?? null
    if (next !== e.manager_id) {
      await pool.query(`UPDATE ${s}.employees SET manager_id = $1, updated_at = now() WHERE id = $2`, [next, e.id])
    }
  }
  for (const d of depts) {
    const mgr = plan.deptManager.get(d.id) ?? null
    const parent = plan.deptParent.get(d.id) ?? null
    if (mgr !== d.manager_id || parent !== d.parent_id) {
      await pool.query(`UPDATE ${s}.departments SET manager_id = $1, parent_id = $2, updated_at = now() WHERE id = $3`, [mgr, parent, d.id])
    }
  }
  // Contrôle de l'invariant sur le résultat : un écart est signalé, jamais tu.
  const report = analyzeHierarchy(emps.map((e) => ({ ...e, manager_id: isTechnicalAdminRecord(e) ? e.manager_id : plan.managerOf.get(e.id) ?? null })))
  if (emps.length > 0 && (report.roots.length !== 1 || report.inCycle.length > 0 || report.maxDirects.count > MAX_DIRECT_REPORTS)) {
    console.warn(`[hiérarchie] ${schema} : ${report.roots.length} sommet(s), ${report.inCycle.length} en boucle, `
      + `max ${report.maxDirects.count} subordonnés directs`)
  }
  return plan
}

/**
 * Responsable d'une embauche de démo : le responsable du service de l'offre,
 * à défaut le sommet. Les embauches du seed passent par le VRAI service
 * d'embauche, qui exige un responsable (sauf sommet).
 */
export async function seedHireManager(pool: Pool, schema: string, applicationId: string): Promise<string | null> {
  const s = `"${schema}"`
  const r = await pool.query<{ manager_id: string | null }>(
    `SELECT d.manager_id
       FROM ${s}.applications a
       JOIN ${s}.recruitment_jobs j ON j.id = a.job_id
       JOIN ${s}.departments d ON d.id = j.department_id
       JOIN ${s}.employees m ON m.id = d.manager_id AND m.is_active = true AND m.deleted_at IS NULL
      WHERE a.id = $1`,
    [applicationId],
  )
  if (r.rows[0]?.manager_id) return r.rows[0].manager_id
  const apex = await pool.query<{ id: string }>(
    `SELECT e.id FROM ${s}.employees e
      WHERE e.manager_id IS NULL AND e.is_active = true AND e.deleted_at IS NULL
        AND NOT (e.user_id IS NOT NULL AND e.job_title IS NOT DISTINCT FROM $1)
      ORDER BY e.created_at NULLS LAST, e.id LIMIT 1`,
    [ADMIN_EMPLOYEE_JOB_TITLE],
  )
  return apex.rows[0]?.id ?? null
}
