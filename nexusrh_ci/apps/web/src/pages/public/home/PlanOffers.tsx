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

const UNLIMITED_THRESHOLD = 9999
const MONO = 'ui-monospace,"JetBrains Mono",Consolas,monospace'

const CSS = `
.po{--ink:#0F1214;--muted:#5A6672;--line:#E4E8EB;--brand:#C43C08;--brand2:#F04E10;--bg2:#FFF7ED;border-bottom:1px solid var(--line);color:var(--ink)}
.po .po-wrap{max-width:1120px;margin:0 auto;padding:60px 24px}
.po .po-eyebrow{display:flex;gap:12px;align-items:center;font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--brand);font-family:${MONO}}
.po .po-eyebrow:before{content:"";width:32px;height:3px;background:var(--brand2)}
.po h2{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:10px 0 8px;text-wrap:balance}
.po .po-lead{color:var(--muted);font-size:16px;max-width:820px;line-height:1.5;margin:0}
.po .po-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:20px;margin-top:32px;align-items:stretch}
.po .po-card{position:relative;display:flex;flex-direction:column;gap:10px;border:2px solid var(--line);border-radius:14px;background:#fff;padding:24px 22px;transition:transform .25s,box-shadow .25s}
.po .po-card:hover{transform:translateY(-3px);box-shadow:6px 6px 0 0 var(--brand2)}
.po .po-card.feat{border-color:var(--ink);box-shadow:8px 8px 0 0 var(--brand2)}
.po .po-badge{position:absolute;top:-12px;left:20px;background:var(--brand2);color:#fff;font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;padding:4px 10px;border-radius:999px}
.po .po-card h3{margin:0;font-size:19px}
.po .po-price{font-size:20px;font-weight:800;margin:4px 0 0;line-height:1.25}
.po .po-from{display:block;font-size:12px;font-weight:600;color:var(--muted)}
.po .po-limits{color:var(--muted);font-size:13px;margin:0;flex:1}
.po .po-btn{cursor:pointer;border:2px solid var(--ink);background:#fff;color:var(--ink);border-radius:8px;padding:10px 14px;font:inherit;font-weight:700;font-size:14px;transition:background .2s,color .2s}
.po .po-btn:hover,.po .po-card.feat .po-btn{background:var(--ink);color:#fff}
.po .po-btn:focus-visible{outline:3px solid #0E7490;outline-offset:2px}
.po .po-solo{margin-top:24px}
@media (prefers-reduced-motion:reduce){
.po *{animation:none!important;transition:none!important}
.po .po-card:hover{transform:none}
}
`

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
      <style>{CSS}</style>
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
