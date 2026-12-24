/**
 * Facture normalisée électronique (FNE) et journal des ventes d'OpenLab
 * (préfixe /platform/billing/finance, super_admin seulement).
 *
 * L'API authentifie, valide et trace ; la décision et l'échange avec la DGI sont
 * dans le service interne « finance ». La clé API n'est jamais relue : seul
 * `hasKey` revient au navigateur.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { InvoiceSnapshot } from '@nexusrhci/shared/billing-store'
import { auditPlatform } from '../../utils/audit-log.js'
import { ensurePlatformSchema } from '../../utils/schema-migrations.js'
import { requireFinance, sendFinanceError, sendJournalFile } from '../../services/finance.service.js'
import { renderInvoicePdf } from './invoice-pdf.js'

const environments = z.object({ env: z.enum(['TEST', 'PRODUCTION']) })
const idParams = z.object({ id: z.uuid() })
const text = (max: number) => z.string().trim().max(max)
const platformBody = z.object({
  url: text(300),
  apiKey: z.string().trim().max(4096).optional(),
  pointOfSale: text(100),
  establishment: text(100),
  paymentMethod: z.enum(['TRANSFER', 'DEFERRED']),
  enabled: z.boolean(),
  testNcc: text(20).optional(),
}).strict()
const retryBody = z.object({ confirmedAbsentFromPortal: z.boolean() }).strict()
const resolveBody = z.object({ reference: text(60).min(5), verificationUrl: z.url({ protocol: /^https?$/ }).max(500) }).strict()
const period = z.object({ from: z.iso.date(), to: z.iso.date() })
const exportQuery = period.extend({ format: z.enum(['CSV', 'XLSX']) })
export const accountsBody = z.record(z.string().regex(/^[A-Z_]{2,40}$/), z.string().trim().regex(/^[1-8]\d{1,11}$/))

interface Specimen {
  id: string; kind: 'INVOICE' | 'CREDIT_NOTE'; number: string; creditOf: string | null; customer: string; label: string
  amountFcfa: number; reference: string | null; verificationUrl: string | null; createdAt: string
}

/** Pièce fictive présentée comme une vraie facture, pour l'envoi des spécimens à la DGI. */
function specimenSnapshot(s: Specimen): InvoiceSnapshot {
  const day = s.createdAt.slice(0, 10)
  return {
    seller: {
      legalName: 'OpenLab Consulting', legalAddress: null, rccm: null, ncc: null, taxMention: null,
      certificationNote: 'SPÉCIMEN - client et montant fictifs, sans valeur commerciale',
      bank: { bankName: null, accountHolder: null, rib: null, iban: null, swift: null },
    },
    buyer: { name: s.customer, address: null },
    label: s.label, planType: 'starter', tierIndex: null, employeesCounted: 1,
    periodStart: day, periodEnd: day, dueDate: day, amountFcfa: s.amountFcfa, reference: s.number,
  }
}

