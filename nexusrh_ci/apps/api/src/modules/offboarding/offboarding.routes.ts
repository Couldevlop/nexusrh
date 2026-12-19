/**
 * Processus de sortie (offboarding) + solde de tout compte — routes Fastify
 * (prefix /offboarding).
 *
 * Couvre l'exigence DAO : motifs de départ, checklist de restitution, calcul du
 * solde de tout compte, transmission au module Paie (le solde calculé est
 * historisé et exploitable par la paie).
 *
 * SÉCURITÉ : OWASP A01 (RBAC RH ; suppression admin/hr_manager), A03 (Zod
 * safeParse + transitions de statut contrôlées), A09 (audit_log).
 */
import type { FastifyPluginAsync } from 'fastify'
import { categoryDisplayLabel, loadTenantCategorySettings } from '../../services/category-minimum.service.js'
import { z } from 'zod'
import { pool as rawPool } from '../../db/pool.js'
import { archiveEmployeeCascade } from '../../services/employee-archive.service.js'
import {
  DEPARTURE_TYPES,
  OFFBOARDING_STATUSES,
  DEFAULT_CHECKLIST,
  canTransition,
  computeSettlement,
  type OffboardingStatus,
  type DepartureType,
} from './offboarding.service.js'
import { auditTenant } from '../../utils/audit-log.js'
import { isSelfAction, isUuid, SELF_ACTION_ERROR } from '../../services/habilitation.service.js'
import { ensureTenantSchemaHook } from '../../utils/tenant-schema-hook.js'
import { requestHrScope, requestEmployeeScope, employeeInHrScope, requestSensitiveCtx } from '../../utils/hr-scope.js'
import { maskSettlement, maskOffboardingCase } from '../../services/sensitive-mask.js'
import { loadEmployeeTenantContext } from '../../services/employee-tenant-context.service.js'
import {
  categoryLevel, completedSeniorityMonths, effectiveTerminationRules,
} from '../../services/termination-rules.service.js'
import {
  averageRemuneration, loadLeavePolicy, paidLeaveAllowance, refreshPaidLeaveBalance,
} from '../../services/paid-leave.service.js'
import {
  DEPARTURE_REASON_KEY_RE, loadDepartureReasonCategories,
} from '../../services/departure-reasons.service.js'
import { checkCanDeactivate } from '../../services/employee-hierarchy.guard.js'

const READ_ROLES = ['admin', 'hr_manager', 'hr_officer', 'readonly'] as const
const WRITE_ROLES = ['admin', 'hr_manager', 'hr_officer'] as const
const DELETE_ROLES = ['admin', 'hr_manager'] as const
// Tableau de bord marque employeur : agrégats uniquement, jamais de dossier nominatif.
const STATS_ROLES = ['admin', 'hr_manager', 'dg', 'readonly'] as const

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const reasonCategoryField = z.string().regex(DEPARTURE_REASON_KEY_RE, 'Catégorie de motif invalide')

const createSchema = z.object({
  employeeId: z.guid(),
  departureType: z.enum(DEPARTURE_TYPES),
  departureDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Format date attendu YYYY-MM-DD'),
  reason: z.string().max(2000).optional(),
  reasonCategory: reasonCategoryField.optional(),
  noticeServed: z.boolean().optional(),
})

const updateSchema = z.object({
  status: z.enum(OFFBOARDING_STATUSES).optional(),
  reason: z.string().max(2000).optional(),
  reasonCategory: reasonCategoryField.nullable().optional(),
  noticeServed: z.boolean().optional(),
  checklist: z.array(z.object({
    key: z.string().max(50),
    label: z.string().max(200),
    done: z.boolean(),
  })).optional(),
})

const settlementSchema = z.object({
  congesDaysOutstanding: z.number().min(0).max(400).optional(),
  // Préavis du contrat / de la convention (mois) : prime sur les règles du pays.
  noticeMonths: z.number().min(0).max(24).optional(),
  // Mode de paie (le préavis des payés à l'heure / au jour diffère) ; défaut : au mois.
  payBasis: z.enum(['monthly', 'non_monthly']).optional(),
})

