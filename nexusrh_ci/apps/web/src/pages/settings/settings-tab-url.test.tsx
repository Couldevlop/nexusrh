/**
 * Paramètres : l'onglet suit `?tab=` même quand la page est déjà montée.
 *
 * Bug : le lien du bandeau de facturation (`/settings?tab=billing`) ne changeait
 * pas d'onglet si l'utilisateur était déjà sur `/settings` — l'onglet initial
 * n'était lu qu'au montage.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Link } from 'react-router-dom'

const { getMock, authStoreMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  authStoreMock: vi.fn(),
}))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() },
}))
vi.mock('@/stores/authStore', () => ({ useAuthStore: authStoreMock }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
}))
vi.mock('./BillingTab', () => ({ default: () => <div data-testid="billing-tab-content" /> }))

import SettingsPage from './SettingsPage'

beforeEach(() => {
  window.history.replaceState({}, '', '/settings')
  getMock.mockReset().mockImplementation(() => Promise.resolve({ data: { data: [] } }))
  authStoreMock.mockReturnValue({ tenantConfig: { name: 'SOTRA', enabledModules: {} }, user: { role: 'admin' } })
})
afterEach(() => cleanup())

describe('SettingsPage — onglet piloté par ?tab=', () => {
  it('un lien vers /settings?tab=billing depuis /settings ouvre l’onglet Abonnement', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/settings']}>
          <Link to="/settings?tab=billing">bandeau</Link>
          <SettingsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(screen.queryByTestId('billing-tab-content')).toBeNull()
    fireEvent.click(screen.getByText('bandeau'))
    await waitFor(() => expect(screen.getByTestId('billing-tab-content')).toBeTruthy())
  })
})
