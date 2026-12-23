/**
 * Onglet « Bornes QR » de la Badgeuse (admin / hr_manager / hr_officer).
 *
 *  - Bornes : création (lien d'appairage affiché UNE seule fois), modes A/B,
 *    renouvellement du lien, révocation.
 *  - Badges : sélection des salariés du périmètre, émission ou réémission
 *    (l'ancien badge cesse de fonctionner), impression, révocation,
 *    réinitialisation de l'appareil de référence du mode A.
 *  - Supervision : en ligne / hors ligne depuis…, dernier pointage, alerte
 *    en rouge au-delà de 15 min de silence.
 *  - Pointages hors ligne à valider : validation ou rejet (admin, hr_manager).
 *
 * Le code d'un badge n'est stocké que haché : la page d'impression n'existe
 * qu'au moment de l'émission. Réimprimer = réémettre.
 */
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Copy, Plus, Printer, RefreshCw, ShieldOff, Smartphone, QrCode, X, MapPin, AlertTriangle, Check, Camera, WifiOff } from 'lucide-react'
import { api, formatDate } from '@/lib/api'
import { useAuthStore } from '@/stores/authStore'
import { confirmDialog } from '@/components/shared/ConfirmDialog'
import { svgDataUrl } from '@/lib/attendance-qr'

interface KioskRow {
  id: string; name: string; legal_entity_id: string | null; mode_phone: boolean; mode_badge: boolean
  geo_lat: number | null; geo_lng: number | null; geo_radius_m: number | null
  created_at: string; token_rotated_at: string; last_seen_at: string | null; revoked_at: string | null
  presence_check?: boolean; photo_enabled?: boolean; last_punch_at?: string | null
  online?: boolean; offline_since?: string | null; offline_alert?: boolean
}
interface OfflinePunchRow {
  id: string; employee_id: string; punched_at: string; direction: string; kiosk_name: string | null
  received_at: string | null; first_name: string; last_name: string; employee_number: string | null
}
const REVIEW_ROLES: ReadonlyArray<string> = ['admin', 'hr_manager']
interface BadgeRow {
  employee_id: string; first_name: string; last_name: string; employee_number: string | null
  badge_id: string | null; issued_at: string | null; last_used_at: string | null
}
interface IssuedBadge {
  employeeId: string; firstName: string; lastName: string; employeeNumber: string | null; qrSvg: string; issuedAt: string
}
interface LegalEntity { id: string; name: string }

const FIELD = 'w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm'

/** Saisie du géorepérage (chaînes, pour laisser l'utilisateur taper librement). */
export interface GeoDraft { enabled: boolean; lat: string; lng: string; radiusM: string }
const DEFAULT_RADIUS_M = 150
const EMPTY_GEO: GeoDraft = { enabled: false, lat: '', lng: '', radiusM: String(DEFAULT_RADIUS_M) }

function geoDraftOf(k: KioskRow): GeoDraft {
  return k.geo_lat !== null && k.geo_lng !== null
    ? { enabled: true, lat: String(k.geo_lat), lng: String(k.geo_lng), radiusM: String(k.geo_radius_m ?? DEFAULT_RADIUS_M) }
    : EMPTY_GEO
}

/** Corps API : `null` = désactivé ; `undefined` = saisie invalide. */
export function geofencePayload(g: GeoDraft): { lat: number; lng: number; radiusM: number } | null | undefined {
  if (!g.enabled) return null
  const lat = Number(g.lat.replace(',', '.'))
  const lng = Number(g.lng.replace(',', '.'))
  const radiusM = Math.round(Number(g.radiusM || DEFAULT_RADIUS_M))
  if (!g.lat.trim() || !g.lng.trim() || !Number.isFinite(lat) || !Number.isFinite(lng)) return undefined
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180 || !(radiusM >= 20 && radiusM <= 5_000)) return undefined
  return { lat, lng, radiusM }
}

