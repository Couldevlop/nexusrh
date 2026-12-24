/**
 * Écran de la BORNE de pointage QR (`/borne`), en plein écran sur une tablette
 * ou un écran à l'entrée. Aucune session utilisateur : la borne s'authentifie
 * par son jeton d'appairage, reçu UNE fois dans le fragment du lien
 * (`/borne#pair=…`, jamais transmis au serveur web), puis gardé en
 * localStorage et présenté en en-tête.
 *
 *  - Mode A : QR tournant à scanner avec le téléphone. Si la borne valide la
 *    présence (défaut), le téléphone reçoit ensuite un code de 6 chiffres (ou
 *    un petit QR « NXP… ») que la borne lit — caméra, douchette ou pavé.
 *  - Mode B : badge personnel lu par la caméra (voir `lib/qr-camera`) ou par une douchette USB/Bluetooth, qui « tape »
 *    le code puis Entrée dans un champ toujours focalisé.
 *
 * Fiabilité : signal de vie chaque minute (heure du serveur, réglages), file
 * des badges lus pendant une coupure, rejouée au retour ; reprise automatique
 * après une panne ; démarrage sans internet (service worker `/borne-sw.js` et
 * dernière session connue) ; écran maintenu allumé ; jamais de plantage si la
 * caméra est refusée. Retour grand et lisible, puis retour à l'accueil.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CheckCircle2, LogIn, LogOut, XCircle, Clock, Camera, CameraOff, QrCode, WifiOff, Delete } from 'lucide-react'
import {
  abidjanTime, apiErrorCode, apiStatus, clearKioskToken, kioskApi, kioskHeaders, pairingTokenFromHash,
  readKioskToken, storeKioskToken, svgDataUrl,
} from '@/lib/attendance-qr'
import {
  capturePhoto, classifyError, clearSnapshot, clockOffset, droppedCount, enqueueScan, keepScreenOn, newScanId,
  presenceCodeOf, purgeExpired, readQueue, readSnapshot, recordRefused, refusedCount, registerKioskWorker,
  removeQueued, saveSnapshot,
} from '@/lib/kiosk-runtime'
import { cameraAvailable, createQrReader } from '@/lib/qr-camera'

interface KioskSettings { id: string; name: string; modePhone: boolean; modeBadge: boolean; presenceCheck: boolean; photoEnabled: boolean }
interface KioskSession {
  kiosk: KioskSettings
  serverTime?: string
  tenant: { name: string; primaryColor: string | null; logoUrl: string | null }
}

type ScreenError = 'unpaired' | 'moduleDisabled' | 'offline' | 'network'

type Feedback =
  | { kind: 'in' | 'out'; name: string; time: string }
  | { kind: 'duplicate'; name: string; time: string }
  | { kind: 'queued'; time: string }
  | { kind: 'unknown' | 'wrongSite' | 'error' | 'locked' | 'notSaved' | 'codeInvalid' | 'codeStale' | 'tooManyAttempts' }

interface PunchData { status: 'punched' | 'duplicate'; direction: string; at: string; displayName: string }

const FEEDBACK_MS = 4_000
const SAME_CODE_DEBOUNCE_MS = 5_000
/** Signal de vie (le serveur trace les coupures à partir de ces signaux). */
export const HEARTBEAT_MS = 60_000
/** Reprise après une panne : nouvel essai à ce rythme. */
export const RETRY_MS = 15_000

