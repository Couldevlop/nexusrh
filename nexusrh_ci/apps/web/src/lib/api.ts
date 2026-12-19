import axios, { AxiosHeaders, type AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { useAuthStore } from '@/stores/authStore'
import i18n from '@/i18n'
import { affectsOrgChart, notifyOrgChartChanged } from './org-chart-sync'

const API_BASE = import.meta.env.VITE_API_URL ?? '/api'

export const api = axios.create({
  baseURL: API_BASE,
  headers: { 'Content-Type': 'application/json' },
  // OWASP A02 — envoie le cookie httpOnly nexusrh_token sur chaque requête
  // (en plus du header Authorization pour backward-compat période).
  withCredentials: true,
})

// CSRF token (double-submit pattern). Stocké en mémoire JS (pas en cookie pour
// pouvoir l'injecter en header). Rafraîchi au boot et au logout/login.
let csrfToken: string | null = null

export async function refreshCsrfToken(): Promise<void> {
  try {
    const token = useAuthStore.getState().token
    if (!token) { csrfToken = null; return }
    const res = await axios.get<{ csrfToken: string }>(`${API_BASE}/auth/csrf-token`, {
      headers: { Authorization: `Bearer ${token}` },
      withCredentials: true,
    })
    csrfToken = res.data.csrfToken
  } catch {
    csrfToken = null  // non-bloquant : si /csrf-token KO, mutations rejetées avec message clair
  }
}

export function clearCsrfToken(): void { csrfToken = null }

// Intercepteur requête : injecter le token JWT + le CSRF token sur les mutations
api.interceptors.request.use((config) => {
  const token = useAuthStore.getState().token
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  // OWASP A01 — CSRF double-submit : inject X-CSRF-Token sur toute mutation.
  // Le backend ignore si l'auth est via Bearer header (clients API), mais
  // l'exige si l'auth est via cookie httpOnly (mode SPA browser, futur).
  const method = (config.method ?? 'get').toLowerCase()
  if (method !== 'get' && method !== 'head' && method !== 'options' && csrfToken) {
    config.headers['X-CSRF-Token'] = csrfToken
  }
  return config
})

// Refresh token rotatif : une SEULE requête de refresh en vol partagée par tous
// les 401 concurrents (évite N appels /auth/refresh-token simultanés).
let refreshPromise: Promise<string | null> | null = null

async function trySilentRefresh(): Promise<string | null> {
  // Le refresh token est porté par un cookie httpOnly (illisible en JS). On
  // l'envoie quand même dans le corps s'il est encore en mémoire (session
  // courante non rechargée) pour rester compatible ; sinon le cookie suffit.
  const rt = useAuthStore.getState().refreshToken
  if (!refreshPromise) {
    // axios brut (pas `api`) → n'enclenche pas l'intercepteur (anti-récursion).
    refreshPromise = axios
      .post<{ token?: string; refreshToken?: string | null }>(`${API_BASE}/auth/refresh-token`,
        rt ? { refreshToken: rt } : {}, { withCredentials: true })
      .then((r) => {
        const newToken = r.data?.token
        if (!newToken) return null
        // Met à jour token + refreshToken (rotation) dans le store persisté.
        useAuthStore.setState({ token: newToken, refreshToken: r.data?.refreshToken ?? null })
        return newToken
      })
      .catch(() => null)
      .finally(() => { refreshPromise = null })
  }
  return refreshPromise
}

/** Champs du corps d'erreur que l'intercepteur lit (posés par l'API). */
interface ApiErrorBody {
  maintenance?: boolean
  offline?: boolean
  billingLocked?: boolean
  error?: unknown
}

/** Retour à la page de connexion (rechargement complet : purge l'état en mémoire). */
function redirectToLogin(): void {
  window.location.href = '/login'
}

// Intercepteur réponse : 401 → refresh silencieux + rejeu (sinon déconnexion),
// 503 → bannière maintenance.
api.interceptors.response.use(
  (response) => {
    // Écriture réussie sur un salarié / service / mobilité / sortie… :
    // l'organigramme ouvert se recharge (lib/org-chart-sync.ts).
    if (affectsOrgChart(response.config?.method, response.config?.url)) notifyOrgChartChanged()
    return response
  },
  // Une erreur arrivant ici est une AxiosError (ou CanceledError, qui en hérite) :
  // elle est rejetée telle quelle, les appelants lisent `err.response`.
  async (error: AxiosError<ApiErrorBody | undefined>) => {
    if (error.response?.status === 503 && error.response?.data?.maintenance) {
      window.dispatchEvent(new CustomEvent('nexusrh:maintenance'))
    }

    // Tenant/cabinet mis hors ligne par le super_admin : déconnexion + message
    // (configuré côté plateforme) affiché sur la page de connexion. Les routes
    // /auth/* sont exclues : le composant LoginPage affiche lui-même l'erreur.
    if (error.response?.status === 503 && error.response?.data?.offline) {
      const url: string = error.config?.url ?? ''
      if (!url.includes('/auth/')) {
        const message: string = typeof error.response.data.error === 'string'
          ? error.response.data.error : ''
        try { sessionStorage.setItem('nexusrh:offline-message', message) } catch { /* quota */ }
        if (useAuthStore.getState().token) {
          useAuthStore.getState().logout()
          redirectToLogin()
        }
      }
    }

    // Lecture seule pour impayé : le serveur refuse l'écriture (402). On l'annonce
    // (événement + message) sans JAMAIS déconnecter — l'admin doit pouvoir régler.
    if (error.response?.status === 402 && error.response?.data?.billingLocked) {
      const message: string = typeof error.response.data.error === 'string'
        ? error.response.data.error : ''
      window.dispatchEvent(new CustomEvent('nexusrh:billing-locked', { detail: { message } }))
    }

    if (error.response?.status === 401) {
      // Ne pas intercepter les routes /auth/* — le composant gère l'erreur lui-même
      const url: string = error.config?.url ?? ''
      if (url.includes('/auth/')) {
        return Promise.reject(error)
      }

      // 401 sur une route protégée : le JWT a probablement expiré. On tente UN
      // refresh silencieux via le refresh token rotatif, puis on REJOUE la
      // requête d'origine (l'utilisateur n'est pas déconnecté — AUTH-008).
      // On tente le refresh tant qu'une session existe (JWT présent). Le refresh
      // token n'est plus en localStorage : il vit dans un cookie httpOnly que le
      // navigateur envoie automatiquement (withCredentials) — d'où le test sur
      // `token` et non sur `refreshToken` (absent après un rechargement de page).
      const original = error.config as (InternalAxiosRequestConfig & { _retry?: boolean }) | undefined
      if (original && !original._retry && useAuthStore.getState().token) {
        original._retry = true
        const newToken = await trySilentRefresh()
        if (newToken) {
          original.headers = original.headers ?? new AxiosHeaders()
          original.headers['Authorization'] = `Bearer ${newToken}`
          return api(original)
        }
      }

      // Échec du refresh (pas de refresh token, ou refresh rejeté = révoqué) →
      // déconnexion propre et retour au login.
      if (useAuthStore.getState().token) {
        useAuthStore.getState().logout()
        redirectToLogin()
      }
    }
    return Promise.reject(error)
  }
)

// Formateur FCFA
export function formatFCFA(amount: number | string): string {
  return formatMoney(amount, 'XOF')
}

// Montant dans la devise du pack législatif (XOF, XAF, NGN, GHS…).
//
// `style: 'currency'` rendait « 145 500 F CFA » : le symbole CLDR de XOF en
// français est « F CFA », et les séparateurs sont des U+202F (espace fine
// insécable) plus un U+00A0 — PAS une seule espace ordinaire. Trois écarts en
// découlaient : le dépôt spécifie « FCFA » (CLAUDE.md), la page vitrine retire
// déjà U+202F parce qu'il manque aux polices PDF standard, et le repli NaN de
// cette fonction rendait « 0 FCFA » — elle se contredisait elle-même.
// On formate donc le NOMBRE seul, on normalise les espaces, et on pose le
// symbole retenu par le projet.
export function formatMoney(amount: number | string, currency: string = 'XOF'): string {
  const num = typeof amount === 'string' ? parseInt(amount) : amount
  const symbole = currency === 'XOF' ? 'FCFA' : currency
  if (isNaN(num)) return `0 ${symbole}`
  const corps = new Intl.NumberFormat('fr-CI', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(num).replace(/[\u202F\u00A0]/g, ' ')
  return `${corps} ${symbole}`
}

// Date « calendaire » (sans heure significative) : AAAA-MM-JJ ou minuit UTC
// tel que sérialisé par PostgreSQL (`2026-10-31T00:00:00.000Z`). Formatée en UTC
// pour ne jamais glisser d'un jour selon le fuseau du navigateur.
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}(T00:00:00(\.0+)?Z)?$/

// Format local court (31/10/2026) selon la langue de l'interface.
export function formatDate(date: string | Date | null | undefined): string {
  if (!date) return ''
  const d = new Date(date)
  if (isNaN(d.getTime())) return typeof date === 'string' ? date : ''
  const locale = (i18n.language ?? 'fr').startsWith('en') ? 'en-GB' : 'fr-CI'
  const calendar = typeof date === 'string' && CALENDAR_DATE_RE.test(date)
  return new Intl.DateTimeFormat(locale, {
    day: '2-digit', month: '2-digit', year: 'numeric',
    ...(calendar ? { timeZone: 'UTC' } : {}),
  }).format(d)
}

export function formatMonth(month: string): string {
  const [year, m] = month.split('-')
  return new Intl.DateTimeFormat('fr-CI', { month: 'long', year: 'numeric' })
    .format(new Date(parseInt(year!), parseInt(m!) - 1))
}