export const financeAdminRoutes: FastifyPluginAsync = async (fastify) => {
  const guard = { preHandler: [fastify.authorize('super_admin')] }

  /** Schéma prêt, refus du service traduits, panne journalisée sans détail au client. */
  const handle = (work: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
      try {
        await ensurePlatformSchema()
        return await work(request, reply)
      } catch (err) {
        if (err instanceof z.ZodError) return reply.status(400).send({ error: 'Données invalides.', reason: 'INVALID_REQUEST' })
        if (sendFinanceError(reply, err)) return reply
        request.log.error({ err }, 'finance: opération impossible')
        return reply.status(500).send({ error: 'Opération impossible.' })
      }
    }
  const trace = (request: FastifyRequest, action: string, entityId: string | null, changes: Record<string, unknown>) =>
    auditPlatform({ userId: request.user.sub, action, entity: 'fne', entityId, changes, ip: request.ip })

  fastify.get('/platforms/:env', { ...guard, schema: { tags: ['platform'], summary: 'Réglages FNE (sans la clé)' } },
    handle(async request => requireFinance().json('GET', `/fne/platforms/${environments.parse(request.params).env}`)))

  fastify.put('/platforms/:env', { ...guard, schema: { tags: ['platform'], summary: 'Enregistre les réglages FNE' } },
    handle(async (request) => {
      const { env } = environments.parse(request.params)
      const body = platformBody.parse(request.body)
      const saved = await requireFinance().json('PUT', `/fne/platforms/${env}`, body)
      const { apiKey, ...visible } = body
      trace(request, 'fne.settings', null, { env, ...visible, keyChanged: Boolean(apiKey) })
      return saved
    }))

  fastify.get('/certifications', { ...guard, schema: { tags: ['platform'], summary: 'Suivi des certifications' } },
    handle(async () => requireFinance().json('GET', '/fne/certifications')))

  fastify.post('/certifications/:id/retry', { ...guard, schema: { tags: ['platform'], summary: 'Relance une certification' } },
    handle(async (request) => {
      const { id } = idParams.parse(request.params)
      const body = retryBody.parse(request.body)
      const out = await requireFinance().json('POST', `/fne/certifications/${id}/retry`, body)
      trace(request, 'fne.retry', id, body)
      return out
    }))

  fastify.post('/certifications/:id/resolve', { ...guard, schema: { tags: ['platform'], summary: 'Rattache le numéro lu sur le portail DGI' } },
    handle(async (request) => {
      const { id } = idParams.parse(request.params)
      const body = resolveBody.parse(request.body)
      const out = await requireFinance().json('POST', `/fne/certifications/${id}/resolve`, body)
      trace(request, 'fne.resolve', id, body)
      return out
    }))

  fastify.get('/specimens', { ...guard, schema: { tags: ['platform'], summary: 'Pièces de test envoyées à la DGI' } },
    handle(async () => requireFinance().json('GET', '/fne/specimens')))

  fastify.post('/specimens', { ...guard, schema: { tags: ['platform'], summary: 'Envoie les pièces de test fictives' } },
    handle(async (request) => {
      // Plusieurs appels successifs à la DGI, chacun borné à 30 s côté service.
      const out = await requireFinance().json<Specimen[]>('POST', '/fne/specimens', undefined, 180_000)
      trace(request, 'fne.specimens', null, { count: out.length })
      return out
    }))

  fastify.get('/specimens/:id/pdf', { ...guard, schema: { tags: ['platform'], summary: "PDF d'une pièce de test" } },
    handle(async (request, reply) => {
      const { id } = idParams.parse(request.params)
      const all = await requireFinance().json<Specimen[]>('GET', '/fne/specimens')
      const s = all.find(x => x.id === id)
      if (!s?.reference || !s.verificationUrl) return reply.status(404).send({ error: 'Pièce de test introuvable ou non certifiée.' })
      const pdf = await renderInvoicePdf(specimenSnapshot(s), s.number, s.kind === 'CREDIT_NOTE' ? 'credit_note' : 'invoice', {
        issuedOn: s.createdAt.slice(0, 10),
        creditOfNumber: all.find(x => x.id === s.creditOf)?.reference ?? null,
        fne: { reference: s.reference, verificationUrl: s.verificationUrl },
      })
      return reply.header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="specimen-${id}.pdf"`).send(pdf)
    }))

  fastify.get('/accounts', { ...guard, schema: { tags: ['platform'], summary: 'Comptes du journal des ventes' } },
    handle(async () => requireFinance().json('GET', '/accounting/accounts/platform')))

  fastify.put('/accounts', { ...guard, schema: { tags: ['platform'], summary: 'Modifie les comptes du journal des ventes' } },
    handle(async (request) => {
      const body = accountsBody.parse(request.body)
      const saved = await requireFinance().json('PUT', '/accounting/accounts/platform', body)
      trace(request, 'accounting.accounts', null, body)
      return saved
    }))

  fastify.get('/sales-journal', { ...guard, schema: { tags: ['platform'], summary: 'Journal des ventes' } },
    handle(async (request) => {
      const { from, to } = period.parse(request.query)
      return requireFinance().json('GET', `/accounting/sales-journal?from=${from}&to=${to}`)
    }))

  fastify.get('/sales-journal/export', { ...guard, schema: { tags: ['platform'], summary: 'Export du journal des ventes' } },
    handle(async (request, reply) => {
      const { from, to, format } = exportQuery.parse(request.query)
      const file = await requireFinance().file('GET', `/accounting/sales-journal/export?from=${from}&to=${to}&format=${format}`)
      trace(request, 'accounting.sales_export', null, { from, to, format })
      return sendJournalFile(reply, file, `journal-ventes_${from}_${to}`, format)
    }))
}
