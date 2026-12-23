/**
 * Facturation des abonnements — côté client (préfixe /billing).
 *
 *   GET /billing/status            tout utilisateur du tenant (bandeau d'échéance / lecture seule)
 *   GET /billing/me                admin du tenant : abonnement, factures, coordonnées bancaires
 *   GET /billing/invoices/:id/pdf  admin du tenant : PDF d'une de SES factures
 *
 * Isolation (OWASP A01) : le tenant est TOUJOURS celui du jeton
 * (`request.user.tenantId`), jamais un identifiant fourni par le client ; une
 * facture d'un autre tenant répond 404 (on ne confirme pas son existence).
 * Les jetons de contexte plateforme sont écartés en amont par le garde global
 * d'`app.ts` (403). Ces routes restent accessibles en lecture seule : le hook
 * 402 exempte `/billing/`.
 */
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { daysBetween } from '@nexusrhci/shared/billing'
import { pool } from '../../db/pool.js'
import { ensurePlatformSchema } from '../../utils/schema-migrations.js'
import { loadBillingSettings, loadInvoicePdf, FneNotReadyError } from './billing.service.js'

/** Échéance proche : bandeau d'avertissement à J-7 (jour de l'échéance compris). */
const DUE_SOON_DAYS = 7

// Même forme que le filtre global (utils/uuid-params.ts).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const idParams = z.object({ id: z.string().regex(UUID_RE) }).strict()

type BillingState = 'ok' | 'due_soon' | 'overdue' | 'locked'

interface SubscriptionRow {
  billing_enabled: boolean
  plan_type: string | null
  tier_index: number | null
  cycle: string
  period_start: string | null
  period_end: string | null
  state: string
  employees_counted: number | null
}

interface InvoiceRow {
  id: string
  number: string
  kind: string
  reason: string
  installment_no: number
  period_start: string
  period_end: string
  due_date: string
  amount_fcfa: number
  status: string
  credit_of: string | null
  issued_at: Date | string
  paid_fcfa: string | number
}

/** Date du jour (UTC = heure d'Abidjan), `AAAA-MM-JJ`. */
function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * État du bandeau. `locked` dès que l'abonnement l'est ; sinon, d'après la
 * facture due la plus ancienne : échéance dépassée → `overdue`, échéance dans
 * 0 à 7 jours → `due_soon`, au-delà → `ok`. Facturation désactivée → `ok`.
 */
function billingState(
  sub: { billingEnabled: boolean; state: string } | null,
  oldestDue: { number: string; dueDate: string } | null,
  today: string,
): { state: BillingState; invoiceNumber: string | null; dueDate: string | null } {
  const none = { state: 'ok' as const, invoiceNumber: null, dueDate: null }
  // Facturation désactivée : jamais de bandeau, même si l'état est resté « locked »
  // (le hook 402 applique la même règle via `AND s.billing_enabled`).
  if (!sub?.billingEnabled) return none
  if (sub.state === 'locked') {
    return { state: 'locked', invoiceNumber: oldestDue?.number ?? null, dueDate: oldestDue?.dueDate ?? null }
  }
  if (!oldestDue) return none
  const days = daysBetween(today, oldestDue.dueDate)
  if (days < 0) return { state: 'overdue', invoiceNumber: oldestDue.number, dueDate: oldestDue.dueDate }
  if (days <= DUE_SOON_DAYS) return { state: 'due_soon', invoiceNumber: oldestDue.number, dueDate: oldestDue.dueDate }
  return none
}

