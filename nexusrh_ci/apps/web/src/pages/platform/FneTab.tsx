/** Facture normalisée électronique (DGI) : réglages, pièces de test, suivi des certifications. */
import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api, formatFCFA } from '@/lib/api'
import { download, financeErrorKey } from '@/components/accounting/finance-api'
import { Modal, Notice, type Msg } from './billing-ui'
import { BTN, BTN_PRIMARY, INPUT } from './billing-styles'

const BASE = '/platform/billing/finance'
type Env = 'TEST' | 'PRODUCTION'

interface Platform {
  url: string | null; hasKey: boolean; pointOfSale: string | null; establishment: string | null
  paymentMethod: 'TRANSFER' | 'DEFERRED'; enabled: boolean; stickerBalance: number | null; stickerWarning: boolean
  testNcc: string | null
}
interface Certification {
  documentId: string; number: string; customer: string; amountFcfa: number; status: string
  errorCode: string | null; errorDetail: string | null; reference: string | null; verificationUrl: string | null
}
interface Specimen {
  id: string; kind: string; label: string; amountFcfa: number; reference: string | null; verificationUrl: string | null
  errorCode: string | null; errorDetail: string | null; createdAt: string
}

export default function FneTab() {
  return (
    <div className="space-y-8">
      <PlatformForm env="TEST" />
      <Specimens />
      <PlatformForm env="PRODUCTION" />
      <Certifications />
    </div>
  )
}

