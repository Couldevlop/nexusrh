/**
 * Page ouverte par le téléphone du salarié quand il scanne le QR tournant de
 * la borne (`/pointer?k=<borne>&t=<jeton>`).
 *
 * Rien ne part tout seul : un lien transféré (WhatsApp…) ou ouvert par
 * mégarde ne doit jamais pointer. Le salarié CONFIRME par un bouton ; après
 * la redirection de connexion, la page attend aussi le clic.
 *
 * Le pointage est fait côté API pour le salarié du JETON DE SESSION : la page
 * n'envoie que la borne, le jeton tournant, l'identifiant aléatoire de cet
 * appareil et, si la borne exige une preuve de présence, la position. Elle
 * ne connaît pas d'avance la configuration de la borne : l'API répond
 * `geo_required`, la page demande alors la position et renvoie le même
 * pointage. Tout refus d'accès reçoit le même message neutre.
 *
 * Validation sur la borne (défaut) : l'API ne pointe pas encore, elle renvoie
 * un code à usage unique (6 chiffres + petit QR, 60 s). Le salarié le présente
 * à la borne, qui le valide ; la page suit l'issue par interrogation courte.
 */
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { CheckCircle2, LogIn, LogOut, XCircle, Loader2, AlertTriangle, MapPin, Fingerprint } from 'lucide-react'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/authStore'
import { abidjanTime, apiErrorCode, apiStatus, deviceId, rememberPostLogin, svgDataUrl } from '@/lib/attendance-qr'

type PointerState =
  | { kind: 'ready' }
  | { kind: 'sending' }
  | { kind: 'locating' }
  | { kind: 'punched'; direction: 'in' | 'out'; time: string; kioskName: string; unusualDevice: boolean }
  | { kind: 'duplicate'; time: string }
  | { kind: 'pending'; challengeId: string; code: string; qr: string; expiresAt: number; direction: 'in' | 'out'; kioskName: string }
  | { kind: 'expired' | 'invalid' | 'notAllowed' | 'wrongSite' | 'notOnSite' | 'locked' | 'error' }

interface PunchResponse {
  data: {
    status: 'punched' | 'duplicate' | 'pending'; direction: string; at: string; kioskName: string; unusualDevice: boolean
    challengeId?: string; code?: string; codeQrSvg?: string; expiresAt?: string
  }
}
interface ChallengeResponse {
  data: { status: 'pending' | 'processing' | 'expired' | 'punched' | 'duplicate' | 'stale' | 'refused'; direction?: string | null; at?: string | null; unusualDevice?: boolean }
}

/** Intervalle d'interrogation de l'issue du code de présence. */
export const CHALLENGE_POLL_MS = 1_500

function newScanId(): string | undefined {
  try { return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : undefined } catch { return undefined }
}
interface GeoPayload { lat: number; lng: number; accuracy: number | null }

/** Position du téléphone : haute précision, délai court. `null` si refusée ou indisponible. */
function currentPosition(): Promise<GeoPayload | null> {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) { resolve(null); return }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Number.isFinite(p.coords.accuracy) ? p.coords.accuracy : null }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    )
  })
}

