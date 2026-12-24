import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ShieldHalf, Plus, Trash2, Send, CheckCircle2, XCircle, FileDown, ShieldCheck, Eraser } from 'lucide-react'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'

type Tab = 'sso' | 'siem' | 'events' | 'trail'
const SSO_PROVIDERS = ['oidc', 'saml', 'ldap'] as const
const ROLES = ['admin', 'hr_manager', 'hr_officer', 'manager', 'employee', 'readonly', 'dg', 'raf_site'] as const
const SIEM_TRANSPORTS = ['webhook', 'syslog_http'] as const
const SIEM_FORMATS = ['json', 'cef'] as const
const CATEGORIES = ['auth', 'rbac', 'data_access', 'export', 'config', 'admin'] as const

interface GroupMapping { group: string; role: string }
interface SsoConfig {
  enabled: boolean; provider: string; issuer?: string | null; clientId?: string | null
  domains: string[]; defaultRole: string; jitProvisioning: boolean; groupMappings: GroupMapping[]; secretSet: boolean
}
interface SiemConfig {
  enabled: boolean; transport: string; endpoint?: string | null; format: string; categories: string[]; secretSet: boolean
}
interface SecurityEventRow { id: string; action: string; category: string; userId: string | null; ip: string | null; at: string; forwarded: boolean }
interface ChainVerdict {
  checked: number; intact: boolean; purgeMarkers: number; concurrent?: number
  brokenAt: { seq: string; id: string; reason: string } | null
  lastHash: string | null
  /** false = tenant provisionné avant le chaînage : rien à contrôler encore. */
  chained?: boolean
}

const CAT_STYLE: Record<string, string> = {
  auth: 'bg-sky-100 text-sky-800', rbac: 'bg-amber-100 text-amber-800',
  data_access: 'bg-violet-100 text-violet-800', export: 'bg-indigo-100 text-indigo-800',
  config: 'bg-slate-200 text-slate-700', admin: 'bg-rose-100 text-rose-800',
}

