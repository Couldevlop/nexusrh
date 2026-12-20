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
// Limite assumée : les codes de badge y restent en clair jusqu'au rejeu.

export const OFFLINE_QUEUE_KEY = 'nexusrh:kiosk-offline-queue'
/** Au-delà, les scans les plus anciens sont abandonnés (le serveur les refuserait après 24 h). */
export const OFFLINE_QUEUE_MAX = 500

export interface QueuedScan { scanId: string; code: string; scannedAt: string }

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

function writeQueue(items: QueuedScan[]): void {
  try { localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(items.slice(-OFFLINE_QUEUE_MAX))) } catch { /* stockage plein : le scan est perdu, la RH le saisira */ }
}

export function enqueueScan(item: QueuedScan): number {
  const q = readQueue()
  if (!q.some((x) => x.scanId === item.scanId)) q.push(item)
  writeQueue(q)
  return Math.min(q.length, OFFLINE_QUEUE_MAX)
}

export function removeQueued(scanId: string): void {
  writeQueue(readQueue().filter((x) => x.scanId !== scanId))
}

// ── Rejeux refusés : affichés sur la borne (à saisir par la RH) ────────────
export const OFFLINE_REFUSED_KEY = 'nexusrh:kiosk-offline-refused'
/** Durée d'affichage d'un refus sur l'écran de la borne. */
export const REFUSED_DISPLAY_MS = 12 * 3_600_000

function readRefused(): number[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(OFFLINE_REFUSED_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === 'number') : []
  } catch {
    return []
  }
}

/** Mémorise un rejeu refusé ; renvoie le nombre de refus encore affichés. */
export function recordRefused(nowMs: number = Date.now()): number {
  const kept = [...readRefused().filter((t) => nowMs - t < REFUSED_DISPLAY_MS), nowMs].slice(-500)
  try { localStorage.setItem(OFFLINE_REFUSED_KEY, JSON.stringify(kept)) } catch { /* affichage seulement */ }
  return kept.length
}

export function refusedCount(nowMs: number = Date.now()): number {
  return readRefused().filter((t) => nowMs - t < REFUSED_DISPLAY_MS).length
}

/**
 * Issue d'une requête de la borne :
 *  - `network` : panne (pas de réponse, délai, 5xx) → garder en file, réessayer ;
 *  - `throttled` : 429 → réessayer plus tard, sans rien retirer ;
 *  - `refused` : toute autre réponse 4xx → refus définitif, retirer de la file ;
 *  - `auth` : borne révoquée / module coupé / tenant hors service.
 */
export type RequestOutcome = 'network' | 'throttled' | 'refused' | 'auth'

export function classifyError(err: unknown): RequestOutcome {
  const status = apiStatus(err)
  // 503 du tenant mis hors ligne (`offline: true`) ≠ 503 d'un proxy en panne.
  if (status === 503 && (err as { response?: { data?: { offline?: unknown } } }).response?.data?.offline === true) return 'auth'
  if (status === null || status >= 500) return 'network'
  if (status === 429) return 'throttled'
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
