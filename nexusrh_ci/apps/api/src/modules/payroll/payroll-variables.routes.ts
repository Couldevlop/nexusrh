/**
 * Primes, heures supplémentaires et retenues du mois — entreprise SANS filiale.
 *
 * Les filiales ont leur propre feuille (/payroll-workflow/periods/:id/variables,
 * tenue par le RAF). Ici, la RH saisit directement sur la période du mois, tant
 * que la clôture n'est pas lancée : au-delà, un montant enregistré ne serait
 * jamais payé.
 */
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { isSelfAction, SELF_ACTION_ERROR } from '../../services/habilitation.service.js'
import { loadPayrollPopulation } from '../../services/final-payslip.service.js'
import { resolvePayrollContext } from '../../services/payroll-context-resolver.js'
import { overtimeLabels } from '../../services/payroll-engine-ci.js'
import { loadCustomVariables, type CustomVariable } from '../../services/payroll-variable-elements.js'
import { groupVariables, isPayrollEligible, MAX_VARIABLE_AMOUNT, RAF_VARIABLE_LABELS } from '../../services/raf-readiness.service.js'
import { auditTenant } from '../../utils/audit-log.js'
import { employeeInHrScope, requestHrScope } from '../../utils/hr-scope.js'
import { ensureTenantSchemaHook } from '../../utils/tenant-schema-hook.js'

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MONTH_ERROR = 'Mois invalide (format AAAA-MM attendu).'
const SUBSIDIARIES_ERROR = 'Votre entreprise a des filiales : les primes se saisissent dans la période de chaque filiale.'
const LOCKED_ERROR = 'La clôture de ce mois est déjà lancée : les montants ne sont plus modifiables. Renvoyez d\'abord la paie en préparation.'

const bodySchema = z.object({
  values: z.record(z.string().max(30), z.number().int().min(0).max(MAX_VARIABLE_AMOUNT)),
}).strict()

interface Sheet { codes: CustomVariable[]; hasSubsidiaries: boolean }