export default function SecurityPage() {
  const { t } = useTranslation('security')
  const qc = useQueryClient()
  const [tab, setTab] = useState<Tab>('sso')
  const [flash, setFlash] = useState<{ ok: boolean; msg: string } | null>(null)
  useEffect(() => {
    if (!flash) return undefined
    const id = setTimeout(() => setFlash(null), 4000)
    return () => clearTimeout(id)
  }, [flash])

  // ── SSO ──
  const ssoQ = useQuery({ queryKey: ['security', 'sso'], queryFn: async () => (await api.get('/security/sso-config')).data.data as SsoConfig })
  const [sso, setSso] = useState<SsoConfig | null>(null)
  const [ssoSecret, setSsoSecret] = useState('')
  useEffect(() => { if (ssoQ.data) setSso(ssoQ.data) }, [ssoQ.data])
  const saveSso = useMutation({
    mutationFn: async () => {
      if (!sso) return
      await api.put('/security/sso-config', {
        enabled: sso.enabled, provider: sso.provider, issuer: sso.issuer || undefined, clientId: sso.clientId || undefined,
        clientSecret: ssoSecret || undefined, domains: sso.domains, defaultRole: sso.defaultRole,
        jitProvisioning: sso.jitProvisioning, groupMappings: sso.groupMappings.filter((m) => m.group.trim()),
      })
    },
    onSuccess: () => { setSsoSecret(''); void qc.invalidateQueries({ queryKey: ['security', 'sso'] }); setFlash({ ok: true, msg: t('saved') }) },
    onError: () => setFlash({ ok: false, msg: t('saveError') }),
  })
  const testSso = useMutation({
    mutationFn: async () => (await api.post('/security/sso-config/test', { issuer: sso?.issuer })).data.data as { ok: boolean; issuer?: string },
    onSuccess: (d) => setFlash(d.ok ? { ok: true, msg: t('sso.testOk', { issuer: d.issuer }) } : { ok: false, msg: t('sso.testFail') }),
    onError: () => setFlash({ ok: false, msg: t('sso.testFail') }),
  })

  // ── SIEM ──
  const siemQ = useQuery({ queryKey: ['security', 'siem'], queryFn: async () => (await api.get('/security/siem-config')).data.data as SiemConfig })
  const [siem, setSiem] = useState<SiemConfig | null>(null)
  const [siemSecret, setSiemSecret] = useState('')
  useEffect(() => { if (siemQ.data) setSiem(siemQ.data) }, [siemQ.data])
  const saveSiem = useMutation({
    mutationFn: async () => {
      if (!siem) return
      await api.put('/security/siem-config', {
        enabled: siem.enabled, transport: siem.transport, endpoint: siem.endpoint || undefined,
        format: siem.format, secret: siemSecret || undefined, categories: siem.categories,
      })
    },
    onSuccess: () => { setSiemSecret(''); void qc.invalidateQueries({ queryKey: ['security', 'siem'] }); setFlash({ ok: true, msg: t('saved') }) },
    onError: () => setFlash({ ok: false, msg: t('saveError') }),
  })
  const testSiem = useMutation({
    mutationFn: async () => (await api.post('/security/siem-config/test')).data.data as { ok: boolean; status: number | null },
    onSuccess: (d) => setFlash(d.ok ? { ok: true, msg: t('siem.testOk', { status: d.status }) } : { ok: false, msg: t('siem.testFail') }),
    onError: () => setFlash({ ok: false, msg: t('siem.testFail') }),
  })

  // ── Events ──
  const eventsQ = useQuery({ queryKey: ['security', 'events'], enabled: tab === 'events', queryFn: async () => (await api.get('/security/events')).data.data as SecurityEventRow[] })

  // ── Piste d'audit opposable ──────────────────────────────────────────────
  // Le contrôle n'est PAS lancé à l'ouverture de l'onglet : il relit toute la
  // piste pour recalculer la chaîne. C'est un geste délibéré, pas un
  // rafraîchissement d'écran.
  const verifyM = useMutation({
    mutationFn: async () => (await api.get('/security/audit/verify')).data.data as ChainVerdict,
    onError: () => setFlash({ ok: false, msg: t('trail.verifyError') }),
  })
  const [exporting, setExporting] = useState(false)
  const handleExport = async () => {
    setExporting(true)
    try {
      const res = await api.get('/security/audit/export', { responseType: 'blob', params: { format: 'csv' } })
      const url = URL.createObjectURL(res.data as Blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `piste-audit-${new Date().toISOString().slice(0, 10)}.csv`
      a.click()
      URL.revokeObjectURL(url)
      // L'empreinte et le sceau voyagent en en-têtes : les afficher permet au
      // destinataire de vérifier le fichier sans accès à l'application.
      const h = res.headers as Record<string, string>
      const sha = (h['x-audit-sha256'] ?? '').slice(0, 16)
      // Un sceau absent se DIT. La plateforme n'a pas toujours de clé de
      // scellement : sans elle le fichier reste exact mais n'est plus
      // opposable, et annoncer « export probant » serait mentir au client.
      const seal = h['x-audit-seal']
      const scelle = Boolean(seal) && seal !== 'none'
      setFlash(scelle
        ? { ok: true, msg: t('trail.exported', { sha }) }
        : { ok: true, msg: t('trail.exportedUnsealed', { sha }) })
    } catch {
      setFlash({ ok: false, msg: t('trail.exportError') })
    } finally {
      setExporting(false)
    }
  }
  const purgeM = useMutation({
    mutationFn: async () => (await api.post('/security/audit/purge')).data.data as { purged: number; keepDays: number },
    onSuccess: (d) => setFlash({ ok: true, msg: t('trail.purged', { count: d.purged, days: d.keepDays }) }),
    onError: () => setFlash({ ok: false, msg: t('trail.purgeUnset') }),
  })

  const toggleCategory = (c: string) => setSiem((s) => s ? { ...s, categories: s.categories.includes(c) ? s.categories.filter((x) => x !== c) : [...s.categories, c] } : s)
  const TabBtn = ({ value, label }: { value: Tab; label: string }) => (
    <button type="button" onClick={() => setTab(value)}
      className={cn('rounded-lg px-3 py-1.5 text-sm font-medium', tab === value ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:bg-accent')}>{label}</button>
  )
  const field = 'w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm'

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary"><ShieldHalf className="h-5 w-5" /></div>
        <div>
          <h1 className="text-xl font-bold">{t('title')}</h1>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
      </div>

      {flash && (
        <div className={cn('flex items-center gap-2 rounded-lg border px-3 py-2 text-sm',
          flash.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800')}>
          {flash.ok ? <CheckCircle2 className="h-4 w-4" /> : <XCircle className="h-4 w-4" />} {flash.msg}
        </div>
      )}

      <div className="flex w-fit gap-1.5 rounded-xl border border-border bg-muted/40 p-1">
        <TabBtn value="sso" label={t('tabs.sso')} />
        <TabBtn value="siem" label={t('tabs.siem')} />
        <TabBtn value="events" label={t('tabs.events')} />
        <TabBtn value="trail" label={t('tabs.trail')} />
      </div>

      {/* ── SSO / AD ── */}
      {tab === 'sso' && sso && (
        <div className="max-w-2xl space-y-3 rounded-xl border border-border bg-card p-4">
          <p className="text-sm text-muted-foreground">{t('sso.intro')}</p>
          <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={sso.enabled} onChange={(e) => setSso({ ...sso, enabled: e.target.checked })} /> {t('sso.enabled')}</label>
          <div>
            <label className="text-xs font-medium text-muted-foreground">{t('sso.provider')}</label>
            <select value={sso.provider} onChange={(e) => setSso({ ...sso, provider: e.target.value })} className={field}>
              {SSO_PROVIDERS.map((p) => <option key={p} value={p}>{t(`sso.providers.${p}`)}</option>)}
            </select>
          </div>
          <div className="flex gap-2">
            <input type="url" placeholder={t('sso.issuer')} value={sso.issuer ?? ''} onChange={(e) => setSso({ ...sso, issuer: e.target.value })} className={field} />
            <button type="button" disabled={!sso.issuer || testSso.isPending} onClick={() => testSso.mutate()} className="shrink-0 rounded-md border border-border px-2 py-1.5 text-xs hover:bg-accent disabled:opacity-50">{testSso.isPending ? t('sso.testing') : t('sso.test')}</button>
          </div>
          <input type="text" placeholder={t('sso.clientId')} value={sso.clientId ?? ''} onChange={(e) => setSso({ ...sso, clientId: e.target.value })} className={field} />
          <input type="password" placeholder={sso.secretSet ? t('sso.secretSet') : t('sso.clientSecret')} value={ssoSecret} onChange={(e) => setSsoSecret(e.target.value)} className={field} />
          <div>
            <label className="text-xs font-medium text-muted-foreground">{t('sso.domains')}</label>
            <input type="text" placeholder={t('sso.domainsHint')} value={sso.domains.join(', ')} onChange={(e) => setSso({ ...sso, domains: e.target.value.split(',').map((d) => d.trim()).filter(Boolean) })} className={field} />
          </div>
          <div className="flex gap-2">
            <div className="flex-1">
              <label className="text-xs font-medium text-muted-foreground">{t('sso.defaultRole')}</label>
              <select value={sso.defaultRole} onChange={(e) => setSso({ ...sso, defaultRole: e.target.value })} className={field}>
                {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </div>
            <label className="flex items-end gap-2 pb-2 text-sm"><input type="checkbox" checked={sso.jitProvisioning} onChange={(e) => setSso({ ...sso, jitProvisioning: e.target.checked })} /> {t('sso.jit')}</label>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-muted-foreground">{t('sso.groupMappings')}</label>
            {sso.groupMappings.map((m, i) => (
              <div key={i} className="flex gap-2">
                <input type="text" placeholder={t('sso.group')} value={m.group} onChange={(e) => setSso({ ...sso, groupMappings: sso.groupMappings.map((x, j) => j === i ? { ...x, group: e.target.value } : x) })} className={field} />
                <select value={m.role} onChange={(e) => setSso({ ...sso, groupMappings: sso.groupMappings.map((x, j) => j === i ? { ...x, role: e.target.value } : x) })} className={field}>
                  {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
                <button type="button" onClick={() => setSso({ ...sso, groupMappings: sso.groupMappings.filter((_, j) => j !== i) })} className="rounded-md p-1 text-muted-foreground hover:text-destructive"><Trash2 className="h-4 w-4" /></button>
              </div>
            ))}
            <button type="button" onClick={() => setSso({ ...sso, groupMappings: [...sso.groupMappings, { group: '', role: 'employee' }] })} className="inline-flex items-center gap-1 rounded-md border border-dashed border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent"><Plus className="h-3.5 w-3.5" /> {t('sso.addMapping')}</button>
          </div>

          <div className="flex justify-end">
            <button type="button" disabled={saveSso.isPending} onClick={() => saveSso.mutate()} className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50">{saveSso.isPending ? t('saving') : t('save')}</button>
          </div>
        </div>
      )}

      {/* ── SIEM ── */}
      {tab === 'siem' && siem && (
        <div className="max-w-2xl space-y-3 rounded-xl border border-border bg-card p-4">
          <p className="text-sm text-muted-foreground">{t('siem.intro')}</p>
          <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={siem.enabled} onChange={(e) => setSiem({ ...siem, enabled: e.target.checked })} /> {t('siem.enabled')}</label>
          <div className="flex gap-2">
            <div className="flex-1">
              <label className="text-xs font-medium text-muted-foreground">{t('siem.transport')}</label>
              <select value={siem.transport} onChange={(e) => setSiem({ ...siem, transport: e.target.value })} className={field}>
                {SIEM_TRANSPORTS.map((tr) => <option key={tr} value={tr}>{t(`siem.transports.${tr}`)}</option>)}
              </select>
            </div>
            <div className="flex-1">
              <label className="text-xs font-medium text-muted-foreground">{t('siem.format')}</label>
              <select value={siem.format} onChange={(e) => setSiem({ ...siem, format: e.target.value })} className={field}>
                {SIEM_FORMATS.map((f) => <option key={f} value={f}>{t(`siem.formats.${f}`)}</option>)}
              </select>
            </div>
          </div>
          <input type="url" placeholder={t('siem.endpoint')} value={siem.endpoint ?? ''} onChange={(e) => setSiem({ ...siem, endpoint: e.target.value })} className={field} />
          <input type="password" placeholder={siem.secretSet ? t('siem.secretSet') : t('siem.secret')} value={siemSecret} onChange={(e) => setSiemSecret(e.target.value)} className={field} />
          <div>
            <label className="text-xs font-medium text-muted-foreground">{t('siem.categories')}</label>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {CATEGORIES.map((c) => (
                <button key={c} type="button" onClick={() => toggleCategory(c)}
                  className={cn('rounded-full border px-2 py-0.5 text-[11px]', siem.categories.includes(c) ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-accent')}>
                  {t(`siem.categoryNames.${c}`)}
                </button>
              ))}
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" disabled={!siem.endpoint || testSiem.isPending} onClick={() => testSiem.mutate()} className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50"><Send className="h-3.5 w-3.5" /> {testSiem.isPending ? t('siem.testing') : t('siem.test')}</button>
            <button type="button" disabled={saveSiem.isPending} onClick={() => saveSiem.mutate()} className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50">{saveSiem.isPending ? t('saving') : t('save')}</button>
          </div>
        </div>
      )}

      {/* ── Events ── */}
      {tab === 'events' && (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{t('events.intro')}</p>
          {(eventsQ.data?.length ?? 0) === 0 && <p className="rounded-xl border border-border bg-card py-12 text-center text-sm text-muted-foreground">{t('events.empty')}</p>}
          {(eventsQ.data?.length ?? 0) > 0 && (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="px-3 py-2">{t('events.when')}</th>
                  <th className="px-3 py-2">{t('events.action')}</th>
                  <th className="px-3 py-2">{t('events.category')}</th>
                  <th className="px-3 py-2">{t('events.ip')}</th>
                  <th className="px-3 py-2">{t('events.forwarded')}</th>
                </tr></thead>
                <tbody>
                  {(eventsQ.data ?? []).map((e) => (
                    <tr key={e.id} className="border-b border-border/60 last:border-0">
                      <td className="px-3 py-2 text-xs text-muted-foreground">{new Date(e.at).toLocaleString()}</td>
                      <td className="px-3 py-2 font-mono text-xs">{e.action}</td>
                      <td className="px-3 py-2"><span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', CAT_STYLE[e.category] ?? 'bg-muted')}>{t(`siem.categoryNames.${e.category}`, { defaultValue: e.category })}</span></td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">{e.ip ?? '—'}</td>
                      <td className="px-3 py-2">{e.forwarded ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <span className="text-muted-foreground">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {/* ── Piste d'audit opposable ── */}
      {tab === 'trail' && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">{t('trail.intro')}</p>

          {/* Contrôle d'intégrité */}
          <div className="max-w-2xl space-y-3 rounded-xl border border-border bg-card p-4">
            <h2 className="flex items-center gap-2 text-sm font-semibold"><ShieldCheck className="h-4 w-4" /> {t('trail.verifyTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('trail.verifyHint')}</p>
            <button type="button" disabled={verifyM.isPending} onClick={() => verifyM.mutate()} className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
              {verifyM.isPending ? t('trail.verifying') : t('trail.verify')}
            </button>
            {verifyM.data && (
              <div className={cn('space-y-1 rounded-lg border p-3 text-sm',
                verifyM.data.chained === false ? 'border-border bg-muted/40'
                  : verifyM.data.intact ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-rose-300 bg-rose-50 text-rose-900')}>
                {verifyM.data.chained === false ? (
                  <p>{t('trail.notChained')}</p>
                ) : verifyM.data.intact ? (
                  <>
                    <p className="flex items-center gap-2 font-medium"><CheckCircle2 className="h-4 w-4" /> {t('trail.intact', { count: verifyM.data.checked })}</p>
                    {verifyM.data.purgeMarkers > 0 && <p className="text-xs">{t('trail.purgeMarkers', { count: verifyM.data.purgeMarkers })}</p>}
                    {(verifyM.data.concurrent ?? 0) > 0 && <p className="text-xs">{t('trail.concurrent', { count: verifyM.data.concurrent })}</p>}
                    {verifyM.data.lastHash && (
                      <p className="text-xs">
                        {t('trail.lastHash')} <span className="font-mono">{verifyM.data.lastHash.slice(0, 32)}…</span>
                      </p>
                    )}
                    <p className="text-xs">{t('trail.lastHashHint')}</p>
                  </>
                ) : (
                  <>
                    <p className="flex items-center gap-2 font-medium"><XCircle className="h-4 w-4" /> {t('trail.broken')}</p>
                    <p className="text-xs">{t(`trail.reason.${verifyM.data.brokenAt?.reason}`, { defaultValue: verifyM.data.brokenAt?.reason ?? '' })}</p>
                    <p className="text-xs">{t('trail.brokenAt', { seq: verifyM.data.brokenAt?.seq, id: verifyM.data.brokenAt?.id })}</p>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Export probant */}
          <div className="max-w-2xl space-y-3 rounded-xl border border-border bg-card p-4">
            <h2 className="flex items-center gap-2 text-sm font-semibold"><FileDown className="h-4 w-4" /> {t('trail.exportTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('trail.exportHint')}</p>
            <button type="button" disabled={exporting} onClick={handleExport} className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50">
              <FileDown className="h-3.5 w-3.5" /> {exporting ? t('trail.exporting') : t('trail.export')}
            </button>
          </div>

          {/* Rétention */}
          <div className="max-w-2xl space-y-3 rounded-xl border border-border bg-card p-4">
            <h2 className="flex items-center gap-2 text-sm font-semibold"><Eraser className="h-4 w-4" /> {t('trail.purgeTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('trail.purgeHint')}</p>
            <button type="button" disabled={purgeM.isPending} onClick={() => purgeM.mutate()} className="rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50">
              {purgeM.isPending ? t('trail.purging') : t('trail.purge')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
