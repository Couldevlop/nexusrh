/**
 * « Télécharger mes données » (loi CI 2013-450, art. 29 et 38) : le bouton de
 * Mon espace appelle GET /me/data-export en blob et déclenche un téléchargement,
 * sans jamais passer d'identifiant (l'API lit l'identité dans le jeton).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  formatDate: (d: string) => d,
  formatFCFA: (n: number) => String(n),
  formatMonth: (m: string) => m,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))
vi.mock('@/stores/authStore', () => ({
  useAuthStore: () => ({
    user: { role: 'employee', firstName: 'Awa', lastName: 'K', email: 'employe@sotra.ci', employeeId: 'e1' },
    tenantConfig: { name: 'SOTRA', enabledModules: {} },
  }),
}))

import MonEspace from './MonEspace'

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>)
}

beforeEach(() => {
  getMock.mockReset()
  getMock.mockImplementation((url: string) => {
    if (url === '/me/data-export') return Promise.resolve({ data: new Blob(['{}'], { type: 'application/json' }) })
    return Promise.resolve({ data: { data: [] } })
  })
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() })
})
afterEach(() => { cleanup() })

describe('Mon espace — export de mes données', () => {
  it('le bouton télécharge /me/data-export en blob, sans paramètre d\'identité', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    wrap(<MonEspace />)
    fireEvent.click(await screen.findByText('dashboard.dataExport'))
    await waitFor(() => expect(click).toHaveBeenCalled())
    const call = getMock.mock.calls.find((c) => c[0] === '/me/data-export')
    expect(call?.[1]).toEqual({ responseType: 'blob' })
    click.mockRestore()
  })

  it('échec → message d\'erreur', async () => {
    getMock.mockImplementation((url: string) =>
      url === '/me/data-export' ? Promise.reject(new Error('500')) : Promise.resolve({ data: { data: [] } }))
    wrap(<MonEspace />)
    fireEvent.click(await screen.findByText('dashboard.dataExport'))
    expect(await screen.findByText('dashboard.dataExportError')).toBeTruthy()
  })
})
