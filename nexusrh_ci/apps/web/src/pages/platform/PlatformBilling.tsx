import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2, FileText } from 'lucide-react'
import { api, formatFCFA } from '@/lib/api'
import { Modal, Notice, type Msg } from './billing-ui'
import { BTN, BTN_PRIMARY, INPUT } from './billing-styles'
import FneTab from './FneTab'
import SalesJournalTab from './SalesJournalTab'

type Tab = 'invoices' | 'subscriptions' | 'fne' | 'sales' | 'alerts' | 'settings'
type InvoiceFilter = 'due' | 'paid' | 'cancelled' | 'all'

interface Invoice {
  id: string
  number: string
  kind: string
  tenantId: string
  tenantName: string
  dueDate: string
  amountFcfa: number
  status: string
  paidFcfa: number
}

interface Subscription {
  tenantId: string
  tenantName: string
  tenantPlanType: string | null
  billingEnabled: boolean
  planType: string | null
  negotiatedPriceFcfa: number | null
  cycle: 'annual' | 'quarterly'
  state: string
  billingEmail: string | null
  billingNcc: string | null
  billingPhone: string | null
  billingTemplate: string
  balanceDueFcfa: number
}

interface BillingAlert {
  id: string
  tenantName: string | null
  kind: string
  message: string
  createdAt: string
}

interface BillingSettings {
  rccm: string | null
  ncc: string | null
  bankName: string | null
  accountHolder: string | null
  rib: string | null
  iban: string | null
  swift: string | null
  taxMention: string | null
  certificationNote: string | null
  quarterlySurchargePct: number
  issueDaysBefore: number
  trialIssueDaysBefore: number
  reminderBeforeDays: number
  reminderAfterDays: number
  lockGraceDays: number
}

const todayIso = (): string => new Date().toISOString().slice(0, 10)

function errorReason(err: unknown): string | undefined {
  return (err as { response?: { data?: { reason?: string } } })?.response?.data?.reason
}

/** Entier saisi (espaces, dont insécables, ignorés) ; null si vide ou invalide. */
function parseInteger(raw: string): number | null {
  const cleaned = raw.replace(/[\s\u00a0\u202f]/g, '')
  return /^\d{1,10}$/.test(cleaned) ? Number(cleaned) : null
}

