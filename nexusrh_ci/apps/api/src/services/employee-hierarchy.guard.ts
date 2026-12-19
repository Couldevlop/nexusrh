/**
 * Règle « pas de salarié sans hiérarchie » — contrôles en base, partagés par
 * toutes les voies d'écriture d'un salarié (POST /employees, embauche depuis le
 * recrutement, import, création de compte avec fiche squelette, PATCH,
 * archivage, clôture d'un dossier de sortie).
 *
 * Règle retenue (la plus simple) : UN SOMMET UNIQUE PAR TENANT, filiales
 * comprises — le DG d'une filiale reporte au DG du groupe.
 *  - Créer un salarié exige un responsable (`manager_id`) actif du tenant,
 *    SAUF s'il n'existe encore aucun salarié actif sans responsable : c'est
 *    alors le sommet (le premier créé, typiquement le DG).
 *  - On ne retire pas le responsable d'un salarié, sauf s'il devient le
 *    sommet (aucun autre salarié actif sans responsable).
 *  - On n'archive pas un responsable qui a encore des subordonnés actifs :
 *    409 avec la liste, à réaffecter d'abord.
 * Les fiches techniques « Administrateur RH » créées pour les comptes admin
 * (db/admin-employee.ts) ne comptent jamais comme sommet.
 * Les salariés EXISTANTS sans responsable ne sont pas bloqués à la lecture :
 * ils restent dans la liste « à compléter » de l'organigramme.
 */
import { ADMIN_EMPLOYEE_JOB_TITLE } from '../db/admin-employee.js'
import { createsCycle } from './hierarchy.service.js'

export interface HierarchyQueryable {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>
}

export type HierarchyVerdict =
  | { ok: true }
  | {
    ok: false; status: 400 | 409 | 422; code: string; error: string
    /** Subordonnés VISIBLES de l'appelant (périmètre RH), nommés. */
    employees?: Array<{ id: string; name: string }>
    /** Subordonnés hors du périmètre de l'appelant : comptés, jamais nommés. */
    hiddenCount?: number
  }

export const MANAGER_REQUIRED_HELP =
  "Créez d'abord les sommets de la hiérarchie (DG, directeurs), puis rattachez chaque collaborateur à son responsable."

/** Prédicat SQL : salarié actif, non archivé, hors fiche technique d'admin. */
export function countedEmployeeSql(alias: string): string {
  return `${alias}.is_active = true AND ${alias}.deleted_at IS NULL
      AND NOT (${alias}.user_id IS NOT NULL AND ${alias}.job_title = '${ADMIN_EMPLOYEE_JOB_TITLE.replace(/'/g, "''")}')`
}

const fullName = (r: { first_name: string; last_name: string }) => `${r.first_name} ${r.last_name}`.trim()

/** Sommet actuel (salarié actif sans responsable), en excluant éventuellement une fiche. */
export async function findApex(
  db: HierarchyQueryable,
  schema: string,
  excludeId: string | null = null,
): Promise<{ id: string; name: string } | null> {
  const r = await db.query<{ id: string; first_name: string; last_name: string }>(
    `SELECT e.id, e.first_name, e.last_name FROM "${schema}".employees e
      WHERE e.manager_id IS NULL AND ${countedEmployeeSql('e')}
        AND ($1::uuid IS NULL OR e.id <> $1::uuid)
      ORDER BY e.created_at NULLS LAST, e.id LIMIT 1`,
    [excludeId],
  )
  const row = r.rows[0]
  return row ? { id: row.id, name: fullName(row) } : null
}

function managerRequired(apexName: string): HierarchyVerdict {
  return {
    ok: false, status: 400, code: 'MANAGER_REQUIRED',
    error: `Le responsable hiérarchique est obligatoire. Seul le sommet de la hiérarchie peut être sans responsable, et c'est déjà ${apexName}. ${MANAGER_REQUIRED_HELP}`,
  }
}

const MANAGER_INVALID: HierarchyVerdict = {
  ok: false, status: 400, code: 'MANAGER_INVALID',
  error: 'Le responsable hiérarchique choisi est introuvable, archivé ou inactif. Choisissez un salarié actif.',
}

/** Le responsable existe, est actif et non archivé (même schéma = même tenant). */
async function managerIsActive(db: HierarchyQueryable, schema: string, managerId: string): Promise<boolean> {
  const r = await db.query<{ id: string }>(
    `SELECT e.id FROM "${schema}".employees e
      WHERE e.id = $1 AND e.is_active = true AND e.deleted_at IS NULL LIMIT 1`,
    [managerId],
  )
  return r.rows.length > 0
}

/** Création d'un salarié : responsable obligatoire sauf pour le sommet. */
export async function checkNewEmployeeManager(
  db: HierarchyQueryable,
  schema: string,
  managerId: string | null | undefined,
): Promise<HierarchyVerdict> {
  if (managerId) {
    return (await managerIsActive(db, schema, managerId)) ? { ok: true } : MANAGER_INVALID
  }
  const apex = await findApex(db, schema)
  return apex ? managerRequired(apex.name) : { ok: true }
}

/**
 * Modification du responsable d'un salarié existant.
 * `managerId` : undefined = champ non modifié ; null = retrait ; chaîne = nouveau responsable.
 */
