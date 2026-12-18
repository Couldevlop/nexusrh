/**
 * Offres commerciales publiques (page d'accueil « Offres »).
 *
 * Types partagés entre l'API (table platform.plan_offers, route publique
 * GET /public/plans) et le web. Le plan `trial` n'est volontairement pas une
 * offre : il n'est pas vendu, il est accordé à la création d'un tenant.
 */
export const PLAN_OFFER_TYPES = ['starter', 'business', 'enterprise', 'public_sector'] as const

export type PlanOfferType = typeof PLAN_OFFER_TYPES[number]

export type PlanPriceUnit = 'per_year'

/**
 * Plafonds de chaque offre. Doivent rester égaux à `PLAN_DEFAULTS` de l'API
 * (verrouillé par un test) ; le web les lit ici pour son rendu serveur.
 */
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
  /** Vrai quand le prix est un « à partir de » (offre Entreprise : premier palier). */
  fromPrice?: boolean
  featured: boolean
  maxUsers: number
  maxEmployees: number
}

/** Ligne de la table platform.plan_offers (vue super_admin). */
export interface PlanOfferRow {
  planType: PlanOfferType
  priceFcfa: number | null
  priceUnit: PlanPriceUnit
  isPublished: boolean
  isFeatured: boolean
  updatedAt: string | null
}

/** Corps d'une mise à jour d'offre par le super_admin (les plafonds ne sont pas modifiables). */
export interface PlanOfferUpdate {
  planType: PlanOfferType
  priceFcfa: number | null
  priceUnit: PlanPriceUnit
  isPublished: boolean
  isFeatured: boolean
}
