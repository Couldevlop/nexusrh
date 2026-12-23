/**
 * Facturation des abonnements — administration super_admin (préfixe /platform/billing).
 *
 * Abonnements, activation (première facture), factures, pointage des virements,
 * avoirs, alertes et paramètres. Toutes les tables sont dans `platform` ; le seul
 * accès au schéma d'un tenant est le comptage des salariés actifs (billing.service).
 * Chaque action est tracée par `auditPlatform`, APRÈS le COMMIT (rien n'est
 * journalisé pour une transaction annulée).
 */
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { addDays, addYears, billingPlanOf, firstInvoiceSchedule, lockGraceFor, lockOn, quarterlyInstallments, quarterStarts, resolveTier, type ResolvedTier } from '@nexusrhci/shared/billing'
import { issueCreditNote, issueInvoice } from '@nexusrhci/shared/billing-store'
import { type PlanOfferType } from '@nexusrhci/shared/plan-offers'
import { pool } from '../../db/pool.js'
import { auditPlatform } from '../../utils/audit-log.js'
import { ensurePlatformSchema } from '../../utils/schema-migrations.js'
import { invalidateBillingLockCache } from '../../services/billing-lock.service.js'
import { countActiveEmployees, loadBillingSettings, loadInvoicePdf, FneNotReadyError, loadPriceGrid } from './billing.service.js'

const INT4_MAX = 2_147_483_647

const PLAN_LABELS: Record<PlanOfferType, string> = {
  starter: 'Starter',
  business: 'Business',
  enterprise: 'Entreprise',
  public_sector: 'Secteur public',
}


function planLabelOf(tier: ResolvedTier): string {
  return `${PLAN_LABELS[tier.planType]}${tier.tierIndex !== null ? ` (palier ${tier.tierIndex + 1})` : ''}`
}

/** Relit une facture tout juste émise (ou existante) ; son absence est une incohérence → 500. */
async function readInvoice(client: PoolClient, id: string): Promise<{ id: string; number: string; amountFcfa: number; dueDate: string }> {
  const row = (await client.query<{ id: string; number: string; amount_fcfa: number; due_date: string }>(
    `SELECT id, number, amount_fcfa, due_date::text AS due_date FROM platform.invoices WHERE id = $1`,
    [id],
  )).rows[0]
  if (!row) throw new Error('invoice_missing')
  return { id: row.id, number: row.number, amountFcfa: row.amount_fcfa, dueDate: row.due_date }
}

/** Date du jour (UTC = heure d'Abidjan), `AAAA-MM-JJ`. */
function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

/** Exécute `fn` dans une transaction ; ROLLBACK sur toute exception, connexion toujours rendue. */
async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (err) {
    try { await client.query('ROLLBACK') } catch { /* connexion déjà perdue */ }
    throw err
  } finally {
    client.release()
  }
}

/** Refus métier levé dans une transaction : provoque le ROLLBACK puis la réponse HTTP. */
class BillingRefusal extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super('billing_refusal')
  }
}

function sendRefusal(reply: FastifyReply, err: unknown): FastifyReply | null {
  if (err instanceof BillingRefusal) return reply.status(err.status).send(err.body)
  return null
}

/**
 * Lève le verrouillage du tenant si plus aucune facture due n'a atteint sa date
 * de verrouillage. À appeler dans la transaction du pointage (ou de l'avoir).
 * Renvoie true si le tenant vient d'être déverrouillé.
 */
async function releaseLockIfCleared(client: PoolClient, tenantId: string, today: string): Promise<boolean> {
  // Verrou de l'abonnement AVANT de lire les factures dues : deux pointages
  // concurrents sur deux factures du même tenant se sérialisent ici ; sans lui,
  // chacun verrait l'autre facture encore due et aucun ne déverrouillerait.
  // Ordre des verrous : facture puis abonnement (jamais l'inverse).
  await client.query(`SELECT tenant_id FROM platform.subscriptions WHERE tenant_id = $1 FOR UPDATE`, [tenantId])
  const settings = await loadBillingSettings(client)
  const due = await client.query<{ reason: string; period_start: string; due_date: string }>(
    `SELECT reason, period_start::text AS period_start, due_date::text AS due_date
       FROM platform.invoices WHERE tenant_id = $1 AND kind = 'invoice' AND status = 'due'`,
    [tenantId],
  )
  // Règle de grâce partagée avec le worker (billing-daily) : @nexusrhci/shared/billing.
  const reached = due.rows.some(inv =>
    lockOn(inv.due_date, lockGraceFor(inv.reason, inv.due_date, inv.period_start, settings.lockGraceDays)) <= today)
  if (reached) return false
  const upd = await client.query(
    `UPDATE platform.subscriptions SET state = 'active', locked_at = NULL, updated_at = now()
      WHERE tenant_id = $1 AND state = 'locked' RETURNING tenant_id`,
    [tenantId],
  )
  return (upd.rowCount ?? 0) > 0
}

