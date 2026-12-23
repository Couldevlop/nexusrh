import type { Job } from 'bullmq'
import { Queue } from 'bullmq'
import { Pool, type PoolClient } from 'pg'
import {
  resolveTier, isUpgrade, prorateFcfa, quarterlyInstallments, addYears, addDays, daysBetween,
  quarterStarts, dueNotice, lockOn, lockGraceFor, firstInvoiceSchedule, billingPlanOf,
  type PriceGrid, type ResolvedTier, type NoticeKind,
} from '@nexusrhci/shared/billing'
import { issueInvoice, type IssueInput, type IssueResult } from '@nexusrhci/shared/billing-store'
import { PLAN_OFFER_LIMITS, PLAN_OFFER_TYPES, type PlanOfferType } from '@nexusrhci/shared/plan-offers'
import { certificationGate } from './fne-gate.js'
import { createClient } from '../redis.js'
import { logger } from '../logger.js'

/**
 * Facturation des abonnements — tâche quotidienne.
 *
 * Pour chaque abonnement `billing_enabled`, dans UNE transaction par tenant (un
 * tenant en échec n'arrête pas les autres) :
 *   1. compte les salariés actifs (seule lecture dans le schéma du tenant, avec
 *      l'e-mail de l'admin en repli de destinataire) ;
 *   2. convertit un essai : facture `first` émise `billing_trial_issue_days_before`
 *      jours avant `trial_ends_at`, échéance = fin d'essai (essai déjà échu : période
 *      à partir du jour même, échéance + délai de grâce — firstInvoiceSchedule) ;
 *   3. renouvellement : facture `renewal` `billing_issue_days_before` jours avant la
 *      date anniversaire, sur l'offre recalculée (seul moment où une baisse
 *      s'applique) ; à l'échéance, la période avance d'un an ;
 *   4. dépassement de tranche : facture `upgrade` au prorata des jours restants ;
 *   5. trimestriel : échéances n° 2 à 4, chacune avant son trimestre ;
 *   6. e-mails : `issued`, puis le rappel atteint (`dueNotice`) ;
 *   7. verrouillage des impayés au-delà du délai de grâce.
 * Puis un récapitulatif quotidien des alertes non résolues aux super_admin.
 *
 * DÉCLENCHEMENT PAR SEUIL, JAMAIS PAR ÉGALITÉ : une exécution manquée la veille
 * est rattrapée le lendemain. L'idempotence des factures repose sur la clé
 * d'`issueInvoice` ; celle des e-mails sur `billing_notices` (clé (facture, palier)),
 * inscrite dans la transaction AVANT l'envoi, l'envoi n'ayant lieu qu'après le
 * COMMIT : un numéro de facture qui pourrait encore être annulé n'est jamais
 * annoncé. Un envoi en échec retire sa trace, le rappel repart le lendemain.
 *
 * ORDRE DES VERROUS : factures dues du tenant d'abord, puis la ligne
 * d'abonnement — le même ordre que le pointage d'un paiement côté API, pour ne
 * jamais s'interbloquer avec lui.
 */
const pool = new Pool({ connectionString: process.env['DATABASE_URL'], max: 3 })
/** Nom de schéma tenant : validé avant toute interpolation (OWASP A03). */
const SAFE_SCHEMA = /^[a-z][a-z0-9_]{0,62}$/
const MAX_TENANTS = Number(process.env['BILLING_DAILY_MAX_TENANTS'] ?? 2000)
/** Années de retard rattrapées au plus en une exécution (garde-fou de boucle). */
const MAX_ROLLOVERS = 5

export interface BillingDailyReport {
  issued: number
  reminders: number
  locked: number
  alerts: number
  errors: number
}

type Send = (to: string, subject: string, html: string) => Promise<void>

interface Settings {
  quarterlySurchargePct: number
  issueDaysBefore: number
  trialIssueDaysBefore: number
  reminderBeforeDays: number
  reminderAfterDays: number
  lockGraceDays: number
}

interface SettingsRow {
  billing_quarterly_surcharge_pct: number | null
  billing_issue_days_before: number | null
  billing_trial_issue_days_before: number | null
  billing_reminder_before_days: number | null
  billing_reminder_after_days: number | null
  billing_lock_grace_days: number | null
}

interface SubRow {
  tenant_status: string
  tenant_plan: string | null
  trial_end: string | null
  plan_type: string | null
  tier_index: number | null
  negotiated_price_fcfa: number | null
  cycle: string
  period_start: string | null
  period_end: string | null
  billing_email: string | null
  state: string
}

interface DueInvoiceRow {
  id: string
  number: string
  reason: string
  period_start: string
  due_date: string
  amount_fcfa: number
  snapshot: unknown
}

interface PendingMail {
  invoiceId: string
  notice: 'issued' | NoticeKind
  number: string
  to: string
  subject: string
  html: string
}

const PLAN_LABELS: Record<PlanOfferType, string> = {
  starter: 'Starter', business: 'Business', enterprise: 'Entreprise', public_sector: 'Secteur public',
}

