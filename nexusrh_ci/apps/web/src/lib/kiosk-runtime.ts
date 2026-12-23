/**
 * Badgeuse QR — mécanique de la borne, isolée de l'écran pour être testable :
 * file des scans hors ligne, décalage d'horloge avec le serveur, tri des
 * erreurs (panne réseau ≠ refus), code de présence, photo de contrôle, maintien
 * de l'écran allumé.
 */
import { apiErrorCode, apiStatus } from '@/lib/attendance-qr'

// ── File des scans hors ligne (mode B) ──────────────────────────────────────
// localStorage plutôt qu'IndexedDB : quelques centaines d'entrées de 150 octets,
// écriture synchrone (rien de perdu si l'onglet se ferme juste après le scan).
// Limite assumée : les codes de badge y restent en clair jusqu'au rejeu (24 h au
// plus). Les chiffrer ne protégerait rien : la clé serait sur la même tablette.

export const OFFLINE_QUEUE_KEY = 'nexusrh:kiosk-offline-queue'
/** Au-delà, les scans les plus anciens sont abandonnés et la borne l'affiche. */
export const OFFLINE_QUEUE_MAX = 500
/** Le serveur refuse tout rejeu plus ancien : inutile de garder le code de badge. */
export const OFFLINE_MAX_AGE_MS = 24 * 3_600_000

export interface QueuedScan {
  scanId: string; code: string; scannedAt: string
  /** Borne qui a lu le badge : une tablette réappairée ailleurs ne rejoue jamais ces scans. */
  kioskId?: string
}

export function readQueue(): QueuedScan[] {
  try {
    const raw = localStorage.getItem(OFFLINE_QUEUE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is QueuedScan =>
      typeof x === 'object' && x !== null
      && typeof (x as QueuedScan).scanId === 'string' && typeof (x as QueuedScan).code === 'string'
      && typeof (x as QueuedScan).scannedAt === 'string')
  } catch {
    return []
  }
}

/** Faux si le stockage refuse l'écriture (plein ou bloqué). */
function writeQueue(items: QueuedScan[]): boolean {
  try { localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(items)); return true } catch { return false }
}

/**
 * Garde un scan ; renvoie le nombre en attente, ou `null` s'il n'a PAS pu être
 * gardé — l'écran ne doit alors jamais annoncer un pointage enregistré.
 */
export function enqueueScan(item: QueuedScan, nowMs: number = Date.now()): number | null {
  const q = readQueue()
  if (!q.some((x) => x.scanId === item.scanId)) q.push(item)
  const kept = q.slice(-OFFLINE_QUEUE_MAX)
  if (!writeQueue(kept)) return null
  recordDropped(q.length - kept.length, nowMs)
  return kept.length
}

export function removeQueued(scanId: string): void {
  writeQueue(readQueue().filter((x) => x.scanId !== scanId))
}

/**
 * Efface les scans de plus de 24 h (ou à l'heure illisible) et ceux lus par une
 * AUTRE borne que `kioskId` ; renvoie leur nombre. `nowMs` doit être l'heure du SERVEUR : l'appelant ne purge qu'une
 * fois l'horloge recalée, une tablette à la mauvaise date viderait la file.
 */
export function purgeExpired(nowMs: number, kioskId?: string): number {
  const q = readQueue()
  const kept = q.filter((x) => nowMs - Date.parse(x.scannedAt) <= OFFLINE_MAX_AGE_MS
    && (!kioskId || !x.kioskId || x.kioskId === kioskId))
  const dropped = q.length - kept.length
  if (dropped > 0 && writeQueue(kept)) recordDropped(dropped, nowMs)
  return dropped
}

// ── Démarrage hors ligne : dernière session connue de la borne ──────────────
export const KIOSK_SNAPSHOT_KEY = 'nexusrh:kiosk-snapshot'

/** Garde réglages et décalage d'horloge (aucun secret : le jeton a sa propre clé). */
export function saveSnapshot(session: unknown, offsetMs: number): void {
  try { localStorage.setItem(KIOSK_SNAPSHOT_KEY, JSON.stringify({ session, offsetMs })) } catch { /* démarrage hors ligne indisponible */ }
}

export function readSnapshot<S extends { kiosk: object; tenant: object }>(): { session: S; offsetMs: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(KIOSK_SNAPSHOT_KEY) ?? 'null') as { session?: Partial<S>; offsetMs?: unknown } | null
    if (!v?.session?.kiosk || !v.session.tenant) return null
    return { session: v.session as S, offsetMs: typeof v.offsetMs === 'number' ? v.offsetMs : 0 }
  } catch {
    return null
  }
}

export function clearSnapshot(): void {
  try { localStorage.removeItem(KIOSK_SNAPSHOT_KEY) } catch { /* stockage indisponible */ }
}

/**
 * Service worker de la borne (portée `/borne`, écrit au build) : la page se
 * recharge sans internet. Absent en développement ; un échec n'empêche rien.
 */
export async function registerKioskWorker(enabled: boolean = import.meta.env.PROD): Promise<void> {
  if (!enabled || !('serviceWorker' in navigator)) return
  try {
    await navigator.serviceWorker.register('/borne-sw.js', { scope: '/borne', updateViaCache: 'none' })
    // Demande au navigateur de ne pas effacer la file ni la page sous pression disque.
    await navigator.storage?.persist?.()
  } catch { /* la borne fonctionne, sans démarrage hors ligne */ }
}

