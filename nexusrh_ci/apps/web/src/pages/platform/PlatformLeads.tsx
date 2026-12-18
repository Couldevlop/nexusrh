/**
 * « Demandes et inscriptions » — portail super_admin (/platform/leads).
 *
 * Trois onglets : inscriptions en ligne (essais), demandes de démonstration et
 * codes partenaires. Les droits sont vérifiés côté API (super_admin) ; cette
 * page n'est montée que sous PlatformGuard.
 */
import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { Loader2 } from 'lucide-react'
import { api } from '@/lib/api'

type Tab = 'signups' | 'demos' | 'codes'

interface Signup {
  id: string; company: string; countryCode: string; city: string; headcount: string
  firstName: string; lastName: string; email: string; phone: string | null; plan: string | null
  partnerCodeRaw: string | null; partnerCode: string | null; partnerLabel: string | null
  status: 'email_pending' | 'provisioning' | 'created' | 'rejected' | 'abandoned'
  tenantId: string | null; tenantSlug: string | null
  createdAt: string; confirmedAt: string | null; contactedAt: string | null
}
interface Demo {
  id: string; fullName: string; company: string; email: string; phone: string | null
  headcount: string | null; message: string | null; plan: string | null
  createdAt: string; contactedAt: string | null
}
interface PartnerCode {
  id: string; code: string; label: string; agencyId: string | null; agencyName: string | null
  referrerName: string | null; referrerEmail: string | null; isActive: boolean
  tenantsCount: number; signupsCount: number
}
interface Agency { id: string; name: string }

const STATUS_STYLE: Record<Signup['status'], string> = {
  email_pending: 'bg-amber-50 text-amber-700',
  provisioning: 'bg-blue-50 text-blue-700',
  created: 'bg-emerald-50 text-emerald-700',
  rejected: 'bg-slate-100 text-slate-600',
  abandoned: 'bg-red-50 text-red-700',
}

function fmtDate(iso: string | null, lang: string): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString(lang.startsWith('en') ? 'en-GB' : 'fr-FR')
}

const th = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-500'
const td = 'px-3 py-2 align-top text-sm text-slate-700'

