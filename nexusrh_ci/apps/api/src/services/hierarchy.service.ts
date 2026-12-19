/**
 * Hiérarchie des salariés — analyse PURE (zéro dépendance DB/Fastify).
 *
 * Source unique pour :
 *   - les compteurs « à compléter » de l'organigramme (org-chart.service.ts) ;
 *   - la règle « pas de salarié sans hiérarchie » (employee-hierarchy.guard.ts) ;
 *   - le test d'invariant du seed (une racine, zéro orphelin, zéro cycle,
 *     au plus 12 subordonnés directs).
 *
 * Règle retenue : UN SOMMET UNIQUE PAR TENANT (y compris en multi-filiales :
 * le DG d'une filiale reporte au DG du groupe). Les fiches techniques créées
 * automatiquement pour les comptes administrateur (« Administrateur RH »,
 * db/admin-employee.ts) ne comptent pas : sans cette exception, la fiche de
 * l'admin créée à la mise en service du tenant prendrait la place du sommet
 * et le DG ne pourrait jamais être saisi.
 */
import { ADMIN_EMPLOYEE_JOB_TITLE } from '../db/admin-employee.js'

/** Plafond de subordonnés directs visé par le seed et signalé à la RH. */
export const MAX_DIRECT_REPORTS = 12

export interface HierarchyRow {
  id: string
  manager_id: string | null
  job_title?: string | null
  user_id?: string | null
}

/** Fiche technique d'un compte administrateur (exclue des règles de hiérarchie). */
export function isTechnicalAdminRecord(row: { job_title?: string | null; user_id?: string | null }): boolean {
  return Boolean(row.user_id) && row.job_title === ADMIN_EMPLOYEE_JOB_TITLE
}

export interface HierarchyReport {
  /** Salariés sans responsable valide (manager_id NULL, inconnu ou inactif). */
  roots: string[]
  /** Salariés dont le manager_id pointe vers une fiche absente des actifs. */
  danglingManager: string[]
  /** Salariés pris dans un cycle de manager_id. */
  inCycle: string[]
  /** Nombre de subordonnés directs par responsable. */
  directs: Map<string, number>
  maxDirects: { managerId: string | null; count: number }
  /** Fiches techniques ignorées. */
  technical: string[]
}

/**
 * Analyse un ensemble de salariés ACTIFS. Une fiche technique d'administrateur
 * n'est ni une racine ni un orphelin.
 */
export function analyzeHierarchy(rows: HierarchyRow[]): HierarchyReport {
  const byId = new Map<string, HierarchyRow>()
  for (const r of rows) byId.set(r.id, r)
  const technical = rows.filter(isTechnicalAdminRecord).map((r) => r.id)
  const techSet = new Set(technical)

  const roots: string[] = []
  const dangling: string[] = []
  const directs = new Map<string, number>()
  for (const r of rows) {
    if (techSet.has(r.id)) continue
    if (!r.manager_id || r.manager_id === r.id) { roots.push(r.id); continue }
    if (!byId.has(r.manager_id)) { roots.push(r.id); dangling.push(r.id); continue }
    directs.set(r.manager_id, (directs.get(r.manager_id) ?? 0) + 1)
  }

  // Cycles : remontée bornée depuis chaque nœud.
  const inCycle = new Set<string>()
  for (const r of rows) {
    const seen = new Set<string>()
    let cursor: string | null = r.id
    while (cursor) {
      if (seen.has(cursor)) { if (cursor === r.id) inCycle.add(r.id); break }
      seen.add(cursor)
      const next: string | null = byId.get(cursor)?.manager_id ?? null
      if (next === r.id) { inCycle.add(r.id); break }
      cursor = next && byId.has(next) ? next : null
    }
  }

  let maxDirects: { managerId: string | null; count: number } = { managerId: null, count: 0 }
  for (const [managerId, count] of directs) {
    if (count > maxDirects.count) maxDirects = { managerId, count }
  }

  return { roots, danglingManager: dangling, inCycle: [...inCycle], directs, maxDirects, technical }
}

/** Vrai si rattacher `employeeId` à `managerId` crée un cycle (données en mémoire). */
export function createsCycle(
  employeeId: string,
  managerId: string,
  managerOf: Map<string, string | null>,
): boolean {
  let cursor: string | null = managerId
  const seen = new Set<string>()
  while (cursor) {
    if (cursor === employeeId) return true
    if (seen.has(cursor)) return false
    seen.add(cursor)
    cursor = managerOf.get(cursor) ?? null
  }
  return false
}