function badRequest(reply: import('fastify').FastifyReply, err: z.ZodError) {
  return reply.status(400).send({
    error: 'Validation échouée',
    issues: err.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
  })
}

function audit(
  schema: string, userId: string | undefined, action: string,
  id: string | null, changes: Record<string, unknown>, ip: string | null,
): void {
  auditTenant(schema, { userId: userId ?? null, action: action, entity: 'offboarding_case', entityId: id, changes: changes, ip: ip })
}

/**
 * La catégorie doit appartenir à la liste du tenant (sinon 400). Lue seulement
 * quand une catégorie est fournie : les appels sans catégorie restent inchangés.
 */
async function unknownReasonCategory(schema: string, key: string | null | undefined): Promise<boolean> {
  if (key === undefined || key === null) return false
  const categories = await loadDepartureReasonCategories(rawPool, schema)
  return !categories.some((c) => c.key === key)
}

/** Seuil d'anonymat des statistiques de motifs (catégories regroupées en dessous). */
const MIN_GROUP_SIZE = 5
const SMALL_GROUP_KEY = 'others_small'
const SMALL_GROUP_LABEL = `Autres (effectif < ${MIN_GROUP_SIZE})`

const UNKNOWN_CATEGORY = { error: 'Catégorie de motif de départ inconnue pour ce tenant', code: 'UNKNOWN_REASON_CATEGORY' }

const offboardingRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', ensureTenantSchemaHook)

  // GET /offboarding/reason-stats — répartition des motifs de départ (agrégats)
  fastify.get('/reason-stats', {
    preHandler: [fastify.authorize(...STATS_ROLES)],
    schema: { tags: ['offboarding'], summary: 'Répartition des motifs de départ (agrégats)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { from, to } = request.query as { from?: string; to?: string }
      if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) {
        return reply.status(400).send({ error: 'Dates attendues au format YYYY-MM-DD' })
      }
      try {
        const [categories, rows] = await Promise.all([
          loadDepartureReasonCategories(rawPool, schema),
          rawPool.query<{ reason_category: string | null; departure_type: string; count: string }>(
            `SELECT reason_category, departure_type, count(*)::int AS count
               FROM "${schema}".offboarding_cases
              WHERE status <> 'cancelled' AND ${await requestEmployeeScope(request, 'offboarding_cases.employee_id')}
                AND ($1::date IS NULL OR departure_date >= $1::date)
                AND ($2::date IS NULL OR departure_date <= $2::date)
              GROUP BY reason_category, departure_type`,
            [from ?? null, to ?? null],
          ),
        ])
        const labels = new Map(categories.map((c) => [c.key, c.label]))
        const byCategory = new Map<string, number>()
        const byType = new Map<string, number>()
        let total = 0
        for (const r of rows.rows) {
          const n = Number(r.count) || 0
          const key = r.reason_category ?? 'unspecified'
          byCategory.set(key, (byCategory.get(key) ?? 0) + n)
          byType.set(r.departure_type, (byType.get(r.departure_type) ?? 0) + n)
          total += n
        }
        const share = (n: number) => (total > 0 ? Math.round((n / total) * 1000) / 10 : 0)
        // Anonymat : une catégorie de moins de MIN_GROUP_SIZE départs pourrait
        // désigner une personne → regroupée dans « Autres (effectif < 5) ».
        const visible: Array<{ key: string; label: string | null; count: number }> = []
        let small = 0
        for (const [key, count] of byCategory) {
          if (count < MIN_GROUP_SIZE) small += count
          else visible.push({ key, label: labels.get(key) ?? null, count })
        }
        if (small > 0) visible.push({ key: SMALL_GROUP_KEY, label: SMALL_GROUP_LABEL, count: small })
        return reply.send({
          data: {
            total,
            from: from ?? null,
            to: to ?? null,
            categories,
            minGroupSize: MIN_GROUP_SIZE,
            byCategory: visible
              .map((c) => ({ ...c, share: share(c.count) }))
              .sort((a, b) => (a.key === SMALL_GROUP_KEY ? 1 : b.key === SMALL_GROUP_KEY ? -1 : b.count - a.count)),
            byDepartureType: [...byType.entries()]
              .map(([type, count]) => ({ type, count, share: share(count) }))
              .sort((a, b) => b.count - a.count),
          },
        })
      } catch (err) {
        request.log.error({ err, schema }, 'offboarding.reason-stats failed')
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /offboarding — liste
  fastify.get('/', {
    preHandler: [fastify.authorize(...READ_ROLES)],
    schema: { tags: ['offboarding'], summary: 'Liste des dossiers de sortie' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { employeeId, status } = request.query as Record<string, string>
      let sql = `SELECT o.*, e.first_name, e.last_name, e.employee_number
                 FROM "${schema}".offboarding_cases o
                 JOIN "${schema}".employees e ON e.id = o.employee_id WHERE ${await requestHrScope(request, 'e')}`
      const params: unknown[] = []
      let i = 1
      if (employeeId) { sql += ` AND o.employee_id = $${i++}`; params.push(employeeId) }
      if (status)     { sql += ` AND o.status = $${i}`; params.push(status) }
      sql += ` ORDER BY o.departure_date DESC, o.created_at DESC`
      const res = await rawPool.query(sql, params)
      const maskCtx = await requestSensitiveCtx(request)
      return reply.send({ data: res.rows.map((r) => maskOffboardingCase(r, maskCtx)) })
    },
  })

  // GET /offboarding/:id
  fastify.get('/:id', {
    preHandler: [fastify.authorize(...READ_ROLES)],
    schema: { tags: ['offboarding'], summary: 'Détail d\'un dossier de sortie' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      const res = await rawPool.query(
        `SELECT o.*, e.first_name, e.last_name FROM "${schema}".offboarding_cases o
         JOIN "${schema}".employees e ON e.id = o.employee_id WHERE o.id = $1 AND ${await requestHrScope(request, 'e')} LIMIT 1`,
        [id],
      )
      if (!res.rows[0]) return reply.status(404).send({ error: 'Dossier introuvable' })
      return reply.send({ data: maskOffboardingCase(res.rows[0], await requestSensitiveCtx(request)) })
    },
  })

  // POST /offboarding — créer (checklist par défaut)
  fastify.post('/', {
    preHandler: [fastify.authorize(...WRITE_ROLES)],
    schema: { tags: ['offboarding'], summary: 'Ouvrir un dossier de sortie' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const parsed = createSchema.safeParse(request.body)
      if (!parsed.success) return badRequest(reply, parsed.error)
      const b = parsed.data
      if (isSelfAction(request, b.employeeId)) return reply.status(403).send({ error: SELF_ACTION_ERROR })
      if (await unknownReasonCategory(schema, b.reasonCategory)) return reply.status(400).send(UNKNOWN_CATEGORY)
      // Périmètre filiale : on n'ouvre pas de dossier de sortie hors périmètre.
      if (!(await employeeInHrScope(schema, b.employeeId, await requestHrScope(request, 'e')))) {
        return reply.status(404).send({ error: 'Employé introuvable' })
      }
      const res = await rawPool.query(
        `INSERT INTO "${schema}".offboarding_cases
           (employee_id, departure_type, departure_date, reason, notice_served, checklist, created_by, status, reason_category)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'open',$8) RETURNING *`,
        [b.employeeId, b.departureType, b.departureDate, b.reason ?? null,
         b.noticeServed ?? true, JSON.stringify(DEFAULT_CHECKLIST), request.user.sub,
         b.reasonCategory ?? null],
      )
      const row = res.rows[0] as { id: string }
      audit(schema, request.user.sub, 'offboarding.created', row.id,
        { departureType: b.departureType, employeeId: b.employeeId, reasonCategory: b.reasonCategory ?? null }, request.ip ?? null)
      return reply.status(201).send({ data: row })
    },
  })

  // PATCH /offboarding/:id — statut / checklist / motif
  fastify.patch('/:id', {
    preHandler: [fastify.authorize(...WRITE_ROLES)],
    schema: { tags: ['offboarding'], summary: 'Mettre à jour un dossier de sortie' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!isUuid(id)) return reply.status(400).send({ error: 'Identifiant de dossier invalide' })
      const parsed = updateSchema.safeParse(request.body)
      if (!parsed.success) return badRequest(reply, parsed.error)
      const b = parsed.data
      if (await unknownReasonCategory(schema, b.reasonCategory)) return reply.status(400).send(UNKNOWN_CATEGORY)

      const cur = await rawPool.query<{ status: OffboardingStatus; employee_id: string; departure_date?: string | null }>(
        `SELECT status, employee_id, departure_date::text AS departure_date
         FROM "${schema}".offboarding_cases WHERE id = $1 AND ${await requestEmployeeScope(request, 'offboarding_cases.employee_id')} LIMIT 1`, [id],
      )
      if (!cur.rows[0]) return reply.status(404).send({ error: 'Dossier introuvable' })
      if (isSelfAction(request, cur.rows[0].employee_id)) return reply.status(403).send({ error: SELF_ACTION_ERROR })
      if (b.status && !canTransition(cur.rows[0].status, b.status)) {
        return reply.status(409).send({
          error: `Transition de statut interdite : ${cur.rows[0].status} → ${b.status}`, statusCode: 409,
        })
      }
      // La clôture archive le salarié : son équipe doit d'abord être réaffectée,
      // sinon elle resterait rattachée à une fiche inactive (organigramme cassé).
      if (b.status === 'closed') {
        const deactivation = await checkCanDeactivate(rawPool, schema, cur.rows[0].employee_id, await requestHrScope(request, 'e'))
        if (!deactivation.ok) {
          return reply.status(deactivation.status).send({
            error: deactivation.error, code: deactivation.code,
            employees: deactivation.employees, hiddenCount: deactivation.hiddenCount,
          })
        }
      }

      const sets: string[] = []
      const params: unknown[] = []
      let i = 1
      if (b.status !== undefined)       { sets.push(`status = $${i++}`); params.push(b.status) }
      if (b.reason !== undefined)       { sets.push(`reason = $${i++}`); params.push(b.reason) }
      if (b.reasonCategory !== undefined) { sets.push(`reason_category = $${i++}`); params.push(b.reasonCategory) }
      if (b.noticeServed !== undefined) { sets.push(`notice_served = $${i++}`); params.push(b.noticeServed) }
      if (b.checklist !== undefined)    { sets.push(`checklist = $${i++}`); params.push(JSON.stringify(b.checklist)) }
      if (sets.length === 0) return reply.status(400).send({ error: 'Aucun champ à mettre à jour' })
      sets.push(`updated_at = now()`)
      params.push(id)
      const res = await rawPool.query(
        `UPDATE "${schema}".offboarding_cases SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`, params,
      )
      audit(schema, request.user.sub, 'offboarding.updated', id, b as Record<string, unknown>, request.ip ?? null)

      // Cohérence sortie ↔ employé : la clôture du dossier de sortie est l'acte
      // qui matérialise le départ. On archive alors l'employé et on rompt/annule
      // ses processus liés (contrats, sanctions, signatures) via la cascade
      // partagée — best-effort : un échec n'annule pas la clôture du dossier.
      if (b.status === 'closed') {
        const arch = await archiveEmployeeCascade(rawPool, schema, cur.rows[0].employee_id)
          .catch(() => null)
        // Date de sortie de la fiche (RNS, paie) : celle du dossier, sauf
        // déclaration de sortie CNPS déjà saisie.
        if (cur.rows[0].departure_date) {
          await rawPool.query(
            `UPDATE "${schema}".employees SET exit_date = COALESCE(exit_date, $2::date) WHERE id = $1`,
            [cur.rows[0].employee_id, cur.rows[0].departure_date],
          ).catch(() => undefined)
        }
        if (arch) {
          audit(schema, request.user.sub, 'offboarding.employee_archived', id,
            { employeeId: cur.rows[0].employee_id, ...arch }, request.ip ?? null)
        }
      }
      return reply.send({ data: maskOffboardingCase(res.rows[0], await requestSensitiveCtx(request)) })
    },
  })

  // POST /offboarding/:id/settlement — calculer le solde de tout compte
  fastify.post('/:id/settlement', {
    preHandler: [fastify.authorize(...WRITE_ROLES)],
    schema: { tags: ['offboarding'], summary: 'Calculer le solde de tout compte' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!isUuid(id)) return reply.status(400).send({ error: 'Identifiant de dossier invalide' })
      const parsed = settlementSchema.safeParse(request.body ?? {})
      if (!parsed.success) return badRequest(reply, parsed.error)

      const r = await rawPool.query<{
        departure_type: DepartureType; departure_date: string; notice_served: boolean;
        base_salary: string; hire_date: string | null; status: OffboardingStatus;
        legal_entity_id: string | null; employee_id: string; professional_category: string | null;
      }>(
        `SELECT o.departure_type, o.departure_date, o.notice_served, o.status, o.employee_id,
                e.base_salary, e.hire_date, e.legal_entity_id, e.professional_category
         FROM "${schema}".offboarding_cases o
         JOIN "${schema}".employees e ON e.id = o.employee_id WHERE o.id = $1 AND ${await requestHrScope(request, 'e')} LIMIT 1`,
        [id],
      )
      const row = r.rows[0]
      if (!row) return reply.status(404).send({ error: 'Dossier introuvable' })
      if (isSelfAction(request, row.employee_id)) return reply.status(403).send({ error: SELF_ACTION_ERROR })

      // Règles de rupture : convention du tenant > pack du pays de l'employé.
      const ctx = await loadEmployeeTenantContext(rawPool, schema, row.legal_entity_id)
      const pack = ctx.legislation.legislationPack
      const { rules, source } = effectiveTerminationRules(ctx.tenantTerminationRules, pack)

      // Mois complets, jour de sortie inclus (01/10/2025 → 31/10/2026 = 13 mois).
      const seniorityMonths = row.hire_date
        ? completedSeniorityMonths(row.hire_date, row.departure_date) : 0
      const baseSalary = parseInt(row.base_salary, 10) || 0
      // Moyennes des 12 derniers bulletins jusqu'au mois de départ, hors
      // indemnités de rupture : `total` = salaire global mensuel moyen (assiette
      // du licenciement, décret 2017-210), `exclFrais` = assiette CCI des congés.
      const dep = new Date(row.departure_date)
      const depMonth = `${dep.getFullYear()}-${String(dep.getMonth() + 1).padStart(2, '0')}`
      const remuneration = await averageRemuneration(rawPool, schema, row.employee_id, depMonth)
      const average = remuneration && remuneration.total > 0
        ? { amount: remuneration.total, months: remuneration.months } : null

      // Congés non pris : saisis, sinon solde acquis à la date de départ
      // (simulation, rien n'est écrit) ; indemnité selon la méthode légale.
      const leavePolicy = await loadLeavePolicy(rawPool, schema, pack)
      let congesDays = parsed.data.congesDaysOutstanding
      let congesDaysSource: 'input' | 'balance' | 'none' = 'input'
      if (congesDays === undefined) {
        const bal = await refreshPaidLeaveBalance(rawPool, schema, row.employee_id, leavePolicy, row.departure_date, { persist: false })
        congesDays = Math.max(0, bal?.remaining ?? 0)
        congesDaysSource = bal ? 'balance' : 'none'
      }
      const congesAllowance = paidLeaveAllowance({
        days: congesDays,
        averageMonthlyExclFrais: remuneration?.exclFrais ?? baseSalary,
        averageMonthlyTotal: remuneration?.total ?? baseSalary,
        currentMonthly: baseSalary,
        policy: leavePolicy,
      })

      const computed = computeSettlement({
        monthlyGross: baseSalary,
        seniorityMonths,
        departureType: row.departure_type,
        congesDaysOutstanding: congesDays,
        indemniteCongesAmount: congesAllowance.amount,
        noticeServed: row.notice_served,
        rules,
        noticeMonthsOverride: parsed.data.noticeMonths,
        // Catégorie stockée sous sa clé de grille : le niveau se lit sur le libellé.
        categoryLevel: categoryLevel(categoryDisplayLabel(row.professional_category, (await loadTenantCategorySettings(rawPool, schema, { strict: true })).grid)),
        payBasis: parsed.data.payBasis ?? 'monthly',
        averageMonthlyGross: average?.amount,
        // Convention du tenant : contrôlée contre le minimum légal du pays.
        legalRules: source === 'tenant' ? pack.terminationRules ?? null : null,
      })
      if (!average && computed.indemniteLicenciement > 0) {
        computed.warnings.push("Aucun bulletin sur les 12 derniers mois : l'indemnité est calculée sur le salaire de base au lieu du salaire global mensuel moyen.")
      }
      if (congesDaysSource === 'none') {
        computed.warnings.push('Solde de congés payés introuvable : saisissez les jours non pris.')
      }
      const settlement = {
        ...computed,
        congesDays,
        congesDaysSource,
        congesAllowance: {
          method: congesAllowance.method,
          calendarDays: congesAllowance.calendarDays,
          candidates: congesAllowance.candidates,
        },
        severanceBaseMonths: average?.months ?? 0,
        currency: pack.currency,
        legislationPackCode: pack.code,
        rulesSource: source,
      }

      // Le solde calculé est historisé (transmissible au module Paie) et le
      // dossier passe en 'settled' si la transition est autorisée.
      const nextStatus: OffboardingStatus = canTransition(row.status, 'settled') ? 'settled' : row.status
      await rawPool.query(
        `UPDATE "${schema}".offboarding_cases SET settlement = $1, status = $2, updated_at = now() WHERE id = $3`,
        [JSON.stringify(settlement), nextStatus, id],
      )
      audit(schema, request.user.sub, 'offboarding.settlement', id, { computedFields: ['total'] }, request.ip ?? null)
      return reply.send({ data: maskSettlement(settlement, await requestSensitiveCtx(request)) })
    },
  })

  // DELETE /offboarding/:id — admin / hr_manager
  fastify.delete('/:id', {
    preHandler: [fastify.authorize(...DELETE_ROLES)],
    schema: { tags: ['offboarding'], summary: 'Supprimer un dossier de sortie (admin/RH)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!isUuid(id)) return reply.status(400).send({ error: 'Identifiant de dossier invalide' })
      const own = await rawPool.query<{ employee_id: string }>(
        `SELECT employee_id FROM "${schema}".offboarding_cases WHERE id = $1 AND ${await requestEmployeeScope(request, 'offboarding_cases.employee_id')} LIMIT 1`, [id],
      )
      if (own.rows[0] && isSelfAction(request, own.rows[0].employee_id)) {
        return reply.status(403).send({ error: SELF_ACTION_ERROR })
      }
      const res = await rawPool.query(
        `DELETE FROM "${schema}".offboarding_cases WHERE id = $1 AND ${await requestEmployeeScope(request, 'offboarding_cases.employee_id')} RETURNING id`, [id],
      )
      if (!res.rows[0]) return reply.status(404).send({ error: 'Dossier introuvable' })
      audit(schema, request.user.sub, 'offboarding.deleted', id, {}, request.ip ?? null)
      return reply.send({ data: { id } })
    },
  })
}

export default offboardingRoutes
