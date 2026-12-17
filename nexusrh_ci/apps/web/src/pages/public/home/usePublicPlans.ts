/**
 * Offres publiées (GET /public/plans). `null` tant que la réponse n'est pas
 * arrivée ET en cas d'échec : la page n'affiche alors jamais d'erreur, les cartes
 * retombent sur « Sur devis » avec les plafonds du plan. Rien n'est lu pendant le
 * rendu serveur (l'effet ne s'exécute qu'après le montage).
 */
import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { PLAN_OFFER_TYPES } from '../plan-offers'
import type { PublicPlan } from '../plan-offers'

function isPublicPlan(v: unknown): v is PublicPlan {
  if (typeof v !== 'object' || v === null) return false
  const p = v as Record<string, unknown>
  return typeof p['planType'] === 'string'
    && (PLAN_OFFER_TYPES as readonly string[]).includes(p['planType'])
    && (p['priceFcfa'] === null || typeof p['priceFcfa'] === 'number')
    && p['priceUnit'] === 'per_year'
    && (p['fromPrice'] === undefined || typeof p['fromPrice'] === 'boolean')
    && typeof p['maxUsers'] === 'number'
    && typeof p['maxEmployees'] === 'number'
}

export function usePublicPlans(): { plans: PublicPlan[] | null } {
  const [plans, setPlans] = useState<PublicPlan[] | null>(null)

  useEffect(() => {
    let cancelled = false
    api.get<unknown>('/public/plans')
      .then((res) => {
        if (cancelled) return
        const data: unknown = res.data
        if (Array.isArray(data)) setPlans(data.filter(isPublicPlan))
      })
      .catch(() => { /* échec silencieux : repli « Sur devis » */ })
    return () => { cancelled = true }
  }, [])

  return { plans }
}