export default function KioskPage() {
  const { t } = useTranslation('attendance')
  const [token, setToken] = useState<string | null>(null)
  const [session, setSession] = useState<KioskSession | null>(null)
  const [screenError, setScreenError] = useState<ScreenError | null>(null)
  const [online, setOnline] = useState(true)
  const [pending, setPending] = useState(() => readQueue().length)
  const [refused, setRefused] = useState(() => refusedCount())
  const [dropped, setDropped] = useState(() => droppedCount())
  const [qr, setQr] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [code, setCode] = useState('')
  const [keypad, setKeypad] = useState('')
  const [cameraOn, setCameraOn] = useState(false)
  const [cameraError, setCameraError] = useState(false)
  const [now, setNow] = useState(() => new Date())
  const inputRef = useRef<HTMLInputElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const photoVideoRef = useRef<HTMLVideoElement>(null)
  const busyRef = useRef(false)
  const flushingRef = useRef(false)
  const offsetRef = useRef(0)
  /** Vrai dès qu'une réponse du serveur a recalé l'horloge depuis l'ouverture de la page. */
  const clockSyncedRef = useRef(false)
  const kioskIdRef = useRef<string | undefined>(undefined)
  const lastCodeRef = useRef<{ code: string; at: number } | null>(null)

  // ── Appairage : fragment → localStorage, puis on efface le fragment ──────
  // Lien ouvert dans l'onglet déjà sur `/borne` : le navigateur ne recharge pas
  // la page (seul le fragment change), d'où l'écoute de `hashchange`.
  useEffect(() => {
    const adopt = () => {
      const fromHash = pairingTokenFromHash(window.location.hash)
      if (fromHash) {
        storeKioskToken(fromHash)
        clearSnapshot()
        window.history.replaceState(null, '', window.location.pathname)
        setScreenError(null)
      }
      const stored = readKioskToken()
      if (!stored) setScreenError('unpaired')
      setToken(stored)
    }
    adopt()
    window.addEventListener('hashchange', adopt)
    return () => window.removeEventListener('hashchange', adopt)
  }, [])

  // Scans de plus de 24 h : effacés, et signalés sur l'écran. Jamais avec une
  // horloge non recalée (tablette redémarrée à une mauvaise date).
  const purgeQueue = useCallback(() => {
    if (clockSyncedRef.current) purgeExpired(Date.now() + offsetRef.current, kioskIdRef.current)
    setPending(readQueue().length); setRefused(refusedCount()); setDropped(droppedCount())
  }, [])

  useEffect(() => {
    const id = setInterval(() => { setNow(new Date()); purgeQueue() }, 15_000)
    return () => clearInterval(id)
  }, [purgeQueue])

  // Écran toujours allumé (Wake Lock, redemandé au retour au premier plan).
  useEffect(() => keepScreenOn(), [])

  const handleAuthError = useCallback((err: unknown) => {
    const status = apiStatus(err)
    if (status === 401) { clearKioskToken(); clearSnapshot(); setToken(null); setSession(null); setScreenError('unpaired') }
    else if (status === 403) setScreenError('moduleDisabled')
    else if (status === 503) setScreenError('offline')
    else setScreenError('network')
  }, [])

  // ── Rejeu de la file hors ligne : du plus ancien au plus récent ─────────
  const flushQueue = useCallback(async () => {
    if (!token || flushingRef.current) return
    flushingRef.current = true
    purgeQueue()
    try {
      for (const item of readQueue()) {
        const { scanId, code: badgeCode, scannedAt } = item
        try {
          await kioskApi.post('/public/attendance-kiosk/scan', { scanId, code: badgeCode, scannedAt }, { headers: kioskHeaders(token) })
          removeQueued(item.scanId)
        } catch (err) {
          const outcome = classifyError(err)
          // Refus définitif (déjà rejeté, hors coupure, trop ancien…) : retiré
          // de la file pour ne pas tourner en boucle ; la RH le saisira.
          if (outcome === 'refused') { removeQueued(item.scanId); setRefused(recordRefused()); continue }
          if (outcome === 'auth') handleAuthError(err)
          break
        }
      }
    } finally {
      flushingRef.current = false
      setPending(readQueue().length)
    }
  }, [token, handleAuthError, purgeQueue])

  // ── Session de la borne, reprise automatique ────────────────────────────
  useEffect(() => {
    if (!token) return undefined
    let cancelled = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      const sent = Date.now()
      try {
        const res = await kioskApi.get<{ data: KioskSession }>('/public/attendance-kiosk/session', { headers: kioskHeaders(token) })
        if (cancelled) return
        if (res.data.data.serverTime) {
          offsetRef.current = clockOffset(res.data.data.serverTime, sent, Date.now())
          clockSyncedRef.current = true
        }
        kioskIdRef.current = res.data.data.kiosk.id
        saveSnapshot(res.data.data, offsetRef.current)
        setSession(res.data.data); setScreenError(null); setOnline(true)
        void flushQueue()
      } catch (err) {
        if (cancelled) return
        // Démarrage pendant une panne : derniers réglages connus, les badges lus
        // vont en file. Jamais sur un refus du serveur (borne révoquée, module coupé).
        const snapshot = classifyError(err) === 'network' ? readSnapshot<KioskSession>() : null
        if (snapshot) {
          if (!clockSyncedRef.current) offsetRef.current = snapshot.offsetMs
          kioskIdRef.current = snapshot.session.kiosk.id
          setSession((s) => s ?? snapshot.session); setScreenError(null); setOnline(false)
        } else handleAuthError(err)
        // Panne réseau, tenant suspendu, module coupé : on réessaie tout seul.
        if (apiStatus(err) !== 401) retry = setTimeout(() => { void load() }, RETRY_MS)
      }
    }
    void load()
    return () => { cancelled = true; if (retry) clearTimeout(retry) }
  }, [token, handleAuthError, flushQueue])

  // ── Signal de vie : heure du serveur, réglages, rejeu de la file ────────
  const hasSession = session !== null
  useEffect(() => { if (hasSession) void registerKioskWorker() }, [hasSession])
  useEffect(() => { if (session && clockSyncedRef.current) saveSnapshot(session, offsetRef.current) }, [session])
  useEffect(() => {
    if (!token || !hasSession) return undefined
    let cancelled = false
    const beat = async () => {
      const sent = Date.now()
      try {
        const res = await kioskApi.post<{ data: { serverTime: string; kiosk: KioskSettings } }>(
          '/public/attendance-kiosk/heartbeat', {}, { headers: kioskHeaders(token) },
        )
        if (cancelled) return
        offsetRef.current = clockOffset(res.data.data.serverTime, sent, Date.now())
        clockSyncedRef.current = true
        setSession((s) => (s ? { ...s, kiosk: res.data.data.kiosk } : s))
        // Module réactivé ou entreprise rétablie : la borne repart sans rechargement.
        setScreenError(null)
        setOnline(true)
        void flushQueue()
      } catch (err) {
        if (cancelled) return
        const outcome = classifyError(err)
        if (outcome === 'auth') handleAuthError(err)
        else if (outcome === 'network') setOnline(false)
      }
    }
    // Hors ligne : on sonde plus souvent pour reprendre vite.
    const id = setInterval(() => { void beat() }, online ? HEARTBEAT_MS : RETRY_MS)
    return () => { cancelled = true; clearInterval(id) }
  }, [token, hasSession, online, handleAuthError, flushQueue])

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
        setOnline(true)
        timer = setTimeout(() => { void refresh() }, Math.max(1_000, res.data.data.refreshInMs + 250))
      } catch (err) {
        if (cancelled) return
        setQr(null)
        const outcome = classifyError(err)
        if (outcome === 'auth') handleAuthError(err)
        else {
          if (outcome === 'network') setOnline(false)
          timer = setTimeout(() => { void refresh() }, 5_000)
        }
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

  // ── Photo de contrôle : caméra frontale ouverte tant que l'option est active ──
  const photoEnabled = session?.kiosk.photoEnabled === true
  useEffect(() => {
    if (!photoEnabled || cameraOn || !navigator.mediaDevices?.getUserMedia) return undefined
    let stream: MediaStream | null = null
    let cancelled = false
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 } }, audio: false })
      .then(async (s) => {
        if (cancelled) { s.getTracks().forEach((tr) => tr.stop()); return }
        stream = s
        const v = photoVideoRef.current
        if (v) { v.srcObject = s; await v.play().catch(() => undefined) }
      })
      // Caméra refusée ou absente : les pointages passent, marqués « sans photo ».
      .catch(() => undefined)
    return () => { cancelled = true; stream?.getTracks().forEach((tr) => tr.stop()) }
  }, [photoEnabled, cameraOn])

  const takePhoto = useCallback((): string | undefined => {
    if (!photoEnabled) return undefined
    return capturePhoto(cameraOn ? videoRef.current : photoVideoRef.current) ?? undefined
  }, [photoEnabled, cameraOn])

  const showPunch = useCallback((d: PunchData) => {
    const time = abidjanTime(d.at)
    if (d.status === 'duplicate') setFeedback({ kind: 'duplicate', name: d.displayName, time })
    else setFeedback({ kind: d.direction === 'out' ? 'out' : 'in', name: d.displayName, time })
  }, [])

  // ── Code de présence (mode A) ───────────────────────────────────────────
  const releaseBusy = useCallback(() => { busyRef.current = false }, [])
  const submitPresence = useCallback(async (presence: string) => {
    if (!token || busyRef.current) return
    busyRef.current = true
    try {
      const photo = takePhoto()
      const res = await kioskApi.post<{ data: PunchData }>(
        '/public/attendance-kiosk/presence', { code: presence, ...(photo ? { photo } : {}) }, { headers: kioskHeaders(token) },
      )
      showPunch(res.data.data)
    } catch (err) {
      const status = apiStatus(err)
      const errCode = apiErrorCode(err)
      if (errCode === 'too_many_attempts') setFeedback({ kind: 'tooManyAttempts' })
      else if (errCode === 'presence_stale') setFeedback({ kind: 'codeStale' })
      else if (errCode === 'wrong_site') setFeedback({ kind: 'wrongSite' })
      else if (status === 404) setFeedback({ kind: 'codeInvalid' })
      else if (status === 402) setFeedback({ kind: 'locked' })
      else {
        const outcome = classifyError(err)
        if (outcome === 'auth') handleAuthError(err)
        else { if (outcome === 'network') setOnline(false); setFeedback({ kind: 'error' }) }
      }
    } finally {
      releaseBusy()
    }
  }, [token, takePhoto, showPunch, handleAuthError, releaseBusy])

  // ── Mode B : lecture d'un badge (ou d'un code de présence) ──────────────
  // Un seul scan traité à la fois (la caméra détecte plusieurs images par seconde).
  const submitScan = useCallback(async (raw: string) => {
    const value = raw.trim()
    if (!token || !value || busyRef.current) return
    // Une caméra détecte le même code sur plusieurs images, une douchette peut
    // envoyer deux fois : un même code n'est soumis qu'une fois par 5 s.
    const last = lastCodeRef.current
    if (last && last.code === value && Date.now() - last.at < SAME_CODE_DEBOUNCE_MS) return
    lastCodeRef.current = { code: value, at: Date.now() }
    const presence = presenceCodeOf(value)
    if (presence) { await submitPresence(presence); return }
    busyRef.current = true
    const scanId = newScanId()
    const scannedAt = new Date(Date.now() + offsetRef.current).toISOString()
    try {
      const photo = takePhoto()
      const res = await kioskApi.post<{ data: PunchData }>(
        '/public/attendance-kiosk/scan', { code: value, scanId, ...(photo ? { photo } : {}) }, { headers: kioskHeaders(token) },
      )
      showPunch(res.data.data)
    } catch (err) {
      const status = apiStatus(err)
      const outcome = classifyError(err)
      if (outcome === 'network') {
        // Coupure : le scan est gardé (heure corrigée du décalage serveur) et rejoué au retour.
        const waiting = enqueueScan({ scanId, code: value, scannedAt, kioskId: kioskIdRef.current }, Date.now() + offsetRef.current)
        setOnline(false)
        if (waiting === null) setFeedback({ kind: 'notSaved' })
        else { setPending(waiting); setDropped(droppedCount()); setFeedback({ kind: 'queued', time: abidjanTime(scannedAt) }) }
      } else if (status === 404) setFeedback({ kind: 'unknown' })
      else if (apiErrorCode(err) === 'wrong_site') setFeedback({ kind: 'wrongSite' })
      else if (status === 402) setFeedback({ kind: 'locked' })
      else if (outcome === 'auth') handleAuthError(err)
      else setFeedback({ kind: 'error' })
    } finally {
      releaseBusy()
    }
  }, [token, takePhoto, showPunch, submitPresence, handleAuthError, releaseBusy])

  // Le champ douchette garde le focus en permanence.
  const scanFieldShown = session?.kiosk.modeBadge === true || (session?.kiosk.modePhone === true && session.kiosk.presenceCheck)
  useEffect(() => {
    if (!scanFieldShown) return undefined
    const id = setInterval(() => {
      if (document.activeElement !== inputRef.current) inputRef.current?.focus({ preventScroll: true })
    }, 1_000)
    inputRef.current?.focus({ preventScroll: true })
    return () => clearInterval(id)
  }, [scanFieldShown])

  // Lecture des badges par la caméra de la borne.
  useEffect(() => {
    if (!cameraOn) return undefined
    if (!cameraAvailable()) { setCameraError(true); setCameraOn(false); return undefined }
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
        const read = createQrReader()
        let reading = false
        timer = setInterval(() => {
          if (reading || busyRef.current || video.readyState < 2) return
          reading = true
          read(video)
            .then((v) => { if (v && !cancelled) void submitScan(v) })
            .catch(() => undefined)
            .finally(() => { reading = false })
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
  }, [cameraOn, submitScan])

  const canUseCamera = cameraAvailable()

  // ── Rendu ───────────────────────────────────────────────────────────────
  if (screenError || !session) {
    const key = screenError ?? 'loading'
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-slate-950 p-8 text-center text-white">
        <QrCode className="h-16 w-16 opacity-60" />
        <h1 className="text-4xl font-bold">{t(`kiosk.screen.${key}.title`)}</h1>
        <p className="max-w-xl text-xl text-white/70">{t(`kiosk.screen.${key}.body`)}</p>
        {key === 'network' && <p className="text-base text-white/50">{t('kiosk.retrying')}</p>}
      </div>
    )
  }

  const accent = session.tenant.primaryColor ?? '#E85D04'
  const presenceMode = session.kiosk.modePhone && session.kiosk.presenceCheck
  const pressKey = (k: string) => {
    if (k === 'del') { setKeypad((v) => v.slice(0, -1)); return }
    const next = (keypad + k).slice(0, 6)
    setKeypad(next)
    if (next.length === 6) { setKeypad(''); void submitPresence(next) }
  }

  return (
    <div className="relative flex min-h-screen flex-col bg-slate-950 text-white">
      <header className="sticky top-0 z-10 flex items-center justify-between bg-slate-950 px-8 py-5" style={{ borderBottom: `4px solid ${accent}` }}>
        <div className="flex items-center gap-3">
          {session.tenant.logoUrl && <img src={session.tenant.logoUrl} alt="" className="h-10 w-auto rounded bg-white p-1" />}
          <div>
            <p className="text-2xl font-semibold">{session.tenant.name}</p>
            <p className="text-base text-white/60">{session.kiosk.name}</p>
          </div>
        </div>
        <p className="flex items-center gap-2 text-4xl font-bold tabular-nums"><Clock className="h-8 w-8" />{abidjanTime(new Date(now.getTime() + offsetRef.current).toISOString())}</p>
      </header>

      {(!online || pending > 0) && (
        <div role="status" data-testid="kiosk-offline-banner"
          className="flex items-center justify-center gap-3 bg-amber-500 px-6 py-3 text-xl font-semibold text-slate-950">
          <WifiOff className="h-6 w-6" />
          {online ? t('kiosk.offline.replaying', { count: pending }) : t('kiosk.offline.banner', { count: pending })}
        </div>
      )}

      {refused > 0 && (
        <div role="status" data-testid="kiosk-refused-banner"
          className="flex items-center justify-center gap-3 bg-rose-700 px-6 py-3 text-xl font-semibold text-white">
          <XCircle className="h-6 w-6" />{t('kiosk.offline.refused', { count: refused })}
        </div>
      )}

      {dropped > 0 && (
        <div role="status" data-testid="kiosk-dropped-banner"
          className="flex items-center justify-center gap-3 bg-rose-700 px-6 py-3 text-xl font-semibold text-white">
          <XCircle className="h-6 w-6" />{t('kiosk.offline.dropped', { count: dropped })}
        </div>
      )}

      <main className="flex flex-1 flex-wrap items-center justify-center gap-12 p-8 [@media(max-height:1000px)]:gap-8 [@media(max-height:1000px)]:p-4">
        {session.kiosk.modePhone && (
          <section className="flex flex-col items-center gap-4" aria-label={t('kiosk.modeA.title')}>
            <h2 className="text-3xl font-semibold">{t('kiosk.modeA.title')}</h2>
            {/* Écran peu haut : pavé à côté du QR, pour que tout tienne sans défiler. */}
            <div className="flex flex-col items-center gap-4 [@media(max-height:1000px)]:flex-row [@media(max-height:1000px)]:flex-wrap [@media(max-height:1000px)]:justify-center">
            <div className="rounded-2xl bg-white p-4">
              {!online
                ? <div className="flex h-80 w-80 items-center justify-center p-6 text-center text-lg text-slate-700" data-testid="kiosk-modeA-offline">{t('kiosk.offline.modeA')}</div>
                : qr
                  ? <img src={svgDataUrl(qr)} alt={t('kiosk.modeA.alt')} className="h-80 w-80" data-testid="kiosk-qr" />
                  : <div className="flex h-80 w-80 items-center justify-center text-slate-500">{t('kiosk.modeA.loading')}</div>}
            </div>
            {presenceMode && online && (
              <div className="flex flex-col items-center gap-2" aria-label={t('kiosk.keypad.label')}>
                <p className="h-10 font-mono text-3xl tracking-[0.4em]" data-testid="kiosk-keypad-value">{keypad.padEnd(6, '·')}</p>
                <div className="grid grid-cols-3 gap-2">
                  {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0'].map((k) => (
                    <button key={k} type="button" onClick={() => pressKey(k)}
                      aria-label={k === 'del' ? t('kiosk.keypad.delete') : k}
                      className="h-14 w-20 rounded-xl bg-white/10 text-2xl font-bold active:bg-white/30">
                      {k === 'del' ? <Delete className="mx-auto h-6 w-6" /> : k}
                    </button>
                  ))}
                </div>
              </div>
            )}
            </div>
            <p className="max-w-sm text-center text-lg text-white/70">{t(presenceMode ? 'kiosk.modeA.hintPresence' : 'kiosk.modeA.hint')}</p>
          </section>
        )}

        {session.kiosk.modeBadge && (
          <section className="flex flex-col items-center gap-4" aria-label={t('kiosk.modeB.title')}>
            <h2 className="text-3xl font-semibold">{t('kiosk.modeB.title')}</h2>
            {cameraOn
              ? <video ref={videoRef} muted playsInline className="h-80 w-80 rounded-2xl bg-black object-cover" />
              : <div className="flex h-80 w-80 items-center justify-center rounded-2xl border-2 border-dashed border-white/30 p-6 text-center text-lg text-white/70">{t('kiosk.modeB.hint')}</div>}
            {canUseCamera && (
              <button type="button" onClick={() => { setCameraError(false); setCameraOn((v) => !v) }}
                className="inline-flex items-center gap-2 rounded-lg border border-white/30 px-4 py-2 text-base hover:bg-white/10">
                {cameraOn ? <CameraOff className="h-5 w-5" /> : <Camera className="h-5 w-5" />}
                {cameraOn ? t('kiosk.modeB.cameraOff') : t('kiosk.modeB.cameraOn')}
              </button>
            )}
            {cameraError && <p className="text-base text-amber-300">{t('kiosk.modeB.cameraError')}</p>}
          </section>
        )}
      </main>

      {scanFieldShown && (
        // Douchette : champ toujours focalisé, le lecteur tape le code puis Entrée.
        // `inputMode="none"` : pas de clavier virtuel qui masquerait l'écran.
        <div className="flex justify-center pb-4">
          <input
            ref={inputRef}
            value={code}
            inputMode="none"
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); const v = code; setCode(''); void submitScan(v) }
            }}
            aria-label={t('kiosk.modeB.inputLabel')}
            autoComplete="off" autoCorrect="off" autoCapitalize="characters" spellCheck={false}
            className="w-80 rounded-lg border border-white/20 bg-white/5 px-3 py-2 text-center text-sm tracking-widest text-white/80 outline-none focus:border-white/50"
            placeholder={t('kiosk.modeB.inputPlaceholder')}
          />
        </div>
      )}

      {photoEnabled && (
        <p className="px-8 pb-4 text-center text-base text-white/60" data-testid="kiosk-photo-notice">{t('kiosk.photoNotice')}</p>
      )}
      {photoEnabled && !cameraOn && <video ref={photoVideoRef} muted playsInline aria-hidden="true" className="pointer-events-none fixed bottom-0 left-0 h-px w-px opacity-0" />}

      {feedback && <FeedbackOverlay feedback={feedback} />}
    </div>
  )
}

