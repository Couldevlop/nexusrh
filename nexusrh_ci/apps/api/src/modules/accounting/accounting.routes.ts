/**
 * Écritures comptables de la paie (module opt-in « accounting », préfixe /accounting).
 *
 * Journal en partie double de la paie CLÔTURÉE, au plan SYSCOHADA révisé, calculé par
 * le service interne « finance ». Rien n'est stocké : le journal se recalcule à
 * l'identique depuis les bulletins. Réservé à admin et hr_manager, dans leur périmètre.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { pool } from '../../db/pool.js'
import { auditTenant } from '../../utils/audit-log.js'
import { CATEGORIES, refuserExportSiClassifie } from '../../utils/classification-guard.js'
import { requestHrScope } from '../../utils/hr-scope.js'
import { ensureTenantSchemaHook } from '../../utils/tenant-schema-hook.js'
import { requireFinance, sendFinanceError, sendJournalFile } from '../../services/finance.service.js'
import { accountsBody } from '../billing/finance-admin.routes.js'
import { loadPayrollMonth } from './payroll-summary.js'

const monthQuery = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) })
const exportQuery = monthQuery.extend({ format: z.enum(['CSV', 'XLSX']) })

const accountingRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', ensureTenantSchemaHook)
  const guard = { preHandler: [fastify.authorize('admin', 'hr_manager')] }

  const handle = (work: (request: FastifyRequest, reply: FastifyReply, tenantId: string) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      try {
        return await work(request, reply, tenantId)
      } catch (err) {
        if (err instanceof z.ZodError) return reply.status(400).send({ error: 'Données invalides.', reason: 'INVALID_REQUEST' })
        if (sendFinanceError(reply, err)) return reply
        request.log.error({ err }, 'accounting: opération impossible')
        return reply.status(500).send({ error: 'Opération impossible.' })
      }
    }
  const load = async (request: FastifyRequest, month: string) =>
    loadPayrollMonth(pool, request.user.schemaName, month, await requestHrScope(request, 'e'))
  const trace = (request: FastifyRequest, action: string, changes: Record<string, unknown>) =>
    auditTenant(request.user.schemaName, { userId: request.user.sub ?? null, action, entity: 'accounting', entityId: null, changes, ip: request.ip ?? null })

  fastify.get('/payroll-journal', { ...guard, schema: { tags: ['accounting'], summary: 'Journal comptable de la paie clôturée' } },
    handle(async (request, _reply, tenantId) => {
      const { month } = monthQuery.parse(request.query)
      const finance = requireFinance()
      const { payrolls, openPayslips, otherCurrencyPayslips } = await load(request, month)
      const journals = payrolls.length === 0 ? [] : await finance.json('POST', `/accounting/payroll-journals/${tenantId}`, payrolls)
      return { month, journals, openPayslips, otherCurrencyPayslips }
    }))

  fastify.get('/payroll-journal/export', { ...guard, schema: { tags: ['accounting'], summary: 'Export du journal de paie (CSV ou Excel)' } },
    handle(async (request, reply, tenantId) => {
      if (await refuserExportSiClassifie(request, reply, CATEGORIES.payslips)) return reply
      const { month, format } = exportQuery.parse(request.query)
      const finance = requireFinance()
      const { payrolls } = await load(request, month)
      if (payrolls.length === 0) return reply.status(404).send({ error: 'Aucune paie clôturée pour ce mois.', reason: 'NO_CLOSED_PAYROLL' })
      const file = await finance.file('POST', `/accounting/payroll-journals/${tenantId}/export?format=${format}`, payrolls)
      trace(request, 'accounting.payroll_export', { month, format, entities: payrolls.length })
      return sendJournalFile(reply, file, `journal-paie_${month}`, format)
    }))

  fastify.get('/accounts', { ...guard, schema: { tags: ['accounting'], summary: 'Comptes utilisés par le journal de paie' } },
    handle(async (_request, _reply, tenantId) => requireFinance().json('GET', `/accounting/accounts/${tenantId}`)))

  fastify.put('/accounts', { ...guard, schema: { tags: ['accounting'], summary: 'Modifie les comptes du journal de paie' } },
    handle(async (request, _reply, tenantId) => {
      const body = accountsBody.parse(request.body)
      const saved = await requireFinance().json('PUT', `/accounting/accounts/${tenantId}`, body)
      trace(request, 'accounting.accounts', body)
      return saved
    }))
}

export default accountingRoutes
