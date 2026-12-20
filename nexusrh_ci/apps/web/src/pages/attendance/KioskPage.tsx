/**
 * Écran de la BORNE de pointage QR (`/borne`), en plein écran sur une tablette
 * ou un écran à l'entrée. Aucune session utilisateur : la borne s'authentifie
 * par son jeton d'appairage, reçu UNE fois dans le fragment du lien
 * (`/borne#pair=…`, jamais transmis au serveur web), puis gardé en
 * localStorage et présenté en en-tête.
 *
 *  - Mode A : QR tournant à scanner avec le téléphone (rafraîchi à chaque
 *    fenêtre de 30 s, l'horloge de la tablette n'intervient pas).
 *  - Mode B : badge personnel lu par la caméra (`BarcodeDetector`, si le
 *    navigateur le propose) ou par une douchette USB/Bluetooth, qui « tape »
 *    le code puis Entrée dans un champ toujours focalisé.
 *
 * Retour grand et lisible, minimum de données personnelles (prénom + initiale),
 * puis retour à l'accueil après quelques secondes.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CheckCircle2, LogIn, LogOut, XCircle, Clock, Camera, CameraOff, QrCode } from 'lucide-react'
import {
  abidjanTime, apiErrorCode, apiStatus, clearKioskToken, kioskApi, kioskHeaders, pairingTokenFromHash,
  readKioskToken, storeKioskToken, svgDataUrl,
} from '@/lib/attendance-qr'

interface KioskSession {
  kiosk: { id: string; name: string; modePhone: boolean; modeBadge: boolean }
  tenant: { name: string; primaryColor: string | null; logoUrl: string | null }
}

type ScreenError = 'unpaired' | 'moduleDisabled' | 'offline' | 'network'

type Feedback =
  | { kind: 'in' | 'out'; name: string; time: string }
  | { kind: 'duplicate'; name: string; time: string }
  | { kind: 'unknown' | 'wrongSite' | 'error' | 'locked' }

/** API `BarcodeDetector` (Shape Detection) — absente de la bibliothèque DOM de TypeScript. */
interface DetectedBarcode { rawValue: string }
interface BarcodeDetectorLike { detect(source: HTMLVideoElement): Promise<DetectedBarcode[]> }
type BarcodeDetectorCtor = new (opts: { formats: string[] }) => BarcodeDetectorLike

function barcodeDetectorCtor(): BarcodeDetectorCtor | null {
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
  return typeof ctor === 'function' ? ctor : null
}

const FEEDBACK_MS = 4_000
const SAME_CODE_DEBOUNCE_MS = 5_000