// ── Schémas Zod ─────────────────────────────────────────────────────────────
// Même forme que le filtre global (utils/uuid-params.ts) : z.uuid() refuserait
// des identifiants valides pour PostgreSQL mais hors version/variante RFC.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const idParams = z.object({ id: z.string().regex(UUID_RE) }).strict()
const tenantParams = z.object({ tenantId: z.string().regex(UUID_RE) }).strict()

const optText = (max: number) =>
  z.string().trim().max(max).nullable().transform(v => (v === null || v === '' ? null : v))
const delay = z.number().int().min(0).max(90)

const settingsSchema = z.object({
  rccm: optText(100),
  ncc: optText(50),
  bankName: optText(120),
  accountHolder: optText(160),
  rib: optText(64),
  iban: optText(64),
  swift: optText(20),
  // La mention fiscale n'est jamais vide sur une facture : défaut « TVA non applicable ».
  taxMention: optText(500).transform(v => v ?? 'TVA non applicable'),
  certificationNote: optText(1000),
  quarterlySurchargePct: z.number().int().min(0).max(50),
  issueDaysBefore: delay,
  trialIssueDaysBefore: delay,
  reminderBeforeDays: delay,
  reminderAfterDays: delay,
  lockGraceDays: delay,
}).strict()

const subscriptionUpdateSchema = z.object({
  billingEnabled: z.boolean(),
  cycle: z.enum(['annual', 'quarterly']),
  billingEmail: z.email().max(255).nullable(),
  negotiatedPriceFcfa: z.number().int().min(0).max(INT4_MAX).nullable(),
  publicSector: z.boolean(),
  // Facture normalisée (FNE). Absents = valeurs conservées. Formats de la DGI
  // (communiqué du 14/09/2026) : NCC de 8 caractères, téléphone de 10 chiffres sans indicatif.
  billingTemplate: z.enum(['B2B', 'B2G', 'B2C']).optional(),
  billingNcc: z.string().trim().toUpperCase().regex(/^\d{7}[A-Z]$/, 'NCC invalide : 7 chiffres et 1 lettre, sans espace.').nullable().optional(),
  billingPhone: z.string().trim().regex(/^(01|05|07|21|25|27)\d{8}$/, 'Téléphone invalide : 10 chiffres, sans indicatif.').nullable().optional(),
}).strict()

const invoicesQuery = z.object({
  status: z.enum(['due', 'paid', 'cancelled', 'all']).default('all'),
  q: z.string().trim().max(40).optional(),
}).strict()

const paymentSchema = z.object({
  amountFcfa: z.number().int().positive().max(INT4_MAX),
  receivedOn: z.iso.date(),
  note: z.string().trim().max(500).optional(),
}).strict()

// ── Lignes SQL ─────────────────────────────────────────────────────────────
interface SubscriptionListRow {
  tenant_id: string
  tenant_name: string
  tenant_plan_type: string | null
  billing_enabled: boolean | null
  plan_type: string | null
  tier_index: number | null
  negotiated_price_fcfa: number | null
  cycle: string | null
  period_start: string | null
  period_end: string | null
  state: string | null
  employees_counted: number | null
  billing_email: string | null
  billing_ncc: string | null
  billing_phone: string | null
  billing_template: string | null
  balance_due_fcfa: string | number | null
  next_due_date: string | null
}

interface InvoiceListRow {
  id: string
  number: string
  kind: string
  tenant_id: string
  tenant_name: string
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

/** Administration de la facturation — super_admin uniquement. */
export const billingAdminRoutes: FastifyPluginAsync = async (fastify) => {
  // ── Paramètres ────────────────────────────────────────────────────────────
  fastify.get('/settings', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Paramètres de facturation' },
    handler: async (request, reply) => {
      try {
        await ensurePlatformSchema()
        return reply.send(await loadBillingSettings(pool))
      } catch (err) {
        request.log.error({ err }, 'billing: lecture des paramètres impossible')
        return reply.status(500).send({ error: 'Lecture des paramètres de facturation impossible.' })
      }
    },
  })

