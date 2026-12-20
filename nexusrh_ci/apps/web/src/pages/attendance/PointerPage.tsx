/**
 * Page ouverte par le téléphone du salarié quand il scanne le QR tournant de
 * la borne (`/pointer?k=<borne>&t=<jeton>`).
 *
 * Le pointage est fait côté API pour le salarié du JETON DE SESSION : la page
 * n'envoie que l'identifiant de la borne, le jeton tournant et l'identifiant
 * aléatoire de cet appareil. Sans session, elle mémorise l'adresse, renvoie
 * vers la connexion, puis y revient. Tout refus d'accès reçoit le même
 * message neutre, sans nom de borne, d'organisation ni de salarié.
 */
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { CheckCircle2, LogIn, LogOut, XCircle, Loader2, AlertTriangle } from 'lucide-react'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/authStore'
import { abidjanTime, apiErrorCode, apiStatus, deviceId, rememberPostLogin } from '@/lib/attendance-qr'

type PointerState =
  | { kind: 'loading' }
  | { kind: 'punched'; direction: 'in' | 'out'; time: string; kioskName: string; unusualDevice: boolean }
  | { kind: 'duplicate'; time: string }
  | { kind: 'expired' | 'invalid' | 'notAllowed' | 'wrongSite' | 'locked' | 'error' }

interface PunchResponse {
  data: { status: 'punched' | 'duplicate'; direction: string; at: string; kioskName: string; unusualDevice: boolean }
}

export default function PointerPage() {
  const { t } = useTranslation('attendance')
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const token = useAuthStore((s) => s.token)
  const [state, setState] = useState<PointerState>({ kind: 'loading' })
  const sentRef = useRef(false)

  const k = params.get('k') ?? ''
  const tok = params.get('t') ?? ''

  useEffect(() => {
    if (!k || !tok) { setState({ kind: 'invalid' }); return }
    if (!token) {
      rememberPostLogin(`/pointer?k=${encodeURIComponent(k)}&t=${encodeURIComponent(tok)}`)
      setState({ kind: 'notAllowed' })
      const id = setTimeout(() => { void navigate('/login', { replace: true }) }, 1_500)
      return () => clearTimeout(id)
    }
    // Un seul envoi par ouverture de page (StrictMode monte deux fois en dev).
    if (sentRef.current) return undefined
    sentRef.current = true
    const send = async () => {
      try {
        const res = await api.post<PunchResponse>('/attendance/qr/punch', { k, t: tok, d: deviceId() ?? undefined })
        const d = res.data.data
        if (d.status === 'duplicate') setState({ kind: 'duplicate', time: abidjanTime(d.at) })
        else setState({
          kind: 'punched', direction: d.direction === 'out' ? 'out' : 'in', time: abidjanTime(d.at),
          kioskName: d.kioskName, unusualDevice: d.unusualDevice,
        })
      } catch (err) {
        const status = apiStatus(err)
        const code = apiErrorCode(err)
        if (code === 'qr_expired' || status === 410) setState({ kind: 'expired' })
        else if (code === 'wrong_site') setState({ kind: 'wrongSite' })
        else if (code === 'qr_invalid') setState({ kind: 'invalid' })
        else if (status === 402) setState({ kind: 'locked' })
        else if (status === 401 || status === 403 || status === 404) setState({ kind: 'notAllowed' })
        else setState({ kind: 'error' })
      }
    }
    void send()
    return undefined
  }, [k, tok, token, navigate])

  const ok = state.kind === 'punched' || state.kind === 'duplicate'
  const tone = state.kind === 'punched' ? (state.direction === 'in' ? 'bg-emerald-600' : 'bg-sky-700')
    : state.kind === 'duplicate' ? 'bg-amber-600' : state.kind === 'loading' ? 'bg-slate-800' : 'bg-rose-700'
  const Icon = state.kind === 'loading' ? Loader2
    : state.kind === 'punched' ? (state.direction === 'in' ? LogIn : LogOut)
      : ok ? CheckCircle2 : XCircle

  let message: string
  if (state.kind === 'punched') message = t(`pointer.${state.direction}`, { time: state.time })
  else if (state.kind === 'duplicate') message = t('pointer.duplicate', { time: state.time })
  else message = t(`pointer.${state.kind}`)

  return (
    <div className={`flex min-h-screen flex-col items-center justify-center gap-6 ${tone} p-8 text-center text-white`}>
      <Icon className={`h-24 w-24 ${state.kind === 'loading' ? 'animate-spin' : ''}`} />
      <p className="text-3xl font-bold" data-testid="pointer-message">{message}</p>
      {state.kind === 'punched' && <p className="text-lg text-white/80">{state.kioskName}</p>}
      {state.kind === 'punched' && state.unusualDevice && (
        <p className="flex max-w-md items-center gap-2 rounded-lg bg-black/20 px-4 py-2 text-sm">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {t('pointer.unusualDevice')}
        </p>
      )}
      {state.kind === 'notAllowed' && !token && (
        <button type="button" onClick={() => { void navigate('/login', { replace: true }) }}
          className="rounded-lg bg-white px-5 py-2 font-medium text-slate-900">{t('pointer.login')}</button>
      )}
    </div>
  )
}