export default function PointerPage() {
  const { t } = useTranslation('attendance')
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const token = useAuthStore((s) => s.token)
  const [state, setState] = useState<PointerState>({ kind: 'ready' })
  const [now, setNow] = useState(() => Date.now())
  const scanId = useRef<string | undefined>(newScanId())

  const k = params.get('k') ?? ''
  const tok = params.get('t') ?? ''
  const malformed = !k || !tok

  // Sans session : on mémorise l'adresse puis on part vers la connexion.
  // Au retour, la page s'affiche de nouveau et ATTEND le clic.
  useEffect(() => {
    if (token || malformed) return undefined
    rememberPostLogin(`/pointer?k=${encodeURIComponent(k)}&t=${encodeURIComponent(tok)}`)
    const id = setTimeout(() => { void navigate('/login', { replace: true }) }, 1_500)
    return () => clearTimeout(id)
  }, [token, malformed, k, tok, navigate])

  // Code de présence : compte à rebours + interrogation de l'issue.
  const pendingId = state.kind === 'pending' ? state.challengeId : null
  useEffect(() => {
    if (!pendingId) return undefined
    let stopped = false
    const tick = setInterval(() => { setNow(Date.now()) }, 1_000)
    const poll = setInterval(() => {
      void (async () => {
        try {
          const res = await api.get<ChallengeResponse>(`/attendance/qr/challenge/${pendingId}`)
          if (stopped) return
          const d = res.data.data
          if (d.status === 'punched') {
            setState((prev) => prev.kind === 'pending' ? {
              kind: 'punched', direction: d.direction === 'out' ? 'out' : 'in', time: abidjanTime(d.at ?? new Date().toISOString()),
              kioskName: prev.kioskName, unusualDevice: d.unusualDevice === true,
            } : prev)
          } else if (d.status === 'duplicate') {
            setState({ kind: 'duplicate', time: abidjanTime(d.at ?? new Date().toISOString()) })
          } else if (d.status === 'expired' || d.status === 'stale') {
            setState({ kind: 'expired' })
          } else if (d.status === 'refused') {
            setState({ kind: 'notAllowed' })
          }
        } catch (err) {
          if (!stopped && apiStatus(err) === 404) setState({ kind: 'expired' })
        }
      })()
    }, CHALLENGE_POLL_MS)
    return () => { stopped = true; clearInterval(tick); clearInterval(poll) }
  }, [pendingId])

  const confirm = async () => {
    if (malformed || !token) return
    setState({ kind: 'sending' })
    let body: { k: string; t: string; d?: string; s?: string; geo?: GeoPayload } = { k, t: tok, d: deviceId() ?? undefined, s: scanId.current }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await api.post<PunchResponse>('/attendance/qr/punch', body)
        const d = res.data.data
        if (d.status === 'pending' && d.challengeId && d.code) {
          setNow(Date.now())
          setState({
            kind: 'pending', challengeId: d.challengeId, code: d.code, qr: d.codeQrSvg ? svgDataUrl(d.codeQrSvg) : '',
            expiresAt: d.expiresAt ? Date.parse(d.expiresAt) : Date.now() + 60_000,
            direction: d.direction === 'out' ? 'out' : 'in', kioskName: d.kioskName,
          })
        } else if (d.status === 'duplicate') setState({ kind: 'duplicate', time: abidjanTime(d.at) })
        else setState({
          kind: 'punched', direction: d.direction === 'out' ? 'out' : 'in', time: abidjanTime(d.at),
          kioskName: d.kioskName, unusualDevice: d.unusualDevice,
        })
        return
      } catch (err) {
        const status = apiStatus(err)
        const code = apiErrorCode(err)
        // La borne exige une preuve de présence : on demande la position, une fois.
        if (code === 'geo_required' && !body.geo) {
          setState({ kind: 'locating' })
          const geo = await currentPosition()
          if (!geo) { setState({ kind: 'notOnSite' }); return }
          body = { ...body, geo }
          setState({ kind: 'sending' })
          continue
        }
        if (code === 'qr_expired' || status === 410) setState({ kind: 'expired' })
        else if (code === 'wrong_site') setState({ kind: 'wrongSite' })
        else if (code === 'geo_required' || code === 'geo_out_of_range') setState({ kind: 'notOnSite' })
        else if (code === 'qr_invalid') setState({ kind: 'invalid' })
        else if (status === 402) setState({ kind: 'locked' })
        else if (status === 401 || status === 403 || status === 404) setState({ kind: 'notAllowed' })
        else setState({ kind: 'error' })
        return
      }
    }
  }

  // ── Rendu ───────────────────────────────────────────────────────────────
  const view: PointerState = malformed ? { kind: 'invalid' } : !token ? { kind: 'notAllowed' } : state

  if (view.kind === 'ready') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-6 bg-slate-900 p-8 text-center text-white">
        <Fingerprint className="h-20 w-20 opacity-80" />
        <p className="text-2xl font-semibold" data-testid="pointer-message">{t('pointer.confirmTitle')}</p>
        <p className="max-w-sm text-white/70">{t('pointer.confirmHint')}</p>
        <button type="button" onClick={() => { void confirm() }}
          className="w-full max-w-sm rounded-2xl bg-emerald-500 px-6 py-5 text-2xl font-bold text-white shadow-lg active:scale-95">
          {t('pointer.confirm')}
        </button>
      </div>
    )
  }

  if (view.kind === 'pending') {
    const left = Math.max(0, Math.ceil((view.expiresAt - now) / 1_000))
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-5 bg-slate-900 p-6 text-center text-white">
        <p className="text-xl font-semibold">{t(view.direction === 'out' ? 'pointer.presenceOut' : 'pointer.presenceIn')}</p>
        <p className="max-w-sm text-white/70">{t('pointer.presenceHint')}</p>
        <p className="font-mono text-6xl font-bold tracking-[0.3em]" data-testid="presence-code">{view.code}</p>
        {view.qr && <img src={view.qr} alt={t('pointer.presenceQrAlt')} className="h-44 w-44 rounded-lg bg-white p-2" />}
        <p className={`text-lg ${left <= 10 ? 'text-rose-300' : 'text-white/80'}`} data-testid="presence-countdown">
          {left > 0 ? t('pointer.presenceCountdown', { seconds: left }) : t('pointer.presenceExpiring')}
        </p>
        <Loader2 className="h-6 w-6 animate-spin opacity-60" />
      </div>
    )
  }

  const busy = view.kind === 'sending' || view.kind === 'locating'
  const ok = view.kind === 'punched' || view.kind === 'duplicate'
  const tone = view.kind === 'punched' ? (view.direction === 'in' ? 'bg-emerald-600' : 'bg-sky-700')
    : view.kind === 'duplicate' ? 'bg-amber-600' : busy ? 'bg-slate-800' : 'bg-rose-700'
  const Icon = busy ? (view.kind === 'locating' ? MapPin : Loader2)
    : view.kind === 'punched' ? (view.direction === 'in' ? LogIn : LogOut)
      : ok ? CheckCircle2 : XCircle

  let message: string
  if (view.kind === 'punched') message = t(`pointer.${view.direction}`, { time: view.time })
  else if (view.kind === 'duplicate') message = t('pointer.duplicate', { time: view.time })
  else message = t(`pointer.${view.kind}`)

  return (
    <div className={`flex min-h-screen flex-col items-center justify-center gap-6 ${tone} p-8 text-center text-white`}>
      <Icon className={`h-24 w-24 ${view.kind === 'sending' ? 'animate-spin' : ''}`} />
      <p className="text-3xl font-bold" data-testid="pointer-message">{message}</p>
      {view.kind === 'punched' && <p className="text-lg text-white/80">{view.kioskName}</p>}
      {view.kind === 'punched' && view.unusualDevice && (
        <p className="flex max-w-md items-center gap-2 rounded-lg bg-black/20 px-4 py-2 text-sm">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {t('pointer.unusualDevice')}
        </p>
      )}
      {view.kind === 'notOnSite' && <p className="max-w-md text-sm text-white/80">{t('pointer.notOnSiteHint')}</p>}
      {view.kind === 'notAllowed' && !token && (
        <button type="button" onClick={() => { void navigate('/login', { replace: true }) }}
          className="rounded-lg bg-white px-5 py-2 font-medium text-slate-900">{t('pointer.login')}</button>
      )}
    </div>
  )
}