  fastify.put('/settings', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Met à jour les paramètres de facturation' },
    handler: async (request, reply) => {
      const parsed = settingsSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Données invalides.' })
      }
      const s = parsed.data
      try {
        await ensurePlatformSchema()
        await pool.query(
          `INSERT INTO platform.platform_settings (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING`,
        )
        await pool.query(
          `UPDATE platform.platform_settings
              SET billing_rccm = $1, billing_ncc = $2, billing_bank_name = $3, billing_account_holder = $4,
                  billing_rib = $5, billing_iban = $6, billing_swift = $7, billing_tax_mention = $8,
                  billing_certification_note = $9, billing_quarterly_surcharge_pct = $10,
                  billing_issue_days_before = $11, billing_trial_issue_days_before = $12,
                  billing_reminder_before_days = $13, billing_reminder_after_days = $14,
                  billing_lock_grace_days = $15
            WHERE id = (SELECT id FROM platform.platform_settings ORDER BY created_at ASC LIMIT 1)`,
          [s.rccm, s.ncc, s.bankName, s.accountHolder, s.rib, s.iban, s.swift, s.taxMention,
            s.certificationNote, s.quarterlySurchargePct, s.issueDaysBefore, s.trialIssueDaysBefore,
            s.reminderBeforeDays, s.reminderAfterDays, s.lockGraceDays],
        )
        // La grâce pilote le verrouillage : le statut en cache peut changer.
        invalidateBillingLockCache()
        auditPlatform({ userId: request.user.sub, action: 'billing.settings.update', entity: 'platform_settings', changes: { ...s }, ip: request.ip })
        return reply.send(await loadBillingSettings(pool))
      } catch (err) {
        request.log.error({ err }, 'billing: mise à jour des paramètres impossible')
        return reply.status(500).send({ error: 'Mise à jour des paramètres de facturation impossible.' })
      }
    },
  })

  // ── Abonnements ───────────────────────────────────────────────────────────
  fastify.get('/subscriptions', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Abonnements des tenants' },
    handler: async (request, reply) => {
      try {
        await ensurePlatformSchema()
        // LEFT JOIN : un tenant sans ligne d'abonnement apparaît « pending », facturation désactivée.
        const { rows } = await pool.query<SubscriptionListRow>(
          `SELECT t.id AS tenant_id, t.name AS tenant_name, t.plan_type AS tenant_plan_type, s.billing_enabled, s.plan_type, s.tier_index,
                  s.negotiated_price_fcfa, s.cycle, s.period_start::text AS period_start,
                  s.period_end::text AS period_end, s.state, s.employees_counted, s.billing_email,
                  s.billing_ncc, s.billing_phone, s.billing_template,
                  (SELECT COALESCE(SUM(GREATEST(0, i.amount_fcfa - COALESCE(
                            (SELECT SUM(p.amount_fcfa) FROM platform.invoice_payments p WHERE p.invoice_id = i.id), 0))), 0)
                     FROM platform.invoices i
                    WHERE i.tenant_id = t.id AND i.kind = 'invoice' AND i.status = 'due')::bigint AS balance_due_fcfa,
                  (SELECT MIN(i.due_date)::text FROM platform.invoices i
                    WHERE i.tenant_id = t.id AND i.kind = 'invoice' AND i.status = 'due') AS next_due_date
             FROM platform.tenants t
             LEFT JOIN platform.subscriptions s ON s.tenant_id = t.id
            ORDER BY t.name ASC`,
        )
        return reply.send(rows.map(r => ({
          tenantId: r.tenant_id,
          tenantName: r.tenant_name,
          tenantPlanType: r.tenant_plan_type,
          billingEnabled: r.billing_enabled ?? false,
          planType: r.plan_type,
          tierIndex: r.tier_index,
          negotiatedPriceFcfa: r.negotiated_price_fcfa,
          cycle: r.cycle ?? 'annual',
          periodStart: r.period_start,
          periodEnd: r.period_end,
          state: r.state ?? 'pending',
          employeesCounted: r.employees_counted,
          billingEmail: r.billing_email,
          billingNcc: r.billing_ncc ?? null,
          billingPhone: r.billing_phone ?? null,
          billingTemplate: r.billing_template ?? 'B2B',
          balanceDueFcfa: Number(r.balance_due_fcfa ?? 0),
          nextDueDate: r.next_due_date,
        })))
      } catch (err) {
        request.log.error({ err }, 'billing: lecture des abonnements impossible')
        return reply.status(500).send({ error: 'Lecture des abonnements impossible.' })
      }
    },
  })

  fastify.put('/subscriptions/:tenantId', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: "Met à jour l'abonnement d'un tenant" },
    handler: async (request, reply) => {
      const params = tenantParams.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: 'Identifiant de tenant invalide.' })
      const parsed = subscriptionUpdateSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Données invalides.' })
      }
      const { tenantId } = params.data
      const b = parsed.data
      try {
        await ensurePlatformSchema()
        const exists = await pool.query(`SELECT 1 FROM platform.tenants WHERE id = $1`, [tenantId])
        if ((exists.rowCount ?? 0) === 0) return reply.status(404).send({ error: 'Tenant introuvable.' })
        // Secteur public : jamais reclassé automatiquement. Le décocher rend la main au comptage.
        // Désactiver la facturation lève un verrouillage en cours : sans cela le
        // tenant resterait en lecture seule sans aucune facture pour le lever.
        // `prev` (instantané d'avant l'UPSERT) dit si un verrou vient d'être levé.
        const upsert = await pool.query<{ prev_state: string | null }>(
          `WITH prev AS (SELECT state FROM platform.subscriptions WHERE tenant_id = $1)
           INSERT INTO platform.subscriptions (tenant_id, billing_enabled, cycle, billing_email, negotiated_price_fcfa, plan_type,
                                               billing_ncc, billing_phone, billing_template)
           VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN 'public_sector' ELSE NULL END, $8, $10, COALESCE($11, 'B2B'))
           ON CONFLICT (tenant_id) DO UPDATE SET
             billing_enabled = EXCLUDED.billing_enabled,
             cycle = EXCLUDED.cycle,
             billing_email = EXCLUDED.billing_email,
             billing_ncc = CASE WHEN $7::boolean THEN $8 ELSE platform.subscriptions.billing_ncc END,
             billing_phone = CASE WHEN $9::boolean THEN $10 ELSE platform.subscriptions.billing_phone END,
             billing_template = COALESCE($11, platform.subscriptions.billing_template),
             negotiated_price_fcfa = EXCLUDED.negotiated_price_fcfa,
             plan_type = CASE WHEN $6::boolean THEN 'public_sector'
                              WHEN platform.subscriptions.plan_type = 'public_sector' THEN NULL
                              ELSE platform.subscriptions.plan_type END,
             state = CASE WHEN NOT EXCLUDED.billing_enabled AND platform.subscriptions.state = 'locked'
                          THEN 'active' ELSE platform.subscriptions.state END,
             locked_at = CASE WHEN NOT EXCLUDED.billing_enabled AND platform.subscriptions.state = 'locked'
                              THEN NULL ELSE platform.subscriptions.locked_at END,
             updated_at = now()
           RETURNING (SELECT state FROM prev) AS prev_state`,
          [tenantId, b.billingEnabled, b.cycle, b.billingEmail, b.negotiatedPriceFcfa, b.publicSector,
            b.billingNcc !== undefined, b.billingNcc ?? null, b.billingPhone !== undefined, b.billingPhone ?? null, b.billingTemplate ?? null],
        )
        const unlocked = !b.billingEnabled && upsert.rows[0]?.prev_state === 'locked'
        // `billing_enabled` entre dans le calcul du verrou : le cache doit suivre.
        invalidateBillingLockCache()
        auditPlatform({ userId: request.user.sub, action: 'billing.subscription.update', entity: 'subscription', entityId: tenantId, changes: { ...b }, ip: request.ip })
        if (unlocked) {
          auditPlatform({ userId: request.user.sub, action: 'billing.unlock', entity: 'subscription', entityId: tenantId, changes: { reason: 'billing_disabled' }, ip: request.ip })
        }
        return reply.send({ success: true })
      } catch (err) {
        request.log.error({ err }, 'billing: mise à jour de l’abonnement impossible')
        return reply.status(500).send({ error: "Mise à jour de l'abonnement impossible." })
      }
    },
  })

  fastify.post('/subscriptions/:tenantId/activate', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Active la facturation et émet la première facture' },
    handler: async (request, reply) => {
      const params = tenantParams.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: 'Identifiant de tenant invalide.' })
      const { tenantId } = params.data
      try {
        await ensurePlatformSchema()
        const tenant = (await pool.query<{ id: string; name: string; schema_name: string; plan_type: string | null; trial_end: string | null }>(
          `SELECT id, name, schema_name, plan_type,
                  to_char(trial_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS trial_end
             FROM platform.tenants WHERE id = $1`,
          [tenantId],
        )).rows[0]
        if (!tenant) return reply.status(404).send({ error: 'Tenant introuvable.' })

        // Comptage AVANT la transaction : il passe par une autre connexion du pool.
        const employees = await countActiveEmployees(pool, tenant.schema_name)
        const today = todayIso()

        const outcome = await inTransaction(async (client) => {
          await client.query(
            `INSERT INTO platform.subscriptions (tenant_id, billing_enabled) VALUES ($1, true)
             ON CONFLICT (tenant_id) DO NOTHING`,
            [tenantId],
          )
          const sub = (await client.query<{ plan_type: string | null; negotiated_price_fcfa: number | null; cycle: string; state: string }>(
            `SELECT plan_type, negotiated_price_fcfa, cycle, state
               FROM platform.subscriptions WHERE tenant_id = $1 FOR UPDATE`,
            [tenantId],
          )).rows[0]
          if (!sub) throw new Error('subscription_missing')
          if (sub.state !== 'pending') throw new BillingRefusal(409, { error: 'Abonnement déjà actif.', reason: 'already_active' })

          const grid = await loadPriceGrid(client)
          const settings = await loadBillingSettings(client)
          const tier = resolveTier(employees, grid, billingPlanOf(sub.plan_type, tenant.plan_type), sub.negotiated_price_fcfa)

          // Règle partagée avec la conversion d'essai du worker (@nexusrhci/shared/billing).
          const { periodStart, dueDate } = firstInvoiceSchedule(today, tenant.trial_end, settings.lockGraceDays)
          const periodEnd = addYears(periodStart, 1)
          const quarterly = sub.cycle === 'quarterly'
          const amount = tier.annualPriceFcfa === null ? null
            : quarterly ? quarterlyInstallments(tier.annualPriceFcfa, settings.quarterlySurchargePct)[0]
              : tier.annualPriceFcfa
          // Période COUVERTE par la facture : l'année en annuel, le 1er trimestre en
          // trimestriel (l'abonnement, lui, court toujours sur un an).
          const invoiceEnd = quarterly ? quarterStarts(periodStart)[1] : periodEnd
          const label = `Abonnement NexusRH ${planLabelOf(tier)} — du ${periodStart} au ${invoiceEnd}${quarterly ? ' — trimestre 1/4' : ''}`

          // Prix absent et alerte `missing_price` déjà ouverte : ne pas la dupliquer à chaque clic.
          if (amount === null) {
            const open = await client.query(
              `SELECT 1 FROM platform.billing_alerts WHERE tenant_id = $1 AND kind = 'missing_price' AND resolved_at IS NULL LIMIT 1`,
              [tenantId],
            )
            if (open.rows.length > 0) return { kind: 'skipped' as const, reason: 'no_price' as const }
          }

          const issued = await issueInvoice(client, {
            tenantId,
            reason: 'first',
            installmentNo: quarterly ? 1 : 0,
            periodStart,
            periodEnd: invoiceEnd,
            dueDate,
            amountFcfa: amount,
            planType: tier.planType,
            tierIndex: tier.tierIndex,
            employeesCounted: employees,
            label,
            today,
          })
          // Prix absent : l'alerte écrite par issueInvoice doit survivre → COMMIT, pas d'activation.
          if (issued.status === 'skipped') return { kind: 'skipped' as const, reason: issued.reason }

          const invoice = await readInvoice(client, issued.invoiceId)
          await client.query(
            `UPDATE platform.subscriptions
                SET billing_enabled = true, plan_type = $2, tier_index = $3, period_start = $4, period_end = $5,
                    employees_counted = $6, state = 'active', locked_at = NULL, updated_at = now()
              WHERE tenant_id = $1`,
            [tenantId, tier.planType, tier.tierIndex, periodStart, periodEnd, employees],
          )
          return {
            kind: 'issued' as const,
            invoice,
            planType: tier.planType,
            tierIndex: tier.tierIndex,
            employees,
          }
        })

        if (outcome.kind === 'skipped') {
          const msg = outcome.reason === 'no_price'
            ? 'Prix non renseigné pour cette offre : aucune facture émise (alerte créée).'
            : 'Montant nul : aucune facture émise.'
          return reply.status(409).send({ error: msg, reason: outcome.reason })
        }
        // L'abonnement vient de passer à « active » (un verrou éventuel est levé).
        invalidateBillingLockCache()
        auditPlatform({
          userId: request.user.sub,
          action: 'billing.activate',
          entity: 'subscription',
          entityId: tenantId,
          changes: { invoice: outcome.invoice, planType: outcome.planType, tierIndex: outcome.tierIndex, employees: outcome.employees },
          ip: request.ip,
        })
        return reply.send({ invoice: outcome.invoice })
      } catch (err) {
        const refused = sendRefusal(reply, err)
        if (refused) return refused
        request.log.error({ err }, 'billing: activation impossible')
        return reply.status(500).send({ error: "Activation de l'abonnement impossible." })
      }
    },
  })

  fastify.post('/subscriptions/:tenantId/reissue', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Réémet la facture annulée par avoir de la période en cours' },
    handler: async (request, reply) => {
      const params = tenantParams.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: 'Identifiant de tenant invalide.' })
      const { tenantId } = params.data
      try {
        await ensurePlatformSchema()
        const tenant = (await pool.query<{ schema_name: string; plan_type: string | null }>(
          `SELECT schema_name, plan_type FROM platform.tenants WHERE id = $1`, [tenantId],
        )).rows[0]
        if (!tenant) return reply.status(404).send({ error: 'Tenant introuvable.' })
        const employees = await countActiveEmployees(pool, tenant.schema_name)
        const today = todayIso()

        const outcome = await inTransaction(async (client) => {
          const sub = (await client.query<{
            plan_type: string | null; negotiated_price_fcfa: number | null; cycle: string; state: string
            period_start: string | null; period_end: string | null
          }>(
            `SELECT plan_type, negotiated_price_fcfa, cycle, state,
                    period_start::text AS period_start, period_end::text AS period_end
               FROM platform.subscriptions WHERE tenant_id = $1 FOR UPDATE`,
            [tenantId],
          )).rows[0]
          if (!sub || sub.state === 'pending' || sub.period_start === null || sub.period_end === null) {
            throw new BillingRefusal(409, { error: "Abonnement non actif : utilisez l'activation.", reason: 'not_active' })
          }
          // Facture de la période en cours annulée par avoir et pas encore remplacée :
          // aucune facture non annulée de même motif et même début de période. Une
          // seconde réémission ne trouve donc plus rien (pas de doublon) ; l'index
          // unique d'idempotence exclut les factures annulées, la clé
          // (tenant, motif, début, n°) est libre pour la remplaçante.
          const cancelled = (await client.query<{
            id: string; number: string; reason: string; installment_no: number
            period_start: string; period_end: string; due_date: string
          }>(
            `SELECT c.id, c.number, c.reason, c.installment_no, c.period_start::text AS period_start,
                    c.period_end::text AS period_end, c.due_date::text AS due_date
               FROM platform.invoices c
              WHERE c.tenant_id = $1 AND c.kind = 'invoice' AND c.status = 'cancelled'
                AND c.period_start >= $2::date AND c.period_start < $3::date
                AND NOT EXISTS (
                  SELECT 1 FROM platform.invoices o
                   WHERE o.tenant_id = c.tenant_id AND o.kind = 'invoice' AND o.status <> 'cancelled'
                     AND o.reason = c.reason AND o.period_start = c.period_start)
              ORDER BY c.issued_at DESC
              LIMIT 1`,
            [tenantId, sub.period_start, sub.period_end],
          )).rows[0]
          if (!cancelled) {
            throw new BillingRefusal(409, { error: 'Aucune facture annulée à réémettre pour la période en cours.', reason: 'nothing_to_reissue' })
          }
          if (cancelled.reason === 'upgrade') {
            throw new BillingRefusal(409, { error: 'Un complément annulé ne se réémet pas : il sera recalculé au prochain passage.', reason: 'not_reissuable' })
          }

          const grid = await loadPriceGrid(client)
          const settings = await loadBillingSettings(client)
          const tier = resolveTier(employees, grid, billingPlanOf(sub.plan_type, tenant.plan_type), sub.negotiated_price_fcfa)

          // Facture d'ouverture (first/renewal) : modalité ACTUELLE de l'abonnement.
          // Trimestrialité n° 2 à 4 : même numéro et même période que l'annulée.
          const opening = cancelled.reason === 'first' || cancelled.reason === 'renewal'
          const quarterly = opening ? sub.cycle === 'quarterly' : true
          const installmentNo = opening ? (quarterly ? 1 : 0) : cancelled.installment_no
          const periodStart = cancelled.period_start
          const periodEnd = opening
            ? (quarterly ? quarterStarts(periodStart)[1] : sub.period_end)
            : cancelled.period_end
          const amount = tier.annualPriceFcfa === null ? null
            : quarterly ? (quarterlyInstallments(tier.annualPriceFcfa, settings.quarterlySurchargePct)[installmentNo - 1] ?? null)
              : tier.annualPriceFcfa
          // Le client reçoit le temps de payer la facture corrigée.
          const minDue = addDays(today, settings.lockGraceDays)
          const dueDate = cancelled.due_date > minDue ? cancelled.due_date : minDue
          const quarterTag = quarterly ? ` — trimestre ${installmentNo}/4` : ''
          const label = `Abonnement NexusRH ${planLabelOf(tier)} — du ${periodStart} au ${periodEnd}${quarterTag} (remplace ${cancelled.number})`

          const issued = await issueInvoice(client, {
            tenantId,
            reason: cancelled.reason === 'renewal' ? 'renewal' : cancelled.reason === 'first' ? 'first' : 'installment',
            installmentNo,
            periodStart,
            periodEnd,
            dueDate,
            amountFcfa: amount,
            planType: tier.planType,
            tierIndex: tier.tierIndex,
            employeesCounted: employees,
            label,
            today,
          })
          if (issued.status === 'skipped') return { kind: 'skipped' as const, reason: issued.reason }
          const invoice = await readInvoice(client, issued.invoiceId)
          if (opening) {
            await client.query(
              `UPDATE platform.subscriptions SET plan_type = $2, tier_index = $3, employees_counted = $4, updated_at = now()
                WHERE tenant_id = $1`,
              [tenantId, tier.planType, tier.tierIndex, employees],
            )
          }
          return { kind: 'issued' as const, invoice, replaces: cancelled.id, replacesNumber: cancelled.number }
        })

        if (outcome.kind === 'skipped') {
          const msg = outcome.reason === 'no_price'
            ? 'Prix non renseigné pour cette offre : aucune facture émise (alerte créée).'
            : 'Montant nul : aucune facture émise.'
          return reply.status(409).send({ error: msg, reason: outcome.reason })
        }
        auditPlatform({
          userId: request.user.sub,
          action: 'billing.reissue',
          entity: 'invoice',
          entityId: outcome.invoice.id,
          changes: { invoice: outcome.invoice, replaces: outcome.replaces, replacesNumber: outcome.replacesNumber, tenantId },
          ip: request.ip,
        })
        return reply.send({ invoice: outcome.invoice })
      } catch (err) {
        const refused = sendRefusal(reply, err)
        if (refused) return refused
        request.log.error({ err }, 'billing: réémission impossible')
        return reply.status(500).send({ error: 'Réémission de la facture impossible.' })
      }
    },
  })

  // ── Factures ──────────────────────────────────────────────────────────────
  fastify.get('/invoices', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Factures et avoirs' },
    handler: async (request, reply) => {
      const parsed = invoicesQuery.safeParse(request.query)
      if (!parsed.success) return reply.status(400).send({ error: 'Filtre invalide.' })
      const { status, q } = parsed.data
      const term = q && q.length > 0 ? q : null
      // `q` : fragment de numéro, ou montant exact s'il n'est fait que de chiffres (espaces tolérés).
      const digits = term ? term.replace(/\s/g, '') : ''
      const amount = /^\d{1,10}$/.test(digits) && Number(digits) <= INT4_MAX ? Number(digits) : null
      const like = term ? `%${term.replace(/[\\%_]/g, m => `\\${m}`)}%` : null
      try {
        await ensurePlatformSchema()
        const { rows } = await pool.query<InvoiceListRow>(
          `SELECT i.id, i.number, i.kind, i.tenant_id, t.name AS tenant_name, i.reason, i.installment_no,
                  i.period_start::text AS period_start, i.period_end::text AS period_end,
                  i.due_date::text AS due_date, i.amount_fcfa, i.status, i.credit_of, i.issued_at,
                  COALESCE((SELECT SUM(p.amount_fcfa) FROM platform.invoice_payments p WHERE p.invoice_id = i.id), 0)::bigint AS paid_fcfa
             FROM platform.invoices i
             JOIN platform.tenants t ON t.id = i.tenant_id
            WHERE ($1::text = 'all' OR i.status = $1::text)
              AND ($2::text IS NULL OR i.number ILIKE $2::text OR ($3::int IS NOT NULL AND i.amount_fcfa = $3::int))
            ORDER BY i.issued_at DESC
            LIMIT 500`,
          [status, like, amount],
        )
        return reply.send(rows.map(r => ({
          id: r.id,
          number: r.number,
          kind: r.kind,
          tenantId: r.tenant_id,
          tenantName: r.tenant_name,
          reason: r.reason,
          installmentNo: r.installment_no,
          periodStart: r.period_start,
          periodEnd: r.period_end,
          dueDate: r.due_date,
          amountFcfa: r.amount_fcfa,
          status: r.status,
          creditOf: r.credit_of,
          issuedAt: new Date(r.issued_at).toISOString(),
          paidFcfa: Number(r.paid_fcfa),
        })))
      } catch (err) {
        request.log.error({ err }, 'billing: lecture des factures impossible')
        return reply.status(500).send({ error: 'Lecture des factures impossible.' })
      }
    },
  })

  fastify.post('/invoices/:id/payments', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Enregistre un virement reçu' },
    handler: async (request, reply) => {
      const params = idParams.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: 'Identifiant de facture invalide.' })
      const parsed = paymentSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Données invalides.' })
      }
      const { id } = params.data
      const p = parsed.data
      const today = todayIso()
      try {
        await ensurePlatformSchema()
        const out = await inTransaction(async (client) => {
          // Verrou de ligne AVANT tout contrôle : sérialise contre issueCreditNote (même verrou).
          const inv = (await client.query<{ id: string; kind: string; status: string; tenant_id: string; number: string; amount_fcfa: number }>(
            `SELECT id, kind, status, tenant_id, number, amount_fcfa
               FROM platform.invoices WHERE id = $1 FOR UPDATE`,
            [id],
          )).rows[0]
          if (!inv) throw new BillingRefusal(404, { error: 'Facture introuvable.' })
          if (inv.kind !== 'invoice' || inv.status === 'cancelled') {
            throw new BillingRefusal(409, { error: 'Paiement refusé : facture annulée ou avoir.', reason: 'not_payable' })
          }
          await client.query(
            `INSERT INTO platform.invoice_payments (invoice_id, amount_fcfa, received_on, note, recorded_by)
             VALUES ($1, $2, $3, $4, $5)`,
            [id, p.amountFcfa, p.receivedOn, p.note ?? null, request.user.sub],
          )
          const paid = Number((await client.query<{ paid: string | number }>(
            `SELECT COALESCE(SUM(amount_fcfa), 0)::bigint AS paid FROM platform.invoice_payments WHERE invoice_id = $1`,
            [id],
          )).rows[0]?.paid ?? 0)
          let status = inv.status
          if (paid >= inv.amount_fcfa && inv.status === 'due') {
            await client.query(`UPDATE platform.invoices SET status = 'paid' WHERE id = $1`, [id])
            status = 'paid'
          }
          if (paid > inv.amount_fcfa) {
            await client.query(
              `INSERT INTO platform.billing_alerts (tenant_id, kind, message) VALUES ($1, $2, $3)`,
              [inv.tenant_id, 'overpayment',
                `Trop-perçu de ${paid - inv.amount_fcfa} FCFA sur la facture ${inv.number} (payé ${paid}, dû ${inv.amount_fcfa}).`],
            )
          }
          const unlocked = await releaseLockIfCleared(client, inv.tenant_id, today)
          return { inv, paid, status, unlocked }
        })

        if (out.unlocked) invalidateBillingLockCache()
        auditPlatform({
          userId: request.user.sub,
          action: 'billing.payment',
          entity: 'invoice',
          entityId: id,
          changes: { number: out.inv.number, amountFcfa: p.amountFcfa, receivedOn: p.receivedOn, paidFcfa: out.paid, status: out.status },
          ip: request.ip,
        })
        if (out.unlocked) {
          auditPlatform({ userId: request.user.sub, action: 'billing.unlock', entity: 'subscription', entityId: out.inv.tenant_id, changes: { invoice: out.inv.number }, ip: request.ip })
        }
        return reply.send({
          status: out.status,
          paidFcfa: out.paid,
          balanceFcfa: Math.max(0, out.inv.amount_fcfa - out.paid),
          unlocked: out.unlocked,
        })
      } catch (err) {
        const refused = sendRefusal(reply, err)
        if (refused) return refused
        request.log.error({ err }, 'billing: pointage impossible')
        return reply.status(500).send({ error: 'Enregistrement du paiement impossible.' })
      }
    },
  })

  fastify.post('/invoices/:id/credit-note', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Annule une facture par un avoir' },
    handler: async (request, reply) => {
      const params = idParams.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: 'Identifiant de facture invalide.' })
      const { id } = params.data
      const today = todayIso()
      try {
        await ensurePlatformSchema()
        const out = await inTransaction(async (client) => {
          let note: { number: string; creditNoteId: string }
          try {
            note = await issueCreditNote(client, id, today)
          } catch (err) {
            const code = err instanceof Error ? err.message : ''
            if (code === 'not_found') throw new BillingRefusal(404, { error: 'Facture introuvable.' })
            if (code === 'not_cancellable') {
              throw new BillingRefusal(409, { error: 'Avoir refusé : facture déjà annulée, avoir, ou paiement enregistré.', reason: 'not_cancellable' })
            }
            throw err
          }
          const tenantId = (await client.query<{ tenant_id: string }>(
            `SELECT tenant_id FROM platform.invoices WHERE id = $1`, [id],
          )).rows[0]?.tenant_id
          // La facture annulée ne compte plus : le tenant peut redevenir actif.
          const unlocked = tenantId ? await releaseLockIfCleared(client, tenantId, today) : false
          return { ...note, tenantId, unlocked }
        })
        if (out.unlocked) invalidateBillingLockCache()
        auditPlatform({
          userId: request.user.sub,
          action: 'billing.credit_note',
          entity: 'invoice',
          entityId: id,
          changes: { creditNote: out.number, creditNoteId: out.creditNoteId },
          ip: request.ip,
        })
        if (out.unlocked && out.tenantId) {
          auditPlatform({ userId: request.user.sub, action: 'billing.unlock', entity: 'subscription', entityId: out.tenantId, changes: { creditNote: out.number }, ip: request.ip })
        }
        return reply.send({ number: out.number, creditNoteId: out.creditNoteId })
      } catch (err) {
        const refused = sendRefusal(reply, err)
        if (refused) return refused
        request.log.error({ err }, 'billing: avoir impossible')
        return reply.status(500).send({ error: "Émission de l'avoir impossible." })
      }
    },
  })

  fastify.get('/invoices/:id/pdf', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'PDF de la facture' },
    handler: async (request, reply) => {
      const params = idParams.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: 'Identifiant de facture invalide.' })
      try {
        await ensurePlatformSchema()
        const out = await loadInvoicePdf(pool, params.data.id, null,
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

  // ── Alertes ───────────────────────────────────────────────────────────────
  fastify.get('/alerts', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Alertes de facturation non résolues' },
    handler: async (request, reply) => {
      try {
        await ensurePlatformSchema()
        const { rows } = await pool.query<{ id: string; tenant_id: string | null; tenant_name: string | null; kind: string; message: string; created_at: Date | string }>(
          `SELECT a.id, a.tenant_id, t.name AS tenant_name, a.kind, a.message, a.created_at
             FROM platform.billing_alerts a
             LEFT JOIN platform.tenants t ON t.id = a.tenant_id
            WHERE a.resolved_at IS NULL
            ORDER BY a.created_at DESC
            LIMIT 500`,
        )
        return reply.send(rows.map(r => ({
          id: r.id,
          tenantId: r.tenant_id,
          tenantName: r.tenant_name,
          kind: r.kind,
          message: r.message,
          createdAt: new Date(r.created_at).toISOString(),
        })))
      } catch (err) {
        request.log.error({ err }, 'billing: lecture des alertes impossible')
        return reply.status(500).send({ error: 'Lecture des alertes impossible.' })
      }
    },
  })

  fastify.post('/alerts/:id/resolve', {
    preHandler: [fastify.authorize('super_admin')],
    schema: { tags: ['platform'], summary: 'Marque une alerte de facturation comme résolue' },
    handler: async (request, reply) => {
      const params = idParams.safeParse(request.params)
      if (!params.success) return reply.status(400).send({ error: "Identifiant d'alerte invalide." })
      const { id } = params.data
      try {
        await ensurePlatformSchema()
        const upd = await pool.query(
          `UPDATE platform.billing_alerts SET resolved_at = now() WHERE id = $1 AND resolved_at IS NULL RETURNING id`,
          [id],
        )
        if ((upd.rowCount ?? 0) === 0) return reply.status(404).send({ error: 'Alerte introuvable ou déjà résolue.' })
        auditPlatform({ userId: request.user.sub, action: 'billing.alert.resolve', entity: 'billing_alert', entityId: id, ip: request.ip })
        return reply.send({ success: true })
      } catch (err) {
        request.log.error({ err }, 'billing: résolution de l’alerte impossible')
        return reply.status(500).send({ error: "Résolution de l'alerte impossible." })
      }
    },
  })
}
