/**
 * Offres commerciales publiques — lecture de platform.plan_offers.
 *
 * Les plafonds (utilisateurs / salariés) ne sont PAS stockés ici : ils viennent
 * de PLAN_OFFER_LIMITS (égal à PLAN_DEFAULTS, verrouillé par un test), pour
 * qu'une offre affichée et un tenant créé ne puissent jamais diverger.
 */
import { PLAN_OFFER_LIMITS, PLAN_OFFER_TYPES, type PlanOfferRow, type PlanOfferType, type PlanOfferUpdate, type PlanPriceUnit, type PublicPlan } from '@nexusrhci/shared/plan-offers'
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
  return v === 'per_month' || v === 'per_employee_month'
}

function toRow(r: PlanOfferDbRow & { plan_type: PlanOfferType }): PlanOfferRow {
  return {
    planType: r.plan_type,
    priceFcfa: r.price_fcfa,
    priceUnit: isPriceUnit(r.price_unit) ? r.price_unit : 'per_month',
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

/**
 * Remplace les 4 offres en une transaction (un UPDATE par offre).
 * Les plafonds ne sont pas modifiables ici. Renvoie l'état relu après COMMIT.
 */
export async function updatePlanOffers(rows: PlanOfferUpdate[], userId: string): Promise<PlanOfferRow[]> {
  await ensurePlatformSchema()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const r of rows) {
      await client.query(
        `UPDATE platform.plan_offers
            SET price_fcfa = $2, price_unit = $3, is_published = $4, is_featured = $5,
                updated_by = $6, updated_at = now()
          WHERE plan_type = $1`,
        [r.planType, r.priceFcfa, r.priceUnit, r.isPublished, r.isFeatured, userId],
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    try { await client.query('ROLLBACK') } catch { /* connexion déjà perdue */ }
    throw err
  } finally {
    client.release()
  }
  return listPlanOffers()
}

/**
 * Revenu mensuel estimé (FCFA) : somme, sur les tenants ACTIFS, du prix de leur
 * offre (forfait mensuel, ou prix par salarié × max_employees). `trial`,
 * suspendus et offres sans prix (« sur devis ») comptent pour 0.
 * Renvoie null si aucune offre n'a de prix : le dashboard n'invente pas de chiffre.
 */
export function estimateMrr(
  offers: PlanOfferRow[],
  tenants: { planType: string; status: string; maxEmployees: number | null }[],
): number | null {
  const priced = offers.filter(o => o.priceFcfa !== null)
  if (priced.length === 0) return null
  let total = 0
  for (const t of tenants) {
    if (t.status !== 'active') continue
    const offer = priced.find(o => o.planType === t.planType)
    if (!offer || offer.priceFcfa === null) continue
    total += offer.priceUnit === 'per_employee_month' ? offer.priceFcfa * (t.maxEmployees ?? 0) : offer.priceFcfa
  }
  return total
}

/** Offres publiées uniquement, avec les plafonds de PLAN_OFFER_LIMITS. */
export async function listPublicPlans(): Promise<PublicPlan[]> {
  const offers = await listPlanOffers()
  return offers
    .filter(o => o.isPublished)
    .map(o => {
      const limits = PLAN_OFFER_LIMITS[o.planType]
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