export default function PlatformLeads() {
  const { t, i18n } = useTranslation('signup')
  const qc = useQueryClient()
  const [tab, setTab] = useState<Tab>('signups')
  const [error, setError] = useState<string | null>(null)

  const signups = useQuery({
    queryKey: ['platform-leads-signups'],
    queryFn: () => api.get<{ data: Signup[] }>('/platform/leads/signups').then(r => r.data.data),
    enabled: tab === 'signups',
  })
  const demos = useQuery({
    queryKey: ['platform-leads-demos'],
    queryFn: () => api.get<{ data: Demo[] }>('/platform/leads/demos').then(r => r.data.data),
    enabled: tab === 'demos',
  })
  const codes = useQuery({
    queryKey: ['platform-leads-codes'],
    queryFn: () => api.get<{ data: PartnerCode[] }>('/platform/leads/partner-codes').then(r => r.data.data),
    enabled: tab === 'codes',
  })
  const agencies = useQuery({
    queryKey: ['platform-leads-agencies'],
    queryFn: () => api.get<{ data: Agency[] }>('/agency/agencies?limit=200').then(r => r.data.data),
    enabled: tab === 'codes',
  })

  const contacted = useMutation({
    mutationFn: (v: { kind: 'signups' | 'demos'; id: string; contacted: boolean }) =>
      api.patch(`/platform/leads/${v.kind}/${v.id}`, { contacted: v.contacted }),
    onSuccess: (_r, v) => {
      setError(null)
      void qc.invalidateQueries({ queryKey: [v.kind === 'signups' ? 'platform-leads-signups' : 'platform-leads-demos'] })
    },
    onError: () => setError(t('leads.updateError')),
  })

  const EMPTY_CODE = { code: '', label: '', agencyId: '', referrerName: '', referrerEmail: '' }
  const [codeForm, setCodeForm] = useState({ ...EMPTY_CODE })
  const [codeMsg, setCodeMsg] = useState<string | null>(null)
  const createCode = useMutation({
    mutationFn: () => api.post('/platform/leads/partner-codes', {
      code: codeForm.code.trim(), label: codeForm.label.trim(),
      agencyId: codeForm.agencyId || null,
      referrerName: codeForm.referrerName.trim() || null,
      referrerEmail: codeForm.referrerEmail.trim() || null,
    }),
    onSuccess: () => {
      setCodeForm({ ...EMPTY_CODE })
      setCodeMsg(t('leads.created'))
      void qc.invalidateQueries({ queryKey: ['platform-leads-codes'] })
    },
    onError: () => setCodeMsg(t('leads.createError')),
  })
  const toggleCode = useMutation({
    mutationFn: (v: { id: string; isActive: boolean }) => api.patch(`/platform/leads/partner-codes/${v.id}`, { isActive: v.isActive }),
    onSuccess: () => { setError(null); void qc.invalidateQueries({ queryKey: ['platform-leads-codes'] }) },
    onError: () => setError(t('leads.updateError')),
  })

  const lang = i18n.language ?? 'fr'

  const contactedCell = (kind: 'signups' | 'demos', id: string, at: string | null) => (
    <div className="flex flex-col items-start gap-1">
      {at && <span className="text-xs text-emerald-700">{t('leads.contactedOn', { date: fmtDate(at, lang) })}</span>}
      <button type="button" disabled={contacted.isPending}
        onClick={() => contacted.mutate({ kind, id, contacted: !at })}
        className="text-xs font-semibold text-orange-700 hover:underline disabled:opacity-50">
        {at ? t('leads.unmarkContacted') : t('leads.markContacted')}
      </button>
    </div>
  )

  const state = (q: { isLoading: boolean; isError: boolean }, len: number | undefined) => {
    if (q.isLoading) return <div className="flex justify-center p-8"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></div>
    if (q.isError) return <p className="p-6 text-sm text-red-600">{t('leads.loadError')}</p>
    if (!len) return <p className="p-6 text-sm text-slate-500">{t('leads.empty')}</p>
    return null
  }

  const input = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-orange-500 focus:outline-none'

  return (
    <div className="p-6 space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">{t('leads.title')}</h1>
        <p className="text-sm text-slate-500">{t('leads.subtitle')}</p>
      </div>

      <div role="tablist" className="flex gap-2 border-b border-slate-200">
        {(['signups', 'demos', 'codes'] as const).map(k => (
          <button key={k} role="tab" aria-selected={tab === k} type="button" onClick={() => setTab(k)}
            className={`px-4 py-2 text-sm font-semibold ${tab === k ? 'border-b-2 border-orange-600 text-orange-700' : 'text-slate-500 hover:text-slate-800'}`}>
            {t(`leads.tabs.${k}`)}
          </button>
        ))}
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-4 py-2 text-sm text-red-700">{error}</p>}

      {tab === 'signups' && (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          {state(signups, signups.data?.length) ?? (
            <table className="w-full">
              <thead className="bg-slate-50"><tr>
                <th className={th}>{t('leads.cols.date')}</th><th className={th}>{t('leads.cols.company')}</th>
                <th className={th}>{t('leads.cols.contact')}</th><th className={th}>{t('leads.cols.country')}</th>
                <th className={th}>{t('leads.cols.headcount')}</th><th className={th}>{t('leads.cols.plan')}</th>
                <th className={th}>{t('leads.cols.partner')}</th><th className={th}>{t('leads.cols.status')}</th>
                <th className={th}>{t('leads.cols.tenant')}</th><th className={th}>{t('leads.cols.contacted')}</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {signups.data?.map(s => (
                  <tr key={s.id}>
                    <td className={td}>{fmtDate(s.createdAt, lang)}</td>
                    <td className={td}><span className="font-semibold">{s.company}</span><br /><span className="text-xs text-slate-500">{s.city}</span></td>
                    <td className={td}>{s.firstName} {s.lastName}<br /><span className="text-xs text-slate-500">{s.email}{s.phone ? ` · ${s.phone}` : ''}</span></td>
                    <td className={td}>{t(`countries.${s.countryCode}`, { defaultValue: s.countryCode })}</td>
                    <td className={td}>{s.headcount}</td>
                    <td className={td}>{s.plan ? t(`form.planNames.${s.plan}`, { defaultValue: s.plan }) : '—'}</td>
                    <td className={td}>
                      {s.partnerCode
                        ? <><span className="font-mono">{s.partnerCode}</span><br /><span className="text-xs text-slate-500">{s.partnerLabel}</span></>
                        : s.partnerCodeRaw
                          ? <span className="font-mono text-slate-500">{s.partnerCodeRaw} <span className="text-xs">({t('leads.unknownCode')})</span></span>
                          : '—'}
                    </td>
                    <td className={td}><span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_STYLE[s.status]}`}>{t(`leads.status.${s.status}`)}</span></td>
                    <td className={td}>{s.tenantId ? <Link to={`/platform/tenants/${s.tenantId}`} className="text-orange-700 hover:underline">{s.tenantSlug ?? '→'}</Link> : '—'}</td>
                    <td className={td}>{contactedCell('signups', s.id, s.contactedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === 'demos' && (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          {state(demos, demos.data?.length) ?? (
            <table className="w-full">
              <thead className="bg-slate-50"><tr>
                <th className={th}>{t('leads.cols.date')}</th><th className={th}>{t('leads.cols.company')}</th>
                <th className={th}>{t('leads.cols.contact')}</th><th className={th}>{t('leads.cols.headcount')}</th>
                <th className={th}>{t('leads.cols.plan')}</th><th className={th}>{t('leads.cols.message')}</th>
                <th className={th}>{t('leads.cols.contacted')}</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {demos.data?.map(d => (
                  <tr key={d.id}>
                    <td className={td}>{fmtDate(d.createdAt, lang)}</td>
                    <td className={td}><span className="font-semibold">{d.company}</span></td>
                    <td className={td}>{d.fullName}<br /><span className="text-xs text-slate-500">{d.email}{d.phone ? ` · ${d.phone}` : ''}</span></td>
                    <td className={td}>{d.headcount ?? '—'}</td>
                    <td className={td}>{d.plan ? t(`form.planNames.${d.plan}`, { defaultValue: d.plan }) : '—'}</td>
                    <td className={`${td} max-w-xs whitespace-pre-wrap`}>{d.message ?? '—'}</td>
                    <td className={td}>{contactedCell('demos', d.id, d.contactedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === 'codes' && (
        <div className="space-y-5">
          <p className="text-sm text-slate-500">{t('leads.noCommission')}</p>
          <form className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-3 max-w-5xl"
            onSubmit={e => { e.preventDefault(); setCodeMsg(null); createCode.mutate() }}>
            <h2 className="sm:col-span-2 lg:col-span-3 text-sm font-semibold text-slate-800">{t('leads.newCode')}</h2>
            <label className="text-xs text-slate-600">{t('leads.fields.code')}
              <input className={input} value={codeForm.code} maxLength={32} required
                onChange={e => setCodeForm(f => ({ ...f, code: e.target.value.toUpperCase() }))} />
            </label>
            <label className="text-xs text-slate-600">{t('leads.fields.label')}
              <input className={input} value={codeForm.label} maxLength={160} required
                onChange={e => setCodeForm(f => ({ ...f, label: e.target.value }))} />
            </label>
            <label className="text-xs text-slate-600">{t('leads.fields.agency')}
              <select className={input} value={codeForm.agencyId} onChange={e => setCodeForm(f => ({ ...f, agencyId: e.target.value }))}>
                <option value="">{t('leads.fields.noAgency')}</option>
                {agencies.data?.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </label>
            <label className="text-xs text-slate-600">{t('leads.fields.referrerName')}
              <input className={input} value={codeForm.referrerName} maxLength={160}
                onChange={e => setCodeForm(f => ({ ...f, referrerName: e.target.value }))} />
            </label>
            <label className="text-xs text-slate-600">{t('leads.fields.referrerEmail')}
              <input type="email" className={input} value={codeForm.referrerEmail} maxLength={254}
                onChange={e => setCodeForm(f => ({ ...f, referrerEmail: e.target.value }))} />
            </label>
            <div className="flex items-end gap-3">
              <button type="submit" disabled={createCode.isPending}
                className="rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-700 disabled:opacity-50">
                {t('leads.create')}
              </button>
              {codeMsg && <span role="status" className="text-xs text-slate-600">{codeMsg}</span>}
            </div>
          </form>

          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            {state(codes, codes.data?.length) ?? (
              <table className="w-full">
                <thead className="bg-slate-50"><tr>
                  <th className={th}>{t('leads.cols.code')}</th><th className={th}>{t('leads.cols.label')}</th>
                  <th className={th}>{t('leads.cols.owner')}</th><th className={th}>{t('leads.cols.usage')}</th>
                  <th className={th}>{t('leads.cols.active')}</th>
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {codes.data?.map(c => (
                    <tr key={c.id}>
                      <td className={`${td} font-mono`}>{c.code}</td>
                      <td className={td}>{c.label}</td>
                      <td className={td}>
                        {c.agencyName ?? t('leads.freeReferrer')}
                        {(c.referrerName || c.referrerEmail) && <><br /><span className="text-xs text-slate-500">{[c.referrerName, c.referrerEmail].filter(Boolean).join(' · ')}</span></>}
                      </td>
                      <td className={td}>{c.tenantsCount} / {c.signupsCount}</td>
                      <td className={td}>
                        <button type="button" disabled={toggleCode.isPending}
                          onClick={() => toggleCode.mutate({ id: c.id, isActive: !c.isActive })}
                          className={`rounded-full px-2 py-0.5 text-xs font-semibold ${c.isActive ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                          {c.isActive ? t('leads.deactivate') : t('leads.activate')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
