/**
 * Page `/pointer` ouverte par le scan du QR tournant : le pointage vise
 * toujours le salarié de la session (aucun identifiant de salarié envoyé),
 * refus neutre sans session, retour après connexion limité à /pointer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, cleanup } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: { post: postMock } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, string>) => (o?.time ? `${k}|${o.time}` : k) }),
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

beforeEach(() => {
  postMock.mockReset()
  localStorage.clear()
  sessionStorage.clear()
  useAuthStore.setState({ token: 'jwt-salarie' })
})
afterEach(() => { cleanup(); useAuthStore.setState({ token: null }) })

describe('PointerPage', () => {
  it('connecté : envoie seulement k, t et l’identifiant d’appareil — jamais un salarié', async () => {
    postMock.mockResolvedValue({ data: { data: { status: 'punched', direction: 'in', at: '2026-12-20T08:02:00.000Z', kioskName: 'Entrée', unusualDevice: false } } })
    renderAt(URL_OK)
    expect((await screen.findByTestId('pointer-message')).textContent).toBe('pointer.in|08:02')
    const [url, body] = postMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(url).toBe('/attendance/qr/punch')
    expect(Object.keys(body).sort()).toEqual(['d', 'k', 't'])
    expect(body.k).toBe(K)
    expect(body.d).toMatch(/^[A-Za-z0-9_-]{22,64}$/)
    // L'identifiant d'appareil est stable d'un scan à l'autre.
    cleanup()
    renderAt(URL_OK)
    await screen.findByTestId('pointer-message')
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2))
    expect((postMock.mock.calls[1] as [string, Record<string, unknown>])[1].d).toBe(body.d)
  })

  it('sortie depuis un appareil inhabituel : signalée, pas bloquée', async () => {
    postMock.mockResolvedValue({ data: { data: { status: 'punched', direction: 'out', at: '2026-12-20T17:30:00.000Z', kioskName: 'Entrée', unusualDevice: true } } })
    renderAt(URL_OK)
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
    await waitFor(() => expect(screen.getByTestId('pointer-message').textContent).toBe(key))
  })

  it('refus neutre : aucun nom de borne affiché', async () => {
    postMock.mockRejectedValue(httpError(403, 'not_allowed'))
    renderAt(URL_OK)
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
