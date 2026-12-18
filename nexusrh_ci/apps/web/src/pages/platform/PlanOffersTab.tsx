import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2, Save, CheckCircle, AlertCircle, Plus, Trash2 } from 'lucide-react'
import { api } from '@/lib/api'
import {
  PLAN_OFFER_TYPES, PLAN_OFFER_LIMITS,
  type EnterpriseTier, type PlanOfferRow, type PlanOfferType, type PlanOfferUpdate, type PlanPriceUnit,
} from '@/pages/public/plan-offers'

interface Draft {
  price: string
  priceUnit: PlanPriceUnit
  isPublished: boolean
  isFeatured: boolean
}

type Drafts = Record<PlanOfferType, Draft>

/** Palier en cours de saisie : la borne basse est déduite du palier précédent (contiguïté garantie). */
interface TierDraft {
  max: string
  price: string
}

/** Premier palier Entreprise : juste au-dessus du plafond Business (150). */
const FIRST_TIER_MIN = PLAN_OFFER_LIMITS.business.maxEmployees + 1
/** Largeur d'un palier ajouté (salariés). */
const NEW_TIER_SPAN = 500

interface OffersPayload {
  offers: PlanOfferRow[]
  enterpriseTiers: EnterpriseTier[]
}

function toTierDrafts(tiers: EnterpriseTier[]): TierDraft[] {
  return tiers.map(t => ({
    max: t.maxEmployees === null ? '' : String(t.maxEmployees),
    price: t.priceFcfa === null ? '' : String(t.priceFcfa),
  }))
}

/** Borne basse du palier i : 151 pour le premier, sinon borne haute précédente + 1 (null si illisible). */
function tierMin(tiers: TierDraft[], i: number): number | null {
  if (i === 0) return FIRST_TIER_MIN
  const prev = parsePrice(tiers[i - 1]?.max ?? '')
  return typeof prev === 'number' ? prev + 1 : null
}

const UNLIMITED_THRESHOLD = 9999

/** Nombre maximal de paliers (identique à l'API). */
const MAX_TIERS = 10

/** Plafond de la colonne integer côté base (identique à l'API). */
const MAX_PRICE_FCFA = 2_147_483_647

/** Prix saisi → entier FCFA, null si vide, undefined si invalide, 'tooBig' au-delà du plafond. Espaces (dont insécables) ignorés. */
function parsePrice(raw: string): number | null | undefined | 'tooBig' {
  const cleaned = raw.replace(/[\s\u00a0\u202f]/g, '')
  if (cleaned === '') return null
  if (!/^\d{1,12}$/.test(cleaned)) return undefined
  const value = Number(cleaned)
  return value > MAX_PRICE_FCFA ? 'tooBig' : value
}

function toDrafts(rows: PlanOfferRow[]): Drafts {
  const base = {} as Drafts
  for (const type of PLAN_OFFER_TYPES) {
    const row = rows.find(r => r.planType === type)
    base[type] = {
      price: row?.priceFcfa == null ? '' : String(row.priceFcfa),
      priceUnit: row?.priceUnit ?? 'per_year',
      isPublished: row?.isPublished ?? true,
      isFeatured: row?.isFeatured ?? false,
    }
  }
  return base
}