export async function checkManagerChange(
  db: HierarchyQueryable,
  schema: string,
  employeeId: string,
  managerId: string | null | undefined,
): Promise<HierarchyVerdict> {
  if (managerId === undefined) return { ok: true }
  if (managerId === null) {
    // Fiche déjà sans responsable (reprise d'existant « à compléter ») : ce
    // n'est pas un retrait, la modification des autres champs reste possible.
    const cur = await db.query<{ manager_id: string | null }>(
      `SELECT e.manager_id FROM "${schema}".employees e WHERE e.id = $1 LIMIT 1`, [employeeId],
    )
    if (cur.rows[0] && cur.rows[0].manager_id === null) return { ok: true }
    const apex = await findApex(db, schema, employeeId)
    return apex ? managerRequired(apex.name) : { ok: true }
  }
  if (managerId === employeeId) {
    return { ok: false, status: 422, code: 'MANAGER_CYCLE', error: 'Un salarié ne peut pas être son propre responsable.' }
  }
  if (!(await managerIsActive(db, schema, managerId))) return MANAGER_INVALID
  return { ok: true }
}

/**
 * Subordonnés directs encore actifs d'un salarié. `scopeSql` = prédicat de
 * périmètre RH de l'appelant (alias `e`, sans paramètre — requestHrScope) :
 * TOUS sont renvoyés (la décision de blocage porte sur le compte complet),
 * chacun marqué visible ou non. Hors périmètre = jamais nommé à l'appelant.
 * Fermé en cas de doute : un prédicat NULL (salarié sans filiale ni service
 * face à un périmètre de site) compte comme HORS périmètre.
 */
export async function activeSubordinates(
  db: HierarchyQueryable,
  schema: string,
  employeeId: string,
  scopeSql = 'TRUE',
): Promise<Array<{ id: string; name: string; visible: boolean }>> {
  const r = await db.query<{ id: string; first_name: string; last_name: string; visible: boolean }>(
    `SELECT e.id, e.first_name, e.last_name, COALESCE((${scopeSql}), false) AS visible FROM "${schema}".employees e
      WHERE e.manager_id = $1 AND e.is_active = true AND e.deleted_at IS NULL
      ORDER BY e.last_name, e.first_name`,
    [employeeId],
  )
  return r.rows.map((x) => ({ id: x.id, name: fullName(x), visible: x.visible === true }))
}

/** « 3 salarié(s) actif(s) : A, B, C, et 2 hors de votre périmètre ». */
export function describeSubordinates(subs: Array<{ name: string; visible: boolean }>, max = 10): string {
  const shown = subs.filter((s) => s.visible)
  const hidden = subs.length - shown.length
  const names = shown.slice(0, max).map((s) => s.name).join(', ') + (shown.length > max ? '…' : '')
  const outside = hidden > 0 ? `${hidden} hors de votre périmètre` : ''
  return [names, outside].filter(Boolean).join(names && outside ? ', et ' : '')
}

/** Archivage / sortie : refusé tant que des subordonnés actifs restent rattachés. */
export async function checkCanDeactivate(
  db: HierarchyQueryable,
  schema: string,
  employeeId: string,
  scopeSql = 'TRUE',
): Promise<HierarchyVerdict> {
  const subs = await activeSubordinates(db, schema, employeeId, scopeSql)
  if (subs.length === 0) return { ok: true }
  const visible = subs.filter((s) => s.visible).map(({ id, name }) => ({ id, name }))
  return {
    ok: false, status: 409, code: 'HAS_ACTIVE_SUBORDINATES',
    employees: visible, hiddenCount: subs.length - visible.length,
    error: `Ce salarié est encore le responsable de ${subs.length} salarié(s) actif(s) : ${describeSubordinates(subs)}. Réaffectez-les à un autre responsable avant de l'archiver ou de clôturer sa sortie.`,
  }
}

export interface ImportRow { line: number; email: string; managerEmail: string | null }

/**
 * Import de salariés : un responsable peut être référencé par l'email d'un
 * salarié déjà en base ou d'une ligne PRÉCÉDENTE du fichier. Renvoie, par
 * ligne, l'email du responsable résolu ou une erreur avec le numéro de ligne.
 * Pure (aucun accès base) : `existing` = emails actifs déjà en base (minuscules),
 * `existingManagerless` = vrai si la base a déjà un sommet.
 */
export function planImportHierarchy(
  rows: ImportRow[],
  existing: Map<string, { id: string; hasManager: boolean }>,
  hasApex: boolean,
): { errors: Map<number, string>; roots: Set<number> } {
  const errors = new Map<number, string>()
  const roots = new Set<number>()
  const seen = new Set<string>()
  let apex = hasApex
  const managerOf = new Map<string, string | null>()
  for (const [email] of existing) managerOf.set(email, null)
  for (const row of rows) {
    const email = row.email.toLowerCase()
    const mgr = row.managerEmail?.toLowerCase().trim() || null
    const already = existing.get(email)
    if (!mgr) {
      // Une fiche existante déjà rattachée garde son responsable (pas de retrait par import).
      if (already?.hasManager) { seen.add(email); continue }
      if (!apex || (already && !already.hasManager)) {
        if (!already) apex = true
        roots.add(row.line)
        seen.add(email)
        continue
      }
      errors.set(row.line, `Ligne ${row.line} : responsable manquant (colonne email_responsable). ${MANAGER_REQUIRED_HELP}`)
      continue
    }
    if (mgr === email) {
      errors.set(row.line, `Ligne ${row.line} : un salarié ne peut pas être son propre responsable.`)
      continue
    }
    if (!existing.has(mgr) && !seen.has(mgr)) {
      errors.set(row.line, `Ligne ${row.line} : responsable ${mgr} introuvable (ni en base ni sur une ligne précédente du fichier).`)
      continue
    }
    if (createsCycle(email, mgr, managerOf)) {
      errors.set(row.line, `Ligne ${row.line} : rattacher à ${mgr} créerait une boucle hiérarchique.`)
      continue
    }
    managerOf.set(email, mgr)
    seen.add(email)
  }
  return { errors, roots }
}
