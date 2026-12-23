/**
 * Badgeuse par QR code — jetons et règles PURES (aucun accès base, aucune
 * horloge implicite : `nowMs` est toujours injecté, ce qui rend chaque règle
 * testable à la milliseconde près).
 *
 * Trois secrets distincts, trois usages :
 *
 *  1. JETON DE BORNE (`nxq_<slug>.<kioskId>.<secret>`) — remis UNE fois dans le
 *     lien d'appairage, conservé par la tablette (localStorage) et présenté dans
 *     l'en-tête `X-Kiosk-Token`. Stocké HACHÉ (SHA-256) : la base ne permet pas
 *     de le reconstituer. Le slug du tenant et l'identifiant de la borne sont
 *     des éléments de routage NON secrets (même principe que les clés API
 *     `nxk_<slug>.…` du module Connectivité) : ils permettent de résoudre le
 *     tenant sans deviner de schéma, puis de comparer l'empreinte d'UNE ligne
 *     en temps constant.
 *
 *  2. SECRET HMAC DU QR TOURNANT (mode A) — propre à chaque borne, aléatoire,
 *     stocké CHIFFRÉ (AES-256-GCM, `encrypt`) car le serveur doit le relire
 *     pour signer et vérifier. Il n'est jamais dérivé du jeton de borne ni de
 *     son empreinte : une fuite de l'un ne donne pas l'autre.
 *
 *  3. CODE DE BADGE PERSONNEL (mode B) — aléatoire, stocké HACHÉ, révocable.
 *     Alphabet volontairement restreint aux 21 lettres placées au même endroit
 *     sur un clavier AZERTY et QWERTY : une douchette USB/Bluetooth se comporte
 *     comme un clavier, et sur une tablette en disposition française un code
 *     contenant A, Q, Z, W, M, un chiffre ou une ponctuation arriverait
 *     altéré. 3 + 32 lettres parmi 21 ≈ 140 bits d'entropie.
 */
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto'

// ── Constantes ────────────────────────────────────────────────────────────

/** Durée d'une fenêtre du QR tournant (30 s). */
export const QR_WINDOW_MS = 30_000
/** Un nouveau scan moins de 2 minutes après le précédent est ignoré. */
export const DUPLICATE_SCAN_MS = 120_000

const KIOSK_TOKEN_PREFIX = 'nxq_'
const SLUG_RE = /^[a-z0-9-]{2,63}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KIOSK_SECRET_RE = /^[A-Za-z0-9_-]{40,100}$/

/** Lettres identiques en AZERTY et QWERTY (sans A Q Z W M). */
export const BADGE_ALPHABET = 'BCDEFGHIJKLNOPRSTUVXY'
const BADGE_PREFIX = 'NXB'
const BADGE_RANDOM_LENGTH = 32
const BADGE_RE = new RegExp(`^${BADGE_PREFIX}[${BADGE_ALPHABET}]{${BADGE_RANDOM_LENGTH}}$`)

// ── Empreintes ────────────────────────────────────────────────────────────

/** Empreinte SHA-256 (hex) d'un secret présenté par un client. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Égalité de deux empreintes hex en temps constant (longueurs différentes → faux). */
export function hashesEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

// ── Jeton de borne ────────────────────────────────────────────────────────

export interface ParsedKioskToken {
  slug: string
  kioskId: string
}

/** Génère le jeton d'appairage d'une borne et son empreinte (seule l'empreinte est stockée). */
export function generateKioskToken(slug: string, kioskId: string): { token: string; hash: string } {
  if (!SLUG_RE.test(slug)) throw new Error('Slug de tenant invalide pour un jeton de borne')
  if (!UUID_RE.test(kioskId)) throw new Error('Identifiant de borne invalide')
  const secret = randomBytes(32).toString('base64url')
  const token = `${KIOSK_TOKEN_PREFIX}${slug}.${kioskId.toLowerCase()}.${secret}`
  return { token, hash: sha256Hex(token) }
}

