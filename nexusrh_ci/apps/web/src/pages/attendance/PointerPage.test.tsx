/**
 * Page `/pointer` ouverte par le scan du QR tournant : le pointage vise
 * toujours le salarié de la session (aucun identifiant de salarié envoyé),
 * refus neutre sans session, retour après connexion limité à /pointer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const { postMock, getMock } = vi.hoisted(() => ({ postMock: vi.fn(), getMock: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: { post: postMock, get: getMock } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, string | number>) => (o?.time ? `${k}|${o.time}` : o?.seconds !== undefined ? `${k}|${o.seconds}` : k) }),
}))

import PointerPage from './PointerPage'
import { useAuthStore } from '@/stores/authStore'
import { consumePostLogin, rememberPostLogin } from '@/lib/attendance-qr'

const K = '11111111-1111-4111-8111-111111111111'
const URL_OK = `/pointer?k=${K}&t=12345.abcdefghijklmnopqrstuv`

function httpError(status: number, code?: string) {
  return Object.assign(new Error(`HTTP ${status}`), { response: { status, data: code ? { code } : {} } })
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/pointer" element={<PointerPage />} />
        <Route path="/login" element={<p>PAGE DE CONNEXION</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

/** Le pointage ne part qu'au clic sur « Confirmer ». */
function confirmPunch() {
  fireEvent.click(screen.getByText('pointer.confirm'))
}

function mockGeolocation(result: { lat: number; lng: number; accuracy: number } | 'denied') {
  const getCurrentPosition = vi.fn((ok: PositionCallback, ko: PositionErrorCallback) => {
    if (result === 'denied') ko({ code: 1, message: 'denied' } as GeolocationPositionError)
    else ok({ coords: { latitude: result.lat, longitude: result.lng, accuracy: result.accuracy } } as GeolocationPosition)
  })
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition } })
  return getCurrentPosition
}

beforeEach(() => {
  postMock.mockReset()
  getMock.mockReset()
  localStorage.clear()
  sessionStorage.clear()
  useAuthStore.setState({ token: 'jwt-salarie' })
})
afterEach(() => { cleanup(); useAuthStore.setState({ token: null }) })

