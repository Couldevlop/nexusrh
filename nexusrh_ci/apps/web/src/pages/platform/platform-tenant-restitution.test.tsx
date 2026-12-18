/**
 * Onglet « Données » d'un tenant (super_admin) : la suppression définitive
 * exige la confirmation de l'export de restitution (loi CI 2013-450), et le
 * bouton d'export demande l'archive complète (fichiers inclus) sur option.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const { getMock, deleteMock } = vi.hoisted(() => ({ getMock: vi.fn(), deleteMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: deleteMock },
  formatDate: (d: string) => d,
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))
vi.mock('@/components/shared/ModuleTogglesGrid', () => ({ ModuleTogglesGrid: () => null }))

import PlatformTenantDetail from './PlatformTenantDetail'

const TID = '33333333-3333-4333-8333-333333333333'
const TENANT = {
  id: TID, name: 'NewCo', slug: 'newco', schema_name: 'tenant_newco', plan_type: 'trial', status: 'active',
  city: 'Abidjan', sector: 'commerce', at_rate: '2', cnps_number: '', dgi_number: '', max_users: 10, max_employees: 20,
  primary_color: '#000000', secondary_color: '#ffffff', created_at: '2026-01-01', trial_ends_at: null,
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/platform/tenants/${TID}`]}>
        <Routes><Route path="/platform/tenants/:id" element={<PlatformTenantDetail />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  getMock.mockReset()
  deleteMock.mockReset()
  getMock.mockImplementation((url: string) => {
    if (url === `/platform/tenants/${TID}`) return Promise.resolve({ data: { data: TENANT } })
    if (url.endsWith('/export')) return Promise.resolve({ data: new Blob(['{}']) })
    if (url.endsWith('/users')) return Promise.resolve({ data: { data: [] } })
    return Promise.resolve({ data: { data: {} } })
  })
  deleteMock.mockResolvedValue({ data: {} })
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() })
})
afterEach(() => { cleanup() })

describe('PlatformTenantDetail — restitution avant suppression', () => {
  it('le bouton de suppression reste inactif tant que l\'export n\'est pas confirmé', async () => {
    renderPage()
    fireEvent.click(await screen.findByText('Données'))
    fireEvent.change(screen.getByPlaceholderText('newco'), { target: { value: 'newco' } })
    const btn = screen.getByRole('button', { name: /Supprimer définitivement/ })
    expect((btn as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText(/J'ai exporté l'archive de restitution/))
    expect((btn as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(btn)
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith(`/platform/tenants/${TID}`, { data: { confirmSlug: 'newco', exportConfirmed: true } }))
  })

  it('export avec fichiers → paramètre includeFiles=true', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    renderPage()
    fireEvent.click(await screen.findByText('Données'))
    fireEvent.click(screen.getByLabelText(/Inclure le contenu des fichiers/))
    fireEvent.click(screen.getByRole('button', { name: /Exporter les données/ }))
    await waitFor(() => expect(click).toHaveBeenCalled())
    const call = getMock.mock.calls.find((c) => String(c[0]).endsWith('/export'))
    expect(call?.[1]).toEqual({ responseType: 'blob', params: { includeFiles: 'true' } })
    click.mockRestore()
  })
})