function isPlanType(v: unknown): v is PlanOfferType {
  return typeof v === 'string' && (PLAN_OFFER_TYPES as readonly string[]).includes(v)
}

function intOr(v: unknown, d: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : d
}

async function loadSettings(db: Pool): Promise<Settings> {
  const r = (await db.query<SettingsRow>(
    `SELECT billing_quarterly_surcharge_pct, billing_issue_days_before, billing_trial_issue_days_before,
            billing_reminder_before_days, billing_reminder_after_days, billing_lock_grace_days
       FROM platform.platform_settings ORDER BY created_at ASC LIMIT 1`,
  )).rows[0]
  return {
    quarterlySurchargePct: intOr(r?.billing_quarterly_surcharge_pct, 5),
    issueDaysBefore: intOr(r?.billing_issue_days_before, 30),
    trialIssueDaysBefore: intOr(r?.billing_trial_issue_days_before, 15),
    reminderBeforeDays: intOr(r?.billing_reminder_before_days, 7),
    reminderAfterDays: intOr(r?.billing_reminder_after_days, 7),
    lockGraceDays: intOr(r?.billing_lock_grace_days, 15),
  }
}

async function loadGrid(db: Pool): Promise<PriceGrid> {
  const offers = (await db.query<{ plan_type: string; price_fcfa: number | null }>(
    `SELECT plan_type, price_fcfa FROM platform.plan_offers`,
  )).rows
  const tiers = (await db.query<{ min_employees: number; max_employees: number | null; price_fcfa: number | null }>(
    `SELECT min_employees, max_employees, price_fcfa FROM platform.enterprise_tiers ORDER BY position ASC`,
  )).rows
  const price = (t: PlanOfferType): number | null => offers.find(o => o.plan_type === t)?.price_fcfa ?? null
  return {
    starter: price('starter'),
    business: price('business'),
    public_sector: price('public_sector'),
    enterpriseTiers: tiers.map(t => ({ minEmployees: t.min_employees, maxEmployees: t.max_employees, priceFcfa: t.price_fcfa })),
  }
}

/** Offre EN COURS de l'abonnement (sans reclassement), avec son prix annuel. */
function currentTier(sub: SubRow, grid: PriceGrid): ResolvedTier | null {
  if (!isPlanType(sub.plan_type)) return null
  const tierIndex = sub.plan_type === 'enterprise' ? (sub.tier_index ?? 0) : null
  let price: number | null
  if (sub.negotiated_price_fcfa !== null) price = sub.negotiated_price_fcfa
  else if (sub.plan_type === 'enterprise') price = grid.enterpriseTiers[tierIndex ?? 0]?.priceFcfa ?? null
  else price = grid[sub.plan_type]
  return { planType: sub.plan_type, tierIndex, annualPriceFcfa: price }
}

function planLabel(t: { planType: PlanOfferType; tierIndex: number | null }): string {
  return `${PLAN_LABELS[t.planType]}${t.tierIndex !== null ? ` (palier ${t.tierIndex + 1})` : ''}`
}

// ── E-mails ────────────────────────────────────────────────────────────────