// ── Pointages perdus pour la borne : affichés (à saisir par la RH) ──────────
export const OFFLINE_REFUSED_KEY = 'nexusrh:kiosk-offline-refused'
export const OFFLINE_DROPPED_KEY = 'nexusrh:kiosk-offline-dropped'
/** Durée d'affichage d'un refus ou d'un abandon sur l'écran de la borne. */
export const REFUSED_DISPLAY_MS = 12 * 3_600_000

function readStamps(key: string, nowMs: number): number[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === 'number' && nowMs - x < REFUSED_DISPLAY_MS) : []
  } catch {
    return []
  }
}

function addStamps(key: string, count: number, nowMs: number): number {
  const kept = [...readStamps(key, nowMs), ...Array.from({ length: count }, () => nowMs)].slice(-500)
  try { localStorage.setItem(key, JSON.stringify(kept)) } catch { /* affichage seulement */ }
  return kept.length
}

/** Mémorise un rejeu refusé ; renvoie le nombre de refus encore affichés. */
export function recordRefused(nowMs: number = Date.now()): number {
  return addStamps(OFFLINE_REFUSED_KEY, 1, nowMs)
}

export function refusedCount(nowMs: number = Date.now()): number {
  return readStamps(OFFLINE_REFUSED_KEY, nowMs).length
}

/** Mémorise des scans abandonnés (file pleine, plus de 24 h). */
function recordDropped(count: number, nowMs: number): void {
  if (count > 0) addStamps(OFFLINE_DROPPED_KEY, count, nowMs)
}

export function droppedCount(nowMs: number = Date.now()): number {
  return readStamps(OFFLINE_DROPPED_KEY, nowMs).length
}

/**
 * Issue d'une requête de la borne :
 *  - `network` : panne (pas de réponse, délai, 5xx) → garder en file, réessayer ;
 *  - `throttled` : 429, ou 402 (abonnement en lecture seule) → réessayer plus tard,
 *    sans rien retirer : les pointages partent dès le déblocage ;
 *  - `refused` : toute autre réponse 4xx → refus définitif, retirer de la file ;
 *  - `auth` : borne révoquée / module coupé / tenant hors service.
 */
export type RequestOutcome = 'network' | 'throttled' | 'refused' | 'auth'

export function classifyError(err: unknown): RequestOutcome {
  const status = apiStatus(err)
  // 503 du tenant mis hors ligne (`offline: true`) ≠ 503 d'un proxy en panne.
  if (status === 503 && (err as { response?: { data?: { offline?: unknown } } }).response?.data?.offline === true) return 'auth'
  if (status === null || status >= 500) return 'network'
  if (status === 429 || status === 402) return 'throttled'
  if (status === 401) return 'auth'
  if (status === 403 && apiErrorCode(err) !== 'wrong_site') return 'auth'
  return 'refused'
}

export function newScanId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  // Repli (navigateur ancien) : uuid v4 depuis getRandomValues.
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

// ── Horloge ─────────────────────────────────────────────────────────────────
/** Décalage serveur − tablette (ms), mesuré au milieu de l'aller-retour. */
export function clockOffset(serverIso: string, sentAtMs: number, receivedAtMs: number): number {
  const server = Date.parse(serverIso)
  if (!Number.isFinite(server)) return 0
  return server - Math.round((sentAtMs + receivedAtMs) / 2)
}

// ── Code de présence (mode A validé par la borne) ───────────────────────────
/** `NXP123456` (QR du téléphone) ou `123456` (pavé) → `123456` ; sinon null. */
export function presenceCodeOf(raw: string): string | null {
  const m = /^(?:NXP)?(\d{6})$/.exec(raw.trim().toUpperCase())
  return m ? m[1]! : null
}

// ── Photo de contrôle ───────────────────────────────────────────────────────
export const PHOTO_WIDTH = 320

/** Image JPEG basse résolution de la vidéo (data URL), ou null si la caméra ne fournit rien. */
export function capturePhoto(video: HTMLVideoElement | null): string | null {
  try {
    if (!video || video.readyState < 2 || !video.videoWidth) return null
    const canvas = document.createElement('canvas')
    canvas.width = PHOTO_WIDTH
    canvas.height = Math.round((video.videoHeight / video.videoWidth) * PHOTO_WIDTH)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    const url = canvas.toDataURL('image/jpeg', 0.6)
    return url.startsWith('data:image/jpeg;base64,') ? url : null
  } catch {
    return null
  }
}

// ── Écran toujours allumé ───────────────────────────────────────────────────
interface WakeLockSentinelLike { release(): Promise<void> }
interface WakeLockLike { request(type: 'screen'): Promise<WakeLockSentinelLike> }

/** Demande l'écran allumé et le redemande au retour au premier plan. Renvoie la fonction d'arrêt. */
export function keepScreenOn(): () => void {
  const wl = (navigator as unknown as { wakeLock?: WakeLockLike }).wakeLock
  if (!wl) return () => undefined
  let sentinel: WakeLockSentinelLike | null = null
  let stopped = false
  const acquire = () => {
    if (stopped || document.visibilityState !== 'visible') return
    wl.request('screen').then((s) => { if (stopped) void s.release().catch(() => undefined); else sentinel = s }).catch(() => undefined)
  }
  const onVisible = () => { acquire() }
  document.addEventListener('visibilitychange', onVisible)
  acquire()
  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', onVisible)
    void sentinel?.release().catch(() => undefined)
  }
}
