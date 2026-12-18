import { useEffect, useState } from 'react'
import { useQuery, useMutation, type QueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '@/lib/api'

// Candidatures et loi CI n° 2013-450 (art. 16, 28, 43) : durée de conservation
// des candidatures non retenues (purgées chaque nuit au-delà) et contact
// « données personnelles » affiché aux candidats sur la page carrières.
interface RecruitmentPrivacyView {
  retentionMonths: number
  isDefault: boolean
  contactEmail: string | null
  defaultMonths: number
  minMonths: number
  maxMonths: number
}

export default function RecruitmentPrivacyCard({ qc }: { qc: QueryClient }) {
  const { t } = useTranslation('settings')
  const { data } = useQuery<{ data: RecruitmentPrivacyView }>({
    queryKey: ['settings-recruitment-privacy'],
    queryFn: () => api.get('/settings/recruitment-privacy').then(r => r.data as { data: RecruitmentPrivacyView }),
  })
  const [months, setMonths] = useState('')
  const [contact, setContact] = useState('')
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    if (!data?.data) return
    setMonths(String(data.data.retentionMonths))
    setContact(data.data.contactEmail ?? '')
  }, [data])

  const save = useMutation({
    mutationFn: (body: { retentionMonths: number | null; contactEmail: string | null }) =>
      api.put('/settings/recruitment-privacy', body),
    onSuccess: () => {
      setSaved(true)
      void qc.invalidateQueries({ queryKey: ['settings-recruitment-privacy'] })
    },
  })

  const view = data?.data
  if (!view) return null

  const inputCls = 'w-full min-w-0 rounded-lg border border-input bg-background px-2 py-1 text-sm outline-none focus:ring-2 focus:ring-ring'
  const apiError = (save.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error
  const parsedMonths = Number(months)
  const monthsValid = Number.isInteger(parsedMonths) && parsedMonths >= view.minMonths && parsedMonths <= view.maxMonths

  return (
    <div className="rounded-xl border border-border bg-card p-4 space-y-3">
      <div>
        <h3 className="font-semibold text-sm">{t('recruitmentPrivacy.title')}</h3>
        <p className="text-xs text-muted-foreground mt-0.5">{t('recruitmentPrivacy.intro', { count: view.defaultMonths })}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">{t('recruitmentPrivacy.retention')}</span>
          <input
            type="number" min={view.minMonths} max={view.maxMonths} value={months}
            onChange={e => { setSaved(false); setMonths(e.target.value) }}
            className={inputCls}
          />
          <span className="mt-0.5 block text-[11px] text-muted-foreground">
            {t('recruitmentPrivacy.retentionHint', { min: view.minMonths, max: view.maxMonths })}
          </span>
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">{t('recruitmentPrivacy.contact')}</span>
          <input
            type="email" value={contact} placeholder="dpo@entreprise.ci"
            onChange={e => { setSaved(false); setContact(e.target.value) }}
            className={inputCls}
          />
          <span className="mt-0.5 block text-[11px] text-muted-foreground">{t('recruitmentPrivacy.contactHint')}</span>
        </label>
      </div>
      {apiError && <p className="text-xs text-red-600">{apiError}</p>}
      {saved && <p className="text-xs text-emerald-700">{t('recruitmentPrivacy.saved')}</p>}
      <div className="flex justify-end gap-2">
        <button
          type="button" disabled={save.isPending}
          onClick={() => save.mutate({ retentionMonths: null, contactEmail: contact.trim() || null })}
          className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50">
          {t('recruitmentPrivacy.resetDefault', { count: view.defaultMonths })}
        </button>
        <button
          type="button" disabled={save.isPending || !monthsValid}
          onClick={() => save.mutate({ retentionMonths: parsedMonths, contactEmail: contact.trim() || null })}
          className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50">
          {t('recruitmentPrivacy.save')}
        </button>
      </div>
    </div>
  )
}