function esc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** Montant FCFA entier, milliers séparés par une espace simple (pas d'espace fine). */
function fcfa(n: number): string {
  return `${String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} FCFA`
}

function frDate(iso: string): string {
  const [y, m, d] = iso.split('-')
  return `${d ?? ''}/${m ?? ''}/${y ?? ''}`
}

function billingLink(): string | null {
  const appUrl = (process.env['APP_URL'] ?? '').trim()
  if (!appUrl) return process.env['NODE_ENV'] === 'production' ? null : 'http://localhost:3001/settings?tab=billing'
  return `${appUrl.replace(/\/+$/, '')}/settings?tab=billing`
}

interface BankSnapshot { bankName?: unknown; accountHolder?: unknown; rib?: unknown; iban?: unknown; swift?: unknown }

function bankOf(snapshot: unknown): BankSnapshot {
  if (typeof snapshot !== 'object' || snapshot === null) return {}
  const seller = (snapshot as { seller?: unknown }).seller
  if (typeof seller !== 'object' || seller === null) return {}
  const bank = (seller as { bank?: unknown }).bank
  return typeof bank === 'object' && bank !== null ? bank as BankSnapshot : {}
}

function invoiceMail(
  notice: 'issued' | NoticeKind,
  inv: DueInvoiceRow,
  lockDate: string,
  today: string,
): { subject: string; html: string } {
  const amount = fcfa(inv.amount_fcfa)
  const due = frDate(inv.due_date)
  const subjects: Record<'issued' | NoticeKind, string> = {
    issued: `NexusRH — facture ${inv.number} (${amount}, échéance le ${due})`,
    before: `NexusRH — rappel : facture ${inv.number} à régler avant le ${due}`,
    due: `NexusRH — facture ${inv.number} arrivée à échéance le ${due}`,
    after: `NexusRH — facture ${inv.number} impayée, échue le ${due}`,
  }
  const intro: Record<'issued' | NoticeKind, string> = {
    issued: 'Veuillez trouver ci-dessous votre facture d’abonnement NexusRH.',
    before: `Votre facture arrive à échéance le ${due}.`,
    due: `Votre facture est arrivée à échéance le ${due}.`,
    after: `Votre facture, échue le ${due}, reste impayée à ce jour.`,
  }
  const bank = bankOf(inv.snapshot)
  const bankLines: Array<[string, unknown]> = [
    ['Banque', bank.bankName], ['Titulaire', bank.accountHolder], ['RIB', bank.rib], ['IBAN', bank.iban], ['SWIFT', bank.swift],
  ]
  const bankHtml = bankLines
    .filter((l): l is [string, string] => typeof l[1] === 'string' && l[1].trim() !== '')
    .map(([k, v]) => `<li>${esc(k)} : <strong>${esc(v)}</strong></li>`)
    .join('')
  const link = billingLink()
  const lockWarning = notice === 'issued' || notice === 'before' ? ''
    : lockDate <= today
      ? `<p>Votre compte est en lecture seule depuis le ${esc(frDate(lockDate))} : vos données restent consultables et exportables, mais plus modifiables jusqu’au règlement.</p>`
      : `<p>Sans règlement, votre compte passera en lecture seule le ${esc(frDate(lockDate))} : vos données restent consultables et exportables, mais plus modifiables.</p>`
  const html = [
    '<p>Bonjour,</p>',
    `<p>${esc(intro[notice])}</p>`,
    '<ul>',
    `<li>Référence : <strong>${esc(inv.number)}</strong></li>`,
    `<li>Montant : <strong>${esc(amount)}</strong></li>`,
    `<li>Échéance : <strong>${esc(due)}</strong></li>`,
    '</ul>',
    lockWarning,
    '<p>Règlement par virement bancaire :</p>',
    bankHtml ? `<ul>${bankHtml}</ul>` : '<p>Coordonnées bancaires : voir la facture PDF.</p>',
    `<p><strong>Indiquez la référence ${esc(inv.number)} dans le libellé de votre virement.</strong></p>`,
    link ? `<p><a href="${esc(link)}">Consulter et télécharger vos factures (Paramètres → Abonnement et factures)</a></p>` : '',
    '<p style="color:#888;font-size:12px">NexusRH — OpenLab Consulting</p>',
  ].filter(Boolean).join('\n')
  return { subject: subjects[notice], html }
}

// ── Traitement d'un tenant ─────────────────────────────────────────────────

async function audit(db: Pool | PoolClient, action: string, entity: string, entityId: string | null, changes: Record<string, unknown>): Promise<void> {
  await db.query(
    `INSERT INTO platform.audit_log (user_id, action, entity, entity_id, changes) VALUES (NULL, $1, $2, $3, $4::jsonb)`,
    [action, entity, entityId, JSON.stringify(changes)],
  )
}

/**
 * Une alerte du même type est-elle encore ouverte pour ce tenant ? Lecture puis
 * insertion simple : la ligne d'abonnement est verrouillée, aucune autre
 * exécution du job ne peut s'intercaler pour ce tenant.
 */
async function alertOpen(client: PoolClient, tenantId: string, kind: string): Promise<boolean> {
  const open = await client.query(
    `SELECT 1 FROM platform.billing_alerts WHERE tenant_id = $1 AND kind = $2 AND resolved_at IS NULL LIMIT 1`,
    [tenantId, kind],
  )
  return open.rows.length > 0
}

/** Alerte au super_admin, sans doublon tant qu'une alerte du même type reste ouverte. */
async function alertOnce(client: PoolClient, tenantId: string, kind: string, message: string): Promise<number> {
  if (await alertOpen(client, tenantId, kind)) return 0
  await client.query(
    `INSERT INTO platform.billing_alerts (tenant_id, kind, message) VALUES ($1, $2, $3)`,
    [tenantId, kind, message],
  )
  return 1
}

interface TenantOutcome { issued: number; reminders: number; locked: number; alerts: number; mails: PendingMail[] }

async function processTenant(
  client: PoolClient,
  tenantId: string,
  employees: number,
  adminEmail: string | null,
  today: string,
  grid: PriceGrid,
  st: Settings,
  awaitsCertification: (invoiceId: string) => Promise<boolean>,
): Promise<TenantOutcome> {
  const o: TenantOutcome = { issued: 0, reminders: 0, locked: 0, alerts: 0, mails: [] }

  // Verrous : factures dues d'abord, abonnement ensuite (même ordre que l'API).
  await client.query(
    `SELECT id FROM platform.invoices WHERE tenant_id = $1 AND kind = 'invoice' AND status = 'due' ORDER BY id FOR UPDATE`,
    [tenantId],
  )
  const sub = (await client.query<SubRow>(
    `SELECT t.status AS tenant_status, t.plan_type AS tenant_plan,
            to_char(t.trial_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS trial_end,
            s.plan_type, s.tier_index, s.negotiated_price_fcfa, s.cycle,
            s.period_start::text AS period_start, s.period_end::text AS period_end, s.billing_email, s.state
       FROM platform.subscriptions s JOIN platform.tenants t ON t.id = s.tenant_id
      WHERE s.tenant_id = $1 AND s.billing_enabled = true
      FOR UPDATE OF s`,
    [tenantId],
  )).rows[0]
  if (!sub) return o

  await client.query(
    `UPDATE platform.subscriptions SET employees_counted = $2, updated_at = now() WHERE tenant_id = $1`,
    [tenantId, employees],
  )

  const quarterly = sub.cycle === 'quarterly'

  /**
   * Émission avec alertes dédoublonnées et trace d'audit. Un prix absent ou un
   * montant nul n'émet rien et le signale (anti-objectif de la spec : jamais en
   * silence) — sauf le complément à montant nul, qui n'est qu'une absence de
   * différence à facturer.
   */
  const issue = async (input: Omit<IssueInput, 'tenantId' | 'employeesCounted' | 'today'>): Promise<IssueResult> => {
    if (input.amountFcfa === null) {
      // Facture déjà émise pour cette clé (prix effacé depuis) : rien à signaler.
      const existing = (await client.query<{ id: string }>(
        `SELECT id FROM platform.invoices WHERE tenant_id = $1 AND reason = $2 AND period_start = $3 AND installment_no = $4
            AND kind = 'invoice' AND status <> 'cancelled' LIMIT 1`,
        [tenantId, input.reason, input.periodStart, input.installmentNo],
      )).rows[0]
      if (existing) return { status: 'exists', invoiceId: existing.id }
      if (await alertOpen(client, tenantId, 'missing_price')) return { status: 'skipped', reason: 'no_price' }
      o.alerts += 1
    }
    const res = await issueInvoice(client, { ...input, tenantId, employeesCounted: employees, today })
    if (res.status === 'skipped' && res.reason === 'zero_amount' && input.reason !== 'upgrade') {
      const added = await alertOnce(client, tenantId, 'zero_amount',
        `Montant nul pour l'offre ${planLabel(input)} (${input.reason}, période du ${input.periodStart}) : aucune facture émise.`)
      o.alerts += added
    }
    if (res.status === 'issued') {
      o.issued += 1
      await audit(client, 'billing.invoice.issue', 'invoice', res.invoiceId, {
        number: res.number, reason: input.reason, installmentNo: input.installmentNo, amountFcfa: input.amountFcfa,
        periodStart: input.periodStart, periodEnd: input.periodEnd, dueDate: input.dueDate, source: 'billing-daily',
      })
    }
    return res
  }

  const setPlan = async (t: { planType: PlanOfferType; tierIndex: number | null }, start: string, end: string): Promise<void> => {
    await client.query(
      `UPDATE platform.subscriptions SET plan_type = $2, tier_index = $3, period_start = $4, period_end = $5, updated_at = now()
        WHERE tenant_id = $1`,
      [tenantId, t.planType, t.tierIndex, start, end],
    )
    sub.plan_type = t.planType
    sub.tier_index = t.tierIndex
    sub.period_start = start
    sub.period_end = end
  }

  const activate = async (): Promise<void> => {
    await client.query(`UPDATE platform.subscriptions SET state = 'active', updated_at = now() WHERE tenant_id = $1`, [tenantId])
    sub.state = 'active'
  }

  // Repli sur le plan du tenant (secteur public migré) : même règle que `/activate`.
  const currentPlan = billingPlanOf(sub.plan_type, sub.tenant_plan)

  // ── 2. Fin d'essai ──
  if (sub.tenant_status === 'trial' && sub.state === 'pending' && sub.trial_end !== null
      && addDays(sub.trial_end, -st.trialIssueDaysBefore) <= today) {
    const first = await client.query(
      `SELECT 1 FROM platform.invoices WHERE tenant_id = $1 AND kind = 'invoice' AND reason = 'first' AND status <> 'cancelled' LIMIT 1`,
      [tenantId],
    )
    if (first.rows.length === 0) {
      const tier = resolveTier(employees, grid, currentPlan, sub.negotiated_price_fcfa)
      // Essai déjà échu (prix saisi ou facturation cochée après la fin d'essai) :
      // période démarrant aujourd'hui avec délai de grâce, jamais rétroactive.
      const { periodStart: start, dueDate } = firstInvoiceSchedule(today, sub.trial_end, st.lockGraceDays)
      const end = addYears(start, 1)
      const amount = tier.annualPriceFcfa === null ? null
        : quarterly ? quarterlyInstallments(tier.annualPriceFcfa, st.quarterlySurchargePct)[0] : tier.annualPriceFcfa
      // Trimestriel : la facture couvre son trimestre, l'abonnement couvre l'année.
      const invoiceEnd = quarterly ? quarterStarts(start)[1] : end
      const res = await issue({
        reason: 'first', installmentNo: quarterly ? 1 : 0, periodStart: start, periodEnd: invoiceEnd, dueDate,
        amountFcfa: amount, planType: tier.planType, tierIndex: tier.tierIndex,
        label: `Abonnement NexusRH ${planLabel(tier)} — du ${start} au ${invoiceEnd}${quarterly ? ' — trimestre 1/4' : ''}`,
      })
      if (res.status === 'issued' || res.status === 'exists') {
        await setPlan(tier, start, end)
        await activate()
        await audit(client, 'billing.activate', 'subscription', tenantId, {
          planType: tier.planType, tierIndex: tier.tierIndex, periodStart: start, periodEnd: end, employees, source: 'billing-daily',
        })
      }
    }
  }

  // ── 2b. Abonnement facturable resté en attente hors essai (client payant créé
  // par le super_admin sans « Activer ») : rien n'est émis automatiquement, mais
  // le super_admin en est averti — une seule alerte ouverte par tenant.
  if (sub.state === 'pending' && sub.tenant_status !== 'trial') {
    const added = await alertOnce(client, tenantId, 'pending_activation',
      `Facturation active mais abonnement jamais activé (tenant hors essai) : aucune facture n'est émise tant que « Activer » n'a pas été utilisé.`)
    o.alerts += added
  }

  const running = (sub.state === 'active' || sub.state === 'locked') && sub.period_start !== null && sub.period_end !== null

  if (running) {
    // ── 3a. Renouvellement : émission avant la date anniversaire ──
    let periodEnd = sub.period_end as string
    if (addDays(periodEnd, -st.issueDaysBefore) <= today) {
      const tier = resolveTier(employees, grid, isPlanType(sub.plan_type) ? sub.plan_type : null, sub.negotiated_price_fcfa)
      const nextEnd = addYears(periodEnd, 1)
      const amount = tier.annualPriceFcfa === null ? null
        : quarterly ? quarterlyInstallments(tier.annualPriceFcfa, st.quarterlySurchargePct)[0] : tier.annualPriceFcfa
      const invoiceEnd = quarterly ? quarterStarts(periodEnd)[1] : nextEnd
      await issue({
        reason: 'renewal', installmentNo: quarterly ? 1 : 0, periodStart: periodEnd, periodEnd: invoiceEnd, dueDate: periodEnd,
        amountFcfa: amount, planType: tier.planType, tierIndex: tier.tierIndex,
        label: `Abonnement NexusRH ${planLabel(tier)} — du ${periodEnd} au ${invoiceEnd}${quarterly ? ' — trimestre 1/4' : ''}`,
      })
    }

    // ── 3b. Date anniversaire atteinte : la période avance, l'offre du renouvellement s'applique ──
    for (let i = 0; i < MAX_ROLLOVERS && periodEnd <= today; i++) {
      const renewal = (await client.query<{ snapshot: unknown }>(
        `SELECT snapshot FROM platform.invoices
          WHERE tenant_id = $1 AND kind = 'invoice' AND reason = 'renewal' AND period_start = $2 AND status <> 'cancelled'
          LIMIT 1`,
        [tenantId, periodEnd],
      )).rows[0]
      let next: { planType: PlanOfferType; tierIndex: number | null }
      if (renewal) {
        const snap = (typeof renewal.snapshot === 'object' && renewal.snapshot !== null ? renewal.snapshot : {}) as { planType?: unknown; tierIndex?: unknown }
        next = isPlanType(snap.planType)
          ? { planType: snap.planType, tierIndex: typeof snap.tierIndex === 'number' ? snap.tierIndex : null }
          : { planType: (isPlanType(sub.plan_type) ? sub.plan_type : 'starter') as PlanOfferType, tierIndex: sub.tier_index }
      } else {
        // Pas de facture de renouvellement. Offre à prix nul (alerte `zero_amount`
        // ouverte) : la période avance quand même, sans quoi dépassements et
        // échéances s'arrêteraient pour toujours. Prix absent : la période ne
        // bascule pas, le renouvellement est retenté chaque jour (alerte
        // `missing_price` ouverte) et part dès que le prix est saisi.
        const tier = resolveTier(employees, grid, isPlanType(sub.plan_type) ? sub.plan_type : null, sub.negotiated_price_fcfa)
        if (tier.annualPriceFcfa !== 0) break
        next = { planType: tier.planType, tierIndex: tier.tierIndex }
      }
      const from = { planType: sub.plan_type, tierIndex: sub.tier_index }
      const newEnd = addYears(periodEnd, 1)
      await setPlan(next, periodEnd, newEnd)
      if (from.planType !== next.planType || from.tierIndex !== next.tierIndex) {
        await audit(client, 'billing.plan.change', 'subscription', tenantId, { from, to: next, cause: 'renewal', source: 'billing-daily' })
      }
      periodEnd = newEnd
    }

    const periodStart = sub.period_start as string

    // Modalité de la PÉRIODE EN COURS : celle de sa facture d'ouverture (`first` ou
    // `renewal`), pas `subscriptions.cycle` — le super_admin peut changer la
    // modalité à tout moment, elle ne vaut qu'à partir du renouvellement. Sans
    // cela, un client annuel passé en trimestriel en cours d'année recevrait des
    // trimestrialités en plus de l'année déjà facturée.
    const opening = (await client.query<{ installment_no: number }>(
      `SELECT installment_no FROM platform.invoices
        WHERE tenant_id = $1 AND kind = 'invoice' AND reason IN ('first', 'renewal') AND period_start = $2 AND status <> 'cancelled'
        ORDER BY installment_no DESC LIMIT 1`,
      [tenantId, periodStart],
    )).rows[0]
    const periodQuarterly = opening?.installment_no === 1

    // ── 4. Dépassement de tranche : complément au prorata ──
    // Prix négocié : reclassement automatique suspendu (spec, offre Entreprise).
    const current = currentTier(sub, grid)
    if (current !== null && sub.negotiated_price_fcfa === null && periodStart <= today && today < periodEnd) {
      const target = resolveTier(employees, grid, current.planType, sub.negotiated_price_fcfa)
      if (isUpgrade(current, target)) {
        let amount: number | null = null
        let upEnd = periodEnd
        if (current.annualPriceFcfa !== null && target.annualPriceFcfa !== null) {
          if (periodQuarterly) {
            const starts = quarterStarts(periodStart)
            let q = 0
            for (let k = 0; k < 4; k++) if ((starts[k] as string) <= today) q = k
            const qStart = starts[q] as string
            upEnd = q < 3 ? starts[q + 1] as string : periodEnd
            const oldQs = quarterlyInstallments(current.annualPriceFcfa, st.quarterlySurchargePct)
            const newQs = quarterlyInstallments(target.annualPriceFcfa, st.quarterlySurchargePct)
            amount = prorateFcfa(oldQs[q] ?? 0, newQs[q] ?? 0, daysBetween(today, upEnd), daysBetween(qStart, upEnd))
            // Trimestrialités suivantes DÉJÀ émises (fenêtre d'émission anticipée) à
            // l'ancien prix : leur différence pleine entre dans ce complément, pour
            // que « les trimestres suivants » soient bien facturés au nouveau prix.
            // Base = prix de l'offre en cours, celui auquel elles ont été émises (ou
            // déjà complétées par un dépassement précédent).
            const later = (await client.query<{ n: number }>(
              `SELECT installment_no AS n FROM platform.invoices
                WHERE tenant_id = $1 AND kind = 'invoice' AND reason = 'installment'
                  AND period_start > $2 AND period_start < $3 AND status <> 'cancelled'`,
              [tenantId, today, periodEnd],
            )).rows
            for (const { n } of later) {
              if (n < 2 || n > 4) continue
              amount += Math.max(0, (newQs[n - 1] ?? 0) - (oldQs[n - 1] ?? 0))
              const coveredEnd = n < 4 ? starts[n] as string : periodEnd
              if (coveredEnd > upEnd) upEnd = coveredEnd
            }
          } else {
            amount = prorateFcfa(current.annualPriceFcfa, target.annualPriceFcfa, daysBetween(today, periodEnd), daysBetween(periodStart, periodEnd))
          }
        }
        const res = await issue({
          reason: 'upgrade', installmentNo: 0, periodStart: today, periodEnd: upEnd,
          dueDate: addDays(today, st.lockGraceDays),
          amountFcfa: amount, planType: target.planType, tierIndex: target.tierIndex,
          label: `Complément NexusRH ${planLabel(current)} → ${planLabel(target)} — du ${today} au ${upEnd}`,
        })
        // Prix manquant : l'offre ne change pas, le complément est retenté une fois le prix saisi.
        if (res.status !== 'skipped' || res.reason === 'zero_amount') {
          await setPlan(target, periodStart, periodEnd)
          await audit(client, 'billing.plan.change', 'subscription', tenantId, {
            from: { planType: current.planType, tierIndex: current.tierIndex },
            to: { planType: target.planType, tierIndex: target.tierIndex }, employees, cause: 'upgrade', source: 'billing-daily',
          })
        }
      }
    }

    // Secteur public : jamais reclassé, mais signalé au-delà de son plafond.
    if (sub.plan_type === 'public_sector' && employees > PLAN_OFFER_LIMITS.public_sector.maxEmployees) {
      const added = await alertOnce(client, tenantId, 'public_sector_over_limit',
        `Secteur public : ${employees} salariés actifs, au-delà du plafond de ${PLAN_OFFER_LIMITS.public_sector.maxEmployees}.`)
      o.alerts += added
    }

    // ── 5. Trimestriel : échéances n° 2 à 4 de la période en cours ──
    const plan = currentTier(sub, grid)
    if (periodQuarterly && plan !== null) {
      const starts = quarterStarts(periodStart)
      for (let n = 2; n <= 4; n++) {
        const qStart = starts[n - 1] as string
        if (addDays(qStart, -st.issueDaysBefore) > today || qStart >= periodEnd) continue
        const qEnd = n < 4 ? starts[n] as string : periodEnd
        const amount = plan.annualPriceFcfa === null ? null
          : quarterlyInstallments(plan.annualPriceFcfa, st.quarterlySurchargePct)[n - 1] ?? null
        await issue({
          reason: 'installment', installmentNo: n, periodStart: qStart, periodEnd: qEnd, dueDate: qStart,
          amountFcfa: amount, planType: plan.planType, tierIndex: plan.tierIndex,
          label: `Abonnement NexusRH ${planLabel(plan)} — du ${qStart} au ${qEnd} — trimestre ${n}/4`,
        })
      }
    }
  }

  // ── 6 et 7. E-mails et verrouillage, sur toutes les factures dues du tenant ──
  const due = (await client.query<DueInvoiceRow>(
    `SELECT id, number, reason, period_start::text AS period_start, due_date::text AS due_date, amount_fcfa, snapshot
       FROM platform.invoices
      WHERE tenant_id = $1 AND kind = 'invoice' AND status = 'due'
      ORDER BY due_date ASC, number ASC`,
    [tenantId],
  )).rows

  const recipient = (sub.billing_email ?? '').trim() || adminEmail
  let mustLock = false
  for (const inv of due) {
    const sent = (await client.query<{ notice: string }>(
      `SELECT notice FROM platform.billing_notices WHERE invoice_id = $1`, [inv.id],
    )).rows.map(r => r.notice)
    // Facture encore en certification FNE : ni annoncée, ni opposable. Elle le sera à la
    // prochaine exécution ; le service « finance » alerte le super_admin si elle est bloquée.
    if (!sent.includes('issued') && await awaitsCertification(inv.id)) continue
    const grace = lockGraceFor(inv.reason, inv.due_date, inv.period_start, st.lockGraceDays)
    const lockDate = lockOn(inv.due_date, grace)
    if (lockDate <= today) mustLock = true

    // Un seul e-mail par facture et par exécution : d'abord l'émission, ensuite le
    // rappel le plus avancé atteint (un palier sauté n'est jamais rejoué).
    const notice: 'issued' | NoticeKind | null = !sent.includes('issued') ? 'issued'
      : dueNotice(inv.due_date, today, st.reminderBeforeDays, st.reminderAfterDays,
        sent.filter((n): n is NoticeKind => n === 'before' || n === 'due' || n === 'after'))
    if (notice === null) continue
    if (!recipient) {
      const added = await alertOnce(client, tenantId, 'no_recipient',
        `Aucun destinataire (e-mail de facturation ni admin actif) pour la facture ${inv.number} : rien n'a été envoyé.`)
      o.alerts += added
      continue
    }
    const ins = await client.query(
      `INSERT INTO platform.billing_notices (invoice_id, notice) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING invoice_id`,
      [inv.id, notice],
    )
    if (ins.rows.length === 0) continue
    o.mails.push({ invoiceId: inv.id, notice, number: inv.number, to: recipient, ...invoiceMail(notice, inv, lockDate, today) })
  }

  if (mustLock && sub.state !== 'locked') {
    await client.query(`UPDATE platform.subscriptions SET state = 'locked', locked_at = now(), updated_at = now() WHERE tenant_id = $1`, [tenantId])
    await audit(client, 'billing.lock', 'subscription', tenantId, { today, source: 'billing-daily' })
    o.locked += 1
  }
  return o
}

/** Envoi APRÈS le COMMIT ; un échec retire la trace pour que le rappel reparte. */
async function deliver(db: Pool, tenantId: string, mails: PendingMail[], send: Send): Promise<number> {
  let reminders = 0
  for (const m of mails) {
    try {
      await send(m.to, m.subject, m.html)
      if (m.notice !== 'issued') reminders += 1
      await audit(db, 'billing.notice.send', 'invoice', m.invoiceId, { number: m.number, notice: m.notice, tenantId })
        .catch((err: unknown) => logger.warn({ err: (err as Error).message }, 'billing-daily: audit d’envoi non écrit'))
    } catch (err) {
      logger.warn({ tenantId, invoice: m.number, notice: m.notice, err: (err as Error).message },
        'billing-daily: envoi impossible — rappel reporté')
      await db.query(`DELETE FROM platform.billing_notices WHERE invoice_id = $1 AND notice = $2`, [m.invoiceId, m.notice])
        .catch(() => { /* la trace restera : au pire un rappel manquant, jamais un doublon */ })
    }
  }
  return reminders
}

/** Récapitulatif des alertes ouvertes : au plus un par jour, aux super_admin actifs. */
async function sendAlertsDigest(db: Pool, today: string, send: Send): Promise<void> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS platform.billing_digest_runs (day date PRIMARY KEY, sent_at timestamptz NOT NULL DEFAULT now())`,
  )
  const client = await db.connect()
  let recipients: string[]
  let html: string
  let count: number
  try {
    await client.query('BEGIN')
    const alerts = (await client.query<{ kind: string; message: string }>(
      `SELECT kind, message FROM platform.billing_alerts WHERE resolved_at IS NULL ORDER BY created_at DESC`,
    )).rows
    count = alerts.length
    recipients = (await client.query<{ email: string }>(
      `SELECT email FROM platform.platform_users WHERE role = 'super_admin' AND is_active = true AND email IS NOT NULL`,
    )).rows.map(r => r.email)
    if (count === 0 || recipients.length === 0) {
      await client.query('ROLLBACK')
      if (count > 0) logger.warn({ count }, 'billing-daily: alertes ouvertes mais aucun super_admin actif')
      return
    }
    const claim = await client.query(
      `INSERT INTO platform.billing_digest_runs (day) VALUES ($1) ON CONFLICT DO NOTHING RETURNING day`, [today],
    )
    if (claim.rows.length === 0) { await client.query('ROLLBACK'); return }
    await audit(client, 'billing.alerts.digest', 'billing_alert', null, { day: today, alerts: count, recipients: recipients.length })
    await client.query('COMMIT')
    const shown = alerts.slice(0, 50)
    html = [
      '<p>Bonjour,</p>',
      `<p>${count} alerte(s) de facturation restent à traiter :</p>`,
      `<ul>${shown.map(a => `<li><strong>${esc(a.kind)}</strong> — ${esc(a.message)}</li>`).join('')}</ul>`,
      count > shown.length ? `<p>… et ${count - shown.length} autre(s).</p>` : '',
      '<p>Elles se résolvent depuis l’administration de la plateforme (Facturation → Alertes).</p>',
      '<p style="color:#888;font-size:12px">NexusRH — OpenLab Consulting</p>',
    ].filter(Boolean).join('\n')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }

  let delivered = 0
  for (const to of recipients) {
    try {
      await send(to, `NexusRH — ${count} alerte(s) de facturation à traiter`, html)
      delivered += 1
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'billing-daily: récapitulatif non envoyé à un destinataire')
    }
  }
  // Personne n'a rien reçu : la journée est libérée pour la prochaine exécution.
  if (delivered === 0) {
    await db.query(`DELETE FROM platform.billing_digest_runs WHERE day = $1`, [today]).catch(() => undefined)
  }
}

export async function runBillingDaily(db: Pool, today: string, send: Send): Promise<BillingDailyReport> {
  const report: BillingDailyReport = { issued: 0, reminders: 0, locked: 0, alerts: 0, errors: 0 }
  const st = await loadSettings(db)
  const grid = await loadGrid(db)
  const awaitsCertification = certificationGate()

  const subs = (await db.query<{ tenant_id: string; schema_name: string; billing_email: string | null }>(
    `SELECT s.tenant_id, t.schema_name, s.billing_email
       FROM platform.subscriptions s JOIN platform.tenants t ON t.id = s.tenant_id
      WHERE s.billing_enabled = true
      ORDER BY t.schema_name LIMIT $1`,
    [MAX_TENANTS],
  )).rows

  for (const row of subs) {
    let outcome: TenantOutcome
    try {
      if (!SAFE_SCHEMA.test(row.schema_name)) throw new Error('invalid_schema')
      // Lectures dans le schéma du tenant, hors transaction (autre connexion du pool).
      const counted = await db.query<{ n: number | string }>(
        `SELECT COUNT(*)::int AS n FROM "${row.schema_name}".employees WHERE is_active = true AND deleted_at IS NULL`,
      )
      const employees = Number(counted.rows[0]?.n ?? 0)
      let adminEmail: string | null = null
      if (!(row.billing_email ?? '').trim()) {
        const admin = await db.query<{ email: string }>(
          `SELECT email FROM "${row.schema_name}".users WHERE role = 'admin' AND is_active = true ORDER BY created_at ASC LIMIT 1`,
        )
        adminEmail = admin.rows[0]?.email ?? null
      }

      const client = await db.connect()
      try {
        await client.query('BEGIN')
        outcome = await processTenant(client, row.tenant_id, employees, adminEmail, today, grid, st, awaitsCertification)
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw err
      } finally {
        client.release()
      }
    } catch (err) {
      report.errors += 1
      logger.error({ tenantId: row.tenant_id, err: (err as Error).message }, 'billing-daily: tenant en échec — ignoré')
      continue
    }
    report.issued += outcome.issued
    report.locked += outcome.locked
    report.alerts += outcome.alerts
    report.reminders += await deliver(db, row.tenant_id, outcome.mails, send)
  }

  try {
    await sendAlertsDigest(db, today, send)
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'billing-daily: récapitulatif des alertes en échec')
  }
  return report
}

export async function processBillingDailyJob(_job: Job): Promise<void> {
  // Africa/Abidjan = UTC+0 toute l'année : la date UTC est la date locale.
  const today = new Date().toISOString().slice(0, 10)
  const connection = createClient()
  const file = new Queue('email', { connection })
  try {
    const report = await runBillingDaily(pool, today, async (to, subject, html) => {
      await file.add('billing', { to, subject, html })
    })
    logger.info({ today, ...report }, 'billing-daily: exécution terminée')
  } finally {
    await file.close().catch(() => { /* fermeture best-effort */ })
    // Un client Redis par exécution : le fermer, sinon une connexion fuit chaque jour.
    await connection.quit().catch(() => { /* fermeture best-effort */ })
  }
}