export default function KioskPage() {
  const { t } = useTranslation('attendance')
  const [token, setToken] = useState<string | null>(null)
  const [session, setSession] = useState<KioskSession | null>(null)
  const [screenError, setScreenError] = useState<ScreenError | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [code, setCode] = useState('')
  const [cameraOn, setCameraOn] = useState(false)
  const [cameraError, setCameraError] = useState(false)
  const [now, setNow] = useState(() => new Date())
  const inputRef = useRef<HTMLInputElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const busyRef = useRef(false)
  const lastCodeRef = useRef<{ code: string; at: number } | null>(null)

  // ── Appairage : fragment → localStorage, puis on efface le fragment ──────
  useEffect(() => {
    const fromHash = pairingTokenFromHash(window.location.hash)
    if (fromHash) {
      storeKioskToken(fromHash)
      window.history.replaceState(null, '', window.location.pathname)
    }
    const stored = readKioskToken()
    if (!stored) setScreenError('unpaired')
    setToken(stored)
  }, [])

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 15_000)
    return () => clearInterval(id)
  }, [])

  const handleAuthError = useCallback((err: unknown) => {
    const status = apiStatus(err)
    if (status === 401) { clearKioskToken(); setToken(null); setSession(null); setScreenError('unpaired') }
    else if (status === 403) setScreenError('moduleDisabled')
    else if (status === 503) setScreenError('offline')
    else setScreenError('network')
  }, [])

  // ── Session de la borne ─────────────────────────────────────────────────
  useEffect(() => {
    if (!token) return undefined
    let cancelled = false
    const load = async () => {
      try {
        const res = await kioskApi.get<{ data: KioskSession }>('/public/attendance-kiosk/session', { headers: kioskHeaders(token) })
        if (!cancelled) { setSession(res.data.data); setScreenError(null) }
      } catch (err) {
        if (!cancelled) handleAuthError(err)
      }
    }
    void load()
    // Revérifie régulièrement : une borne révoquée ou un module coupé s'affiche.
    const id = setInterval(() => { void load() }, 5 * 60_000)
    return () => { cancelled = true; clearInterval(id) }
  }, [token, handleAuthError])

  // ── Mode A : QR tournant ────────────────────────────────────────────────
  useEffect(() => {
    if (!token || !session?.kiosk.modePhone) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    const refresh = async () => {
      try {
        const res = await kioskApi.get<{ data: { svg: string; refreshInMs: number } }>('/public/attendance-kiosk/qr', { headers: kioskHeaders(token) })
        if (cancelled) return
        setQr(res.data.data.svg)
        timer = setTimeout(() => { void refresh() }, Math.max(1_000, res.data.data.refreshInMs + 250))
      } catch (err) {
        if (cancelled) return
        setQr(null)
        const status = apiStatus(err)
        if (status === 401 || status === 403 || status === 503) handleAuthError(err)
        else timer = setTimeout(() => { void refresh() }, 5_000)
      }
    }
    void refresh()
    return () => { cancelled = true; if (timer) clearTimeout(timer) }
  }, [token, session?.kiosk.modePhone, handleAuthError])

  // ── Retour à l'accueil après le message ─────────────────────────────────
  useEffect(() => {
    if (!feedback) return undefined
    const id = setTimeout(() => setFeedback(null), FEEDBACK_MS)
    return () => clearTimeout(id)
  }, [feedback])

  // ── Mode B : lecture d'un badge ─────────────────────────────────────────
  // Un seul scan traité à la fois (la caméra détecte plusieurs images par seconde).
  const releaseBusy = useCallback(() => { busyRef.current = false }, [])
  const submitBadge = useCallback(async (raw: string) => {
    const value = raw.trim()
    if (!token || !value || busyRef.current) return
    // Une caméra détecte le même code sur plusieurs images, une douchette peut
    // envoyer deux fois : un même code n'est soumis qu'une fois par 5 s.
    const last = lastCodeRef.current
    if (last && last.code === value && Date.now() - last.at < SAME_CODE_DEBOUNCE_MS) return
    lastCodeRef.current = { code: value, at: Date.now() }
    busyRef.current = true
    try {
      const res = await kioskApi.post<{ data: { status: 'punched' | 'duplicate'; direction: string; at: string; displayName: string } }>(
        '/public/attendance-kiosk/scan', { code: value }, { headers: kioskHeaders(token) },
      )
      const d = res.data.data
      const time = abidjanTime(d.at)
      if (d.status === 'duplicate') setFeedback({ kind: 'duplicate', name: d.displayName, time })
      else setFeedback({ kind: d.direction === 'out' ? 'out' : 'in', name: d.displayName, time })
    } catch (err) {
      const status = apiStatus(err)
      if (status === 404) setFeedback({ kind: 'unknown' })
      else if (apiErrorCode(err) === 'wrong_site') setFeedback({ kind: 'wrongSite' })
      else if (status === 402) setFeedback({ kind: 'locked' })
      else if (status === 401 || status === 503 || (status === 403 && apiErrorCode(err) !== 'wrong_site')) handleAuthError(err)
      else setFeedback({ kind: 'error' })
    } finally {
      releaseBusy()
    }
  }, [token, handleAuthError, releaseBusy])

  // Le champ douchette garde le focus en permanence.
  useEffect(() => {
    if (!session?.kiosk.modeBadge) return undefined
    const id = setInterval(() => {
      if (document.activeElement !== inputRef.current) inputRef.current?.focus()
    }, 1_000)
    inputRef.current?.focus()
    return () => clearInterval(id)
  }, [session?.kiosk.modeBadge])

  // Caméra de la borne + BarcodeDetector.
  useEffect(() => {
    if (!cameraOn) return undefined
    const Ctor = barcodeDetectorCtor()
    if (!Ctor || !navigator.mediaDevices?.getUserMedia) { setCameraError(true); setCameraOn(false); return undefined }
    let stream: MediaStream | null = null
    let timer: ReturnType<typeof setInterval> | undefined
    let cancelled = false
    const start = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false })
        if (cancelled) { stream.getTracks().forEach((tr) => tr.stop()); return }
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        await video.play()
        const detector = new Ctor({ formats: ['qr_code'] })
        timer = setInterval(() => {
          if (busyRef.current || video.readyState < 2) return
          detector.detect(video)
            .then((codes) => { const v = codes[0]?.rawValue; if (v) void submitBadge(v) })
            .catch(() => undefined)
        }, 350)
      } catch {
        if (!cancelled) { setCameraError(true); setCameraOn(false) }
      }
    }
    void start()
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
      stream?.getTracks().forEach((tr) => tr.stop())
    }
  }, [cameraOn, submitBadge])

  const canUseCamera = barcodeDetectorCtor() !== null

  // ── Rendu ───────────────────────────────────────────────────────────────
  if (screenError || !session) {
    const key = screenError ?? 'loading'
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-slate-950 p-8 text-center text-white">
        <QrCode className="h-16 w-16 opacity-60" />
        <h1 className="text-3xl font-bold">{t(`kiosk.screen.${key}.title`)}</h1>
        <p className="max-w-xl text-lg text-white/70">{t(`kiosk.screen.${key}.body`)}</p>
      </div>
    )
  }

  const accent = session.tenant.primaryColor ?? '#E85D04'

  return (
    <div className="relative flex min-h-screen flex-col bg-slate-950 text-white">
      <header className="flex items-center justify-between px-8 py-5" style={{ borderBottom: `4px solid ${accent}` }}>
        <div className="flex items-center gap-3">
          {session.tenant.logoUrl && <img src={session.tenant.logoUrl} alt="" className="h-10 w-auto rounded bg-white p-1" />}
          <div>
            <p className="text-xl font-semibold">{session.tenant.name}</p>
            <p className="text-sm text-white/60">{session.kiosk.name}</p>
          </div>
        </div>
        <p className="flex items-center gap-2 text-3xl font-bold tabular-nums"><Clock className="h-7 w-7" />{abidjanTime(now.toISOString())}</p>
      </header>

      <main className="flex flex-1 flex-wrap items-center justify-center gap-12 p-8">
        {session.kiosk.modePhone && (
          <section className="flex flex-col items-center gap-4" aria-label={t('kiosk.modeA.title')}>
            <h2 className="text-2xl font-semibold">{t('kiosk.modeA.title')}</h2>
            <div className="rounded-2xl bg-white p-4">
              {qr
                ? <img src={svgDataUrl(qr)} alt={t('kiosk.modeA.alt')} className="h-80 w-80" data-testid="kiosk-qr" />
                : <div className="flex h-80 w-80 items-center justify-center text-slate-500">{t('kiosk.modeA.loading')}</div>}
            </div>
            <p className="max-w-sm text-center text-white/70">{t('kiosk.modeA.hint')}</p>
          </section>
        )}

        {session.kiosk.modeBadge && (
          <section className="flex flex-col items-center gap-4" aria-label={t('kiosk.modeB.title')}>
            <h2 className="text-2xl font-semibold">{t('kiosk.modeB.title')}</h2>
            {cameraOn
              ? <video ref={videoRef} muted playsInline className="h-80 w-80 rounded-2xl bg-black object-cover" />
              : <div className="flex h-80 w-80 items-center justify-center rounded-2xl border-2 border-dashed border-white/30 p-6 text-center text-white/70">{t('kiosk.modeB.hint')}</div>}
            {canUseCamera && (
              <button type="button" onClick={() => { setCameraError(false); setCameraOn((v) => !v) }}
                className="inline-flex items-center gap-2 rounded-lg border border-white/30 px-4 py-2 text-sm hover:bg-white/10">
                {cameraOn ? <CameraOff className="h-4 w-4" /> : <Camera className="h-4 w-4" />}
                {cameraOn ? t('kiosk.modeB.cameraOff') : t('kiosk.modeB.cameraOn')}
              </button>
            )}
            {cameraError && <p className="text-sm text-amber-300">{t('kiosk.modeB.cameraError')}</p>}
            {/* Douchette : champ toujours focalisé, le lecteur tape le code puis Entrée. */}
            <input
              ref={inputRef}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); const v = code; setCode(''); void submitBadge(v) }
              }}
              aria-label={t('kiosk.modeB.inputLabel')}
              autoComplete="off" autoCorrect="off" autoCapitalize="characters" spellCheck={false}
              className="w-80 rounded-lg border border-white/20 bg-white/5 px-3 py-2 text-center text-sm tracking-widest text-white/80 outline-none focus:border-white/50"
              placeholder={t('kiosk.modeB.inputPlaceholder')}
            />
          </section>
        )}
      </main>

      {feedback && <FeedbackOverlay feedback={feedback} />}
    </div>
  )
}

function FeedbackOverlay({ feedback }: { feedback: Feedback }) {
  const { t } = useTranslation('attendance')
  const ok = feedback.kind === 'in' || feedback.kind === 'out' || feedback.kind === 'duplicate'
  const bg = feedback.kind === 'in' ? 'bg-emerald-600' : feedback.kind === 'out' ? 'bg-sky-700'
    : feedback.kind === 'duplicate' ? 'bg-amber-600' : 'bg-rose-700'
  const Icon = feedback.kind === 'in' ? LogIn : feedback.kind === 'out' ? LogOut : ok ? CheckCircle2 : XCircle
  return (
    <div role="status" aria-live="assertive" data-testid="kiosk-feedback"
      className={`absolute inset-0 flex flex-col items-center justify-center gap-6 ${bg} p-8 text-center text-white`}>
      <Icon className="h-28 w-28" />
      {'name' in feedback && <p className="text-5xl font-bold">{feedback.name}</p>}
      <p className="text-4xl font-semibold">
        {'time' in feedback ? t(`kiosk.feedback.${feedback.kind}`, { time: feedback.time }) : t(`kiosk.feedback.${feedback.kind}`)}
      </p>
    </div>
  )
}