/** Lit les éléments de routage d'un jeton de borne, ou `null` s'il est malformé. */
export function parseKioskToken(raw: unknown): ParsedKioskToken | null {
  if (typeof raw !== 'string' || raw.length > 300 || !raw.startsWith(KIOSK_TOKEN_PREFIX)) return null
  const parts = raw.slice(KIOSK_TOKEN_PREFIX.length).split('.')
  if (parts.length !== 3) return null
  const [slug, kioskId, secret] = parts as [string, string, string]
  if (!SLUG_RE.test(slug) || !UUID_RE.test(kioskId) || !KIOSK_SECRET_RE.test(secret)) return null
  return { slug, kioskId: kioskId.toLowerCase() }
}

/** Secret HMAC aléatoire d'une borne (à chiffrer avant stockage). */
export function generateQrSecret(): string {
  return randomBytes(32).toString('base64url')
}

// ── QR tournant (mode A) ──────────────────────────────────────────────────

/** Numéro de fenêtre de 30 s contenant l'instant `nowMs`. */
export function qrWindow(nowMs: number): number {
  return Math.floor(nowMs / QR_WINDOW_MS)
}

function qrSignature(secret: string, kioskId: string, window: number): string {
  return createHmac('sha256', secret)
    .update(`nxqr1|${kioskId.toLowerCase()}|${window}`)
    .digest('base64url')
    .slice(0, 22) // 132 bits : largement assez pour une validité de 60 s
}

export interface RotatingToken {
  /** Valeur portée par le paramètre `t` de l'URL du QR. */
  token: string
  /** Millisecondes avant le changement de fenêtre (prochain rafraîchissement). */
  refreshInMs: number
}

/** Jeton du QR tournant pour la fenêtre courante. */
export function signRotatingToken(secret: string, kioskId: string, nowMs: number): RotatingToken {
  const window = qrWindow(nowMs)
  return {
    token: `${window}.${qrSignature(secret, kioskId, window)}`,
    refreshInMs: (window + 1) * QR_WINDOW_MS - nowMs,
  }
}

export type RotatingTokenCheck = 'valid' | 'expired' | 'invalid'

/**
 * Vérifie un jeton de QR tournant : accepté sur la fenêtre courante et la
 * précédente seulement (validité réelle entre 30 et 60 s). Une signature
 * fausse, d'une autre borne ou d'un autre secret → `invalid` ; une signature
 * juste mais trop ancienne → `expired` (le salarié doit rescanner) ; une
 * fenêtre future (horloge falsifiée) → `invalid`.
 */
export function verifyRotatingToken(secret: string, kioskId: string, token: unknown, nowMs: number): RotatingTokenCheck {
  if (typeof token !== 'string' || token.length > 64) return 'invalid'
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{22})$/.exec(token)
  if (!m) return 'invalid'
  const window = Number(m[1])
  const given = Buffer.from(m[2] ?? '', 'utf8')
  const expected = Buffer.from(qrSignature(secret, kioskId, window), 'utf8')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'invalid'
  const current = qrWindow(nowMs)
  if (window > current) return 'invalid'
  if (window < current - 1) return 'expired'
  return 'valid'
}

// ── Badge personnel (mode B) ──────────────────────────────────────────────

/** Nouveau code de badge (imprimé dans le QR, jamais stocké en clair). */
export function generateBadgeCode(): string {
  let out = BADGE_PREFIX
  for (let i = 0; i < BADGE_RANDOM_LENGTH; i += 1) {
    out += BADGE_ALPHABET[randomInt(BADGE_ALPHABET.length)]
  }
  return out
}

/**
 * Normalise un code lu par caméra ou tapé par une douchette (espaces, retour
 * chariot, majuscule verrouillée inversée) ; `null` si ce n'est pas un code
 * de badge — la base n'est alors même pas interrogée.
 */
export function normalizeBadgeCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 200) return null
  const code = raw.replace(/\s+/g, '').toUpperCase()
  return BADGE_RE.test(code) ? code : null
}

// ── Sens automatique ──────────────────────────────────────────────────────

export interface LastPunch {
  punchedAt: Date
  direction: string
}

export type AutoPunchDecision =
  | { kind: 'punch'; direction: 'in' | 'out'; missingOutSince?: Date }
  | { kind: 'duplicate'; previousAt: Date; previousDirection: 'in' | 'out' | 'unknown' }

