/**
 * Copie web des types d'offres de `packages/shared/src/plan-offers.ts`
 * (le web ne dépend pas de @nexusrhci/shared). `plan-offers.test.ts` échoue
 * si les deux divergent.
 */
export const PLAN_OFFER_TYPES = ['starter', 'business', 'enterprise', 'public_sector'] as const

export type PlanOfferType = typeof PLAN_OFFER_TYPES[number]

export type PlanPriceUnit = 'per_year'

export const PLAN_OFFER_LIMITS: Record<PlanOfferType, { maxUsers: number; maxEmployees: number }> = {
  starter:       { maxUsers: 30,   maxEmployees: 30 },
  business:      { maxUsers: 100,  maxEmployees: 150 },
  enterprise:    { maxUsers: 9999, maxEmployees: 9999 },
  public_sector: { maxUsers: 200,  maxEmployees: 500 },
}

/** Offre telle que montrée aux visiteurs (prix null = « sur devis »). */
export interface PublicPlan {
  planType: PlanOfferType
  priceFcfa: number | null
  priceUnit: PlanPriceUnit
  fromPrice?: boolean
  featured: boolean
  maxUsers: number
  maxEmployees: number
}

/** Ligne de la table platform.plan_offers (vue super_admin) — miroir de packages/shared. */
export interface PlanOfferRow {
  planType: PlanOfferType
  priceFcfa: number | null
  priceUnit: PlanPriceUnit
  isPublished: boolean
  isFeatured: boolean
  updatedAt: string | null
}

/** Corps d'une mise à jour d'offre par le super_admin (plafonds non modifiables). */
export interface PlanOfferUpdate {
  planType: PlanOfferType
  priceFcfa: number | null
  priceUnit: PlanPriceUnit
  isPublished: boolean
  isFeatured: boolean
}

/** Palier de l'offre Entreprise — miroir de EnterpriseTier (packages/shared/src/billing.ts). */
export interface EnterpriseTier {
  minEmployees: number
  maxEmployees: number | null
  priceFcfa: number | null
}