export default function PlatformBilling() {
  const { t } = useTranslation('platform')
  const [tab, setTab] = useState<Tab>('invoices')
  const tabs: Tab[] = ['invoices', 'subscriptions', 'fne', 'sales', 'alerts', 'settings']
  return (
    <div className="p-6 space-y-5">
      <h1 className="text-2xl font-bold text-slate-900">{t('billing.title')}</h1>
      <div className="flex gap-1 border-b border-slate-200">
        {tabs.map(k => (
          <button
            key={k}
            data-testid={`tab-${k}`}
            onClick={() => setTab(k)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px ${tab === k ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}
          >
            {t(`billing.tabs.${k}`)}
          </button>
        ))}
      </div>
      {tab === 'invoices' && <InvoicesTab />}
      {tab === 'subscriptions' && <SubscriptionsTab />}
      {tab === 'fne' && <FneTab />}
      {tab === 'sales' && <SalesJournalTab />}
      {tab === 'alerts' && <AlertsTab />}
      {tab === 'settings' && <SettingsTab />}
    </div>
  )
}

// ── Factures ────────────────────────────────────────────────────────────────
function InvoicesTab() {
  const { t } = useTranslation('platform')
  const qc = useQueryClient()
  const [status, setStatus] = useState<InvoiceFilter>('due')
  const [q, setQ] = useState('')
  const [paying, setPaying] = useState<Invoice | null>(null)
  const [amount, setAmount] = useState('')
  const [receivedOn, setReceivedOn] = useState(todayIso())
  const [note, setNote] = useState('')
  const [crediting, setCrediting] = useState<Invoice | null>(null)
  const [message, setMessage] = useState<Msg | null>(null)

  const { data, isLoading, isError } = useQuery<Invoice[]>({
    queryKey: ['platform-billing-invoices', status, q],
    queryFn: () => {
      const params = new URLSearchParams({ status })
      if (q.trim() !== '') params.set('q', q.trim())
      return api.get(`/platform/billing/invoices?${params.toString()}`).then(r => r.data)
    },
  })

  function refresh() {
    void qc.invalidateQueries({ queryKey: ['platform-billing-invoices'] })
    void qc.invalidateQueries({ queryKey: ['platform-billing-subscriptions'] })
  }

  const pay = useMutation({
    mutationFn: (vars: { id: string; amountFcfa: number; receivedOn: string; note: string }) =>
      api.post(`/platform/billing/invoices/${vars.id}/payments`, {
        amountFcfa: vars.amountFcfa, receivedOn: vars.receivedOn, ...(vars.note ? { note: vars.note } : {}),
      }),
    onSuccess: () => { setPaying(null); setMessage({ ok: true, text: t('billing.invoices.paymentSaved') }); refresh() },
    onError: () => setMessage({ ok: false, text: t('billing.invoices.paymentFailed') }),
  })

  const credit = useMutation({
    mutationFn: (id: string) => api.post(`/platform/billing/invoices/${id}/credit-note`),
    onSuccess: () => { setCrediting(null); setMessage({ ok: true, text: t('billing.invoices.creditSaved') }); refresh() },
    onError: () => { setCrediting(null); setMessage({ ok: false, text: t('billing.invoices.creditFailed') }) },
  })

  function openPay(inv: Invoice) {
    setPaying(inv)
    setAmount(String(Math.max(0, inv.amountFcfa - inv.paidFcfa)))
    setReceivedOn(todayIso())
    setNote('')
    setMessage(null)
  }

  async function openPdf(inv: Invoice) {
    try {
      const res = await api.get(`/platform/billing/invoices/${inv.id}/pdf`, { responseType: 'blob' })
      const url = URL.createObjectURL(new Blob([res.data as BlobPart], { type: 'application/pdf' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${inv.number}.pdf`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (err) {
      const pending = (err as { response?: { status?: number } }).response?.status === 409
      setMessage({ ok: false, text: t(pending ? 'billing.invoices.pdfPending' : 'billing.invoices.pdfFailed') })
    }
  }

  const amountValue = parseInteger(amount)
  const today = todayIso()

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3">
        <select data-testid="invoice-status" className={`${INPUT} max-w-[200px]`} value={status} onChange={e => setStatus(e.target.value as InvoiceFilter)}>
          {(['due', 'paid', 'cancelled', 'all'] as const).map(s => <option key={s} value={s}>{t(`billing.invoices.status.${s}`)}</option>)}
        </select>
        <input data-testid="invoice-search" className={`${INPUT} max-w-xs`} value={q} onChange={e => setQ(e.target.value)} placeholder={t('billing.invoices.search')} />
      </div>
      <Notice message={message} />
      {isLoading && <Loader2 className="h-5 w-5 animate-spin text-slate-400" />}
      {isError && <p className="text-sm text-red-600">{t('billing.loadFailed')}</p>}
      {data && (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">{t('billing.invoices.number')}</th>
                <th className="px-3 py-2">{t('billing.invoices.client')}</th>
                <th className="px-3 py-2 text-right">{t('billing.invoices.amount')}</th>
                <th className="px-3 py-2 text-right">{t('billing.invoices.paid')}</th>
                <th className="px-3 py-2">{t('billing.invoices.dueDate')}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {data.length === 0 && <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-400">{t('billing.invoices.empty')}</td></tr>}
              {data.map(inv => {
                const overdue = inv.kind === 'invoice' && inv.status === 'due' && inv.dueDate < today
                const payable = inv.kind === 'invoice' && inv.status !== 'cancelled'
                return (
                  <tr key={inv.id} data-testid={`invoice-row-${inv.id}`} className="border-t border-slate-100">
                    <td className="px-3 py-2 font-mono text-xs">{inv.number}</td>
                    <td className="px-3 py-2">{inv.tenantName}</td>
                    <td className="px-3 py-2 text-right">{formatFCFA(inv.amountFcfa)}</td>
                    <td className="px-3 py-2 text-right">{formatFCFA(inv.paidFcfa)}</td>
                    <td className={`px-3 py-2 ${overdue ? 'font-semibold text-red-600' : ''}`} data-overdue={overdue ? 'true' : 'false'}>{inv.dueDate}</td>
                    <td className="px-3 py-2 whitespace-nowrap text-right space-x-1">
                      {payable && inv.status === 'due' && (
                        <button data-testid={`invoice-pay-${inv.id}`} className={BTN} onClick={() => openPay(inv)}>{t('billing.invoices.pay')}</button>
                      )}
                      {payable && (
                        <button data-testid={`invoice-credit-${inv.id}`} className={BTN} disabled={inv.paidFcfa > 0} onClick={() => { setCrediting(inv); setMessage(null) }}>{t('billing.invoices.creditNote')}</button>
                      )}
                      <button data-testid={`invoice-pdf-${inv.id}`} className={BTN} onClick={() => void openPdf(inv)}>
                        <FileText className="inline h-3 w-3 mr-1" />{t('billing.invoices.pdf')}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {paying && (
        <Modal title={`${t('billing.invoices.payTitle')} — ${paying.number}`} onClose={() => setPaying(null)}>
          <label className="block text-sm">{t('billing.invoices.payAmount')}
            <input data-testid="pay-amount" className={INPUT} value={amount} onChange={e => setAmount(e.target.value)} inputMode="numeric" />
          </label>
          <label className="block text-sm">{t('billing.invoices.payDate')}
            <input data-testid="pay-date" type="date" className={INPUT} value={receivedOn} onChange={e => setReceivedOn(e.target.value)} />
          </label>
          <label className="block text-sm">{t('billing.invoices.payNote')}
            <input data-testid="pay-note" className={INPUT} value={note} onChange={e => setNote(e.target.value)} maxLength={500} />
          </label>
          <div className="flex justify-end gap-2">
            <button className={BTN} onClick={() => setPaying(null)}>{t('billing.cancel')}</button>
            <button
              data-testid="pay-confirm"
              className={BTN_PRIMARY}
              disabled={pay.isPending || amountValue === null || amountValue <= 0 || receivedOn === ''}
              onClick={() => { if (amountValue !== null) pay.mutate({ id: paying.id, amountFcfa: amountValue, receivedOn, note: note.trim() }) }}
            >
              {t('billing.invoices.payConfirm')}
            </button>
          </div>
        </Modal>
      )}

      {crediting && (
        <Modal title={`${t('billing.invoices.creditTitle')} — ${crediting.number}`} onClose={() => setCrediting(null)}>
          <p className="text-sm text-slate-600">{t('billing.invoices.creditConfirmText')}</p>
          <div className="flex justify-end gap-2">
            <button className={BTN} onClick={() => setCrediting(null)}>{t('billing.cancel')}</button>
            <button data-testid="credit-confirm" className={BTN_PRIMARY} disabled={credit.isPending} onClick={() => credit.mutate(crediting.id)}>{t('billing.invoices.creditConfirm')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}

// ── Abonnements ─────────────────────────────────────────────────────────────
interface SubDraft {
  billingEnabled: boolean
  cycle: 'annual' | 'quarterly'
  billingEmail: string
  negotiatedPrice: string
  publicSector: boolean
  ncc: string
  phone: string
  template: string
}

const REASON_KEYS: Record<string, string> = {
  no_price: 'noPrice',
  zero_amount: 'zeroAmount',
  already_active: 'alreadyActive',
  nothing_to_reissue: 'nothingToReissue',
  not_active: 'notActive',
  not_reissuable: 'notReissuable',
}

function SubscriptionsTab() {
  const { t } = useTranslation('platform')
  const qc = useQueryClient()
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<SubDraft | null>(null)
  const [results, setResults] = useState<Record<string, Msg>>({})
  const [formError, setFormError] = useState<string | null>(null)

  const { data, isLoading, isError } = useQuery<Subscription[]>({
    queryKey: ['platform-billing-subscriptions'],
    queryFn: () => api.get('/platform/billing/subscriptions').then(r => r.data),
  })

  function refresh() {
    void qc.invalidateQueries({ queryKey: ['platform-billing-subscriptions'] })
    void qc.invalidateQueries({ queryKey: ['platform-billing-invoices'] })
  }

  function close() { setEditing(null); setDraft(null); setFormError(null) }

  const save = useMutation({
    mutationFn: (vars: { tenantId: string; body: Record<string, unknown> }) =>
      api.put(`/platform/billing/subscriptions/${vars.tenantId}`, vars.body),
    onSuccess: () => { close(); refresh() },
    onError: () => setFormError(t('billing.subscriptions.saveFailed')),
  })

  async function run(tenantId: string, action: 'activate' | 'reissue') {
    try {
      const res = await api.post(`/platform/billing/subscriptions/${tenantId}/${action}`)
      const number = (res.data as { invoice?: { number?: string } } | undefined)?.invoice?.number ?? ''
      const label = t(action === 'activate' ? 'billing.subscriptions.issued' : 'billing.subscriptions.reissued')
      setResults(prev => ({ ...prev, [tenantId]: { ok: true, text: `${label} ${number}`.trim() } }))
      refresh()
    } catch (err) {
      const key = REASON_KEYS[errorReason(err) ?? ''] ?? 'actionFailed'
      setResults(prev => ({ ...prev, [tenantId]: { ok: false, text: t(`billing.subscriptions.${key}`) } }))
    }
  }

  function startEdit(s: Subscription) {
    setEditing(s.tenantId)
    setFormError(null)
    setDraft({
      billingEnabled: s.billingEnabled,
      cycle: s.cycle,
      billingEmail: s.billingEmail ?? '',
      negotiatedPrice: s.negotiatedPriceFcfa === null ? '' : String(s.negotiatedPriceFcfa),
      publicSector: s.planType === 'public_sector' || s.tenantPlanType === 'public_sector',
      ncc: s.billingNcc ?? '',
      phone: s.billingPhone ?? '',
      template: s.billingTemplate ?? 'B2B',
    })
  }

  function submit(tenantId: string) {
    if (!draft) return
    const priceRaw = draft.negotiatedPrice.trim()
    const price = priceRaw === '' ? null : parseInteger(priceRaw)
    if (priceRaw !== '' && price === null) { setFormError(t('billing.subscriptions.invalidPrice')); return }
    const email = draft.billingEmail.trim()
    // Mêmes règles que l'API (saisie imposée par la DGI) ; les espaces sont tolérés.
    const ncc = draft.ncc.replace(/\s/g, '').toUpperCase()
    const phone = draft.phone.replace(/[\s.-]/g, '').replace(/^(\+|00)225/, '')
    if (ncc !== '' && !/^\d{7}[A-Z]$/.test(ncc)) { setFormError(t('billing.subscriptions.invalidNcc')); return }
    if (phone !== '' && !/^(01|05|07|21|25|27)\d{8}$/.test(phone)) { setFormError(t('billing.subscriptions.invalidPhone')); return }
    save.mutate({
      tenantId,
      body: {
        billingEnabled: draft.billingEnabled, cycle: draft.cycle, billingEmail: email === '' ? null : email,
        negotiatedPriceFcfa: price, publicSector: draft.publicSector,
        billingTemplate: draft.template, billingNcc: ncc === '' ? null : ncc, billingPhone: phone === '' ? null : phone,
      },
    })
  }

  if (isLoading) return <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
  if (isError || !data) return <p className="text-sm text-red-600">{t('billing.loadFailed')}</p>

  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
          <tr>
            <th className="px-3 py-2">{t('billing.subscriptions.tenant')}</th>
            <th className="px-3 py-2">{t('billing.subscriptions.plan')}</th>
            <th className="px-3 py-2">{t('billing.subscriptions.cycle')}</th>
            <th className="px-3 py-2">{t('billing.subscriptions.state')}</th>
            <th className="px-3 py-2 text-right">{t('billing.subscriptions.balance')}</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {data.map(s => (
            <tr key={s.tenantId} className="border-t border-slate-100 align-top">
              <td className="px-3 py-2 font-medium">{s.tenantName}</td>
              <td className="px-3 py-2">{s.planType ?? s.tenantPlanType ?? '—'}</td>
              <td className="px-3 py-2">{t(`billing.subscriptions.cycles.${s.cycle}`)}</td>
              <td className="px-3 py-2">{s.billingEnabled ? t(`billing.subscriptions.states.${s.state}`) : t('billing.subscriptions.disabled')}</td>
              <td className="px-3 py-2 text-right">{formatFCFA(s.balanceDueFcfa)}</td>
              <td className="px-3 py-2 whitespace-nowrap text-right space-x-1">
                <button data-testid={`sub-edit-${s.tenantId}`} className={BTN} onClick={() => startEdit(s)}>{t('billing.subscriptions.edit')}</button>
                {s.billingEnabled && s.state === 'pending' && (
                  <button data-testid={`sub-activate-${s.tenantId}`} className={BTN} onClick={() => void run(s.tenantId, 'activate')}>{t('billing.subscriptions.activate')}</button>
                )}
                {s.billingEnabled && s.state !== 'pending' && (
                  <button data-testid={`sub-reissue-${s.tenantId}`} className={BTN} onClick={() => void run(s.tenantId, 'reissue')}>{t('billing.subscriptions.reissue')}</button>
                )}
                {results[s.tenantId] && (
                  <span data-testid={`activate-result-${s.tenantId}`} className={`block text-xs ${results[s.tenantId]?.ok ? 'text-green-700' : 'text-red-600'}`}>{results[s.tenantId]?.text}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing && draft && (
        <Modal title={t('billing.subscriptions.editTitle')} onClose={close}>
          <label className="flex items-center gap-2 text-sm">
            <input data-testid="sub-enabled" type="checkbox" checked={draft.billingEnabled} onChange={e => setDraft({ ...draft, billingEnabled: e.target.checked })} />
            {t('billing.subscriptions.billingEnabled')}
          </label>
          <label className="block text-sm">{t('billing.subscriptions.cycle')}
            <select data-testid="sub-cycle" className={INPUT} value={draft.cycle} onChange={e => setDraft({ ...draft, cycle: e.target.value === 'quarterly' ? 'quarterly' : 'annual' })}>
              <option value="annual">{t('billing.subscriptions.cycles.annual')}</option>
              <option value="quarterly">{t('billing.subscriptions.cycles.quarterly')}</option>
            </select>
          </label>
          <label className="block text-sm">{t('billing.subscriptions.email')}
            <input data-testid="sub-email" type="email" className={INPUT} value={draft.billingEmail} onChange={e => setDraft({ ...draft, billingEmail: e.target.value })} />
          </label>
          <label className="block text-sm">{t('billing.subscriptions.negotiatedPrice')}
            <input data-testid="sub-price" className={INPUT} inputMode="numeric" value={draft.negotiatedPrice} onChange={e => setDraft({ ...draft, negotiatedPrice: e.target.value })} />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input data-testid="sub-public" type="checkbox" checked={draft.publicSector} onChange={e => setDraft({ ...draft, publicSector: e.target.checked })} />
            {t('billing.subscriptions.publicSector')}
          </label>
          <fieldset className="space-y-3 rounded-md border border-slate-200 p-3">
            <legend className="px-1 text-xs font-medium text-slate-500">{t('billing.subscriptions.fneLegend')}</legend>
            <label className="block text-sm">{t('billing.subscriptions.template')}
              <select data-testid="sub-template" className={INPUT} value={draft.template} onChange={e => setDraft({ ...draft, template: e.target.value })}>
                {(['B2B', 'B2G', 'B2C'] as const).map(k => <option key={k} value={k}>{t(`billing.subscriptions.templates.${k}`)}</option>)}
              </select>
            </label>
            <label className="block text-sm">{t('billing.subscriptions.ncc')}
              <input data-testid="sub-ncc" className={INPUT} placeholder="1234567A" value={draft.ncc} onChange={e => setDraft({ ...draft, ncc: e.target.value })} />
            </label>
            <label className="block text-sm">{t('billing.subscriptions.phone')}
              <input data-testid="sub-phone" className={INPUT} inputMode="tel" placeholder="0700000000" value={draft.phone} onChange={e => setDraft({ ...draft, phone: e.target.value })} />
            </label>
          </fieldset>
          {formError && <p className="text-sm text-red-600">{formError}</p>}
          <div className="flex justify-end gap-2">
            <button className={BTN} onClick={close}>{t('billing.cancel')}</button>
            <button data-testid="sub-save" className={BTN_PRIMARY} disabled={save.isPending} onClick={() => submit(editing)}>{t('billing.save')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}

// ── Alertes ─────────────────────────────────────────────────────────────────
function AlertsTab() {
  const { t } = useTranslation('platform')
  const qc = useQueryClient()
  const { data, isLoading, isError } = useQuery<BillingAlert[]>({
    queryKey: ['platform-billing-alerts'],
    queryFn: () => api.get('/platform/billing/alerts').then(r => r.data),
  })
  const resolve = useMutation({
    mutationFn: (id: string) => api.post(`/platform/billing/alerts/${id}/resolve`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['platform-billing-alerts'] }) },
  })
  if (isLoading) return <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
  if (isError || !data) return <p className="text-sm text-red-600">{t('billing.loadFailed')}</p>
  if (data.length === 0) return <p className="text-sm text-slate-500">{t('billing.alerts.empty')}</p>
  return (
    <ul className="space-y-2">
      {data.map(a => (
        <li key={a.id} data-testid={`alert-${a.id}`} className="flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
          <div className="text-sm">
            <p className="font-medium text-slate-900">{a.tenantName ?? t('billing.alerts.platform')} <span className="text-xs text-slate-500">· {t(`billing.alerts.kinds.${a.kind}`, { defaultValue: a.kind })} · {a.createdAt.slice(0, 10)}</span></p>
            <p className="text-slate-700">{a.message}</p>
          </div>
          <button data-testid={`alert-resolve-${a.id}`} className={BTN} disabled={resolve.isPending} onClick={() => resolve.mutate(a.id)}>{t('billing.alerts.resolve')}</button>
        </li>
      ))}
    </ul>
  )
}

// ── Paramètres ──────────────────────────────────────────────────────────────
type TextField = 'rccm' | 'ncc' | 'bankName' | 'accountHolder' | 'rib' | 'iban' | 'swift' | 'taxMention' | 'certificationNote'
type NumField = 'quarterlySurchargePct' | 'issueDaysBefore' | 'trialIssueDaysBefore' | 'reminderBeforeDays' | 'reminderAfterDays' | 'lockGraceDays'
type TextState = Record<TextField, string>
const TEXT_FIELDS: TextField[] = ['rccm', 'ncc', 'bankName', 'accountHolder', 'rib', 'iban', 'swift', 'taxMention', 'certificationNote']
const NUM_FIELDS: NumField[] = ['quarterlySurchargePct', 'issueDaysBefore', 'trialIssueDaysBefore', 'reminderBeforeDays', 'reminderAfterDays', 'lockGraceDays']

function SettingsTab() {
  const { t } = useTranslation('platform')
  const qc = useQueryClient()
  const [text, setText] = useState<TextState>({} as TextState)
  const [nums, setNums] = useState<Record<NumField, string>>({} as Record<NumField, string>)
  const [message, setMessage] = useState<Msg | null>(null)

  const { data, isLoading, isError } = useQuery<BillingSettings>({
    queryKey: ['platform-billing-settings'],
    queryFn: () => api.get('/platform/billing/settings').then(r => r.data),
  })

  useEffect(() => {
    if (!data) return
    setText(Object.fromEntries(TEXT_FIELDS.map(k => [k, data[k] ?? ''])) as TextState)
    setNums(Object.fromEntries(NUM_FIELDS.map(k => [k, String(data[k] ?? '')])) as Record<NumField, string>)
  }, [data])

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.put('/platform/billing/settings', body),
    onSuccess: () => { setMessage({ ok: true, text: t('billing.settings.saved') }); void qc.invalidateQueries({ queryKey: ['platform-billing-settings'] }) },
    onError: () => setMessage({ ok: false, text: t('billing.settings.saveFailed') }),
  })

  function submit() {
    const body: Record<string, unknown> = {}
    for (const k of TEXT_FIELDS) { const v = (text[k] ?? '').trim(); body[k] = v === '' ? null : v }
    for (const k of NUM_FIELDS) {
      const n = parseInteger(nums[k] ?? '')
      if (n === null) { setMessage({ ok: false, text: t('billing.settings.invalidNumber') }); return }
      body[k] = n
    }
    setMessage(null)
    save.mutate(body)
  }

  if (isLoading) return <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
  if (isError || !data) return <p className="text-sm text-red-600">{t('billing.loadFailed')}</p>

  const sections: Array<[string, TextField[]]> = [
    ['identity', ['rccm', 'ncc']],
    ['bank', ['bankName', 'accountHolder', 'rib', 'iban', 'swift']],
    ['legal', ['taxMention', 'certificationNote']],
  ]

  return (
    <div className="max-w-2xl space-y-6">
      {sections.map(([section, fields]) => (
        <section key={section} className="space-y-3">
          <h2 className="font-semibold text-slate-800">{t(`billing.settings.${section}`)}</h2>
          {fields.map(k => (
            <label key={k} className="block text-sm">{t(`billing.settings.fields.${k}`)}
              <input data-testid={`setting-${k}`} className={INPUT} value={text[k] ?? ''} onChange={e => setText({ ...text, [k]: e.target.value })} />
            </label>
          ))}
        </section>
      ))}
      <section className="space-y-3">
        <h2 className="font-semibold text-slate-800">{t('billing.settings.delays')}</h2>
        {NUM_FIELDS.map(k => (
          <label key={k} className="block text-sm">{t(`billing.settings.fields.${k}`)}
            <input data-testid={`setting-${k}`} className={`${INPUT} max-w-[160px]`} inputMode="numeric" value={nums[k] ?? ''} onChange={e => setNums({ ...nums, [k]: e.target.value })} />
          </label>
        ))}
      </section>
      <Notice message={message} />
      <button data-testid="settings-save" className={BTN_PRIMARY} disabled={save.isPending} onClick={submit}>{t('billing.save')}</button>
    </div>
  )
}