describe('PointerPage', () => {
  it('connecté : envoie seulement k, t et l’identifiant d’appareil — jamais un salarié', async () => {
    postMock.mockResolvedValue({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T08:02:00.000Z', kioskName: 'Entrée', unusualDevice: false } } })
    renderAt(URL_OK)
    expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.confirmTitle')
    confirmPunch()
    expect((await screen.findByTestId('pointer-message')).textContent).toBe('pointer.in|08:02')
    const [url, body] = postMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(url).toBe('/attendance/qr/punch')
    expect(Object.keys(body).sort()).toEqual(['d', 'k', 's', 't'])
    expect(body.k).toBe(K)
    expect(body.d).toMatch(/^[A-Za-z0-9_-]{22,64}$/)
    // L'identifiant d'appareil est stable d'un scan à l'autre.
    cleanup()
    renderAt(URL_OK)
    confirmPunch()
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2))
    expect((postMock.mock.calls[1] as [string, Record<string, unknown>])[1].d).toBe(body.d)
  })

  it('sortie depuis un appareil inhabituel : signalée, pas bloquée', async () => {
    postMock.mockResolvedValue({ data: { data: { status: 'punched', direction: 'out', at: '2026-12-20T17:30:00.000Z', kioskName: 'Entrée', unusualDevice: true } } })
    renderAt(URL_OK)
    confirmPunch()
    expect((await screen.findByTestId('pointer-message')).textContent).toBe('pointer.out|17:30')
    expect(screen.getByText(/pointer.unusualDevice/)).toBeTruthy()
  })

  it.each([
    [410, 'qr_expired', 'pointer.expired'],
    [400, 'qr_invalid', 'pointer.invalid'],
    [403, 'wrong_site', 'pointer.wrongSite'],
    [403, 'not_allowed', 'pointer.notAllowed'],
  ])('refus %i %s → %s', async (status, code, key) => {
    postMock.mockRejectedValue(httpError(status, code))
    renderAt(URL_OK)
    confirmPunch()
    await waitFor(() => expect(screen.getByTestId('pointer-message').textContent).toBe(key))
  })

  it('refus neutre : aucun nom de borne affiché', async () => {
    postMock.mockRejectedValue(httpError(403, 'not_allowed'))
    renderAt(URL_OK)
    confirmPunch()
    await waitFor(() => expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.notAllowed'))
    expect(document.body.textContent).not.toContain('Entrée')
  })

  it('sans session : rien n’est envoyé, message neutre, puis connexion avec retour mémorisé', async () => {
    useAuthStore.setState({ token: null })
    renderAt(URL_OK)
    expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.notAllowed')
    expect(postMock).not.toHaveBeenCalled()
    expect(await screen.findByText('PAGE DE CONNEXION', undefined, { timeout: 3_000 })).toBeTruthy()
    expect(consumePostLogin()).toBe(URL_OK)
    expect(consumePostLogin()).toBeNull() // restitué une seule fois
  })

  it('aucun envoi automatique : un lien ouvert (transféré, par mégarde) ne pointe pas', async () => {
    renderAt(URL_OK)
    await new Promise((r) => setTimeout(r, 50))
    expect(postMock).not.toHaveBeenCalled()
    expect(screen.getByText('pointer.confirm')).toBeTruthy()
  })

  it('retour après connexion : la page attend le clic ; jeton expiré entre-temps → « QR expiré, rescannez »', async () => {
    // Première visite sans session → adresse mémorisée.
    useAuthStore.setState({ token: null })
    renderAt(URL_OK)
    expect(await screen.findByText('PAGE DE CONNEXION', undefined, { timeout: 3_000 })).toBeTruthy()
    cleanup()
    // Connexion faite : LoginPage renvoie sur l'adresse mémorisée.
    useAuthStore.setState({ token: 'jwt-salarie' })
    renderAt(consumePostLogin() ?? '/')
    await new Promise((r) => setTimeout(r, 50))
    expect(postMock).not.toHaveBeenCalled()
    postMock.mockRejectedValue(httpError(410, 'qr_expired'))
    confirmPunch()
    await waitFor(() => expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.expired'))
  })

  it('borne géorepérée : position demandée seulement quand l’API l’exige, puis renvoi du même pointage', async () => {
    const geo = mockGeolocation({ lat: 5.32, lng: -4.02, accuracy: 15 })
    postMock
      .mockRejectedValueOnce(httpError(403, 'geo_required'))
      .mockResolvedValueOnce({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T08:02:00.000Z', kioskName: 'Entrée', unusualDevice: false } } })
    renderAt(URL_OK)
    confirmPunch()
    expect((await screen.findByTestId('pointer-message')).textContent).toBe('pointer.in|08:02')
    expect(geo).toHaveBeenCalledTimes(1)
    expect((geo.mock.calls[0] as unknown[])[2]).toMatchObject({ enableHighAccuracy: true })
    expect((postMock.mock.calls[0] as [string, Record<string, unknown>])[1].geo).toBeUndefined()
    expect((postMock.mock.calls[1] as [string, Record<string, unknown>])[1].geo).toEqual({ lat: 5.32, lng: -4.02, accuracy: 15 })
  })

  it('position refusée : « Vous devez être sur place », pas de second envoi', async () => {
    mockGeolocation('denied')
    postMock.mockRejectedValue(httpError(403, 'geo_required'))
    renderAt(URL_OK)
    confirmPunch()
    await waitFor(() => expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.notOnSite'))
    expect(postMock).toHaveBeenCalledTimes(1)
  })

  it('hors du rayon : « Vous devez être sur place »', async () => {
    mockGeolocation({ lat: 5.4, lng: -4.02, accuracy: 15 })
    postMock.mockRejectedValueOnce(httpError(403, 'geo_required')).mockRejectedValueOnce(httpError(403, 'geo_out_of_range'))
    renderAt(URL_OK)
    confirmPunch()
    await waitFor(() => expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.notOnSite'))
    expect(postMock).toHaveBeenCalledTimes(2)
  })

  it('URL sans jeton : QR invalide, aucun appel', () => {
    renderAt('/pointer?k=x')
    expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.invalid')
    expect(postMock).not.toHaveBeenCalled()
  })
})

describe('retour après connexion — liste blanche', () => {
  it.each(['//evil.example/pointer?k=1', 'https://evil.example/', '/dashboard', '/pointer', '/pointer?k=<script>'])(
    'refuse %s', (path) => {
      rememberPostLogin(path)
      expect(consumePostLogin()).toBeNull()
    },
  )
})

describe('PointerPage — validation sur la borne (code de présence)', () => {
  const PENDING = {
    data: { data: {
      status: 'pending', challengeId: 'c1', code: '482913', codeQrSvg: '<svg/>', direction: 'in', kioskName: 'Hall',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } },
  }

  it('affiche le code en grand + son QR + le compte à rebours ; rien n’est pointé côté téléphone', async () => {
    postMock.mockResolvedValue(PENDING)
    getMock.mockResolvedValue({ data: { data: { status: 'pending' } } })
    renderAt(URL_OK)
    confirmPunch()
    expect((await screen.findByTestId('presence-code')).textContent).toBe('482913')
    expect(screen.getByAltText('pointer.presenceQrAlt').getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
    expect(screen.getByTestId('presence-countdown').textContent).toMatch(/^pointer\.presenceCountdown\|\d+$/)
    expect(screen.getByText('pointer.presenceIn')).toBeTruthy()
  })

  it('suit l’issue : la borne valide → « entrée à HH:MM »', async () => {
    postMock.mockResolvedValue(PENDING)
    getMock.mockResolvedValueOnce({ data: { data: { status: 'pending' } } })
      .mockResolvedValue({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T08:02:00.000Z' } } })
    renderAt(URL_OK)
    confirmPunch()
    await screen.findByTestId('presence-code')
    await waitFor(() => expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.in|08:02'), { timeout: 5_000 })
    expect(getMock).toHaveBeenCalledWith('/attendance/qr/challenge/c1')
  })

  it('code expiré sans validation → « QR expiré, rescannez »', async () => {
    postMock.mockResolvedValue(PENDING)
    getMock.mockResolvedValue({ data: { data: { status: 'expired' } } })
    renderAt(URL_OK)
    confirmPunch()
    await waitFor(() => expect(screen.getByTestId('pointer-message').textContent).toBe('pointer.expired'), { timeout: 5_000 })
  })
})