function GeofenceFields({ value, onChange, onError }: {
  value: GeoDraft; onChange: (g: GeoDraft) => void; onError: (msg: string) => void
}) {
  const { t } = useTranslation('attendance')
  const [locating, setLocating] = useState(false)
  const useHere = () => {
    if (!('geolocation' in navigator)) { onError(t('kiosks.geo.unavailable')); return }
    setLocating(true)
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setLocating(false)
        onChange({ ...value, enabled: true, lat: p.coords.latitude.toFixed(6), lng: p.coords.longitude.toFixed(6) })
      },
      () => { setLocating(false); onError(t('kiosks.geo.denied')) },
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 },
    )
  }
  return (
    <div className="space-y-2 rounded-lg border border-border p-3">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={value.enabled} onChange={(e) => onChange({ ...value, enabled: e.target.checked })} />
        {t('kiosks.geo.enable')}
      </label>
      <p className="text-xs text-muted-foreground">{t('kiosks.geo.help')}</p>
      {value.enabled && (
        <>
          <div className="grid grid-cols-3 gap-2">
            <label className="text-xs">{t('kiosks.geo.lat')}
              <input value={value.lat} inputMode="decimal" onChange={(e) => onChange({ ...value, lat: e.target.value })} className={FIELD} />
            </label>
            <label className="text-xs">{t('kiosks.geo.lng')}
              <input value={value.lng} inputMode="decimal" onChange={(e) => onChange({ ...value, lng: e.target.value })} className={FIELD} />
            </label>
            <label className="text-xs">{t('kiosks.geo.radius')}
              <input value={value.radiusM} inputMode="numeric" onChange={(e) => onChange({ ...value, radiusM: e.target.value })} className={FIELD} />
            </label>
          </div>
          <button type="button" onClick={useHere} disabled={locating}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs disabled:opacity-50">
            <MapPin className="h-3.5 w-3.5" /> {locating ? t('kiosks.geo.locating') : t('kiosks.geo.useHere')}
          </button>
        </>
      )}
    </div>
  )
}

function errorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: string } } } | undefined)?.response?.data
  return data?.error ?? fallback
}