export const billingTenantRoutes: FastifyPluginAsync = async (fastify) => {
  // ── Statut (bandeau) : tout utilisateur authentifié du tenant ─────────────
  fastify.get('/status', {
    preHandler: [fastify.authenticate],
    schema: { tags: ['billing'], summary: 'Statut de facturation du tenant (bandeau)' },
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      try {
        await ensurePlatformSchema()
        const sub = (await pool.query<{ billing_enabled: boolean; state: string }>(
          `SELECT billing_enabled, state FROM platform.subscriptions WHERE tenant_id = $1`,
          [tenantId],
        )).rows[0]
        const inv = (await pool.query<{ number: string; due_date: string }>(
          `SELECT number, due_date::text AS due_date
             FROM platform.invoices WHERE tenant_id = $1 AND kind = 'invoice' AND status = 'due'
            ORDER BY due_date ASC, number ASC LIMIT 1`,
          [tenantId],
        )).rows[0]
        return reply.send(billingState(
          sub ? { billingEnabled: sub.billing_enabled, state: sub.state } : null,
          inv ? { number: inv.number, dueDate: inv.due_date } : null,
          todayIso(),
        ))
      } catch (err) {
        request.log.error({ err }, 'billing: lecture du statut de facturation impossible')
        return reply.status(500).send({ error: 'Lecture du statut de facturation impossible.' })
      }
    },
  })

  // ── Mes factures : admin du tenant ─────────────────────────────────────────
  fastify.get('/me', {
    preHandler: [fastify.authorize('admin')],
    schema: { tags: ['billing'], summary: 'Abonnement et factures du tenant' },
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      try {
        await ensurePlatformSchema()
        const sub = (await pool.query<SubscriptionRow>(
          `SELECT billing_enabled, plan_type, tier_index, cycle, period_start::text AS period_start,
                  period_end::text AS period_end, state, employees_counted
             FROM platform.subscriptions WHERE tenant_id = $1`,
          [tenantId],
        )).rows[0]
        // Jamais la colonne `pdf` dans la liste (octets servis par la route dédiée).
        const invoices = (await pool.query<InvoiceRow>(
          `SELECT i.id, i.number, i.kind, i.reason, i.installment_no, i.period_start::text AS period_start,
                  i.period_end::text AS period_end, i.due_date::text AS due_date, i.amount_fcfa, i.status,
                  i.credit_of, i.issued_at,
                  COALESCE((SELECT SUM(p.amount_fcfa) FROM platform.invoice_payments p WHERE p.invoice_id = i.id), 0)::bigint AS paid_fcfa
             FROM platform.invoices i WHERE i.tenant_id = $1
            ORDER BY i.issued_at DESC, i.number DESC
            LIMIT 500`,
          [tenantId],
        )).rows
        const settings = await loadBillingSettings(pool)
        return reply.send({
          subscription: {
            billingEnabled: sub?.billing_enabled ?? false,
            planType: sub?.plan_type ?? null,
            tierIndex: sub?.tier_index ?? null,
            cycle: sub?.cycle ?? 'annual',
            periodStart: sub?.period_start ?? null,
            periodEnd: sub?.period_end ?? null,
            state: sub?.state ?? 'pending',
            employeesCounted: sub?.employees_counted ?? null,
          },
          invoices: invoices.map(r => ({
            id: r.id,
            number: r.number,
            kind: r.kind,
            reason: r.reason,
            installmentNo: r.installment_no,
            periodStart: r.period_start,
            periodEnd: r.period_end,
            dueDate: r.due_date,
            amountFcfa: r.amount_fcfa,
            paidFcfa: Number(r.paid_fcfa ?? 0),
            status: r.status,
            creditOf: r.credit_of,
            issuedAt: new Date(r.issued_at).toISOString(),
          })),
          bank: {
            bankName: settings.bankName,
            accountHolder: settings.accountHolder,
            rib: settings.rib,
            iban: settings.iban,
            swift: settings.swift,
          },
          taxMention: settings.taxMention ?? 'TVA non applicable',
        })
      } catch (err) {
        request.log.error({ err }, 'billing: lecture des factures du tenant impossible')
        return reply.status(500).send({ error: 'Lecture des factures impossible.' })
      }
    },
  })

  // ── PDF d'une facture du tenant : admin du tenant ──────────────────────────
  fastify.get('/invoices/:id/pdf', {
    preHandler: [fastify.authorize('admin')],
    schema: { tags: ['billing'], summary: 'PDF d’une facture du tenant' },
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      const params = idParams.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: 'Identifiant de facture invalide.' })
      try {
        await ensurePlatformSchema()
        const out = await loadInvoicePdf(pool, params.data.id, tenantId,
          err => request.log.error({ err }, 'billing: stockage du PDF de facture impossible'))
        if (!out) return reply.status(404).send({ error: 'Facture introuvable.' })
        return reply
          .header('Content-Type', 'application/pdf')
          .header('Content-Disposition', `attachment; filename="${out.number}.pdf"`)
          .send(out.pdf)
      } catch (err) {
        if (err instanceof FneNotReadyError) return reply.status(err.status).send(err.body)
        request.log.error({ err }, 'billing: PDF de facture impossible')
        return reply.status(500).send({ error: 'Génération du PDF de la facture impossible.' })
      }
    },
  })
}