function FeedbackOverlay({ feedback }: { feedback: Feedback }) {
  const { t } = useTranslation('attendance')
  const ok = feedback.kind === 'in' || feedback.kind === 'out' || feedback.kind === 'duplicate' || feedback.kind === 'queued'
  const bg = feedback.kind === 'in' ? 'bg-emerald-600' : feedback.kind === 'out' ? 'bg-sky-700'
    : feedback.kind === 'duplicate' || feedback.kind === 'queued' ? 'bg-amber-600' : 'bg-rose-700'
  const Icon = feedback.kind === 'in' ? LogIn : feedback.kind === 'out' ? LogOut : ok ? CheckCircle2 : XCircle
  return (
    <div role="status" aria-live="assertive" data-testid="kiosk-feedback"
      className={`fixed inset-0 z-20 flex flex-col items-center justify-center gap-6 ${bg} p-8 text-center text-white`}>
      <Icon className="h-32 w-32" />
      {'name' in feedback && <p className="text-6xl font-bold">{feedback.name}</p>}
      <p className="text-5xl font-semibold">
        {'time' in feedback ? t(`kiosk.feedback.${feedback.kind}`, { time: feedback.time }) : t(`kiosk.feedback.${feedback.kind}`)}
      </p>
    </div>
  )
}
