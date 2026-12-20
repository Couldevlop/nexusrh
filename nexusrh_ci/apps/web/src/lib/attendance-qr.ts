/**
 * Badgeuse par QR code — utilitaires du navigateur.
 *
 *  - `kioskApi` : client HTTP de la BORNE. Instance axios nue, SANS cookie ni
 *    jeton de session : une session restée ouverte sur la tablette (un RH qui
 *    l'a configurée) ne doit jamais accompagner les appels de la borne, ni
 *    déclencher le contrôle CSRF (cookie présent sans Bearer → 403).
 *  - Jeton de borne : conservé en localStorage, présenté en en-tête
 *    `X-Kiosk-Token`, jamais dans une URL.
 *  - Retour après connexion : seule une adresse `/pointer?…` est mémorisée et
 *    restituée (liste blanche, pas de redirection ouverte).
 *  - Identifiant d'appareil du salarié (mode A) : aléatoire, local, envoyé
 *    au serveur qui n'en garde qu'une empreinte.
 */
import axios from 'axios'

const API_BASE = import.meta.env.VITE_API_URL ?? '/api'

export const kioskApi = axios.create({ baseURL: API_BASE, withCredentials: false, timeout: 15_000 })

export const KIOSK_TOKEN_KEY = 'nexusrh:kiosk-token'
const DEVICE_KEY = 'nexusrh:qr-device'
const POST_LOGIN_KEY = 'nexusrh:post-login'

export function readKioskToken(): string | null {
  try { return localStorage.getItem(KIOSK_TOKEN_KEY) } catch { return null }
}
export function storeKioskToken(token: string): void {
  try { localStorage.setItem(KIOSK_TOKEN_KEY, token) } catch { /* stockage indisponible */ }
}
export function clearKioskToken(): void {
  try { localStorage.removeItem(KIOSK_TOKEN_KEY) } catch { /* stockage indisponible */ }
}

/** En-têtes des appels de la borne. */
export function kioskHeaders(token: string): Record<string, string> {
  return { 'X-Kiosk-Token': token }
}

/** Lit `#pair=<jeton>` du fragment d'URL (jamais envoyé au serveur). */
export function pairingTokenFromHash(hash: string): string | null {
  const m = /(?:^#|&)pair=([^&]+)/.exec(hash)
  if (!m?.[1]) return null
  try { return decodeURIComponent(m[1]) } catch { return null }
}

function randomId(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Identifiant aléatoire et stable de cet appareil (créé au premier scan). */
export function deviceId(): string | null {
  try {
    const existing = localStorage.getItem(DEVICE_KEY)
    if (existing && /^[A-Za-z0-9_-]{22,64}$/.test(existing)) return existing
    const fresh = randomId()
    localStorage.setItem(DEVICE_KEY, fresh)
    return fresh
  } catch {
    return null
  }
}

const POINTER_PATH_RE = /^\/pointer\?[A-Za-z0-9=&%._~-]{1,300}$/
/** Au-delà, l'adresse mémorisée est oubliée : elle ne détourne pas une connexion ultérieure. */
const POST_LOGIN_TTL_MS = 2 * 60_000

/** Mémorise la page /pointer à rouvrir après la connexion. */
export function rememberPostLogin(path: string, nowMs: number = Date.now()): void {
  if (!POINTER_PATH_RE.test(path)) return
  try { sessionStorage.setItem(POST_LOGIN_KEY, JSON.stringify({ path, at: nowMs })) } catch { /* stockage indisponible */ }
}

/** Restitue (une fois) la page /pointer mémorisée il y a moins de 2 minutes, ou `null`. */
export function consumePostLogin(nowMs: number = Date.now()): string | null {
  try {
    const raw = sessionStorage.getItem(POST_LOGIN_KEY)
    sessionStorage.removeItem(POST_LOGIN_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as { path?: unknown; at?: unknown }
    if (typeof v.path !== 'string' || typeof v.at !== 'number') return null
    if (nowMs - v.at > POST_LOGIN_TTL_MS || nowMs < v.at) return null
    return POINTER_PATH_RE.test(v.path) ? v.path : null
  } catch {
    return null
  }
}

/** Pages d'accueil ordinaires : seules celles-ci cèdent la place à /pointer. */
const LANDING_PAGES = new Set(['/', '/dashboard', '/mon-espace'])

/**
 * Destination après connexion. Une page IMPOSÉE par le serveur (changement
 * de mot de passe, enrôlement MFA, portail plateforme ou cabinet) l'emporte
 * toujours et l'adresse /pointer mémorisée est oubliée.
 */
export function postLoginTarget(serverTarget: string | null | undefined): string {
  const target = serverTarget ?? '/'
  const pointer = consumePostLogin()
  return pointer && LANDING_PAGES.has(target) ? pointer : target
}

/** 'HH:MM' en heure d'Abidjan (UTC, convention du module). */
export function abidjanTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(11, 16)
}

/** Code d'erreur métier d'une réponse API (`code`), s'il existe. */
export function apiErrorCode(err: unknown): string | null {
  const data = (err as { response?: { data?: { code?: unknown } } } | undefined)?.response?.data
  return typeof data?.code === 'string' ? data.code : null
}

/** Statut HTTP d'une erreur axios. */
export function apiStatus(err: unknown): number | null {
  const s = (err as { response?: { status?: unknown } } | undefined)?.response?.status
  return typeof s === 'number' ? s : null
}

/** Image SVG renvoyée par l'API, affichée en `<img>` (jamais injectée dans le DOM). */
export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
