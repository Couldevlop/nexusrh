/**
 * Offres commerciales publiques — lecture de platform.plan_offers.
 *
 * Les plafonds (utilisateurs / salariés) ne sont PAS stockés ici : ils viennent
 * de PLAN_OFFER_LIMITS (égal à PLAN_DEFAULTS, verrouillé par un test), pour
 * qu'une offre affichée et un tenant créé ne puissent jamais diverger.
 */
import { PLAN_OFFER_LIMITS, PLAN_OFFER_TYPES, type PlanOfferRow, type PlanOfferType, type PlanOfferUpdate, type PlanPriceUnit, type PublicPlan } from '@nexusrhci/shared/plan-offers'
import type { EnterpriseTier } from '@nexusrhci/shared/billing'
import type { Queryable } from '@nexusrhci/shared/billing-store'
import { pool } from '../../db/pool.js'
import { ensurePlatformSchema } from '../../utils/schema-migrations.js'

interface PlanOfferDbRow {
  plan_type: string
  price_fcfa: number | null
  price_unit: string
  is_published: boolean
  is_featured: boolean
  updated_at: Date | string | null
}

function isPlanOfferType(v: string): v is PlanOfferType {
  return (PLAN_OFFER_TYPES as readonly string[]).includes(v)
}

function isPriceUnit(v: string): v is PlanPriceUnit {
  return v === 'per_year'
}

function toRow(r: PlanOfferDbRow & { plan_type: PlanOfferType }): PlanOfferRow {
  return {
    planType: r.plan_type,
    priceFcfa: r.price_fcfa,
    priceUnit: isPriceUnit(r.price_unit) ? r.price_unit : 'per_year',
    isPublished: r.is_published,
    isFeatured: r.is_featured,
    updatedAt: r.updated_at === null ? null : new Date(r.updated_at).toISOString(),
  }
}

/**
 * Toutes les offres, dans l'ordre de PLAN_OFFER_TYPES (lignes inconnues ignorées).
 * `client` : connexion d'une transaction en cours (facturation), sinon le pool.
 */
export async function listPlanOffers(client: Queryable = pool): Promise<PlanOfferRow[]> {
  await ensurePlatformSchema()
  const { rows } = await client.query<PlanOfferDbRow>(
    `SELECT plan_type, price_fcfa, price_unit, is_published, is_featured, updated_at
       FROM platform.plan_offers`,
  )
  const known = rows.filter((r): r is PlanOfferDbRow & { plan_type: PlanOfferType } => isPlanOfferType(r.plan_type))
  return known
    .map(toRow)
    .sort((a, b) => PLAN_OFFER_TYPES.indexOf(a.planType) - PLAN_OFFER_TYPES.indexOf(b.planType))
}

interface TierDbRow { min_employees: number; max_employees: number | null; price_fcfa: number | null }

/** Paliers Entreprise, triés par position (`client` : comme listPlanOffers). */
export async function listEnterpriseTiers(client: Queryable = pool): Promise<EnterpriseTier[]> {
  await ensurePlatformSchema()
  const { rows } = await client.query<TierDbRow>(
    `SELECT min_employees, max_employees, price_fcfa FROM platform.enterprise_tiers ORDER BY position ASC`,
  )
  return rows.map(r => ({ minEmployees: r.min_employees, maxEmployees: r.max_employees, priceFcfa: r.price_fcfa }))
}

/**
 * Refus : la grille des paliers Entreprise (nombre ou bornes) ne peut pas changer
 * tant qu'un abonnement Entreprise facturé est en cours — `subscriptions.tier_index`
 * désigne un palier par sa POSITION, et le worker valorise les trimestrialités et
 * compléments par cette position : la déplacer changerait un prix en silence.
 * Les prix des paliers, eux, restent modifiables.
 */
export class EnterpriseTiersInUseError extends Error {
  constructor() {
    super('enterprise_tiers_in_use')
  }
}

function sameTierBounds(a: EnterpriseTier[], b: EnterpriseTier[]): boolean {
  return a.length === b.length
    && a.every((t, i) => t.minEmployees === b[i]?.minEmployees && t.maxEmployees === b[i]?.maxEmployees)
}

/**
 * Remplace les 4 offres et les paliers Entreprise en une transaction
 * (un UPDATE par offre, paliers réécrits). Les plafonds ne sont pas modifiables ici.
 * Renvoie l'état relu après COMMIT.
 */
