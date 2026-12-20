/**
 * Mobilités — effet de l'APPROBATION sur la fiche salarié.
 *
 * Une passerelle approuvée par la DRH n'est pas un simple statut : le salarié
 * change réellement de poste. À l'approbation, la fiche reçoit :
 *   - le poste      : intitulé de la fiche de poste visée ;
 *   - le service    : celui choisi sur la demande, sinon celui de la fiche de
 *                     poste, sinon le service actuel ;
 *   - le responsable: celui choisi sur la demande ; à défaut, si le service
 *                     change, le responsable du nouveau service (sauf si c'est
 *                     le salarié lui-même) ; sinon le responsable actuel.
 *
 * Les contrôles sont ceux d'une modification manuelle de la fiche (responsable
 * actif, pas de boucle, pas de retrait du responsable hors sommet) : une
 * approbation qui casserait la hiérarchie est refusée, rien n'est écrit.
 * L'organigramme se met à jour de lui-même (il lit la fiche).
 */
import type { Pool } from 'pg'
import { checkManagerChange } from '../../services/employee-hierarchy.guard.js'
import { wouldCreateManagerCycle } from '../../services/manager-scope.service.js'

export interface MobilityCurrent {
  jobTitle: string | null
  departmentId: string | null
  managerId: string | null
}
export interface MobilityTarget {
  jobTitle: string
  /** Service choisi explicitement sur la demande. */
  departmentId: string | null
  /** Service porté par la fiche de poste. */
  profileDepartmentId: string | null
  /** Responsable choisi explicitement sur la demande. */
  managerId: string | null
}
export interface MobilityPlan {
  jobTitle: string
  departmentId: string | null
  managerId: string | null
}

/** Calcul pur des nouvelles valeurs de la fiche. `headOf` = responsable d'un service. */
export function planMobility(
  employeeId: string,
  current: MobilityCurrent,
  target: MobilityTarget,
  headOf: (departmentId: string) => string | null,
): MobilityPlan {
  const departmentId = target.departmentId ?? target.profileDepartmentId ?? current.departmentId
  let managerId = current.managerId
  if (target.managerId) {
    managerId = target.managerId
  } else if (departmentId && departmentId !== current.departmentId) {
    const head = headOf(departmentId)
    if (head && head !== employeeId) managerId = head
  }
  return { jobTitle: target.jobTitle, departmentId, managerId }
}

export type MobilityApplyResult =
  | { ok: true; plan: MobilityPlan; previous: MobilityCurrent }
  | { ok: false; status: 400 | 403 | 404 | 409 | 422; code: string; error: string }

interface RequestRow {
  employee_id: string
  status: string
  target_department_id: string | null
  target_manager_id: string | null
  jp_title: string | null
  jp_department_id: string | null
  job_title: string | null
  department_id: string | null
  manager_id: string | null
  user_id: string | null
}

/**
 * Vérifie puis applique l'approbation : statut, fiche salarié et historique
 * dans UNE transaction. `scopeSql` = prédicat de périmètre (alias
 * mobility_requests) déjà utilisé par la route.
 */