export default function PlanOffersTab() {
  const { t } = useTranslation('platform')
  const queryClient = useQueryClient()
  const [drafts, setDrafts] = useState<Drafts | null>(null)
  const [tiers, setTiers] = useState<TierDraft[]>([])
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const { data, isLoading, isError } = useQuery<OffersPayload>({
    queryKey: ['platform-plan-offers'],
    queryFn: () => api.get('/platform/plan-offers').then(r => r.data),
  })

  useEffect(() => {
    if (data) {
      setDrafts(toDrafts(data.offers))
      setTiers(toTierDrafts(data.enterpriseTiers))
    }
  }, [data])

  const save = useMutation({
    mutationFn: async (body: { offers: PlanOfferUpdate[]; enterpriseTiers: EnterpriseTier[] }) => {
      const res = await api.put('/platform/plan-offers', body)
      return res.data as OffersPayload
    },
    onSuccess: () => {
      setError(null)
      setSaved(true)
      void queryClient.invalidateQueries({ queryKey: ['platform-plan-offers'] })
      void queryClient.invalidateQueries({ queryKey: ['platform-stats'] })
    },
    onError: (err: unknown) => {
      setSaved(false)
      const status = (err as { response?: { status?: number } })?.response?.status
      setError(status === 400 ? t('offers.errors.invalid') : status === 409 ? t('offers.errors.tiersInUse') : t('offers.errors.saveFailed'))
    },
  })

  function patch(type: PlanOfferType, change: Partial<Draft>) {
    setSaved(false)
    setDrafts(prev => (prev ? { ...prev, [type]: { ...prev[type], ...change } } : prev))
  }

  function patchTier(i: number, change: Partial<TierDraft>) {
    setSaved(false)
    setTiers(prev => prev.map((t, k) => (k === i ? { ...t, ...change } : t)))
  }

  function addTier() {
    setSaved(false)
    setTiers(prev => {
      if (prev.length === 0) return [{ max: '', price: '' }]
      const last = prev.length - 1
      const min = tierMin(prev, last)
      const closed = prev.map((t, k) => (k === last ? { ...t, max: String((min ?? FIRST_TIER_MIN) + NEW_TIER_SPAN - 1) } : t))
      return [...closed, { max: '', price: '' }]
    })
  }

  function removeTier(i: number) {
    setSaved(false)
    setTiers(prev => {
      const next = prev.filter((_, k) => k !== i)
      const last = next.length - 1
      return next.map((t, k) => (k === last ? { ...t, max: '' } : t))
    })
  }

  function setFeatured(type: PlanOfferType, on: boolean) {
    setSaved(false)
    setDrafts(prev => {
      if (!prev) return prev
      const next = {} as Drafts
      for (const k of PLAN_OFFER_TYPES) next[k] = { ...prev[k], isFeatured: on && k === type }
      return next
    })
  }

  function handleSave() {
    if (!drafts) return
    const offers: PlanOfferUpdate[] = []
    for (const type of PLAN_OFFER_TYPES) {
      const d = drafts[type]
      const price = parsePrice(d.price)
      if (price === 'tooBig') {
        setSaved(false)
        setError(t('offers.errors.tooBig', { plan: t(`plans.${type}`), max: '2 147 483 647' }))
        return
      }
      if (price === undefined) {
        setSaved(false)
        setError(t('offers.errors.notInteger', { plan: t(`plans.${type}`) }))
        return
      }
      offers.push({ planType: type, priceFcfa: price, priceUnit: d.priceUnit, isPublished: d.isPublished, isFeatured: d.isFeatured })
    }
    const enterpriseTiers: EnterpriseTier[] = []
    for (const [i, d] of tiers.entries()) {
      const isLast = i === tiers.length - 1
      const min = tierMin(tiers, i)
      const max = isLast ? null : parsePrice(d.max)
      const price = parsePrice(d.price)
      if (min === null || typeof max === 'string' || max === undefined || (max !== null && max < min)) {
        setSaved(false)
        setError(t('offers.tiers.errors.bounds', { n: i + 1 }))
        return
      }
      if (typeof price === 'string' || price === undefined) {
        setSaved(false)
        setError(t('offers.tiers.errors.price', { n: i + 1 }))
        return
      }
      enterpriseTiers.push({ minEmployees: min, maxEmployees: max, priceFcfa: price })
    }
    if (enterpriseTiers.length === 0) {
      setSaved(false)
      setError(t('offers.tiers.errors.empty'))
      return
    }
    setError(null)
    save.mutate({ offers, enterpriseTiers })
  }

  if (isLoading || (!drafts && !isError)) {
    return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t('offers.loading')}</div>
  }
  if (isError || !drafts) {
    return <div className="flex items-center gap-2 text-sm text-red-600" data-testid="offers-error"><AlertCircle className="h-4 w-4" />{t('offers.errors.loadFailed')}</div>
  }

  const limitLabel = (n: number) => (n >= UNLIMITED_THRESHOLD ? t('offers.unlimited') : String(n))

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{t('offers.title')}</h2>
        <p className="text-sm text-muted-foreground mt-1">{t('offers.subtitle')}</p>
      </div>

      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th className="p-3">{t('offers.cols.plan')}</th>
              <th className="p-3">{t('offers.cols.price')}</th>
              <th className="p-3">{t('offers.cols.unit')}</th>
              <th className="p-3">{t('offers.cols.limits')}</th>
              <th className="p-3">{t('offers.cols.published')}</th>
              <th className="p-3">{t('offers.cols.featured')}</th>
            </tr>
          </thead>
          <tbody>
            {PLAN_OFFER_TYPES.map(type => {
              const d = drafts[type]
              const limits = PLAN_OFFER_LIMITS[type]
              return (
                <tr key={type} data-testid={`offer-row-${type}`} className="border-b border-border last:border-0">
                  <td className="p-3 font-medium">{t(`plans.${type}`)}</td>
                  <td className="p-3">
                    <div className="flex items-center gap-2">
                      <input
                        data-testid={`price-${type}`}
                        type="text"
                        inputMode="numeric"
                        value={d.price}
                        onChange={e => patch(type, { price: e.target.value })}
                        disabled={type === 'enterprise'}
                        placeholder={type === 'enterprise' ? t('offers.tiers.seeTiers') : t('offers.pricePlaceholder')}
                        aria-label={`${t('offers.cols.price')} ${t(`plans.${type}`)}`}
                        className="w-32 rounded-lg border border-input bg-background px-2 py-1.5 text-sm"
                      />
                      <span className="text-xs text-muted-foreground">FCFA</span>
                      {type !== 'enterprise' && d.price.trim() === '' && (
                        <span data-testid={`quote-${type}`} className="text-xs italic text-muted-foreground">{t('offers.onQuote')}</span>
                      )}
                    </div>
                  </td>
                  <td className="p-3">
                    <select
                      value={d.priceUnit}
                      onChange={() => patch(type, { priceUnit: 'per_year' })}
                      aria-label={`${t('offers.cols.unit')} ${t(`plans.${type}`)}`}
                      className="rounded-lg border border-input bg-background px-2 py-1.5 text-sm"
                    >
                      <option value="per_year">{t('offers.units.per_year')}</option>
                    </select>
                  </td>
                  <td className="p-3 text-muted-foreground" data-testid={`limits-${type}`}>
                    {limitLabel(limits.maxUsers)} {t('offers.users')} · {limitLabel(limits.maxEmployees)} {t('offers.employees')}
                  </td>
                  <td className="p-3">
                    <input
                      type="checkbox"
                      checked={d.isPublished}
                      onChange={e => patch(type, { isPublished: e.target.checked })}
                      aria-label={`${t('offers.cols.published')} ${t(`plans.${type}`)}`}
                    />
                  </td>
                  <td className="p-3">
                    <input
                      data-testid={`featured-${type}`}
                      type="checkbox"
                      checked={d.isFeatured}
                      onChange={e => setFeatured(type, e.target.checked)}
                      aria-label={`${t('offers.cols.featured')} ${t(`plans.${type}`)}`}
                    />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="space-y-3 rounded-xl border border-border bg-card p-4" data-testid="tiers-section">
        <div>
          <h3 className="text-base font-semibold">{t('offers.tiers.title')}</h3>
          <p className="text-sm text-muted-foreground mt-1">{t('offers.tiers.hint')}</p>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th className="p-2">{t('offers.tiers.cols.from')}</th>
              <th className="p-2">{t('offers.tiers.cols.to')}</th>
              <th className="p-2">{t('offers.tiers.cols.price')}</th>
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {tiers.map((tier, i) => {
              const isLast = i === tiers.length - 1
              return (
                <tr key={i} data-testid={`tier-row-${i}`} className="border-b border-border last:border-0">
                  <td className="p-2" data-testid={`tier-min-${i}`}>{tierMin(tiers, i) ?? '—'}</td>
                  <td className="p-2">
                    {isLast ? (
                      <span className="text-muted-foreground" data-testid={`tier-max-${i}`}>{t('offers.tiers.open')}</span>
                    ) : (
                      <input
                        data-testid={`tier-max-${i}`}
                        type="text"
                        inputMode="numeric"
                        value={tier.max}
                        onChange={e => patchTier(i, { max: e.target.value })}
                        aria-label={`${t('offers.tiers.cols.to')} ${i + 1}`}
                        className="w-24 rounded-lg border border-input bg-background px-2 py-1.5 text-sm"
                      />
                    )}
                  </td>
                  <td className="p-2">
                    <div className="flex items-center gap-2">
                      <input
                        data-testid={`tier-price-${i}`}
                        type="text"
                        inputMode="numeric"
                        value={tier.price}
                        onChange={e => patchTier(i, { price: e.target.value })}
                        placeholder={t('offers.pricePlaceholder')}
                        aria-label={`${t('offers.tiers.cols.price')} ${i + 1}`}
                        className="w-36 rounded-lg border border-input bg-background px-2 py-1.5 text-sm"
                      />
                      <span className="text-xs text-muted-foreground">{t('offers.tiers.unit')}</span>
                    </div>
                  </td>
                  <td className="p-2">
                    <button
                      type="button"
                      data-testid={`tier-remove-${i}`}
                      onClick={() => removeTier(i)}
                      disabled={tiers.length <= 1}
                      aria-label={`${t('offers.tiers.remove')} ${i + 1}`}
                      className="rounded-lg p-1.5 text-muted-foreground hover:text-red-600 disabled:opacity-40"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        <button
          type="button"
          data-testid="tier-add"
          onClick={addTier}
          disabled={tiers.length >= MAX_TIERS}
          className="inline-flex items-center gap-2 rounded-lg border border-input px-3 py-1.5 text-sm disabled:opacity-50"
        >
          <Plus className="h-4 w-4" />{t('offers.tiers.add')}
        </button>
      </div>

      {error && (
        <div data-testid="offers-error" className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          <AlertCircle className="h-4 w-4 shrink-0" />{error}
        </div>
      )}
      {saved && !error && (
        <div className="flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700">
          <CheckCircle className="h-4 w-4 shrink-0" />{t('offers.saved')}
        </div>
      )}

      <button
        data-testid="offers-save"
        onClick={handleSave}
        disabled={save.isPending}
        className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60"
      >
        {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        {t('offers.save')}
      </button>
    </div>
  )
}
