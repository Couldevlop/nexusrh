/**
 * Organigramme dynamique — logique PURE (zéro dépendance Fastify/DB/pdf-lib).
 *
 * L'organigramme est DÉRIVÉ des tables existantes `departments` et `employees`
 * (relations parent_id / manager_id) : aucune nouvelle table, donc aucune
 * migration. La « mise à jour automatique » exigée par le cahier des charges est
 * native — chaque appel reconstruit l'arbre à partir des données vivantes.
 *
 * SÉCURITÉ (OWASP A01/A02) : ce service ne manipule QUE des champs de niveau 1
 * (organigramme général = donnée publique) — nom, intitulé de poste, service,
 * photo. Aucune donnée sensible (salaire, NNI, IBAN…) n'entre ici : la requête
 * SQL côté routes ne les sélectionne pas et ces fonctions ne les acceptent pas.
 *
 * Couche « domain » de la Clean Architecture : entièrement testable sans
 * infrastructure (voir org-chart.service.test.ts).
 */

import { isTechnicalAdminRecord } from '../../services/hierarchy.service.js'

// ─── Entrées brutes (sous-ensemble NON SENSIBLE des colonnes) ────────────────
export interface DeptRow {
  id: string
  name: string
  code: string | null
  manager_id: string | null
  parent_id: string | null
}

export interface EmpRow {
  id: string
  first_name: string
  last_name: string
  job_title: string | null
  department_id: string | null
  manager_id: string | null
  profile_photo_url?: string | null
  /** Niveau technique (cadre / agent_maitrise / employe / ouvrier) — sert à déduire un responsable. */
  job_level?: string | null
  /** Compte lié : sert uniquement à reconnaître la fiche technique d'un admin. */
  user_id?: string | null
}

// ─── Nœuds d'arbre ───────────────────────────────────────────────────────────
export interface DeptNode {
  id: string
  name: string
  code: string | null
  managerName: string | null
  /** Effectif rattaché DIRECTEMENT à ce service. */
  headcount: number
  /** Effectif cumulé (ce service + tous ses sous-services). */
  totalHeadcount: number
  children: DeptNode[]
}

export interface EmpNode {
  id: string
  name: string
  title: string | null
  departmentName: string | null
  photoUrl: string | null
  children: EmpNode[]
}

/** Vrai si rattacher `childId` à `parentId` créerait un cycle (remontée des parents). */
function wouldCycle(
  childId: string,
  parentId: string,
  parentOf: Map<string, string | null>,
): boolean {
  let cursor: string | null | undefined = parentId
  const seen = new Set<string>()
  while (cursor) {
    if (cursor === childId) return true
    if (seen.has(cursor)) return true // cycle préexistant dans les données
    seen.add(cursor)
    cursor = parentOf.get(cursor) ?? null
  }
  return false
}

/**
 * Construit la forêt des SERVICES (organigramme par direction/département).
 * Racines = services sans parent (ou parent introuvable). Robuste aux cycles.
 */
export function buildDepartmentTree(depts: DeptRow[], emps: EmpRow[]): DeptNode[] {
  const empName = new Map<string, string>()
  const directHeadcount = new Map<string, number>()
  for (const e of emps) {
    empName.set(e.id, `${e.first_name} ${e.last_name}`.trim())
    if (e.department_id) {
      directHeadcount.set(e.department_id, (directHeadcount.get(e.department_id) ?? 0) + 1)
    }
  }

  const byId = new Map<string, DeptNode>()
  for (const d of depts) {
    byId.set(d.id, {
      id: d.id,
      name: d.name,
      code: d.code,
      managerName: d.manager_id ? empName.get(d.manager_id) ?? null : null,
      headcount: directHeadcount.get(d.id) ?? 0,
      totalHeadcount: 0,
      children: [],
    })
  }

  const parentOf = new Map<string, string | null>()
  for (const d of depts) parentOf.set(d.id, d.parent_id)

  const roots: DeptNode[] = []
  for (const d of depts) {
    const node = byId.get(d.id)
    if (!node) continue
    const parent = d.parent_id ? byId.get(d.parent_id) : undefined
    if (parent && d.parent_id !== d.id && !wouldCycle(d.id, d.parent_id as string, parentOf)) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }
  }

  // Effectif cumulé (post-ordre, garde anti-cycle déjà assurée par la structure).
  const computeTotal = (node: DeptNode): number => {
    let total = node.headcount
    for (const c of node.children) total += computeTotal(c)
    node.totalHeadcount = total
    return total
  }
  for (const r of roots) computeTotal(r)

  return roots
}

