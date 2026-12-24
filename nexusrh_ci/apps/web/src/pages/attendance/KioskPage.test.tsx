/**
 * Écran de la borne QR (`/borne`) : appairage par le fragment, jeton en
 * en-tête, QR tournant (mode A), lecture de badge par douchette (mode B),
 * retours affichés, et états d'erreur (borne inconnue/révoquée, module coupé).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }))
vi.mock('@/lib/attendance-qr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/attendance-qr')>()
  return { ...orig, kioskApi: { get: getMock, post: postMock } }
})
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, string>) => (o?.time ? `${k}|${o.time}` : k) }),
}))

import KioskPage from './KioskPage'
import { KIOSK_TOKEN_KEY } from '@/lib/attendance-qr'

const TOKEN = 'nxq_sotra.11111111-1111-4111-8111-111111111111.secret'
const SESSION = {
  kiosk: { id: 'k1', name: 'Entrée principale', modePhone: true, modeBadge: true },
  tenant: { name: 'SOTRA', primaryColor: '#E85D04', logoUrl: null },
}

function httpError(status: number, code?: string) {
  return Object.assign(new Error(`HTTP ${status}`), { response: { status, data: code ? { code } : {} } })
}

function defaultGet(url: string) {
  if (url === '/public/attendance-kiosk/session') return Promise.resolve({ data: { data: SESSION } })
  if (url === '/public/attendance-kiosk/qr') return Promise.resolve({ data: { data: { svg: '<svg/>', refreshInMs: 20_000 } } })
  return Promise.reject(new Error(`GET inattendu ${url}`))
}

beforeEach(() => {
  localStorage.clear()
  window.history.replaceState(null, '', '/borne')
  getMock.mockReset().mockImplementation(defaultGet)
  postMock.mockReset()
})
afterEach(() => cleanup())

describe('KioskPage — appairage', () => {
  it('sans jeton : écran « borne non appairée », aucun appel', async () => {
    render(<KioskPage />)
    expect(await screen.findByText('kiosk.screen.unpaired.title')).toBeTruthy()
    expect(getMock).not.toHaveBeenCalled()
  })

  it('lien #pair= : jeton gardé en localStorage, fragment effacé, présenté en EN-TÊTE (jamais en URL)', async () => {
    window.history.replaceState(null, '', `/borne#pair=${encodeURIComponent(TOKEN)}`)
    render(<KioskPage />)
    expect(await screen.findByText('SOTRA')).toBeTruthy()
    expect(localStorage.getItem(KIOSK_TOKEN_KEY)).toBe(TOKEN)
    expect(window.location.hash).toBe('')
    for (const call of getMock.mock.calls) {
      const [url, cfg] = call as [string, { headers: Record<string, string> }]
      expect(url).not.toContain(TOKEN)
      expect(cfg.headers['X-Kiosk-Token']).toBe(TOKEN)
    }
    // Mode A : le QR tournant est affiché en image.
    const img = await screen.findByTestId('kiosk-qr')
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
  })

  it('lien d’appairage ouvert alors que la page est déjà affichée : la borne s’appaire sans rechargement', async () => {
    render(<KioskPage />)
    expect(await screen.findByText('kiosk.screen.unpaired.title')).toBeTruthy()
    window.history.replaceState(null, '', `/borne#pair=${encodeURIComponent(TOKEN)}`)
    window.dispatchEvent(new Event('hashchange'))
    expect(await screen.findByText('SOTRA')).toBeTruthy()
    expect(window.location.hash).toBe('')
  })

  it('borne inconnue ou révoquée (401) : jeton oublié, retour à l’écran d’appairage', async () => {
    localStorage.setItem(KIOSK_TOKEN_KEY, TOKEN)
    getMock.mockImplementation(() => Promise.reject(httpError(401)))
    render(<KioskPage />)
    expect(await screen.findByText('kiosk.screen.unpaired.title')).toBeTruthy()
    expect(localStorage.getItem(KIOSK_TOKEN_KEY)).toBeNull()
  })

  it('module Badgeuse désactivé (403) : message dédié', async () => {
    localStorage.setItem(KIOSK_TOKEN_KEY, TOKEN)
    getMock.mockImplementation(() => Promise.reject(httpError(403)))
    render(<KioskPage />)
    expect(await screen.findByText('kiosk.screen.moduleDisabled.title')).toBeTruthy()
  })

  it('le bouton caméra est proposé même sans BarcodeDetector (Chrome Windows, Safari)', async () => {
    localStorage.setItem(KIOSK_TOKEN_KEY, TOKEN)
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as Navigator, { mediaDevices: { getUserMedia: vi.fn() } }))
    try {
      render(<KioskPage />)
      expect(await screen.findByText('kiosk.modeB.cameraOn')).toBeTruthy()
    } finally { vi.unstubAllGlobals() }
  })

  it('le champ de lecture prend le focus SANS faire défiler l’écran', async () => {
    localStorage.setItem(KIOSK_TOKEN_KEY, TOKEN)
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    render(<KioskPage />)
    await screen.findByLabelText('kiosk.modeB.inputLabel')
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    focus.mockRestore()
  })

  it('borne en mode badge seul : pas de QR demandé', async () => {
    localStorage.setItem(KIOSK_TOKEN_KEY, TOKEN)
    getMock.mockImplementation((url: string) => url.endsWith('/session')
      ? Promise.resolve({ data: { data: { ...SESSION, kiosk: { ...SESSION.kiosk, modePhone: false } } } })
      : defaultGet(url))
    render(<KioskPage />)
    expect(await screen.findByLabelText('kiosk.modeB.inputLabel')).toBeTruthy()
    expect(screen.queryByTestId('kiosk-qr')).toBeNull()
    expect(getMock.mock.calls.map((c) => c[0])).not.toContain('/public/attendance-kiosk/qr')
  })
})

describe('KioskPage — lecture de badge (douchette)', () => {
  async function scan(code: string) {
    const input = await screen.findByLabelText('kiosk.modeB.inputLabel')
    fireEvent.change(input, { target: { value: code } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }

  beforeEach(() => { localStorage.setItem(KIOSK_TOKEN_KEY, TOKEN) })

  it('badge valide : entrée affichée en grand avec prénom + initiale et heure', async () => {
    postMock.mockResolvedValue({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T08:02:00.000Z', displayName: 'Awa K.' } } })
    render(<KioskPage />)
    await scan('NXBCDF')
    const fb = await screen.findByTestId('kiosk-feedback')
    expect(fb.textContent).toContain('Awa K.')
    expect(fb.textContent).toContain('kiosk.feedback.in|08:02')
    const [url, body, cfg] = postMock.mock.calls[0] as [string, { code: string }, { headers: Record<string, string> }]
    expect(url).toBe('/public/attendance-kiosk/scan')
    expect(body).toEqual({ code: 'NXBCDF', scanId: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    expect(cfg.headers['X-Kiosk-Token']).toBe(TOKEN)
  })

  it('doublon < 2 min : « déjà pointé à HH:MM »', async () => {
    postMock.mockResolvedValue({ data: { data: { status: 'duplicate', direction: 'in', at: '2026-12-20T08:02:00.000Z', displayName: 'Awa K.' } } })
    render(<KioskPage />)
    await scan('NXBCDF')
    expect((await screen.findByTestId('kiosk-feedback')).textContent).toContain('kiosk.feedback.duplicate|08:02')
  })

  it('badge inconnu, révoqué ou d’un autre tenant (404) : même message, aucun nom', async () => {
    postMock.mockRejectedValue(httpError(404, 'badge_unknown'))
    render(<KioskPage />)
    await scan('NXBZZZ')
    const fb = await screen.findByTestId('kiosk-feedback')
    expect(fb.textContent).toBe('kiosk.feedback.unknown')
  })

  it('borne d’un autre site : message dédié', async () => {
    postMock.mockRejectedValue(httpError(403, 'wrong_site'))
    render(<KioskPage />)
    await scan('NXBCDF')
    expect((await screen.findByTestId('kiosk-feedback')).textContent).toBe('kiosk.feedback.wrongSite')
  })

  it('le même code lu deux fois de suite n’est envoyé qu’une fois', async () => {
    postMock.mockResolvedValue({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T08:02:00.000Z', displayName: 'Awa K.' } } })
    render(<KioskPage />)
    await scan('NXBCDF')
    await screen.findByTestId('kiosk-feedback')
    await scan('NXBCDF')
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1))
  })
})

describe('KioskPage — fiabilité', () => {
  const PRESENCE_SESSION = { ...SESSION, kiosk: { ...SESSION.kiosk, presenceCheck: true, photoEnabled: false } }
  function sessionGet(session: unknown) {
    return (url: string) => url === '/public/attendance-kiosk/session'
      ? Promise.resolve({ data: { data: session } }) : defaultGet(url)
  }
  async function scan(code: string) {
    const input = await screen.findByLabelText('kiosk.modeB.inputLabel')
    fireEvent.change(input, { target: { value: code } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }
  const networkError = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })

  beforeEach(() => { localStorage.setItem(KIOSK_TOKEN_KEY, TOKEN) })

  it('coupure réseau : le badge est mis en file, bannière « Hors ligne — 1 pointage en attente »', async () => {
    postMock.mockRejectedValue(networkError())
    render(<KioskPage />)
    await scan('NXBCDF')
    expect((await screen.findByTestId('kiosk-feedback')).textContent).toContain('kiosk.feedback.queued')
    expect(screen.getByTestId('kiosk-offline-banner').textContent).toContain('kiosk.offline.banner')
    const queue = JSON.parse(localStorage.getItem('nexusrh:kiosk-offline-queue') ?? '[]') as Array<{ code: string; scanId: string; scannedAt: string }>
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ code: 'NXBCDF' })
    expect(queue[0]!.scanId).toMatch(/^[0-9a-f-]{36}$/)
    // Mode A hors ligne : message clair au lieu du QR.
    expect(screen.getByTestId('kiosk-modeA-offline').textContent).toBe('kiosk.offline.modeA')
  })

  it('au retour du réseau, la file est rejouée (même scanId, heure de lecture) puis vidée ; un refus la quitte aussi', async () => {
    localStorage.setItem('nexusrh:kiosk-offline-queue', JSON.stringify([
      { scanId: '5c1f0000-0000-4000-8000-000000000001', code: 'NXBAAA', scannedAt: '2026-12-20T07:55:00.000Z' },
      { scanId: '5c1f0000-0000-4000-8000-000000000002', code: 'NXBBBB', scannedAt: '2026-12-20T07:56:00.000Z' },
    ]))
    postMock
      .mockResolvedValueOnce({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T07:55:00.000Z', displayName: 'Awa K.' } } })
      .mockRejectedValueOnce(httpError(422, 'offline_rejected'))
    render(<KioskPage />)
    await waitFor(() => expect(localStorage.getItem('nexusrh:kiosk-offline-queue')).toBe('[]'))
    const bodies = postMock.mock.calls.map((c) => c[1] as { scanId: string; scannedAt: string })
    expect(bodies[0]).toMatchObject({ scanId: '5c1f0000-0000-4000-8000-000000000001', scannedAt: '2026-12-20T07:55:00.000Z' })
    expect(bodies[1]).toMatchObject({ scanId: '5c1f0000-0000-4000-8000-000000000002' })
    // Le refus est visible sur la borne (statut distinct de « hors ligne »).
    expect((await screen.findByTestId('kiosk-refused-banner')).textContent).toBe('kiosk.offline.refused')
  })

  it('rejeu interrompu par une nouvelle panne : le reste de la file est gardé', async () => {
    localStorage.setItem('nexusrh:kiosk-offline-queue', JSON.stringify([
      { scanId: '5c1f0000-0000-4000-8000-000000000003', code: 'NXBAAA', scannedAt: '2026-12-20T07:55:00.000Z' },
    ]))
    postMock.mockRejectedValue(httpError(502))
    render(<KioskPage />)
    await waitFor(() => expect(postMock).toHaveBeenCalled())
    expect(JSON.parse(localStorage.getItem('nexusrh:kiosk-offline-queue') ?? '[]')).toHaveLength(1)
  })

  it('code de présence lu par la douchette / caméra (NXP…) → validé par la borne', async () => {
    getMock.mockImplementation(sessionGet(PRESENCE_SESSION))
    postMock.mockResolvedValue({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T08:02:00.000Z', displayName: 'Awa K.' } } })
    render(<KioskPage />)
    await scan('NXP482913')
    expect((await screen.findByTestId('kiosk-feedback')).textContent).toContain('Awa K.')
    expect(postMock).toHaveBeenCalledWith('/public/attendance-kiosk/presence', { code: '482913' }, expect.anything())
  })

  it('pavé numérique : 6 chiffres saisis → envoyés ; code faux → « code inconnu »', async () => {
    getMock.mockImplementation(sessionGet(PRESENCE_SESSION))
    postMock.mockRejectedValue(httpError(404, 'presence_code_invalid'))
    render(<KioskPage />)
    await screen.findByLabelText('kiosk.keypad.label')
    for (const d of ['1', '2', '3', '4', '5', '6']) fireEvent.click(screen.getByRole('button', { name: d }))
    expect((await screen.findByTestId('kiosk-feedback')).textContent).toBe('kiosk.feedback.codeInvalid')
    expect(postMock).toHaveBeenCalledWith('/public/attendance-kiosk/presence', { code: '123456' }, expect.anything())
  })

  it('trop de codes faux : « patientez 30 secondes »', async () => {
    getMock.mockImplementation(sessionGet(PRESENCE_SESSION))
    postMock.mockRejectedValue(httpError(429, 'too_many_attempts'))
    render(<KioskPage />)
    await scan('482913')
    expect((await screen.findByTestId('kiosk-feedback')).textContent).toBe('kiosk.feedback.tooManyAttempts')
  })

  it('photo activée : avis affiché ; caméra refusée → le pointage passe quand même (sans photo)', async () => {
    getMock.mockImplementation(sessionGet({ ...SESSION, kiosk: { ...SESSION.kiosk, presenceCheck: false, photoEnabled: true } }))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true, value: { getUserMedia: vi.fn(() => Promise.reject(new Error('NotAllowedError'))) },
    })
    postMock.mockResolvedValue({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T08:02:00.000Z', displayName: 'Awa K.' } } })
    render(<KioskPage />)
    expect((await screen.findByTestId('kiosk-photo-notice')).textContent).toBe('kiosk.photoNotice')
    await scan('NXBCDF')
    expect((await screen.findByTestId('kiosk-feedback')).textContent).toContain('Awa K.')
    const body = postMock.mock.calls[0]![1] as Record<string, unknown>
    expect(body.photo).toBeUndefined()
  })

  it('panne au démarrage : écran « réseau », puis reprise automatique', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      getMock.mockImplementationOnce(() => Promise.reject(networkError()))
      render(<KioskPage />)
      expect(await screen.findByText('kiosk.screen.network.title')).toBeTruthy()
      await vi.advanceTimersByTimeAsync(16_000)
      expect(await screen.findByText('SOTRA')).toBeTruthy()
    } finally { vi.useRealTimers() }
  })

  const queueKey = 'nexusrh:kiosk-offline-queue'
  const snapshotKey = 'nexusrh:kiosk-snapshot'

  it('rechargée SANS réseau : démarre sur les derniers réglages connus et met les badges en file', async () => {
    const first = render(<KioskPage />)
    expect(await screen.findByText('SOTRA')).toBeTruthy()
    first.unmount()
    getMock.mockImplementation(() => Promise.reject(networkError()))
    postMock.mockRejectedValue(networkError())
    render(<KioskPage />)
    expect(await screen.findByText('Entrée principale')).toBeTruthy()
    expect(screen.getByTestId('kiosk-offline-banner')).toBeTruthy()
    await scan('NXBCDF')
    expect((await screen.findByTestId('kiosk-feedback')).textContent).toContain('kiosk.feedback.queued')
    expect(JSON.parse(localStorage.getItem(queueKey) ?? '[]')).toHaveLength(1)
  })

  it('refus du serveur (403) : jamais de démarrage sur la copie locale ; 401 : copie effacée', async () => {
    localStorage.setItem(snapshotKey, JSON.stringify({ session: SESSION, offsetMs: 0 }))
    getMock.mockImplementation(() => Promise.reject(httpError(403)))
    const first = render(<KioskPage />)
    expect(await screen.findByText('kiosk.screen.moduleDisabled.title')).toBeTruthy()
    first.unmount()
    getMock.mockImplementation(() => Promise.reject(httpError(401)))
    render(<KioskPage />)
    expect(await screen.findByText('kiosk.screen.unpaired.title')).toBeTruthy()
    expect(localStorage.getItem(snapshotKey)).toBeNull()
  })

  it('scans de plus de 24 h : effacés sans être envoyés, alerte affichée', async () => {
    getMock.mockImplementation(sessionGet({ ...SESSION, serverTime: new Date().toISOString() }))
    localStorage.setItem(queueKey, JSON.stringify([
      { scanId: '5c1f0000-0000-4000-8000-000000000009', code: 'NXBOLD', scannedAt: new Date(Date.now() - 25 * 3_600_000).toISOString() },
    ]))
    render(<KioskPage />)
    expect((await screen.findByTestId('kiosk-dropped-banner')).textContent).toBe('kiosk.offline.dropped')
    expect(localStorage.getItem(queueKey)).toBe('[]')
    expect(postMock).not.toHaveBeenCalled()
  })

  it('stockage plein pendant une coupure : « NON enregistré », jamais « en file »', async () => {
    postMock.mockRejectedValue(networkError())
    render(<KioskPage />)
    await screen.findByLabelText('kiosk.modeB.inputLabel')
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError') })
    try {
      await scan('NXBCDF')
      expect((await screen.findByTestId('kiosk-feedback')).textContent).toBe('kiosk.feedback.notSaved')
    } finally { spy.mockRestore() }
  })

  it('module coupé puis réactivé : la borne repart seule, sans rechargement', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      postMock.mockRejectedValueOnce(httpError(403))
        .mockResolvedValue({ data: { data: { serverTime: new Date().toISOString(), kiosk: SESSION.kiosk } } })
      render(<KioskPage />)
      expect(await screen.findByText('SOTRA')).toBeTruthy()
      await vi.advanceTimersByTimeAsync(61_000)
      expect(await screen.findByText('kiosk.screen.moduleDisabled.title')).toBeTruthy()
      await vi.advanceTimersByTimeAsync(61_000)
      expect(await screen.findByText('SOTRA')).toBeTruthy()
    } finally { vi.useRealTimers() }
  })
})
