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
    expect(body).toEqual({ code: 'NXBCDF' })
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