/**
 * Construit la forêt HIÉRARCHIQUE (qui reporte à qui) via manager_id.
 * Racines = employés sans manager (ou manager hors périmètre). Si `rootId` est
 * fourni, ne renvoie que le sous-arbre de cet employé. Robuste aux cycles.
 */
export function buildReportingTree(
  emps: EmpRow[],
  rootId?: string | null,
  deptNames?: Map<string, string>,
): EmpNode[] {
  const deptName = deptNames ?? new Map<string, string>()

  const byId = new Map<string, EmpNode>()
  for (const e of emps) {
    byId.set(e.id, {
      id: e.id,
      name: `${e.first_name} ${e.last_name}`.trim(),
      title: e.job_title ?? null,
      departmentName: e.department_id ? deptName.get(e.department_id) ?? null : null,
      photoUrl: e.profile_photo_url ?? null,
      children: [],
    })
  }

  const parentOf = new Map<string, string | null>()
  for (const e of emps) parentOf.set(e.id, e.manager_id)

  const roots: EmpNode[] = []
  for (const e of emps) {
    const node = byId.get(e.id)
    if (!node) continue
    const manager = e.manager_id ? byId.get(e.manager_id) : undefined
    if (manager && e.manager_id !== e.id && !wouldCycle(e.id, e.manager_id as string, parentOf)) {
      manager.children.push(node)
    } else {
      roots.push(node)
    }
  }

  if (rootId) {
    const sub = byId.get(rootId)
    return sub ? [sub] : []
  }
  return roots
}

// ─── Vue PYRAMIDALE (organisation de l'entreprise) ───────────────────────────
//
// Sommet unique = l'entreprise, puis la Direction Générale, les directions et
// services, le responsable de chaque service, puis les équipes. La vue reste
// pyramidale même quand les données sont incomplètes : un rattachement qui
// n'est PAS écrit en base (service sans parent, responsable non désigné,
// salarié sans manager) est DÉDUIT à la volée et marqué `inferred: true`.
// Rien n'est jamais écrit en base : la RH corrige la vraie donnée à partir des
// listes `gaps`.

export type PyramidKind = 'company' | 'department' | 'employee'

export interface PyramidNode {
  /** Identifiant unique dans l'arbre : `company`, `d:<uuid>` ou `e:<uuid>`. */
  id: string
  kind: PyramidKind
  /** Identifiant métier (service ou salarié), null pour l'entreprise. */
  refId: string | null
  name: string
  /** Intitulé de poste (salarié) ou nom du responsable (service). */
  title: string | null
  code: string | null
  departmentName: string | null
  /** Effectif : cumulé pour un service/l'entreprise, nombre de subordonnés pour un salarié. */
  headcount: number
  /** Le lien vers le parent est déduit (absent des données). */
  inferred: boolean
  /** Salarié responsable de son service (désigné ou déduit). */
  isHead: boolean
  children: PyramidNode[]
}

export interface PyramidGapEmployee {
  id: string
  name: string
  title: string | null
  departmentName: string | null
  /** `no_manager` : manager_id vide ; `manager_unavailable` : responsable inactif, invisible ou cycle. */
  reason: 'no_manager' | 'manager_unavailable'
}

export interface PyramidGapDepartment {
  id: string
  name: string
  /** Responsable déduit affiché à la place (null si service vide). */
  inferredHeadName: string | null
}

export interface Pyramid {
  root: PyramidNode
  gaps: {
    employeesWithoutManager: PyramidGapEmployee[]
    departmentsWithoutManager: PyramidGapDepartment[]
  }
  stats: { employees: number; departments: number; inferredLinks: number }
}

const LEVEL_RANK: Record<string, number> = { cadre: 4, agent_maitrise: 3, employe: 2, ouvrier: 1 }