export async function updatePlanOffers(
  rows: PlanOfferUpdate[],
  tiers: EnterpriseTier[],
  userId: string,
): Promise<{ offers: PlanOfferRow[]; enterpriseTiers: EnterpriseTier[] }> {
  await ensurePlatformSchema()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Grille actuelle verrouillée : deux mises à jour concurrentes se sérialisent ici.
    const current = (await client.query<TierDbRow>(
      `SELECT min_employees, max_employees, price_fcfa FROM platform.enterprise_tiers ORDER BY position ASC FOR UPDATE`,
    )).rows.map(r => ({ minEmployees: r.min_employees, maxEmployees: r.max_employees, priceFcfa: r.price_fcfa }))
    if (!sameTierBounds(current, tiers)) {
      const inUse = await client.query(
        `SELECT 1 FROM platform.subscriptions
          WHERE billing_enabled = true AND plan_type = 'enterprise' AND state IN ('active', 'locked') LIMIT 1`,
      )
      if (inUse.rows.length > 0) throw new EnterpriseTiersInUseError()
    }
    for (const r of rows) {
      await client.query(
        `UPDATE platform.plan_offers
            SET price_fcfa = $2, price_unit = $3, is_published = $4, is_featured = $5,
                updated_by = $6, updated_at = now()
          WHERE plan_type = $1`,
        [r.planType, r.priceFcfa, r.priceUnit, r.isPublished, r.isFeatured, userId],
      )
    }
    await client.query('DELETE FROM platform.enterprise_tiers')
    for (const [position, t] of tiers.entries()) {
      await client.query(
        `INSERT INTO platform.enterprise_tiers (position, min_employees, max_employees, price_fcfa, updated_at)
         VALUES ($1, $2, $3, $4, now())`,
        [position, t.minEmployees, t.maxEmployees, t.priceFcfa],
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    try { await client.query('ROLLBACK') } catch { /* connexion déjà perdue */ }
    throw err
  } finally {
    client.release()
  }
  return { offers: await listPlanOffers(), enterpriseTiers: await listEnterpriseTiers() }
}

export interface MrrSubscription {
  planType: string | null
  tierIndex: number | null
  negotiatedPriceFcfa: number | null
}

/**
 * Revenu mensuel estimé (FCFA) : somme des prix ANNUELS résolus des abonnements
 * facturés (billing_enabled, état hors `pending`), divisée par 12 et arrondie.
 * Prix négocié prioritaire ; Entreprise = prix du palier ; sinon prix de l'offre.
 * Prix inconnu (« sur devis ») = 0. Renvoie null s'il n'y a aucun abonnement.
 */
export function estimateMrr(
  subscriptions: MrrSubscription[],
  offers: PlanOfferRow[],
  tiers: EnterpriseTier[],
): number | null {
  if (subscriptions.length === 0) return null
  let annual = 0
  for (const s of subscriptions) {
    let price: number | null
    if (s.negotiatedPriceFcfa !== null) price = s.negotiatedPriceFcfa
    else if (s.planType === 'enterprise') price = s.tierIndex === null ? null : (tiers[s.tierIndex]?.priceFcfa ?? null)
    else price = offers.find(o => o.planType === s.planType)?.priceFcfa ?? null
    if (price !== null) annual += price
  }
  return Math.round(annual / 12)
}

/** Abonnements comptés dans le revenu estimé. */
export async function listBilledSubscriptions(): Promise<MrrSubscription[]> {
  const { rows } = await pool.query<{ plan_type: string | null; tier_index: number | null; negotiated_price_fcfa: number | null }>(
    `SELECT plan_type, tier_index, negotiated_price_fcfa
       FROM platform.subscriptions
      WHERE billing_enabled AND state <> 'pending'`,
  )
  return rows.map(r => ({ planType: r.plan_type, tierIndex: r.tier_index, negotiatedPriceFcfa: r.negotiated_price_fcfa }))
}

/**
 * Offres publiées uniquement, avec les plafonds de PLAN_OFFER_LIMITS.
 *
 * Aucun prix n'est exposé : la vitrine reste « Sur devis » (décision commerciale
 * du 18/12/2026). Les prix de `plan_offers` / `enterprise_tiers` servent à la
 * FACTURATION ; les saisir ne doit jamais les publier sur la page d'accueil.
 */
export async function listPublicPlans(): Promise<PublicPlan[]> {
  const offers = await listPlanOffers()
  return offers
    .filter(o => o.isPublished)
    .map(o => {
      const limits = PLAN_OFFER_LIMITS[o.planType]
      return {
        planType: o.planType,
        priceFcfa: null,
        priceUnit: o.priceUnit,
        featured: o.isFeatured,
        maxUsers: limits.maxUsers,
        maxEmployees: limits.maxEmployees,
      }
    })
}
