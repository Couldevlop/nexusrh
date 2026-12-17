/**
 * Offres commerciales publiques — lecture de platform.plan_offers.
 *
 * Les plafonds (utilisateurs / salariés) ne sont PAS stockés ici : ils vivent
 * dans PLAN_DEFAULTS, déjà utilisé à la création d'un tenant, pour qu'une offre
 * affichée et un tenant créé ne puissent jamais diverger.
 */
import { PLAN_OFFER_TYPES, type PlanOfferRow, type PlanOfferType, type PlanPriceUnit, type PublicPlan } from '@nexusrhci/shared/plan-offers'
import { pool } from '../../db/pool.js'
import { ensurePlatformSchema } from '../../utils/schema-migrations.js'
import { PLAN_DEFAULTS } from '../../services/tenant-provisioning.service.js'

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

function toRow(r: PlanOfferDbRow & { plan_type: PlanOfferType }): PlanOfferRow {
  return {
    planType: r.plan_type,
    priceFcfa: r.price_fcfa,
    priceUnit: r.price_unit as PlanPriceUnit,
    isPublished: r.is_published,
    isFeatured: r.is_featured,
    updatedAt: r.updated_at === null ? null : new Date(r.updated_at).toISOString(),
  }
}

/** Toutes les offres, dans l'ordre de PLAN_OFFER_TYPES (lignes inconnues ignorées). */
export async function listPlanOffers(): Promise<PlanOfferRow[]> {
  await ensurePlatformSchema()
  const { rows } = await pool.query<PlanOfferDbRow>(
    `SELECT plan_type, price_fcfa, price_unit, is_published, is_featured, updated_at
       FROM platform.plan_offers`,
  )
  const known = rows.filter((r): r is PlanOfferDbRow & { plan_type: PlanOfferType } => isPlanOfferType(r.plan_type))
  return known
    .map(toRow)
    .sort((a, b) => PLAN_OFFER_TYPES.indexOf(a.planType) - PLAN_OFFER_TYPES.indexOf(b.planType))
}

/** Offres publiées uniquement, avec les plafonds de PLAN_DEFAULTS. */
export async function listPublicPlans(): Promise<PublicPlan[]> {
  const offers = await listPlanOffers()
  return offers
    .filter(o => o.isPublished)
    .map(o => {
      const limits = PLAN_DEFAULTS[o.planType] ?? { maxUsers: 0, maxEmployees: 0 }
      return {
        planType: o.planType,
        priceFcfa: o.priceFcfa,
        priceUnit: o.priceUnit,
        featured: o.isFeatured,
        maxUsers: limits.maxUsers,
        maxEmployees: limits.maxEmployees,
      }
    })
}