function asDirection(d: string): 'in' | 'out' | 'unknown' {
  return d === 'in' || d === 'out' ? d : 'unknown'
}

/** Durée maximale d'un poste par défaut : au-delà, une entrée restée ouverte est « sortie manquante ». */
export const DEFAULT_MAX_SHIFT_HOURS = 16
export const MIN_MAX_SHIFT_HOURS = 4
export const MAX_MAX_SHIFT_HOURS = 24

/** Seuil lu en base, borné [4, 24] h (repli 16 h). */
export function clampMaxShiftHours(raw: unknown): number {
  const n = Math.trunc(Number(raw))
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_SHIFT_HOURS
  return Math.min(MAX_MAX_SHIFT_HOURS, Math.max(MIN_MAX_SHIFT_HOURS, n))
}

/**
 * Sens d'un nouveau pointage QR à partir du DERNIER pointage du salarié
 * (toutes sources), indépendamment du jour calendaire — un poste de nuit
 * (entrée 22 h, sortie 6 h le lendemain) se ferme normalement.
 *  - Dernier pointage il y a moins de 2 minutes → doublon, rien n'est écrit.
 *  - Dernier pointage il y a moins de `maxShiftHours` : entrée → sortie,
 *    sortie → entrée (sens inconnu d'une badgeuse externe → entrée).
 *  - Au-delà, ou aucun pointage → entrée. Si ce dernier pointage était une
 *    entrée, la sortie a été oubliée : `missingOutSince` porte son heure.
 */
export function decideAutoDirection(
  last: LastPunch | null,
  nowMs: number,
  maxShiftHours: number = DEFAULT_MAX_SHIFT_HOURS,
): AutoPunchDecision {
  if (!last) return { kind: 'punch', direction: 'in' }
  const gap = nowMs - last.punchedAt.getTime()
  if (gap < DUPLICATE_SCAN_MS && gap >= 0) {
    return { kind: 'duplicate', previousAt: last.punchedAt, previousDirection: asDirection(last.direction) }
  }
  if (gap < maxShiftHours * 3_600_000) {
    return { kind: 'punch', direction: last.direction === 'in' ? 'out' : 'in' }
  }
  return last.direction === 'in'
    ? { kind: 'punch', direction: 'in', missingOutSince: last.punchedAt }
    : { kind: 'punch', direction: 'in' }
}

/**
 * Sources dont le sens est décidé automatiquement (badge à la borne, téléphone
 * — code de présence compris). Toute autre source (`manual` saisi par la RH,
 * appareil physique) est un point d'ancrage : son sens n'est jamais réécrit.
 */
export const QR_AUTO_SOURCES: readonly string[] = ['qr_badge', 'qr_phone']

export interface ChainPunch {
  id: string
  punchedAt: Date
  direction: string
  source: string
}

export interface DirectionFix {
  id: string
  punchedAt: Date
  from: string
  to: 'in' | 'out'
}

/**
 * Horizon de correction après un pointage inséré ou retiré dans le passé :
 * une journée de travail. Au-delà, on ne réécrit plus rien (un oubli de la
 * veille ne doit jamais inverser les pointages du lendemain).
 */
export const RECHAIN_HORIZON_MS = 16 * 3_600_000

/**
 * Pointages QR à corriger quand la chaîne change DANS LE PASSÉ : rejeu hors
 * ligne inséré, ou pointage hors ligne rejeté par la RH. `start` = pointage qui
 * précède désormais `later` (`null` s'il n'y en a pas) ; `later` = pointages
 * suivants, par heure croissante. Chacun prend le sens que
 * `decideAutoDirection` lui aurait donné avec ce prédécesseur.
 * Le parcours s'arrête au premier point d'ancrage (source non QR) ou au premier
 * sens déjà juste : ce qui suit en découle et n'a donc pas changé.
 */