function normalize(s: string | null | undefined): string {
  return (s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
}

/** Rang hiérarchique lu dans l'intitulé de poste (plus haut = plus élevé). */
export function titleRank(title: string | null | undefined): number {
  const t = normalize(title)
  if (!t) return 0
  const director = /\b(directeur|directrice)\b|\bdg\b|\bdga\b|\bdaf\b|\bdrh\b|\bdsi\b|\bpdg\b|president/.test(t)
  if (director && /general|generale|\bdg\b|\bpdg\b|president/.test(t) && !/adjoint|\bdga\b/.test(t)) return 7
  if (/adjoint|\bdga\b/.test(t) && director) return 6
  if (director) return 5
  if (/\b(chef|responsable|manager|head)\b/.test(t)) return 4
  if (/\b(superviseur|superviseure|regulateur|coordinateur|coordinatrice|lead)\b/.test(t)) return 3
  return 0
}

function empRank(e: EmpRow): number {
  return titleRank(e.job_title) * 10 + (LEVEL_RANK[normalize(e.job_level)] ?? 0)
}

function isGeneralManagementDept(d: DeptRow): boolean {
  const n = normalize(d.name)
  return /direction generale|^dg$/.test(n) || normalize(d.code) === 'dg'
}

const empFullName = (e: EmpRow): string => `${e.first_name} ${e.last_name}`.trim()

/**
 * Construit la pyramide. `emps` = salariés ACTIFS déjà filtrés sur le périmètre
 * de l'utilisateur : rien hors périmètre n'est déduit ni compté.
 */
export function buildPyramid(depts: DeptRow[], emps: EmpRow[], companyName: string): Pyramid {
  const empById = new Map<string, EmpRow>()
  for (const e of emps) empById.set(e.id, e)
  const deptById = new Map<string, DeptRow>()
  for (const d of depts) deptById.set(d.id, d)

  // 1. Arbre des services (parents valides, sans cycle).
  const rawDeptParent = new Map<string, string | null>()
  for (const d of depts) rawDeptParent.set(d.id, d.parent_id)
  const deptParent = new Map<string, string | null>()
  for (const d of depts) {
    const ok = d.parent_id !== null && d.parent_id !== d.id && deptById.has(d.parent_id)
      && !wouldCycle(d.id, d.parent_id, rawDeptParent)
    deptParent.set(d.id, ok ? d.parent_id : null)
  }
  const rootDepts = depts.filter((d) => !deptParent.get(d.id))
  const dgDept = rootDepts.find(isGeneralManagementDept) ?? null

  // 2. Membres par service.
  const members = new Map<string, EmpRow[]>()
  for (const e of emps) {
    if (!e.department_id || !deptById.has(e.department_id)) continue
    const list = members.get(e.department_id) ?? []
    list.push(e)
    members.set(e.department_id, list)
  }

  // 3. Responsable de chaque service : désigné (departments.manager_id), sinon
  //    déduit. Un salarié n'est « placé » responsable que d'un seul service.
  const placedHead = new Map<string, { empId: string; inferred: boolean }>()
  const headOfEmp = new Map<string, string>() // empId → deptId
  const designated = [...depts].sort((a, b) => {
    // Le service propre du responsable d'abord, pour le placer chez lui.
    const own = (d: DeptRow) => (d.manager_id && empById.get(d.manager_id)?.department_id === d.id ? 0 : 1)
    return own(a) - own(b)
  })
  for (const d of designated) {
    if (!d.manager_id || !empById.has(d.manager_id) || headOfEmp.has(d.manager_id)) continue
    placedHead.set(d.id, { empId: d.manager_id, inferred: false })
    headOfEmp.set(d.manager_id, d.id)
  }
  for (const d of depts) {
    if (placedHead.has(d.id) || (d.manager_id && empById.has(d.manager_id))) continue
    const list = (members.get(d.id) ?? []).filter((e) => !headOfEmp.has(e.id))
    // Candidats : sans responsable DANS le service (le chef du service ne
    // reporte pas à l'un de ses membres).
    let candidates = list.filter((e) => {
      const m = e.manager_id ? empById.get(e.manager_id) : undefined
      return !m || m.department_id !== d.id || m.id === e.id
    })
    if (candidates.length === 0) candidates = list
    const subordinates = (id: string) => list.filter((e) => e.manager_id === id).length
    candidates.sort((a, b) =>
      empRank(b) - empRank(a)
      || subordinates(b.id) - subordinates(a.id)
      || empFullName(a).localeCompare(empFullName(b), 'fr'))
    const best = candidates[0]
    if (best) {
      placedHead.set(d.id, { empId: best.id, inferred: true })
      headOfEmp.set(best.id, d.id)
    }
  }

  // 4. Liens hiérarchiques réels valides (manager actif, pas soi-même, sans cycle).
  const rawManager = new Map<string, string | null>()
  for (const e of emps) rawManager.set(e.id, e.manager_id)
  const validManager = (e: EmpRow): boolean =>
    Boolean(e.manager_id) && e.manager_id !== e.id && empById.has(e.manager_id as string)
    && !wouldCycle(e.id, e.manager_id as string, rawManager)

  // 5. Nœuds.
  const deptNodes = new Map<string, PyramidNode>()
  for (const d of depts) {
    const head = placedHead.get(d.id)
    const managerRow = d.manager_id ? empById.get(d.manager_id) : undefined
    const headRow = managerRow ?? (head ? empById.get(head.empId) : undefined)
    deptNodes.set(d.id, {
      id: `d:${d.id}`, kind: 'department', refId: d.id, name: d.name,
      title: headRow ? empFullName(headRow) : null, code: d.code, departmentName: null,
      headcount: 0, inferred: false, isHead: false, children: [],
    })
  }
  const empNodes = new Map<string, PyramidNode>()
  for (const e of emps) {
    empNodes.set(e.id, {
      id: `e:${e.id}`, kind: 'employee', refId: e.id, name: empFullName(e),
      title: e.job_title ?? null, code: null,
      departmentName: e.department_id ? deptById.get(e.department_id)?.name ?? null : null,
      headcount: 0, inferred: false, isHead: headOfEmp.has(e.id), children: [],
    })
  }
  const company: PyramidNode = {
    id: 'company', kind: 'company', refId: null, name: companyName, title: null, code: null,
    departmentName: null, headcount: emps.length, inferred: false, isHead: false, children: [],
  }
  const nodeById = new Map<string, PyramidNode>([[company.id, company]])
  for (const n of deptNodes.values()) nodeById.set(n.id, n)
  for (const n of empNodes.values()) nodeById.set(n.id, n)

  // Point d'ancrage d'un service : son responsable placé, sinon le nœud service.
  const anchorOf = (deptId: string): string => {
    const h = placedHead.get(deptId)
    return h ? `e:${h.empId}` : `d:${deptId}`
  }
  const topAnchor = dgDept ? anchorOf(dgDept.id) : company.id

  // 6. Parent proposé pour chaque nœud. La hiérarchie RÉELLE prime : un
  //    service dont le responsable a un manager valide se place sous ce
  //    manager (lien réel) ; sinon sous son service parent, sinon (déduit)
  //    sous la Direction Générale.
  const parent = new Map<string, { id: string; inferred: boolean }>()
  for (const d of depts) {
    const head = placedHead.get(d.id)
    const headRow = head ? empById.get(head.empId) : undefined
    const parentDept = deptParent.get(d.id)
    if (headRow && validManager(headRow)) {
      parent.set(`d:${d.id}`, { id: `e:${headRow.manager_id as string}`, inferred: false })
    } else if (parentDept) {
      parent.set(`d:${d.id}`, { id: anchorOf(parentDept), inferred: false })
    } else if (dgDept && d.id !== dgDept.id) {
      parent.set(`d:${d.id}`, { id: topAnchor, inferred: true })
    } else {
      parent.set(`d:${d.id}`, { id: company.id, inferred: false })
    }
  }
  for (const e of emps) {
    const headDept = headOfEmp.get(e.id)
    if (headDept) {
      parent.set(`e:${e.id}`, { id: `d:${headDept}`, inferred: placedHead.get(headDept)?.inferred ?? false })
    } else if (validManager(e)) {
      parent.set(`e:${e.id}`, { id: `e:${e.manager_id as string}`, inferred: false })
    } else if (e.department_id && deptById.has(e.department_id)) {
      parent.set(`e:${e.id}`, { id: anchorOf(e.department_id), inferred: true })
    } else {
      parent.set(`e:${e.id}`, { id: topAnchor === `e:${e.id}` ? company.id : topAnchor, inferred: true })
    }
  }

  // 7. Garde-fou : toute boucle résiduelle (données contradictoires entre
  //    services et managers) est rompue en rattachant le nœud à l'entreprise.
  for (const start of parent.keys()) {
    const seen = new Set<string>()
    let cursor: string | undefined = start
    while (cursor && cursor !== company.id) {
      if (seen.has(cursor)) {
        parent.set(cursor, { id: company.id, inferred: true })
        break
      }
      seen.add(cursor)
      cursor = parent.get(cursor)?.id
    }
  }
  let inferredLinks = 0
  for (const [childId, link] of parent) {
    const child = nodeById.get(childId)
    const host = nodeById.get(link.id) ?? company
    if (!child) continue
    child.inferred = link.inferred
    if (link.inferred) inferredLinks++
    host.children.push(child)
  }

  // 8. Effectifs + tri (services, puis encadrants, puis équipe ; alphabétique).
  const finalize = (n: PyramidNode): number => {
    let employees = 0
    for (const c of n.children) employees += finalize(c) + (c.kind === 'employee' ? 1 : 0)
    n.children.sort((a, b) => {
      const w = (x: PyramidNode) => (x.kind === 'department' ? 0 : x.children.length > 0 ? 1 : 2)
      return w(a) - w(b) || a.name.localeCompare(b.name, 'fr')
    })
    if (n.kind !== 'company') n.headcount = employees
    return employees
  }
  finalize(company)

  // 9. Données à compléter.
  const apex = dgDept ? placedHead.get(dgDept.id)?.empId ?? null : null
  const employeesWithoutManager: PyramidGapEmployee[] = []
  for (const e of emps) {
    if (e.id === apex || isTechnicalAdminRecord(e) || validManager(e)) continue
    employeesWithoutManager.push({
      id: e.id, name: empFullName(e), title: e.job_title ?? null,
      departmentName: e.department_id ? deptById.get(e.department_id)?.name ?? null : null,
      reason: e.manager_id ? 'manager_unavailable' : 'no_manager',
    })
  }
  employeesWithoutManager.sort((a, b) => a.name.localeCompare(b.name, 'fr'))
  const departmentsWithoutManager: PyramidGapDepartment[] = depts
    .filter((d) => !d.manager_id || !empById.has(d.manager_id))
    .map((d) => {
      const h = placedHead.get(d.id)
      const row = h ? empById.get(h.empId) : undefined
      return { id: d.id, name: d.name, inferredHeadName: row ? empFullName(row) : null }
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'fr'))

  return {
    root: company,
    gaps: { employeesWithoutManager, departmentsWithoutManager },
    stats: { employees: emps.length, departments: depts.length, inferredLinks },
  }
}

/**
 * Pyramide RESSERRÉE (même rendu que l'écran) : un service et son responsable
 * forment un seul nœud, et l'entreprise n'est gardée que si elle a plusieurs
 * branches. Utilisée par les exports PDF/SVG.
 */
export function compactPyramid(n: PyramidNode): PyramidNode {
  if (n.kind === 'company' && n.children.length === 1 && n.children[0]) return compactPyramid(n.children[0])
  if (n.kind === 'department') {
    const head = n.children.find((c) => c.kind === 'employee' && c.isHead)
    if (head) {
      const others = n.children.filter((c) => c !== head)
      return {
        ...head, departmentName: n.name, inferred: n.inferred, headcount: n.headcount - 1,
        children: [...head.children, ...others].map(compactPyramid),
      }
    }
  }
  return { ...n, children: n.children.map(compactPyramid) }
}

export function pyramidLines(n: PyramidNode): string[] {
  if (n.kind === 'company') {
    return [truncate(n.name, 28), `${n.headcount} agent${n.headcount > 1 ? 's' : ''}`]
  }
  if (n.kind === 'department') {
    const head = n.code ? `${n.name} (${n.code})` : n.name
    const lines = [truncate(head, 28)]
    lines.push(truncate(n.title ? `Resp. : ${n.title}` : 'Responsable a designer', 30))
    lines.push(`${n.headcount} agent${n.headcount > 1 ? 's' : ''}`)
    return lines
  }
  const lines = [truncate(n.name, 28)]
  if (n.title) lines.push(truncate(n.title, 30))
  if (n.inferred) lines.push('Rattachement deduit')
  else if (n.departmentName) lines.push(truncate(n.departmentName, 30))
  return lines
}

// ─── Arbre d'export générique (sommet unique garanti) ────────────────────────
export interface ExportNode {
  id: string
  lines: string[]
  inferred: boolean
  children: ExportNode[]
}

/**
 * Convertit une forêt en arbre d'export. Plusieurs racines ne forment JAMAIS
 * une rangée unique : elles sont regroupées sous un sommet (l'entreprise).
 */
export function toExportTree<T extends { id: string; children: T[] }>(
  roots: T[],
  label: (n: T) => string[],
  companyLabel: string,
  inferred: (n: T) => boolean = () => false,
): ExportNode[] {
  const conv = (n: T): ExportNode => ({
    id: n.id, lines: label(n), inferred: inferred(n), children: n.children.map(conv),
  })
  const converted = roots.map(conv)
  if (converted.length <= 1) return converted
  return [{ id: '__company__', lines: [truncate(companyLabel, 28)], inferred: false, children: converted }]
}

// ─── Mise en page (layout) pour rendu SVG / PDF ──────────────────────────────
//
// Même grammaire que l'écran (organigramme RESSERRÉ) :
//  - les feuilles (personne sous elles) sont EMPILÉES en colonnes compactes
//    sous leur chef (1 à 3 colonnes), un connecteur latéral par personne ;
//  - les branches horizontales sont réservées aux encadrants ; au-delà de
//    WRAP_THRESHOLD, la rangée se replie sur plusieurs lignes sous un bus.
export const BOX_W = 176
export const BOX_H = 56
export const LEAF_W = 150
export const LEAF_H = 34
const H_GAP = 14
const V_GAP = 30
const LEAF_GAP = 6
const LEAF_BUS = 14
const MARGIN = 24
/** Au-delà de ce nombre de cases (encadrants + équipe), la rangée se replie. */
export const WRAP_THRESHOLD = 4
/** Nombre de cases par rangée en mode réparti. */
export const WRAP_COLUMNS = 4
const BUS_INDENT = 16

export interface PositionedNode {
  id: string
  x: number
  y: number
  w: number
  h: number
  lines: string[]
  inferred: boolean
  /** Carte compacte (feuille) : nom + poste seulement. */
  compact: boolean
}
export interface Point { x: number; y: number }
/**
 * Segment orthogonal. `trunk` = descente depuis le parent, `bar` = barre
 * ou bus partagé, `drop` = branche vers UN enfant (pointillée si le
 * rattachement est déduit).
 */
export interface Edge { kind: 'trunk' | 'bar' | 'drop'; points: Point[]; dashed: boolean }
export interface Layout { nodes: PositionedNode[]; edges: Edge[]; width: number; height: number }

interface TreeLike { id: string; children: TreeLike[] }

/** Colonnes de feuilles : ≤ 8 → 1, ≤ 20 → 2, au-delà 3. */
export function leafColumnCount(n: number): number {
  return n <= 8 ? 1 : n <= 20 ? 2 : 3
}

export function layoutForest<T extends TreeLike>(
  roots: T[],
  label: (n: T) => string[] = (n) => (n as unknown as { lines?: string[] }).lines ?? [n.id],
  isInferred: (n: T) => boolean = (n) => Boolean((n as unknown as { inferred?: boolean }).inferred),
): Layout {
  const nodes: PositionedNode[] = []
  const edges: Edge[] = []
  let cursorX = MARGIN

  interface Placed { center: number; bottom: number; topY: number; inferred: boolean }

  /** Équipe feuille posée à partir de cursorX, haut des colonnes à `topY`. */
  const placeLeaves = (leaves: T[], topY: number): Placed => {
    const cols = leafColumnCount(leaves.length)
    const per = Math.ceil(leaves.length / cols)
    const left = cursorX
    const busXs: number[] = []
    let bottom = topY
    for (let c = 0; c < cols; c++) {
      const col = leaves.slice(c * per, (c + 1) * per)
      if (col.length === 0) continue
      const busX = cursorX + LEAF_BUS / 2
      busXs.push(busX)
      let y = topY + LEAF_GAP
      let lastMid = y
      for (const leaf of col) {
        const x = cursorX + LEAF_BUS
        nodes.push({ id: leaf.id, x, y, w: LEAF_W, h: LEAF_H, lines: label(leaf).slice(0, 2), inferred: isInferred(leaf), compact: true })
        lastMid = y + LEAF_H / 2
        edges.push({ kind: 'drop', dashed: isInferred(leaf), points: [{ x: busX, y: lastMid }, { x, y: lastMid }] })
        y += LEAF_H + LEAF_GAP
      }
      edges.push({ kind: 'bar', dashed: false, points: [{ x: busX, y: topY }, { x: busX, y: lastMid }] })
      bottom = Math.max(bottom, y - LEAF_GAP)
      cursorX += LEAF_BUS + LEAF_W + H_GAP
    }
    const right = cursorX - H_GAP
    const center = (left + right) / 2
    const firstBus = busXs[0] ?? center
    const lastBus = busXs[busXs.length - 1] ?? center
    edges.push({ kind: 'bar', dashed: false, points: [{ x: Math.min(firstBus, center), y: topY }, { x: Math.max(lastBus, center), y: topY }] })
    return { center, bottom, topY, inferred: false }
  }

  /** Place le sous-arbre d'un nœud à la hauteur y. */
  const place = (node: T, y: number): Placed => {
    const kids = node.children as T[]
    const push = (x: number) => nodes.push({
      id: node.id, x, y, w: BOX_W, h: BOX_H, lines: label(node), inferred: isInferred(node), compact: false,
    })
    if (kids.length === 0) {
      const x = cursorX
      cursorX += BOX_W + H_GAP
      push(x)
      return { center: x + BOX_W / 2, bottom: y + BOX_H, topY: y, inferred: isInferred(node) }
    }
    const managers = kids.filter((k) => k.children.length > 0)
    const leaves = kids.filter((k) => k.children.length === 0)
    const childY = y + BOX_H + V_GAP
    const barOffset = V_GAP / 2

    // Seulement une équipe : la colonne part directement du tronc.
    if (managers.length === 0) {
      const start = cursorX
      const g = placeLeaves(leaves, y + BOX_H + barOffset)
      const centerX = Math.max(start + BOX_W / 2, g.center)
      if (cursorX < centerX + BOX_W / 2 + H_GAP) cursorX = centerX + BOX_W / 2 + H_GAP
      push(centerX - BOX_W / 2)
      edges.push({ kind: 'trunk', dashed: false, points: [{ x: centerX, y: y + BOX_H }, { x: centerX, y: g.topY }] })
      if (Math.abs(centerX - g.center) > 0.5) {
        edges.push({ kind: 'bar', dashed: false, points: [{ x: g.center, y: g.topY }, { x: centerX, y: g.topY }] })
      }
      return { center: centerX, bottom: g.bottom, topY: y, inferred: isInferred(node) }
    }

    type Slot = { kind: 'leaves' } | { kind: 'node'; n: T }
    const slots: Slot[] = [...(leaves.length > 0 ? [{ kind: 'leaves' as const }] : []), ...managers.map((n) => ({ kind: 'node' as const, n }))]
    const placeSlot = (s: Slot, rowY: number): Placed =>
      s.kind === 'leaves' ? placeLeaves(leaves, rowY - barOffset) : place(s.n, rowY)
    const dropTo = (p: Placed, rowY: number, barY: number) => {
      // Une équipe feuille se raccroche à son propre bus ; un encadrant à sa carte.
      const endY = p.topY < rowY ? p.topY : rowY
      if (endY > barY) edges.push({ kind: 'drop', dashed: p.inferred, points: [{ x: p.center, y: barY }, { x: p.center, y: endY }] })
    }

    if (slots.length <= WRAP_THRESHOLD) {
      const startX = cursorX
      const placed = slots.map((s) => placeSlot(s, childY))
      const first = placed[0]?.center ?? startX
      const last = placed[placed.length - 1]?.center ?? first
      const centerX = (first + last) / 2
      push(centerX - BOX_W / 2)
      const barY = y + BOX_H + barOffset
      edges.push({ kind: 'trunk', dashed: false, points: [{ x: centerX, y: y + BOX_H }, { x: centerX, y: barY }] })
      if (placed.length > 1) edges.push({ kind: 'bar', dashed: false, points: [{ x: first, y: barY }, { x: last, y: barY }] })
      for (const p of placed) dropTo(p, childY, barY)
      return { center: centerX, bottom: Math.max(y + BOX_H, ...placed.map((p) => p.bottom)), topY: y, inferred: isInferred(node) }
    }

    // Mode réparti : rangées sous un bus vertical à gauche.
    const groupLeft = cursorX
    const busX = groupLeft + BUS_INDENT / 2
    let rowY = childY
    let groupRight = groupLeft
    let bottom = y + BOX_H
    const bars: number[] = []
    for (let i = 0; i < slots.length; i += WRAP_COLUMNS) {
      const row = slots.slice(i, i + WRAP_COLUMNS)
      cursorX = groupLeft + BUS_INDENT
      const placed = row.map((s) => placeSlot(s, rowY))
      groupRight = Math.max(groupRight, cursorX)
      const barY = rowY - barOffset
      bars.push(barY)
      const lastC = placed[placed.length - 1]?.center ?? busX
      edges.push({ kind: 'bar', dashed: false, points: [{ x: busX, y: barY }, { x: lastC, y: barY }] })
      for (const p of placed) dropTo(p, rowY, barY)
      const rowBottom = Math.max(...placed.map((p) => p.bottom))
      bottom = Math.max(bottom, rowBottom)
      rowY = rowBottom + V_GAP
    }
    cursorX = groupRight
    const centerX = Math.max(groupLeft + BOX_W / 2, (groupLeft + groupRight - H_GAP) / 2)
    push(centerX - BOX_W / 2)
    const firstBar = bars[0] ?? childY
    const lastBar = bars[bars.length - 1] ?? firstBar
    edges.push({
      kind: 'trunk', dashed: false,
      points: [{ x: centerX, y: y + BOX_H }, { x: centerX, y: firstBar }, { x: busX, y: firstBar }, { x: busX, y: lastBar }],
    })
    return { center: centerX, bottom, topY: y, inferred: isInferred(node) }
  }

  for (const r of roots) place(r, MARGIN)

  let width = MARGIN
  let height = MARGIN
  for (const n of nodes) {
    width = Math.max(width, n.x + n.w)
    height = Math.max(height, n.y + n.h)
  }
  return { nodes, edges, width: width + MARGIN, height: height + MARGIN }
}

/** Coupe une chaîne trop longue pour tenir dans une boîte (suffixe PDF-safe « .. »). */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 2))}..`
}

export function deptLines(n: DeptNode): string[] {
  const head = n.code ? `${n.name} (${n.code})` : n.name
  const lines = [truncate(head, 28)]
  if (n.managerName) lines.push(truncate(`Resp. : ${n.managerName}`, 30))
  lines.push(`${n.totalHeadcount} agent${n.totalHeadcount > 1 ? 's' : ''}`)
  return lines
}

export function empLines(n: EmpNode): string[] {
  const lines = [truncate(n.name, 28)]
  if (n.title) lines.push(truncate(n.title, 30))
  if (n.departmentName) lines.push(truncate(n.departmentName, 30))
  return lines
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** Rendu SVG (format image accepté par le DAO), 100% chaîne, sans dépendance. */
export function renderSvg(layout: Layout, title: string): string {
  const { nodes, edges, width, height } = layout
  const headerH = 40
  const totalH = height + headerH
  const parts: string[] = []
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${totalH}" ` +
      `viewBox="0 0 ${width} ${totalH}" font-family="Helvetica, Arial, sans-serif">`,
  )
  parts.push(`<rect x="0" y="0" width="${width}" height="${totalH}" fill="#ffffff"/>`)
  parts.push(
    `<text x="${MARGIN}" y="26" font-size="16" font-weight="bold" fill="#0F2A44">${escapeXml(title)}</text>`,
  )
  const off = headerH
  for (const e of edges) {
    const d = e.points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y + off}`).join(' ')
    parts.push(
      `<path d="${d}" fill="none" stroke="#94A3B8" stroke-width="1.5"${e.dashed ? ' stroke-dasharray="5 4"' : ''}/>`,
    )
  }
  for (const n of nodes) {
    parts.push(
      `<rect x="${n.x}" y="${n.y + off}" width="${n.w}" height="${n.h}" rx="8" ` +
        `fill="#F8FAFC" stroke="#E85D04" stroke-width="1.5"/>`,
    )
    n.lines.forEach((line, i) => {
      const fy = n.compact ? n.y + off + 14 + i * 12 : n.y + off + 18 + i * 14
      const weight = i === 0 ? 'bold' : 'normal'
      const color = i === 0 ? '#0F2A44' : '#475569'
      const size = n.compact ? (i === 0 ? 9.5 : 8.5) : (i === 0 ? 11 : 9.5)
      parts.push(
        `<text x="${n.x + 8}" y="${fy}" font-size="${size}" font-weight="${weight}" fill="${color}">${escapeXml(line)}</text>`,
      )
    })
  }
  parts.push('</svg>')
  return parts.join('\n')
}

export const ORG_CHART_LAYOUT_CONSTANTS = { BOX_W, BOX_H, LEAF_W, LEAF_H, H_GAP, V_GAP, MARGIN, WRAP_THRESHOLD, WRAP_COLUMNS }
