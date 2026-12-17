import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2, Save, CheckCircle, AlertCircle } from 'lucide-react'
import { api } from '@/lib/api'
import {
  PLAN_OFFER_TYPES, PLAN_OFFER_LIMITS,
  type PlanOfferRow, type PlanOfferType, type PlanOfferUpdate, type PlanPriceUnit,
} from '@/pages/public/plan-offers'

interface Draft {
  price: string
  priceUnit: PlanPriceUnit
  isPublished: boolean
  isFeatured: boolean
}

type Drafts = Record<PlanOfferType, Draft>

const UNLIMITED_THRESHOLD = 9999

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
      priceUnit: row?.priceUnit ?? 'per_month',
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
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const { data, isLoading, isError } = useQuery<{ data: PlanOfferRow[] }>({
    queryKey: ['platform-plan-offers'],
    queryFn: () => api.get('/platform/plan-offers').then(r => r.data),
  })

  useEffect(() => {
    if (data?.data) setDrafts(toDrafts(data.data))
  }, [data])

  const save = useMutation({
    mutationFn: async (offers: PlanOfferUpdate[]) => {
      const res = await api.put('/platform/plan-offers', { offers })
      return res.data as { data: PlanOfferRow[] }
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
      setError(status === 400 ? t('offers.errors.invalid') : t('offers.errors.saveFailed'))
    },
  })

  function patch(type: PlanOfferType, change: Partial<Draft>) {
    setSaved(false)
    setDrafts(prev => (prev ? { ...prev, [type]: { ...prev[type], ...change } } : prev))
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
    setError(null)
    save.mutate(offers)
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
                        placeholder={t('offers.pricePlaceholder')}
                        aria-label={`${t('offers.cols.price')} ${t(`plans.${type}`)}`}
                        className="w-32 rounded-lg border border-input bg-background px-2 py-1.5 text-sm"
                      />
                      <span className="text-xs text-muted-foreground">FCFA</span>
                      {d.price.trim() === '' && (
                        <span data-testid={`quote-${type}`} className="text-xs italic text-muted-foreground">{t('offers.onQuote')}</span>
                      )}
                    </div>
                  </td>
                  <td className="p-3">
                    <select
                      value={d.priceUnit}
                      onChange={e => patch(type, { priceUnit: e.target.value === 'per_employee_month' ? 'per_employee_month' : 'per_month' })}
                      aria-label={`${t('offers.cols.unit')} ${t(`plans.${type}`)}`}
                      className="rounded-lg border border-input bg-background px-2 py-1.5 text-sm"
                    >
                      <option value="per_month">{t('offers.units.per_month')}</option>
                      <option value="per_employee_month">{t('offers.units.per_employee_month')}</option>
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