async function loadSheet(schema: string): Promise<Sheet | null> {
  const res = await pool.query<{ id: string; has_subsidiaries: boolean; at_rate: string | null; default_country_code: string | null }>(
    `SELECT id, has_subsidiaries, at_rate, default_country_code FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schema],
  )
  const tenant = res.rows[0]
  if (!tenant) return null
  const { legislationPack } = resolvePayrollContext({
    tenant: {
      id: tenant.id, hasSubsidiaries: false, atRate: parseFloat(tenant.at_rate ?? '0.020'),
      defaultCountryCode: tenant.default_country_code,
    },
    employee: { id: '', legalEntityId: null },
    legalEntity: null,
  })
  const ot = overtimeLabels(legislationPack)
  const L = RAF_VARIABLE_LABELS
  const standard: Array<[string, string]> = [
    ['HEURES_SUPP_NORM', ot.norm], ['HEURES_SUPP_47', ot.beyond], ['HEURES_SUPP_NUIT', ot.nuit],
    ['HEURES_SUPP_DIM', ot.dim], ['HEURES_SUPP_FERIE', ot.ferie],
    ['PRIME_RENDEMENT', L.PRIME_RENDEMENT], ['PRIME_ANCIENNETE', L.PRIME_ANCIENNETE],
    ['PRIME_TRANSPORT', L.PRIME_TRANSPORT], ['PRIME_PANIER', L.PRIME_PANIER],
    ['GRATIFICATION', L.GRATIFICATION], ['AVANTAGE_NATURE', 'Avantage en nature'],
    ['ICP', 'Indemnité de congés payés'], ['AVANCE', L.AVANCE],
    ['MUTUELLE_SAL', 'Mutuelle santé — part salarié'], ['MUTUELLE_PAT', 'Mutuelle santé — part employeur'],
  ]
  return {
    hasSubsidiaries: tenant.has_subsidiaries,
    codes: [...standard.map(([code, label]) => ({ code, label })), ...await loadCustomVariables(pool, schema)],
  }
}

const payrollVariablesRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/periods/:month/variables', {
    preHandler: [fastify.authorize('admin', 'hr_manager'), ensureTenantSchemaHook],
    schema: { tags: ['payroll'], summary: 'Primes, heures supplémentaires et retenues du mois' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { month } = request.params as { month: string }
      if (!MONTH_RE.test(month)) return reply.status(400).send({ error: MONTH_ERROR })
      try {
        const sheet = await loadSheet(schema)
        if (!sheet) return reply.status(404).send({ error: 'Entreprise introuvable' })
        if (sheet.hasSubsidiaries) return reply.status(409).send({ error: SUBSIDIARIES_ERROR })
        const scope = await requestHrScope(request, 'e')
        const [periods, visible, population] = await Promise.all([
          pool.query<{ id: string; status: string }>(
            `SELECT id, status FROM "${schema}".pay_periods WHERE month = $1 AND legal_entity_id IS NULL LIMIT 1`, [month]),
          pool.query<{ id: string }>(`SELECT e.id FROM "${schema}".employees e WHERE ${scope}`),
          loadPayrollPopulation(schema, month),
        ])
        const period = periods.rows[0]
        const ids = new Set(visible.rows.map(r => r.id))
        const vars = period
          ? await pool.query<{ employee_id: string; rule_code: string; amount: string }>(
            `SELECT employee_id, rule_code, amount FROM "${schema}".variable_elements WHERE period_id = $1`, [period.id])
          : { rows: [] }
        const values = groupVariables(vars.rows)
        return reply.send({
          data: {
            month,
            status: period?.status ?? null,
            editable: !period || period.status === 'open',
            codes: sheet.codes,
            rows: population.filter(e => isPayrollEligible(e) && ids.has(e.id)).map(e => ({
              id: e.id,
              name: [e.first_name, e.last_name].filter(Boolean).join(' '),
              values: values.get(e.id) ?? {},
            })),
          },
        })
      } catch (err) {
        request.log.error({ err }, 'payroll variables sheet failed')
        return reply.status(500).send({ error: 'Impossible de charger les primes du mois. Réessayez.' })
      }
    },
  })

  // Remplace la saisie du salarié pour le mois : un montant absent ou nul est retiré.
  fastify.put('/periods/:month/variables/:employeeId', {
    preHandler: [fastify.authorize('admin', 'hr_manager'), ensureTenantSchemaHook],
    schema: { tags: ['payroll'], summary: 'Enregistrer les primes et retenues d\'un salarié' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { month, employeeId } = request.params as { month: string; employeeId: string }
      if (!MONTH_RE.test(month)) return reply.status(400).send({ error: MONTH_ERROR })
      if (!UUID_RE.test(employeeId)) return reply.status(400).send({ error: 'Identifiant de salarié invalide' })
      if (isSelfAction(request, employeeId)) return reply.status(403).send({ error: SELF_ACTION_ERROR })
      const body = bodySchema.safeParse(request.body ?? {})
      if (!body.success) return reply.status(400).send({ error: 'Montants invalides : nombres entiers positifs en FCFA attendus.' })
      try {
        const sheet = await loadSheet(schema)
        if (!sheet) return reply.status(404).send({ error: 'Entreprise introuvable' })
        if (sheet.hasSubsidiaries) return reply.status(409).send({ error: SUBSIDIARIES_ERROR })
        const known = new Set(sheet.codes.map(c => c.code))
        const unknown = Object.keys(body.data.values).filter(c => !known.has(c))
        if (unknown.length) return reply.status(400).send({ error: `Rubrique inconnue du calcul de paie : ${unknown.join(', ')}.` })
        const [employee] = await loadPayrollPopulation(schema, month, { employeeId })
        if (!employee || !isPayrollEligible(employee) || !(await employeeInHrScope(schema, employeeId, await requestHrScope(request, 'e')))) {
          return reply.status(404).send({ error: 'Salarié introuvable dans la paie de ce mois' })
        }
        const kept = sheet.codes.map(c => ({ ...c, amount: body.data.values[c.code] ?? 0 })).filter(e => e.amount > 0)

        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          await client.query(`INSERT INTO "${schema}".pay_periods (month) VALUES ($1) ON CONFLICT DO NOTHING`, [month])
          const locked = await client.query<{ id: string; status: string }>(
            `SELECT id, status FROM "${schema}".pay_periods WHERE month = $1 AND legal_entity_id IS NULL FOR UPDATE`, [month])
          const period = locked.rows[0]
          if (period?.status !== 'open') {
            await client.query('ROLLBACK')
            return reply.status(409).send({ error: LOCKED_ERROR })
          }
          await client.query(
            `DELETE FROM "${schema}".variable_elements
              WHERE employee_id = $1 AND rule_code = ANY($2::text[]) AND (period_id = $3 OR month = $4)`,
            [employeeId, [...known], period.id, month])
          if (kept.length) {
            await client.query(
              `INSERT INTO "${schema}".variable_elements (employee_id, period_id, rule_code, label, amount, month)
               SELECT $1, $2, t.code, t.label, t.amount, $3
                 FROM unnest($4::text[], $5::text[], $6::bigint[]) AS t(code, label, amount)`,
              [employeeId, period.id, month, kept.map(e => e.code), kept.map(e => e.label), kept.map(e => e.amount)])
          }
          await client.query('COMMIT')
          auditTenant(schema, {
            userId: request.user.sub, action: 'payroll_variables.update', entity: 'pay_period', entityId: period.id,
            changes: { employeeId, month, codes: kept.map(e => e.code) }, ip: request.ip ?? null,
          })
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined)
          throw err
        } finally {
          client.release()
        }
        return reply.send({ data: { employeeId, values: Object.fromEntries(kept.map(e => [e.code, e.amount])) } })
      } catch (err) {
        request.log.error({ err }, 'payroll variables update failed')
        return reply.status(500).send({ error: 'Enregistrement impossible. Réessayez.' })
      }
    },
  })
}

export default payrollVariablesRoutes