/** Lien fourni par la DGI : affiché seulement si c'est bien une adresse web. */
function Verify({ url }: { url: string | null }) {
  const { t } = useTranslation('platform')
  if (!url || !/^https?:\/\//.test(url)) return null
  return <a className="text-blue-700 underline" href={url} target="_blank" rel="noopener noreferrer">{t('billing.fne.verify')}</a>
}

function Reason({ code, detail }: { code: string | null; detail: string | null }) {
  const { t } = useTranslation('platform')
  if (!code) return null
  const defects = code === 'CUSTOMER_INCOMPLETE' && detail
    ? detail.split(/,\s*/).map(d => t(`billing.fne.defects.${d}`, { defaultValue: d })).join(', ') : detail
  return <p className="text-xs text-red-700">{t(`billing.fne.reasons.${code}`, { defaultValue: t('billing.fne.reasons.default') })}{defects ? ` (${defects})` : ''}</p>
}

function PlatformForm({ env }: { env: Env }) {
  const { t } = useTranslation('platform')
  const { t: ta } = useTranslation('accounting')
  const qc = useQueryClient()
  const [form, setForm] = useState<Platform | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [message, setMessage] = useState<Msg | null>(null)
  const { data, error } = useQuery<Platform>({ queryKey: ['fne', env], queryFn: async () => (await api.get(`${BASE}/platforms/${env}`)).data, retry: false })
  useEffect(() => { if (data) setForm(data) }, [data])
  const save = useMutation({
    mutationFn: async (f: Platform) => (await api.put(`${BASE}/platforms/${env}`, {
      url: f.url ?? '', pointOfSale: f.pointOfSale ?? '', establishment: f.establishment ?? '', paymentMethod: f.paymentMethod, enabled: f.enabled,
      ...(env === 'TEST' ? { testNcc: f.testNcc ?? '' } : {}),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    })).data as Platform,
    onSuccess: (saved) => { qc.setQueryData(['fne', env], saved); setApiKey(''); setMessage({ ok: true, text: t('billing.fne.saved') }) },
    onError: err => setMessage({ ok: false, text: ta(financeErrorKey(err)) }),
  })
  const field = (k: 'url' | 'pointOfSale' | 'establishment' | 'testNcc') => form && (
    <label className="block text-sm">{t(`billing.fne.fields.${k}`)}
      <input data-testid={`fne-${env}-${k}`} className={INPUT} value={form[k] ?? ''} readOnly={k === 'url' && env === 'TEST'}
        onChange={e => setForm({ ...form, [k]: e.target.value })} />
    </label>
  )
  return (
    <section className="max-w-2xl space-y-3">
      <h2 className="font-semibold text-slate-800">{t(`billing.fne.${env}.title`)}</h2>
      <p className="text-sm text-slate-600">{t(`billing.fne.${env}.note`)}</p>
      {error && <Notice message={{ ok: false, text: ta(financeErrorKey(error)) }} />}
      {form && !error && (
        <>
          {field('url')}
          <label className="block text-sm">{t('billing.fne.fields.apiKey')}
            <input data-testid={`fne-${env}-key`} type="password" autoComplete="new-password" className={INPUT} value={apiKey}
              placeholder={form.hasKey ? t('billing.fne.keyKept') : ''} onChange={e => setApiKey(e.target.value)} />
          </label>
          {field('pointOfSale')}
          {field('establishment')}
          {env === 'TEST' && field('testNcc')}
          <label className="block text-sm">{t('billing.fne.fields.paymentMethod')}
            <select className={INPUT} value={form.paymentMethod} onChange={e => setForm({ ...form, paymentMethod: e.target.value === 'DEFERRED' ? 'DEFERRED' : 'TRANSFER' })}>
              {(['TRANSFER', 'DEFERRED'] as const).map(k => <option key={k} value={k}>{t(`billing.fne.payment.${k}`)}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input data-testid={`fne-${env}-enabled`} type="checkbox" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
            {t(`billing.fne.${env}.enable`)}
          </label>
          {form.stickerBalance !== null && (
            <p className={`text-sm ${form.stickerWarning ? 'font-semibold text-red-600' : 'text-slate-600'}`}>{t('billing.fne.stickers', { count: form.stickerBalance })}</p>
          )}
          <Notice message={message} />
          <button data-testid={`fne-${env}-save`} className={BTN_PRIMARY} disabled={save.isPending} onClick={() => { setMessage(null); save.mutate(form) }}>{t('billing.save')}</button>
        </>
      )}
    </section>
  )
}

function Specimens() {
  const { t, i18n } = useTranslation('platform')
  const { t: ta } = useTranslation('accounting')
  const qc = useQueryClient()
  const [message, setMessage] = useState<Msg | null>(null)
  const [slow, setSlow] = useState(false)
  const { data } = useQuery<Specimen[]>({ queryKey: ['fne', 'specimens'], queryFn: async () => (await api.get(`${BASE}/specimens`)).data, retry: false, refetchInterval: slow ? 10_000 : false })
  const run = useMutation({
    mutationFn: async () => (await api.post(`${BASE}/specimens`, undefined, { timeout: 180_000 })).data as Specimen[],
    onSuccess: (out) => {
      const ok = out.every(s => s.reference)
      setMessage({ ok, text: t(ok ? 'billing.fne.specimens.done' : 'billing.fne.specimens.partial') })
    },
    onError: (err) => {
      // Le proxy coupe à 60 s, l'envoi peut en prendre 80 : il se termine quand
      // même côté serveur. On attend donc le résultat au lieu d'annoncer un échec.
      const cut = (err as { response?: { status?: number } }).response?.status === 504
      setSlow(cut)
      setMessage(cut ? { ok: true, text: t('billing.fne.specimens.slow') } : { ok: false, text: ta(financeErrorKey(err)) })
    },
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['fne'] }) },
  })
  const pdf = (s: Specimen) => download(`${BASE}/specimens/${s.id}/pdf`, `specimen-${s.reference ?? s.id}.pdf`)
    .catch(() => setMessage({ ok: false, text: t('billing.invoices.pdfFailed') }))
  if (!data) return null
  return (
    <section className="space-y-3">
      <h2 className="font-semibold text-slate-800">{t('billing.fne.specimens.title')}</h2>
      <p className="max-w-2xl text-sm text-slate-600">{t('billing.fne.specimens.note')}</p>
      <button data-testid="fne-specimens-run" className={BTN_PRIMARY} disabled={run.isPending} onClick={() => { setMessage(null); setSlow(false); run.mutate() }}>
        {t(run.isPending ? 'billing.fne.specimens.running' : 'billing.fne.specimens.run')}
      </button>
      <Notice message={message} />
      <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white empty:hidden">
        {data.map(s => (
          <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
            <div>
              <p>{s.label} · {formatFCFA(s.amountFcfa)} · {new Date(s.createdAt).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' })}</p>
              {s.reference && <p className="font-mono text-xs text-green-700">{s.reference}</p>}
              <Reason code={s.errorCode} detail={s.errorDetail} />
            </div>
            <div className="space-x-2">
              <Verify url={s.verificationUrl} />
              {s.reference && <button className={BTN} onClick={() => void pdf(s)}>{t('billing.invoices.pdf')}</button>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

function Certifications() {
  const { t } = useTranslation('platform')
  const { t: ta } = useTranslation('accounting')
  const qc = useQueryClient()
  const [deciding, setDeciding] = useState<Certification | null>(null)
  const [absent, setAbsent] = useState(false)
  const [reference, setReference] = useState('')
  const [url, setUrl] = useState('')
  const [message, setMessage] = useState<Msg | null>(null)
  const { data } = useQuery<Certification[]>({ queryKey: ['fne', 'certifications'], queryFn: async () => (await api.get(`${BASE}/certifications`)).data, retry: false })
  const decide = useMutation({
    mutationFn: (v: { id: string; action: 'retry' | 'resolve'; body: object }) => api.post(`${BASE}/certifications/${v.id}/${v.action}`, v.body),
    onSuccess: () => { setDeciding(null); setMessage({ ok: true, text: t('billing.fne.saved') }) },
    onError: err => setMessage({ ok: false, text: ta(financeErrorKey(err)) }),
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['fne', 'certifications'] }) },
  })
  if (!data) return null
  const unknown = deciding?.status === 'UNKNOWN'
  return (
    <section className="space-y-3">
      <h2 className="font-semibold text-slate-800">{t('billing.fne.tracking.title')}</h2>
      {!deciding && <Notice message={message} />}
      {data.length === 0 && <p className="text-sm text-slate-500">{t('billing.fne.tracking.empty')}</p>}
      <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white empty:hidden">
        {data.map(c => (
          <li key={c.documentId} data-testid={`fne-doc-${c.documentId}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
            <div>
              <p><span className="font-mono text-xs">{c.number}</span> · {c.customer} · {formatFCFA(c.amountFcfa)}</p>
              <p className="text-xs text-slate-600">{t(`billing.fne.status.${c.status}`)}{c.reference ? ` · ${c.reference}` : ''}</p>
              <Reason code={c.errorCode} detail={c.errorDetail} />
            </div>
            <div className="space-x-2">
              <Verify url={c.verificationUrl} />
              {(c.status === 'UNKNOWN' || c.status === 'REJECTED') && (
                <button data-testid={`fne-decide-${c.documentId}`} className={BTN}
                  onClick={() => { setDeciding(c); setAbsent(false); setReference(''); setUrl(''); setMessage(null) }}>{t('billing.fne.tracking.decide')}</button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {deciding && (
        <Modal title={deciding.number} onClose={() => setDeciding(null)}>
          <p className="text-sm text-slate-600">{t(unknown ? 'billing.fne.tracking.unknownHelp' : 'billing.fne.tracking.rejectedHelp')}</p>
          {unknown && (
            <label className="flex items-start gap-2 text-sm">
              <input data-testid="fne-absent" type="checkbox" className="mt-1" checked={absent} onChange={e => setAbsent(e.target.checked)} />
              {t('billing.fne.tracking.absent')}
            </label>
          )}
          <button data-testid="fne-retry" className={BTN_PRIMARY} disabled={decide.isPending || (unknown && !absent)}
            onClick={() => decide.mutate({ id: deciding.documentId, action: 'retry', body: { confirmedAbsentFromPortal: absent } })}>{t('billing.fne.tracking.retry')}</button>
          <div className="space-y-2 border-t border-slate-200 pt-3">
            <p className="text-sm text-slate-600">{t('billing.fne.tracking.present')}</p>
            <input data-testid="fne-reference" className={INPUT} placeholder={t('billing.fne.tracking.reference')} value={reference} onChange={e => setReference(e.target.value)} />
            <input data-testid="fne-url" className={INPUT} placeholder={t('billing.fne.tracking.url')} value={url} onChange={e => setUrl(e.target.value)} />
            <button data-testid="fne-resolve" className={BTN} disabled={decide.isPending || !reference.trim() || !url.trim()}
              onClick={() => decide.mutate({ id: deciding.documentId, action: 'resolve', body: { reference: reference.trim(), verificationUrl: url.trim() } })}>{t('billing.fne.tracking.resolve')}</button>
          </div>
          <Notice message={message} />
        </Modal>
      )}
    </section>
  )
}
