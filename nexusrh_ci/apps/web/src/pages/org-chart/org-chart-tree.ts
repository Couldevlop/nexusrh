/**
 * Organigramme — modèle de rendu PUR (aucune dépendance React), testé à part.
 *
 * Les trois vues de l'API (pyramide, services, hiérarchie réelle) sont
 * normalisées en `VNode`. Une forêt n'est jamais rendue en rangée unique :
 * `withSingleRoot` la regroupe sous un sommet (l'entreprise).
 */

// ─── Types miroir de apps/api/src/modules/org-chart/org-chart.service.ts ─────
export interface DeptNode {
  id: string; name: string; code: string | null; managerName: string | null
  headcount: number; totalHeadcount: number; children: DeptNode[]
}
export interface EmpNode {
  id: string; name: string; title: string | null; departmentName: string | null
  photoUrl: string | null; children: EmpNode[]
}
export interface PyramidNode {
  id: string; kind: 'company' | 'department' | 'employee'; refId: string | null
  name: string; title: string | null; code: string | null; departmentName: string | null
  headcount: number; inferred: boolean; isHead: boolean; children: PyramidNode[]
}
export interface PyramidGapEmployee {
  id: string; name: string; title: string | null; departmentName: string | null
  reason: 'no_manager' | 'manager_unavailable'
}
export interface PyramidGapDepartment { id: string; name: string; inferredHeadName: string | null }
export interface Pyramid {
  root: PyramidNode
  gaps: { employeesWithoutManager: PyramidGapEmployee[]; departmentsWithoutManager: PyramidGapDepartment[] }
  stats: { employees: number; departments: number; inferredLinks: number }
}

export type VKind = 'company' | 'department' | 'employee'

/** Nœud normalisé pour le rendu. */
export interface VNode {
  id: string
  kind: VKind
  /** Identifiant métier (salarié ou service), pour les liens vers les fiches. */
  refId: string | null
  name: string
  /** Poste (salarié) ou responsable (service). */
  subtitle: string | null
  departmentName: string | null
  headcount: number
  inferred: boolean
  isHead: boolean
  children: VNode[]
}

/** Au-delà de ce nombre d'enfants, ils sont répartis en rangées sous un bus. */
export const WRAP_THRESHOLD = 6
/** Nombre de frères par rangée en mode réparti. */
export const WRAP_COLUMNS = 4

export function fromPyramid(n: PyramidNode): VNode {
  return {
    id: n.id, kind: n.kind, refId: n.refId, name: n.name,
    subtitle: n.title, departmentName: n.departmentName,
    headcount: n.headcount, inferred: n.inferred, isHead: n.isHead,
    children: n.children.map(fromPyramid),
  }
}

export function fromDepartment(n: DeptNode): VNode {
  return {
    id: `d:${n.id}`, kind: 'department', refId: n.id,
    name: n.code ? `${n.name} (${n.code})` : n.name,
    subtitle: n.managerName, departmentName: null, headcount: n.totalHeadcount,
    inferred: false, isHead: false, children: n.children.map(fromDepartment),
  }
}

export function fromEmployee(n: EmpNode): VNode {
  const countDesc = (x: EmpNode): number => x.children.reduce((s, c) => s + 1 + countDesc(c), 0)
  return {
    id: `e:${n.id}`, kind: 'employee', refId: n.id, name: n.name,
    subtitle: n.title, departmentName: n.departmentName, headcount: countDesc(n),
    inferred: false, isHead: false, children: n.children.map(fromEmployee),
  }
}

/** Sommet unique : une forêt est regroupée sous l'entreprise. */
export function withSingleRoot(roots: VNode[], companyName: string): VNode | null {
  if (roots.length === 0) return null
  if (roots.length === 1) return roots[0] ?? null
  const count = (n: VNode): number => (n.kind === 'employee' ? 1 : 0) + n.children.reduce((s, c) => s + count(c), 0)
  return {
    id: '__company__', kind: 'company', refId: null, name: companyName, subtitle: null,
    departmentName: null, headcount: roots.reduce((s, r) => s + count(r), 0),
    inferred: false, isHead: false, children: roots,
  }
}

/** Index id → nœud et id → parent. */
export function indexTree(root: VNode): { byId: Map<string, VNode>; parentOf: Map<string, string | null> } {
  const byId = new Map<string, VNode>()
  const parentOf = new Map<string, string | null>()
  const walk = (n: VNode, parent: string | null) => {
    byId.set(n.id, n)
    parentOf.set(n.id, parent)
    for (const c of n.children) walk(c, n.id)
  }
  walk(root, null)
  return { byId, parentOf }
}

/** Chemin du sommet jusqu'au nœud (inclus). Vide si inconnu. */
export function pathTo(id: string, parentOf: Map<string, string | null>): string[] {
  if (!parentOf.has(id)) return []
  const path: string[] = []
  let cursor: string | null | undefined = id
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    path.unshift(cursor)
    cursor = parentOf.get(cursor) ?? null
  }
  return path
}

/** Répartit des frères en rangées (une seule rangée sous le seuil). */
export function siblingRows<T>(children: T[]): T[][] {
  if (children.length <= WRAP_THRESHOLD) return [children]
  const rows: T[][] = []
  for (let i = 0; i < children.length; i += WRAP_COLUMNS) rows.push(children.slice(i, i + WRAP_COLUMNS))
  return rows
}

/** Salariés de l'arbre, pour la recherche (nom + poste). */
export function searchableEmployees(root: VNode): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = []
  const walk = (n: VNode) => {
    if (n.kind === 'employee') out.push({ id: n.id, label: n.subtitle ? `${n.name} — ${n.subtitle}` : n.name })
    n.children.forEach(walk)
  }
  walk(root)
  return out.sort((a, b) => a.label.localeCompare(b.label, 'fr'))
}

function normalize(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
}

/** Recherche tolérante (accents, casse) : correspondance exacte d'abord, puis partielle. */
export function findEmployee(root: VNode, query: string): VNode | null {
  const q = normalize(query.split(' — ')[0] ?? query)
  if (!q) return null
  let partial: VNode | null = null
  const stack: VNode[] = [root]
  while (stack.length) {
    const n = stack.shift() as VNode
    if (n.kind === 'employee') {
      const name = normalize(n.name)
      if (name === q) return n
      if (!partial && (name.includes(q) || normalize(n.subtitle ?? '').includes(q))) partial = n
    }
    stack.push(...n.children)
  }
  return partial
}

/** Identifiants des nœuds ayant des enfants (pour « tout réduire »). */
export function collectParentIds(root: VNode | null): string[] {
  if (!root) return []
  const out: string[] = []
  const walk = (n: VNode) => { if (n.children.length > 0) { out.push(n.id); n.children.forEach(walk) } }
  walk(root)
  return out
}
