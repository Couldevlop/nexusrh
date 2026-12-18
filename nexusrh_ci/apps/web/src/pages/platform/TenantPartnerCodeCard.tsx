/**
 * Fiche tenant (super_admin) — code partenaire rattaché.
 *
 * Attribution commerciale du tenant à un cabinet ou à un apporteur : aucun
 * accès n'en découle. Le choix se limite aux codes ACTIFS, plus le code déjà
 * rattaché s'il a été désactivé depuis (affiché, jamais renvoyé tel quel :
 * l'enregistrement n'est possible que si la valeur change). L'API revérifie
 * le code (400 si inconnu ou désactivé).
 */
import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Save } from 'lucide-react'
import { api } from '@/lib/api'

interface PartnerCodeOption { id: string; code: string; label: string; isActive: boolean }

interface Props {
  tenantId: string
  partnerCodeId: string | null
}

export function TenantPartnerCodeCard({ tenantId, partnerCodeId }: Props) {
  const { t } = useTranslation('platform')
  const queryClient = useQueryClient()
  const current = partnerCodeId ?? ''
  const [draft, setDraft] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const value = draft ?? current

  const codes = useQuery({
    queryKey: ['platform-leads-codes'],
    queryFn: () => api.get<{ data: PartnerCodeOption[] }>('/platform/leads/partner-codes').then(r => r.data.data),
  })
  const all = codes.data ?? []
  const currentCode = all.find(c => c.id === current) ?? null
  const options = all.filter(c => c.isActive || c.id === current)

  const save = useMutation({
    mutationFn: (next: string) => api.patch(`/platform/tenants/${tenantId}`, { partner_code_id: next || null }),
    onSuccess: () => {
      setDraft(null)
      setSaved(true)
      void queryClient.invalidateQueries({ queryKey: ['tenant', tenantId] })
      void queryClient.invalidateQueries({ queryKey: ['platform-leads-codes'] })
    },
  })

  const label = (c: PartnerCodeOption): string =>
    `${c.code} · ${c.label}${c.isActive ? '' : ` (${t('tenantDetail.partnerCode.inactive')})`}`

  return (
    <div className="rounded-xl border border-border bg-card p-6">
      <h2 className="font-semibold mb-1">{t('tenantDetail.partnerCode.title')}</h2>
      <p className="text-xs text-muted-foreground mb-3">{t('tenantDetail.partnerCode.hint')}</p>
      <p className="text-sm mb-3">
        <span className="text-muted-foreground">{t('tenantDetail.partnerCode.current')} : </span>
        <span className="font-medium" data-testid="partner-code-current">
          {currentCode ? label(currentCode) : current ? current : t('tenantDetail.partnerCode.none')}
        </span>
      </p>
      {codes.isError && (
        <p className="text-sm text-destructive mb-3">{t('tenantDetail.partnerCode.loadError')}</p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <select
          aria-label={t('tenantDetail.partnerCode.title')}
          value={value}
          onChange={(e) => { setSaved(false); save.reset(); setDraft(e.target.value) }}
          disabled={save.isPending || codes.isLoading}
          className="rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-50">
          <option value="">{t('tenantDetail.partnerCode.none')}</option>
          {options.map(c => <option key={c.id} value={c.id}>{label(c)}</option>)}
        </select>
        <button
          type="button"
          onClick={() => save.mutate(value)}
          disabled={save.isPending || value === current}
          className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50">
          <Save className="h-4 w-4" />
          {save.isPending ? t('tenantDetail.partnerCode.saving') : t('tenantDetail.partnerCode.save')}
        </button>
        {saved && draft === null && (
          <span role="status" className="text-sm font-medium text-green-700">{t('tenantDetail.partnerCode.saved')}</span>
        )}
        {save.isError && (
          <span role="alert" className="text-sm font-medium text-destructive">{t('tenantDetail.partnerCode.error')}</span>
        )}
      </div>
    </div>
  )
}