export default function AttendanceKiosksTab({ onFlash }: { onFlash: (ok: boolean, msg: string) => void }) {
  const { t } = useTranslation('attendance')
  const qc = useQueryClient()
  const tenant = useAuthStore((s) => s.tenantConfig)
  const role = useAuthStore((s) => s.user?.role)
  const canReview = !!role && REVIEW_ROLES.includes(role)

  // ── Bornes ──────────────────────────────────────────────────────────────
  const kiosksQ = useQuery({
    queryKey: ['attendance', 'kiosks'],
    queryFn: async () => (await api.get('/attendance/kiosks')).data.data as KioskRow[],
  })
  const entitiesQ = useQuery({
    queryKey: ['legal-entities', 'min'],
    enabled: !!tenant?.hasSubsidiaries,
    queryFn: async () => ((await api.get('/settings/legal-entities')).data.data ?? []) as LegalEntity[],
  })
  const [showForm, setShowForm] = useState(false)
  const [form, setForm] = useState({ name: '', legalEntityId: '', modePhone: true, modeBadge: true, presenceCheck: true, photoEnabled: false })
  const [geo, setGeo] = useState<GeoDraft>(EMPTY_GEO)
  const [editGeo, setEditGeo] = useState<{ kiosk: KioskRow; draft: GeoDraft } | null>(null)
  const geoInvalid = geofencePayload(geo) === undefined
  const [pairing, setPairing] = useState<{ name: string; url: string } | null>(null)

  const createMut = useMutation({
    mutationFn: async () => (await api.post('/attendance/kiosks', {
      name: form.name.trim(), legalEntityId: form.legalEntityId || null, modePhone: form.modePhone, modeBadge: form.modeBadge,
      presenceCheck: form.presenceCheck, photoEnabled: form.photoEnabled,
      geofence: geofencePayload(geo) ?? null,
    })).data.data as { name: string; pairingUrl: string },
    onSuccess: (d) => {
      setPairing({ name: d.name, url: d.pairingUrl })
      setShowForm(false)
      setForm({ name: '', legalEntityId: '', modePhone: true, modeBadge: true, presenceCheck: true, photoEnabled: false })
      setGeo(EMPTY_GEO)
      void qc.invalidateQueries({ queryKey: ['attendance', 'kiosks'] })
    },
    onError: (e) => onFlash(false, errorMessage(e, t('kiosks.errors.create'))),
  })
  const rotateMut = useMutation({
    mutationFn: async (k: KioskRow) => ({ name: k.name, url: ((await api.post(`/attendance/kiosks/${k.id}/rotate`)).data.data as { pairingUrl: string }).pairingUrl }),
    onSuccess: (d) => { setPairing(d); void qc.invalidateQueries({ queryKey: ['attendance', 'kiosks'] }) },
    onError: (e) => onFlash(false, errorMessage(e, t('kiosks.errors.rotate'))),
  })
  const revokeMut = useMutation({
    mutationFn: async (id: string) => api.post(`/attendance/kiosks/${id}/revoke`),
    onSuccess: () => { onFlash(true, t('kiosks.revoked')); void qc.invalidateQueries({ queryKey: ['attendance', 'kiosks'] }) },
    onError: (e) => onFlash(false, errorMessage(e, t('kiosks.errors.revoke'))),
  })
  const toggleModeMut = useMutation({
    mutationFn: async (p: { id: string; modePhone?: boolean; modeBadge?: boolean; presenceCheck?: boolean; photoEnabled?: boolean }) =>
      api.patch(`/attendance/kiosks/${p.id}`, { modePhone: p.modePhone, modeBadge: p.modeBadge, presenceCheck: p.presenceCheck, photoEnabled: p.photoEnabled }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['attendance', 'kiosks'] }) },
    onError: (e) => onFlash(false, errorMessage(e, t('kiosks.errors.update'))),
  })

  // Retirer la validation sur la borne affaiblit le mode A : confirmation explicite.
  const setPresence = async (k: KioskRow, on: boolean) => {
    if (!on && !(await confirmDialog({
      title: t('kiosks.presence.offTitle'), message: t('kiosks.presence.offWarning'), confirmLabel: t('kiosks.presence.offConfirm'), danger: true,
    }))) return
    toggleModeMut.mutate({ id: k.id, presenceCheck: on })
  }

  // ── Pointages hors ligne à valider ──────────────────────────────────────
  const offlineQ = useQuery({
    queryKey: ['attendance', 'offline-punches'],
    queryFn: async () => (await api.get('/attendance/qr/offline-punches')).data.data as OfflinePunchRow[],
  })
  const reviewMut = useMutation({
    mutationFn: async (p: { id: string; decision: 'validate' | 'reject' }) => api.post(`/attendance/qr/offline-punches/${p.id}/${p.decision}`),
    onSuccess: (_d, p) => {
      onFlash(true, t(p.decision === 'validate' ? 'offlineReview.validated' : 'offlineReview.rejected'))
      void qc.invalidateQueries({ queryKey: ['attendance', 'offline-punches'] })
      void qc.invalidateQueries({ queryKey: ['attendance'] })
    },
    onError: (e) => onFlash(false, errorMessage(e, t('offlineReview.error'))),
  })

  // ── Seuil « sortie manquante » du tenant ────────────────────────────────
  const settingsQ = useQuery({
    queryKey: ['attendance', 'qr-settings'],
    queryFn: async () => (await api.get('/attendance/qr/settings')).data.data as { maxShiftHours: number },
  })
  const [shiftDraft, setShiftDraft] = useState<string | null>(null)
  const shiftValue = shiftDraft ?? (settingsQ.data ? String(settingsQ.data.maxShiftHours) : '')
  const shiftNum = Number(shiftValue)
  const shiftValid = Number.isInteger(shiftNum) && shiftNum >= 4 && shiftNum <= 24
  const settingsMut = useMutation({
    mutationFn: async (maxShiftHours: number) => api.put('/attendance/qr/settings', { maxShiftHours }),
    onSuccess: () => { setShiftDraft(null); onFlash(true, t('kiosks.shift.saved')); void qc.invalidateQueries({ queryKey: ['attendance', 'qr-settings'] }) },
    onError: (e) => onFlash(false, errorMessage(e, t('kiosks.errors.update'))),
  })

  const geoMut = useMutation({
    mutationFn: async (p: { id: string; geofence: { lat: number; lng: number; radiusM: number } | null }) =>
      api.patch(`/attendance/kiosks/${p.id}`, { geofence: p.geofence }),
    onSuccess: () => { setEditGeo(null); onFlash(true, t('kiosks.geo.saved')); void qc.invalidateQueries({ queryKey: ['attendance', 'kiosks'] }) },
    onError: (e) => onFlash(false, errorMessage(e, t('kiosks.errors.update'))),
  })

  // ── Badges ──────────────────────────────────────────────────────────────
  const badgesQ = useQuery({
    queryKey: ['attendance', 'badges'],
    queryFn: async () => (await api.get('/attendance/badges')).data.data as BadgeRow[],
  })
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [printed, setPrinted] = useState<IssuedBadge[] | null>(null)
  const issueMut = useMutation({
    mutationFn: async (ids: string[]) => (await api.post('/attendance/badges/issue', { employeeIds: ids })).data.data as { badges: IssuedBadge[]; reissued: number },
    onSuccess: (d) => {
      setPrinted(d.badges)
      setSelected(new Set())
      void qc.invalidateQueries({ queryKey: ['attendance', 'badges'] })
    },
    onError: (e) => onFlash(false, errorMessage(e, t('badges.errors.issue'))),
  })
  const revokeBadgeMut = useMutation({
    mutationFn: async (employeeId: string) => api.post(`/attendance/badges/${employeeId}/revoke`),
    onSuccess: () => { onFlash(true, t('badges.revoked')); void qc.invalidateQueries({ queryKey: ['attendance', 'badges'] }) },
    onError: (e) => onFlash(false, errorMessage(e, t('badges.errors.revoke'))),
  })
  const resetDeviceMut = useMutation({
    mutationFn: async (employeeId: string) => api.post(`/attendance/badges/${employeeId}/reset-device`),
    onSuccess: () => onFlash(true, t('badges.deviceReset')),
    onError: (e) => onFlash(false, errorMessage(e, t('badges.errors.reset'))),
  })

  const rows = (badgesQ.data ?? []).filter((r) => {
    const q = filter.trim().toLowerCase()
    return !q || `${r.first_name} ${r.last_name} ${r.employee_number ?? ''}`.toLowerCase().includes(q)
  })
  const toggle = (id: string) => setSelected((s) => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id); else n.add(id)
    return n
  })

  const issueSelected = async () => {
    const ids = [...selected]
    const replacing = (badgesQ.data ?? []).filter((r) => selected.has(r.employee_id) && r.badge_id).length
    if (replacing > 0 && !(await confirmDialog({
      title: t('badges.confirmReissueTitle'), message: t('badges.confirmReissue', { count: replacing }),
      confirmLabel: t('badges.issue'), danger: true,
    }))) return
    issueMut.mutate(ids)
  }

  // ── Page d'impression (seulement juste après l'émission) ────────────────
  if (printed) {
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
          <p className="text-sm text-muted-foreground">{t('badges.printHint', { count: printed.length })}</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground">
              <Printer className="h-4 w-4" /> {t('badges.print')}
            </button>
            <button type="button" onClick={() => setPrinted(null)} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm">
              <X className="h-4 w-4" /> {t('badges.closePrint')}
            </button>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 print:grid-cols-3" data-testid="badge-print-grid">
          {printed.map((b) => (
            <div key={b.employeeId} className="flex break-inside-avoid flex-col items-center gap-2 rounded-xl border border-border bg-white p-4 text-slate-900">
              {tenant?.logoUrl
                ? <img src={tenant.logoUrl} alt="" className="h-8 w-auto" />
                : <p className="text-xs font-semibold uppercase tracking-wide">{tenant?.name ?? ''}</p>}
              <img src={svgDataUrl(b.qrSvg)} alt={t('badges.qrAlt', { name: `${b.firstName} ${b.lastName}` })} className="h-40 w-40" />
              <p className="text-center text-sm font-bold">{b.firstName} {b.lastName}</p>
              {b.employeeNumber && <p className="text-xs">{t('badges.number')} {b.employeeNumber}</p>}
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-8">
      {/* ── Lien d'appairage (affichage unique) ── */}
      {pairing && (
        <div className="max-w-2xl space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-900" data-testid="pairing-link">
          <p className="text-sm font-semibold">{t('kiosks.pairingTitle', { name: pairing.name })}</p>
          <p className="text-xs">{t('kiosks.pairingWarning')}</p>
          <div className="flex gap-2">
            <input readOnly value={pairing.url} className={`${FIELD} font-mono text-xs`} onFocus={(e) => e.currentTarget.select()} />
            <button type="button" onClick={() => { void navigator.clipboard?.writeText(pairing.url).then(() => onFlash(true, t('kiosks.copied'))) }}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-400 px-2 text-xs"><Copy className="h-3.5 w-3.5" />{t('kiosks.copy')}</button>
          </div>
          <button type="button" onClick={() => setPairing(null)} className="text-xs underline">{t('kiosks.pairingDone')}</button>
        </div>
      )}

      {/* ── Bornes ── */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><QrCode className="h-4 w-4" />{t('kiosks.title')}</h2>
          <button type="button" onClick={() => setShowForm((s) => !s)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground">
            <Plus className="h-4 w-4" /> {t('kiosks.new')}
          </button>
        </div>
        <p className="text-xs text-muted-foreground">{t('kiosks.help')}</p>

        {showForm && (
          <div className="max-w-2xl space-y-3 rounded-xl border border-border bg-card p-4">
            <label className="block text-sm">
              <span className="mb-1 block text-muted-foreground">{t('kiosks.form.name')}</span>
              <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className={FIELD}
                placeholder={t('kiosks.form.namePlaceholder')} />
            </label>
            {tenant?.hasSubsidiaries && (
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">{t('kiosks.form.entity')}</span>
                <select value={form.legalEntityId} onChange={(e) => setForm((f) => ({ ...f, legalEntityId: e.target.value }))} className={FIELD}>
                  <option value="">{t('kiosks.form.entityAll')}</option>
                  {(entitiesQ.data ?? []).map((le) => <option key={le.id} value={le.id}>{le.name}</option>)}
                </select>
              </label>
            )}
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.modePhone} onChange={(e) => setForm((f) => ({ ...f, modePhone: e.target.checked }))} />
              {t('kiosks.form.modePhone')}
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.modeBadge} onChange={(e) => setForm((f) => ({ ...f, modeBadge: e.target.checked }))} />
              {t('kiosks.form.modeBadge')}
            </label>
            {form.modePhone && (
              <div className="space-y-1">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={form.presenceCheck} onChange={(e) => setForm((f) => ({ ...f, presenceCheck: e.target.checked }))} />
                  {t('kiosks.presence.label')}
                </label>
                {!form.presenceCheck && (
                  <p className="flex items-start gap-1.5 rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-800" data-testid="presence-off-warning">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('kiosks.presence.offWarning')}
                  </p>
                )}
              </div>
            )}
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.photoEnabled} onChange={(e) => setForm((f) => ({ ...f, photoEnabled: e.target.checked }))} />
              {t('kiosks.photo.label')} <span className="text-xs text-emerald-700">{t('kiosks.photo.recommended')}</span>
            </label>
            {form.photoEnabled && <p className="text-xs text-muted-foreground">{t('kiosks.photo.help')}</p>}
            {form.modePhone && <GeofenceFields value={geo} onChange={setGeo} onError={(m) => onFlash(false, m)} />}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowForm(false)} className="rounded-lg border border-border px-3 py-1.5 text-sm">{t('kiosks.form.cancel')}</button>
              <button type="button" disabled={!form.name.trim() || (!form.modePhone && !form.modeBadge) || (form.modePhone && geoInvalid) || createMut.isPending}
                onClick={() => createMut.mutate()}
                className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
                {t('kiosks.form.submit')}
              </button>
            </div>
          </div>
        )}

        {editGeo && (
          <div className="max-w-2xl space-y-3 rounded-xl border border-border bg-card p-4" data-testid="geo-editor">
            <p className="text-sm font-semibold">{t('kiosks.geo.editTitle', { name: editGeo.kiosk.name })}</p>
            <GeofenceFields value={editGeo.draft} onChange={(draft) => setEditGeo({ ...editGeo, draft })} onError={(m) => onFlash(false, m)} />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditGeo(null)} className="rounded-lg border border-border px-3 py-1.5 text-sm">{t('kiosks.form.cancel')}</button>
              <button type="button" disabled={geofencePayload(editGeo.draft) === undefined || geoMut.isPending}
                onClick={() => { const g = geofencePayload(editGeo.draft); if (g !== undefined) geoMut.mutate({ id: editGeo.kiosk.id, geofence: g }) }}
                className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
                {t('kiosks.geo.save')}
              </button>
            </div>
          </div>
        )}

        {kiosksQ.isError && <p className="text-sm text-destructive">{t('kiosks.loadError')}</p>}
        {kiosksQ.data && kiosksQ.data.length === 0 && <p className="text-sm text-muted-foreground">{t('kiosks.empty')}</p>}
        {kiosksQ.data && kiosksQ.data.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">{t('kiosks.cols.name')}</th>
                  <th className="px-3 py-2">{t('kiosks.cols.modes')}</th>
                  <th className="px-3 py-2">{t('kiosks.cols.options')}</th>
                  <th className="px-3 py-2">{t('kiosks.cols.lastSeen')}</th>
                  <th className="px-3 py-2">{t('kiosks.cols.status')}</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {kiosksQ.data.map((k) => (
                  <tr key={k.id} className="border-t border-border">
                    <td className="px-3 py-2 font-medium">
                      {k.name}
                      {k.geo_lat !== null && <span className="ml-2 inline-flex items-center gap-0.5 text-xs text-muted-foreground"><MapPin className="h-3 w-3" />{k.geo_radius_m} m</span>}
                    </td>
                    <td className="px-3 py-2">
                      <label className="mr-3 inline-flex items-center gap-1 text-xs">
                        <input type="checkbox" checked={k.mode_phone} disabled={!!k.revoked_at || toggleModeMut.isPending}
                          onChange={(e) => toggleModeMut.mutate({ id: k.id, modePhone: e.target.checked })} />{t('kiosks.modeA')}
                      </label>
                      <label className="inline-flex items-center gap-1 text-xs">
                        <input type="checkbox" checked={k.mode_badge} disabled={!!k.revoked_at || toggleModeMut.isPending}
                          onChange={(e) => toggleModeMut.mutate({ id: k.id, modeBadge: e.target.checked })} />{t('kiosks.modeB')}
                      </label>
                    </td>
                    <td className="px-3 py-2">
                      {k.mode_phone && (
                        <label className="mr-3 inline-flex items-center gap-1 text-xs" title={t('kiosks.presence.help')}>
                          <input type="checkbox" checked={k.presence_check !== false} disabled={!!k.revoked_at || toggleModeMut.isPending}
                            onChange={(e) => { void setPresence(k, e.target.checked) }} />{t('kiosks.presence.short')}
                        </label>
                      )}
                      <label className="inline-flex items-center gap-1 text-xs">
                        <input type="checkbox" checked={k.photo_enabled === true} disabled={!!k.revoked_at || toggleModeMut.isPending}
                          onChange={(e) => toggleModeMut.mutate({ id: k.id, photoEnabled: e.target.checked })} /><Camera className="h-3 w-3" />{t('kiosks.photo.short')}
                      </label>
                      {k.mode_phone && k.presence_check === false && (
                        <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-700"><AlertTriangle className="h-3 w-3" />{t('kiosks.presence.offShort')}</p>
                      )}
                    </td>
                    <td className={`px-3 py-2 text-xs ${!k.revoked_at && k.offline_alert ? 'font-medium text-destructive' : 'text-muted-foreground'}`} data-testid={`kiosk-supervision-${k.id}`}>
                      {k.revoked_at ? '—' : k.online
                        ? <span className="text-emerald-700">{t('kiosks.supervision.online')}</span>
                        : k.last_seen_at
                          ? <span className="inline-flex items-center gap-1"><WifiOff className="h-3 w-3" />{t('kiosks.supervision.offlineSince', { date: formatDate(k.offline_since ?? k.last_seen_at) })}</span>
                          : t('kiosks.never')}
                      <span className="block text-[11px] text-muted-foreground">
                        {t('kiosks.supervision.lastPunch', { date: k.last_punch_at ? formatDate(k.last_punch_at) : t('kiosks.supervision.none') })}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-xs">{k.revoked_at ? t('kiosks.statusRevoked') : t('kiosks.statusActive')}</td>
                    <td className="px-3 py-2 text-right">
                      {!k.revoked_at && (
                        <div className="inline-flex gap-2">
                          <button type="button" title={t('kiosks.geo.edit')} onClick={() => setEditGeo({ kiosk: k, draft: geoDraftOf(k) })}
                            className="rounded border border-border p-1.5"><MapPin className="h-3.5 w-3.5" /></button>
                          <button type="button" title={t('kiosks.rotate')} onClick={() => { void (async () => {
                            if (await confirmDialog({ title: t('kiosks.rotate'), message: t('kiosks.confirmRotate'), confirmLabel: t('kiosks.rotate') })) rotateMut.mutate(k)
                          })() }} className="rounded border border-border p-1.5"><RefreshCw className="h-3.5 w-3.5" /></button>
                          <button type="button" title={t('kiosks.revoke')} onClick={() => { void (async () => {
                            if (await confirmDialog({ title: t('kiosks.revoke'), message: t('kiosks.confirmRevoke'), confirmLabel: t('kiosks.revoke'), danger: true })) revokeMut.mutate(k.id)
                          })() }} className="rounded border border-border p-1.5 text-destructive"><ShieldOff className="h-3.5 w-3.5" /></button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── Seuil « sortie manquante » ── */}
      {settingsQ.data && (
        <section className="flex flex-wrap items-end gap-3 rounded-xl border border-border p-4" data-testid="shift-settings">
          <label className="text-sm">
            <span className="mb-1 block text-muted-foreground">{t('kiosks.shift.label')}</span>
            <input type="number" min={4} max={24} value={shiftValue} disabled={!canReview}
              onChange={(e) => setShiftDraft(e.target.value)} className={`${FIELD} w-24`} />
          </label>
          {canReview && (
            <button type="button" disabled={!shiftValid || shiftDraft === null || settingsMut.isPending}
              onClick={() => settingsMut.mutate(shiftNum)}
              className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50">
              {t('kiosks.shift.save')}
            </button>
          )}
          <p className="basis-full text-xs text-muted-foreground">{t('kiosks.shift.help')}</p>
        </section>
      )}

      {/* ── Pointages hors ligne à valider ── */}
      <section className="space-y-3" data-testid="offline-review">
        <h2 className="text-sm font-semibold">{t('offlineReview.title')}</h2>
        <p className="text-xs text-muted-foreground">{t('offlineReview.help')}</p>
        {offlineQ.isError && <p className="text-sm text-destructive">{t('offlineReview.loadError')}</p>}
        {offlineQ.data && offlineQ.data.length === 0 && <p className="text-sm text-muted-foreground">{t('offlineReview.empty')}</p>}
        {offlineQ.data && offlineQ.data.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">{t('offlineReview.cols.employee')}</th>
                  <th className="px-3 py-2">{t('offlineReview.cols.at')}</th>
                  <th className="px-3 py-2">{t('offlineReview.cols.direction')}</th>
                  <th className="px-3 py-2">{t('offlineReview.cols.kiosk')}</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {offlineQ.data.map((p) => (
                  <tr key={p.id} className="border-t border-border">
                    <td className="px-3 py-2">{p.first_name} {p.last_name}{p.employee_number ? <span className="ml-1 text-xs text-muted-foreground">({p.employee_number})</span> : null}</td>
                    <td className="px-3 py-2 text-xs">{formatDate(p.punched_at)}</td>
                    <td className="px-3 py-2 text-xs">{t(p.direction === 'out' ? 'offlineReview.out' : 'offlineReview.in')}</td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">{p.kiosk_name ?? '—'}</td>
                    <td className="px-3 py-2 text-right">
                      {canReview && (
                        <div className="inline-flex gap-2">
                          <button type="button" disabled={reviewMut.isPending} onClick={() => reviewMut.mutate({ id: p.id, decision: 'validate' })}
                            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"><Check className="h-3.5 w-3.5" />{t('offlineReview.validate')}</button>
                          <button type="button" disabled={reviewMut.isPending} onClick={() => { void (async () => {
                            if (await confirmDialog({ title: t('offlineReview.reject'), message: t('offlineReview.confirmReject'), confirmLabel: t('offlineReview.reject'), danger: true })) reviewMut.mutate({ id: p.id, decision: 'reject' })
                          })() }} className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-destructive"><X className="h-3.5 w-3.5" />{t('offlineReview.reject')}</button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── Badges ── */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{t('badges.title')}</h2>
          <div className="flex gap-2">
            <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('badges.search')} className={`${FIELD} w-56`} />
            <button type="button" disabled={selected.size === 0 || issueMut.isPending} onClick={() => { void issueSelected() }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
              <Printer className="h-4 w-4" /> {t('badges.issueSelected', { count: selected.size })}
            </button>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t('badges.help')}</p>
        {badgesQ.isError && <p className="text-sm text-destructive">{t('badges.loadError')}</p>}
        {badgesQ.data && (
          <div className="max-h-[32rem] overflow-auto rounded-xl border border-border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">
                    <input type="checkbox" aria-label={t('badges.selectAll')}
                      checked={rows.length > 0 && rows.every((r) => selected.has(r.employee_id))}
                      onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.employee_id)) : new Set())} />
                  </th>
                  <th className="px-3 py-2">{t('badges.cols.employee')}</th>
                  <th className="px-3 py-2">{t('badges.cols.badge')}</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.employee_id} className="border-t border-border">
                    <td className="px-3 py-2">
                      <input type="checkbox" aria-label={`${r.first_name} ${r.last_name}`} checked={selected.has(r.employee_id)} onChange={() => toggle(r.employee_id)} />
                    </td>
                    <td className="px-3 py-2">{r.first_name} {r.last_name}{r.employee_number ? <span className="ml-2 text-xs text-muted-foreground">{r.employee_number}</span> : null}</td>
                    <td className="px-3 py-2 text-xs">{r.badge_id && r.issued_at ? t('badges.issuedOn', { date: formatDate(r.issued_at) }) : t('badges.none')}</td>
                    <td className="px-3 py-2 text-right">
                      <div className="inline-flex gap-2">
                        <button type="button" title={t('badges.resetDevice')} onClick={() => { void (async () => {
                          if (await confirmDialog({ title: t('badges.resetDevice'), message: t('badges.confirmResetDevice'), confirmLabel: t('badges.resetDevice') })) resetDeviceMut.mutate(r.employee_id)
                        })() }} className="rounded border border-border p-1.5"><Smartphone className="h-3.5 w-3.5" /></button>
                        {r.badge_id && (
                          <button type="button" title={t('badges.revoke')} onClick={() => { void (async () => {
                            if (await confirmDialog({ title: t('badges.revoke'), message: t('badges.confirmRevoke'), confirmLabel: t('badges.revoke'), danger: true })) revokeBadgeMut.mutate(r.employee_id)
                          })() }} className="rounded border border-border p-1.5 text-destructive"><ShieldOff className="h-3.5 w-3.5" /></button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