export function rechainDirections(
  start: LastPunch | null,
  later: readonly ChainPunch[],
  maxShiftHours: number = DEFAULT_MAX_SHIFT_HOURS,
): DirectionFix[] {
  const fixes: DirectionFix[] = []
  let prev = start
  for (const p of later) {
    if (!QR_AUTO_SOURCES.includes(p.source)) break
    const near = prev !== null && p.punchedAt.getTime() - prev.punchedAt.getTime() < maxShiftHours * 3_600_000
    const expected: 'in' | 'out' = near && prev?.direction === 'in' ? 'out' : 'in'
    if (p.direction === expected) break
    fixes.push({ id: p.id, punchedAt: p.punchedAt, from: p.direction, to: expected })
    prev = { punchedAt: p.punchedAt, direction: expected }
  }
  return fixes
}

/** Bornes [début, fin[ du jour UTC (Abidjan = UTC+0, convention du module). */
export function utcDayBounds(nowMs: number): { start: Date; end: Date; workDate: string } {
  const d = new Date(nowMs)
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const end = new Date(start.getTime() + 86_400_000)
  return { start, end, workDate: start.toISOString().slice(0, 10) }
}

/** Prénom + initiale du nom : le minimum affiché sur l'écran public de la borne. */
export function displayName(firstName: string | null | undefined, lastName: string | null | undefined): string {
  const first = (firstName ?? '').trim()
  const initial = (lastName ?? '').trim().charAt(0).toUpperCase()
  return initial ? `${first} ${initial}.`.trim() : first
}

// ── Appareil du salarié (mode A) ──────────────────────────────────────────

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{22,64}$/

/** Identifiant d'appareil présenté par le navigateur, ou `null` s'il est absent/malformé. */
export function normalizeDeviceId(raw: unknown): string | null {
  return typeof raw === 'string' && DEVICE_ID_RE.test(raw) ? raw : null
}

// ── Réponses de refus à durée uniforme ────────────────────────────────────

/**
 * Durée plancher d'un refus (ms). « Inconnu », « révoqué » et « autre tenant »
 * ne font pas le même nombre de requêtes : sans plancher, le temps de réponse
 * dirait lequel des trois cas a été rencontré.
 */
export const REFUSAL_FLOOR_MS = 250

/** Attend que `startedAtMs + floorMs` soit atteint (aucune attente si déjà dépassé). */
export async function waitForFloor(startedAtMs: number, floorMs: number = REFUSAL_FLOOR_MS): Promise<void> {
  const remaining = startedAtMs + floorMs - Date.now()
  if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining))
}

// ─── Preuve de présence (géorepérage facultatif d'une borne) ─────────────────

/** Rayon proposé quand la RH active le géorepérage sans en préciser un. */
export const DEFAULT_GEOFENCE_RADIUS_M = 150

export interface GeoFix { lat: number; lng: number; accuracy?: number | null }
export interface Geofence { lat: number; lng: number; radiusM: number }

export type GeofenceCheck =
  | { ok: true; distanceM: number }
  | { ok: false; reason: 'missing' | 'too_far' | 'inaccurate'; distanceM: number | null }

/** Distance orthodromique (haversine) en mètres. */
export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6_371_000
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(lat2 - lat1)
  const dLng = rad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)))
}

/**
 * Position du téléphone confrontée au géorepérage de la borne.
 * Refus si la position manque, si sa précision annoncée dépasse 2 × le rayon
 * (une position à ± 2 km ne prouve rien), ou si elle est hors du rayon.
 * Dissuasif, pas infaillible : un navigateur peut annoncer une fausse position.
 */
export function checkGeofence(fence: Geofence, fix: GeoFix | null | undefined): GeofenceCheck {
  if (!fix || !Number.isFinite(fix.lat) || !Number.isFinite(fix.lng)) return { ok: false, reason: 'missing', distanceM: null }
  const distanceM = Math.round(haversineMeters(fence.lat, fence.lng, fix.lat, fix.lng))
  if (typeof fix.accuracy === 'number' && fix.accuracy > 2 * fence.radiusM) return { ok: false, reason: 'inaccurate', distanceM }
  if (distanceM > fence.radiusM) return { ok: false, reason: 'too_far', distanceM }
  return { ok: true, distanceM }
}

/** Coordonnée arrondie à 4 décimales (~11 m) — seule précision conservée. */
export function roundCoord(v: number): number {
  return Math.round(v * 10_000) / 10_000
}