export async function approveMobility(
  pool: Pool,
  schema: string,
  requestId: string,
  actorId: string,
  scopeSql: string,
  /** Fiche salarié de l'approbateur (jeton), si elle est connue. */
  actorEmployeeId: string | null = null,
  /** Le nouveau responsable est-il dans le périmètre RH de l'approbateur ? (habilitations) */
  managerInScope: (managerId: string) => Promise<boolean> = async () => true,
): Promise<MobilityApplyResult> {
  const r = await pool.query<RequestRow>(
    `SELECT mobility_requests.employee_id, mobility_requests.status,
            mobility_requests.target_department_id, mobility_requests.target_manager_id,
            jp.title AS jp_title, jp.department_id AS jp_department_id,
            e.job_title, e.department_id, e.manager_id, e.user_id
       FROM "${schema}".mobility_requests
       JOIN "${schema}".employees e ON e.id = mobility_requests.employee_id
       LEFT JOIN "${schema}".job_profiles jp ON jp.id = mobility_requests.target_job_profile_id
      WHERE mobility_requests.id = $1 AND ${scopeSql} LIMIT 1`,
    [requestId],
  )
  const row = r.rows[0]
  if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Passerelle introuvable' }
  // Personne n'approuve sa propre mobilité (poste, service et responsable changeraient par soi-même).
  if (row.user_id === actorId || (actorEmployeeId !== null && row.employee_id === actorEmployeeId)) {
    return { ok: false, status: 403, code: 'SELF_APPROVAL', error: 'Vous ne pouvez pas approuver votre propre mobilité : une autre personne de la DRH doit décider.' }
  }
  if (!row.jp_title) {
    return { ok: false, status: 409, code: 'JOB_PROFILE_MISSING', error: 'La fiche de poste visée n\'existe plus : impossible d\'appliquer la mobilité.' }
  }

  const deptIds = [row.target_department_id, row.jp_department_id].filter((d): d is string => !!d)
  const heads = new Map<string, string | null>()
  if (deptIds.length > 0) {
    const d = await pool.query<{ id: string; manager_id: string | null }>(
      `SELECT id, manager_id FROM "${schema}".departments WHERE id = ANY($1::uuid[])`, [deptIds],
    )
    for (const x of d.rows) heads.set(x.id, x.manager_id)
  }
  if (row.target_department_id && !heads.has(row.target_department_id)) {
    return { ok: false, status: 400, code: 'DEPARTMENT_INVALID', error: 'Le service choisi pour la mobilité est introuvable.' }
  }

  const previous: MobilityCurrent = { jobTitle: row.job_title, departmentId: row.department_id, managerId: row.manager_id }
  const plan = planMobility(row.employee_id, previous, {
    jobTitle: row.jp_title,
    departmentId: row.target_department_id,
    profileDepartmentId: row.jp_department_id && heads.has(row.jp_department_id) ? row.jp_department_id : null,
    managerId: row.target_manager_id,
  }, (id) => heads.get(id) ?? null)

  if (plan.managerId !== previous.managerId) {
    // Responsable retenu (saisi OU déduit du service) hors du périmètre de
    // l'approbateur : traité comme introuvable, rien n'est écrit.
    if (plan.managerId && !(await managerInScope(plan.managerId))) {
      return { ok: false, status: 404, code: 'MANAGER_OUT_OF_SCOPE', error: 'Responsable introuvable' }
    }
    if (plan.managerId && await wouldCreateManagerCycle(pool, schema, row.employee_id, plan.managerId)) {
      return { ok: false, status: 422, code: 'MANAGER_CYCLE', error: 'Responsable invalide : le salarié ne peut pas dépendre de lui-même ni de l\'un de ses subordonnés.' }
    }
    const check = await checkManagerChange(pool, schema, row.employee_id, plan.managerId)
    if (!check.ok) return { ok: false, status: check.status, code: check.code, error: check.error }
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Garde de concurrence : seule une passerelle encore « en revue » s'applique (une seule fois).
    const upd = await client.query(
      `UPDATE "${schema}".mobility_requests
          SET status = 'approved', decided_by = $2, decided_at = now(), applied_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'in_review' RETURNING id`,
      [requestId, actorId],
    )
    if (upd.rowCount === 0) {
      await client.query('ROLLBACK')
      return { ok: false, status: 409, code: 'ALREADY_DECIDED', error: 'Cette passerelle a déjà été décidée.' }
    }
    await client.query(
      `UPDATE "${schema}".employees
          SET job_title = $2, department_id = $3, manager_id = $4, updated_at = now()
        WHERE id = $1`,
      [row.employee_id, plan.jobTitle, plan.departmentId, plan.managerId],
    )
    await client.query(
      `INSERT INTO "${schema}".hr_events (employee_id, type, title, description, date, metadata, created_by)
       VALUES ($1, 'mobility', 'Mobilité interne', $2, CURRENT_DATE, $3::jsonb, $4)`,
      [row.employee_id, `${previous.jobTitle ?? '—'} → ${plan.jobTitle}`,
        JSON.stringify({ mobilityRequestId: requestId, previous, next: plan }), actorId],
    )
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
  return { ok: true, plan, previous }
}
