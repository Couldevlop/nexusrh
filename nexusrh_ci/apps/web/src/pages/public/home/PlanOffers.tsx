/**
 * Bloc « Offres » : une carte par offre publiée. Les prix viennent de l'API
 * (GET /public/plans) ; tant que la réponse n'est pas là — et au rendu serveur —
 * chaque carte affiche « Sur devis » avec les plafonds du plan (PLAN_OFFER_LIMITS).
 * Un échec d'appel ne produit aucun message d'erreur. Aucun prix n'est écrit
 * dans les textes : l'unité est composée par i18n autour du montant.
 *
 *   - offre absente de la réponse  → carte retirée ;
 *   - réponse vide                 → pas de grille, chapeau + « Demander un devis ».
 */
import { useTranslation } from 'react-i18next'
import { formatFCFA } from '@/lib/api'
import { HOME_ANCHORS } from '../home-content'
import { PLAN_OFFER_LIMITS, PLAN_OFFER_TYPES } from '../plan-offers'
import type { PlanOfferType, PublicPlan } from '../plan-offers'
import { usePublicPlans } from './usePublicPlans'

import './PlanOffers.css'

const UNLIMITED_THRESHOLD = 9999


interface CardData {
  planType: PlanOfferType
  priceFcfa: number | null
  priceUnit: PublicPlan['priceUnit']
  featured: boolean
  maxUsers: number
  maxEmployees: number
}

export default function PlanOffers({ onPick }: { onPick: (plan: PlanOfferType | null) => void }) {
  const { t } = useTranslation('home')
  const { plans } = usePublicPlans()

  const cards: CardData[] = plans === null
    ? PLAN_OFFER_TYPES.map((planType) => ({
        planType, priceFcfa: null, priceUnit: 'per_month' as const, featured: false, ...PLAN_OFFER_LIMITS[planType],
      }))
    : PLAN_OFFER_TYPES.flatMap((planType) => {
        const p = plans.find((x) => x.planType === planType)
        return p ? [p] : []
      })

  const priceNode = (c: CardData) => {
    if (c.priceFcfa === null) return <p className="po-price">{t('plans.price.onRequest')}</p>
    const amount = formatFCFA(c.priceFcfa).replace(/\s*FCFA$/, '')
    const key = c.priceUnit === 'per_employee_month' ? 'plans.price.perEmployeeMonth' : 'plans.price.perMonth'
    return (
      <p className="po-price">
        <span className="po-from">{t('plans.price.from')}</span>
        {t(key, { price: amount })}
      </p>
    )
  }

  return (
    <section id={HOME_ANCHORS.offers} className="po" aria-label={t('plans.title')}>
      <div className="po-wrap">
        <span className="po-eyebrow">{t('plans.eyebrow')}</span>
        <h2>{t('plans.title')}</h2>
        <p className="po-lead">{t('plans.lead')}</p>

        {cards.length > 0 ? (
          <div className="po-grid">
            {cards.map((c) => (
              <article key={c.planType} data-plan={c.planType} className={`po-card${c.featured ? ' feat' : ''}`}>
                {c.featured && <span className="po-badge">{t('plans.featured')}</span>}
                <h3>{t(`plans.names.${c.planType}`)}</h3>
                {priceNode(c)}
                <p className="po-limits">{c.maxUsers >= UNLIMITED_THRESHOLD && c.maxEmployees >= UNLIMITED_THRESHOLD
                  ? t('plans.limits.unlimited')
                  : t('plans.limits.capped', { users: c.maxUsers, employees: c.maxEmployees })}</p>
                <button type="button" className="po-btn" onClick={() => onPick(c.planType)}>
                  {t(c.planType === 'enterprise' ? 'plans.cta.contact' : 'plans.cta.quote')}
                </button>
              </article>
            ))}
          </div>
        ) : (
          <div className="po-solo">
            <button type="button" className="po-btn" onClick={() => onPick(null)}>
              {t('plans.cta.requestQuote')}
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
