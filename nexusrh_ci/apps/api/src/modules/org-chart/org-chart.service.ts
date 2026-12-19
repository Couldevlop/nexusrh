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

  // 4. Liens hiérarchiques réels valides (hors responsables placés, sans cycle).
  const managerOfCut = new Map<string, string | null>()
  for (const e of emps) {
    managerOfCut.set(e.id, headOfEmp.has(e.id) ? null : e.manager_id)
  }
  const validManager = (e: EmpRow): boolean =>
    Boolean(e.manager_id) && e.manager_id !== e.id && empById.has(e.manager_id as string)
    && !wouldCycle(e.id, e.manager_id as string, managerOfCut)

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

  // Point d'ancrage d'un service : son responsable placé, sinon le nœud service.
  const anchorOf = (deptId: string): PyramidNode => {
    const h = placedHead.get(deptId)
    const node = h ? empNodes.get(h.empId) : undefined
    return node ?? (deptNodes.get(deptId) as PyramidNode)
  }
  const topAnchor: PyramidNode = dgDept ? anchorOf(dgDept.id) : company

  // 6. Rattachement des services.
  for (const d of depts) {
    const node = deptNodes.get(d.id) as PyramidNode
    const parentId = deptParent.get(d.id)
    if (parentId) {
      anchorOf(parentId).children.push(node)
    } else if (dgDept && d.id !== dgDept.id) {
      node.inferred = true
      topAnchor.children.push(node)
    } else {
      company.children.push(node)
    }
  }

  // 7. Rattachement des salariés.
  let inferredLinks = depts.filter((d) => deptNodes.get(d.id)?.inferred).length
  for (const e of emps) {
    const node = empNodes.get(e.id) as PyramidNode
    const headDept = headOfEmp.get(e.id)
    if (headDept) {
      node.inferred = placedHead.get(headDept)?.inferred ?? false
      ;(deptNodes.get(headDept) as PyramidNode).children.push(node)
    } else if (validManager(e)) {
      (empNodes.get(e.manager_id as string) as PyramidNode).children.push(node)
    } else if (e.department_id && deptById.has(e.department_id)) {
      node.inferred = true
      anchorOf(e.department_id).children.push(node)
    } else {
      node.inferred = true
      ;(topAnchor === node ? company : topAnchor).children.push(node)
    }
    if (node.inferred) inferredLinks++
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
export const BOX_W = 196
export const BOX_H = 60
const H_GAP = 26
const V_GAP = 48
const MARGIN = 28
/** Au-delà de ce nombre d'enfants, les frères sont répartis en plusieurs rangées. */
export const WRAP_THRESHOLD = 6
/** Nombre de frères par rangée en mode réparti. */
export const WRAP_COLUMNS = 4
const BUS_INDENT = 24

export interface PositionedNode {
  id: string
  x: number
  y: number
  w: number
  h: number
  lines: string[]
  inferred: boolean
}
export interface Point { x: number; y: number }
/**
 * Segment orthogonal. `trunk` = descente depuis le parent, `bar` = barre
 * horizontale d'une rangée, `drop` = branche vers UN enfant (pointillée si le
 * rattachement est déduit).
 */
export interface Edge { kind: 'trunk' | 'bar' | 'drop'; points: Point[]; dashed: boolean }
export interface Layout { nodes: PositionedNode[]; edges: Edge[]; width: number; height: number }

interface TreeLike { id: string; children: TreeLike[] }

/**
 * Layout d'arbre pyramidal. Jusqu'à WRAP_THRESHOLD enfants : une rangée centrée
 * sous le parent. Au-delà : rangées de WRAP_COLUMNS reliées par un bus
 * vertical à gauche (organigramme classique), jamais une ligne droite.
 */
export function layoutForest<T extends TreeLike>(
  roots: T[],
  label: (n: T) => string[] = (n) => (n as unknown as { lines?: string[] }).lines ?? [n.id],
  isInferred: (n: T) => boolean = (n) => Boolean((n as unknown as { inferred?: boolean }).inferred),
): Layout {
  const nodes: PositionedNode[] = []
  const edges: Edge[] = []
  let cursorX = MARGIN

  /** Place le sous-arbre ; renvoie le centre X du nœud et le bas du sous-arbre. */
  const place = (node: T, y: number): { center: number; bottom: number } => {
    const kids = node.children as T[]
    const push = (x: number) => nodes.push({
      id: node.id, x, y, w: BOX_W, h: BOX_H, lines: label(node), inferred: isInferred(node),
    })
    if (kids.length === 0) {
      const x = cursorX
      cursorX += BOX_W + H_GAP
      push(x)
      return { center: x + BOX_W / 2, bottom: y + BOX_H }
    }

    const childY = y + BOX_H + V_GAP
    if (kids.length <= WRAP_THRESHOLD) {
      const placed = kids.map((c) => ({ c, ...place(c, childY) }))
      const first = placed[0]?.center ?? cursorX
      const last = placed[placed.length - 1]?.center ?? first
      const centerX = (first + last) / 2
      push(centerX - BOX_W / 2)
      const barY = y + BOX_H + V_GAP / 2
      edges.push({ kind: 'trunk', dashed: false, points: [{ x: centerX, y: y + BOX_H }, { x: centerX, y: barY }] })
      if (placed.length > 1) {
        edges.push({ kind: 'bar', dashed: false, points: [{ x: first, y: barY }, { x: last, y: barY }] })
      }
      for (const p of placed) {
        edges.push({ kind: 'drop', dashed: isInferred(p.c), points: [{ x: p.center, y: barY }, { x: p.center, y: childY }] })
      }
      return { center: centerX, bottom: Math.max(y + BOX_H, ...placed.map((p) => p.bottom)) }
    }

    // Mode réparti : rangées sous un bus vertical.
    const groupLeft = cursorX
    const busX = groupLeft + BUS_INDENT / 2
    let rowY = childY
    let groupRight = groupLeft
    let bottom = y + BOX_H
    const bars: number[] = []
    for (let i = 0; i < kids.length; i += WRAP_COLUMNS) {
      const row = kids.slice(i, i + WRAP_COLUMNS)
      cursorX = groupLeft + BUS_INDENT
      const placed = row.map((c) => ({ c, ...place(c, rowY) }))
      groupRight = Math.max(groupRight, cursorX)
      const barY = rowY - V_GAP / 2
      bars.push(barY)
      const last = placed[placed.length - 1]?.center ?? busX
      edges.push({ kind: 'bar', dashed: false, points: [{ x: busX, y: barY }, { x: last, y: barY }] })
      for (const p of placed) {
        edges.push({ kind: 'drop', dashed: isInferred(p.c), points: [{ x: p.center, y: barY }, { x: p.center, y: rowY }] })
      }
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
    return { center: centerX, bottom }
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
      const fy = n.y + off + 20 + i * 15
      const weight = i === 0 ? 'bold' : 'normal'
      const color = i === 0 ? '#0F2A44' : '#475569'
      const size = i === 0 ? 11 : 9.5
      parts.push(
        `<text x="${n.x + 10}" y="${fy}" font-size="${size}" font-weight="${weight}" fill="${color}">${escapeXml(line)}</text>`,
      )
    })
  }
  parts.push('</svg>')
  return parts.join('\n')
}

export const ORG_CHART_LAYOUT_CONSTANTS = { BOX_W, BOX_H, H_GAP, V_GAP, MARGIN, WRAP_THRESHOLD, WRAP_COLUMNS }
