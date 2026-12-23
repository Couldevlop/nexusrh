/**
 * Retour vers /pointer après connexion (badgeuse QR) : seulement depuis une
 * page d'accueil ordinaire, jamais à la place d'une page imposée par le
 * serveur (changement de mot de passe, portail plateforme), et jamais au-delà
 * de 2 minutes (une adresse oubliée ne détourne pas une connexion ultérieure).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const { postMock, navigateMock } = vi.hoisted(() => ({ postMock: vi.fn(), navigateMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn().mockResolvedValue({ data: { data: null } }), post: postMock, put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => navigateMock }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'fr', changeLanguage: vi.fn() } }),
  Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

import LoginPage from './LoginPage'
import { useAuthStore, type AuthUser } from '@/stores/authStore'
import { rememberPostLogin, postLoginTarget } from '@/lib/attendance-qr'

const POINTER = '/pointer?k=11111111-1111-4111-8111-111111111111&t=12345.abcdefghijklmnopqrstuv'
const USER = {
  sub: 'u1', tenantId: 't1', schemaName: 'tenant_sotra', role: 'employee', email: 'employe@sotra.ci',
  firstName: 'Awa', lastName: 'Koné', employeeId: 'e1',
} as AuthUser

async function login(redirectTo: string) {
  postMock.mockResolvedValue({ status: 200, data: { token: 'jwt', refreshToken: 'r', user: USER, redirectTo } })
  render(<LoginPage />)
  fireEvent.change(screen.getByPlaceholderText('login.emailPlaceholder'), { target: { value: 'employe@sotra.ci' } })
  fireEvent.change(screen.getByPlaceholderText('login.passwordPlaceholder'), { target: { value: 'MotDePasse123!' } })
  fireEvent.click(screen.getByText('login.submit'))
  await waitFor(() => expect(navigateMock).toHaveBeenCalled())
  return String(navigateMock.mock.calls[0]?.[0])
}

beforeEach(() => {
  postMock.mockReset()
  navigateMock.mockReset()
  sessionStorage.clear()
  useAuthStore.getState().logout()
})
afterEach(() => cleanup())

describe('LoginPage — retour vers /pointer', () => {
  it('page d’accueil ordinaire : renvoie sur la page /pointer mémorisée', async () => {
    rememberPostLogin(POINTER)
    expect(await login('/mon-espace')).toBe(POINTER)
  })

  it('sans adresse mémorisée : destination du serveur', async () => {
    expect(await login('/mon-espace')).toBe('/mon-espace')
  })

  it('adresse mémorisée il y a plus de 2 minutes : ignorée', async () => {
    rememberPostLogin(POINTER, Date.now() - 3 * 60_000)
    expect(await login('/mon-espace')).toBe('/mon-espace')
  })
})

describe('postLoginTarget — une page imposée l’emporte toujours', () => {
  it.each(['/change-password', '/platform/dashboard', '/agency/dashboard', '/mfa-setup'])('%s', (forced) => {
    rememberPostLogin(POINTER)
    expect(postLoginTarget(forced)).toBe(forced)
    // L'adresse est oubliée : elle ne ressurgit pas à la connexion suivante.
    expect(postLoginTarget('/mon-espace')).toBe('/mon-espace')
  })
})
