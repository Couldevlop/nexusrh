/**
 * Bandeau de facturation : lecture seule visible de TOUS les rôles, échéances
 * réservées à l'admin (un manager ne règle pas la facture du client).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, authState } = vi.hoisted(() => ({
  getMock: vi.fn(),
  authState: { token: 't' as string | null, user: { role: 'employee' } as { role: string } | null },
}))
vi.mock('@/lib/api', () => ({
  api: { get: getMock },
  formatDate: (d: string) => d.split('-').reverse().join('/'),
}))
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (sel: (s: typeof authState) => unknown) => sel(authState),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, string>) => (o ? `${k}|${Object.values(o).join('|')}` : k),
  }),
}))

import BillingBanner from './BillingBanner'

function show(role: string, status: unknown) {
  authState.user = { role }
  getMock.mockResolvedValue({ data: status })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}><MemoryRouter><BillingBanner /></MemoryRouter></QueryClientProvider>,
  )
}
beforeEach(() => { getMock.mockReset() })
afterEach(() => cleanup())

describe('BillingBanner', () => {
  it('locked : bandeau rouge pour un employé, sans lien vers l’onglet', async () => {
    show('employee', { state: 'locked', invoiceNumber: 'NX-2026-0007', dueDate: '2026-12-01' })
    const b = await screen.findByTestId('billing-banner')
    expect(b.getAttribute('data-state')).toBe('locked')
    expect(b.textContent).toContain('NX-2026-0007')
    expect(screen.queryByTestId('billing-banner-link')).toBeNull()
    expect(getMock).toHaveBeenCalledWith('/billing/status')
  })

  it('locked : l’admin a le lien vers l’onglet', async () => {
    show('admin', { state: 'locked', invoiceNumber: 'NX-2026-0007', dueDate: '2026-12-01' })
    const l = await screen.findByTestId('billing-banner-link')
    expect(l.getAttribute('href')).toBe('/settings?tab=billing')
  })

  it('due_soon : rien pour un manager', async () => {
    show('manager', { state: 'due_soon', invoiceNumber: 'NX-2026-0008', dueDate: '2026-12-30' })
    await waitFor(() => expect(getMock).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByTestId('billing-banner')).toBeNull()
  })

  it('due_soon et overdue : bandeaux pour l’admin, date JJ/MM/AAAA', async () => {
    show('admin', { state: 'due_soon', invoiceNumber: 'NX-2026-0008', dueDate: '2026-12-30' })
    const b = await screen.findByTestId('billing-banner')
    expect(b.getAttribute('data-state')).toBe('due_soon')
    expect(b.textContent).toContain('30/12/2026')
    cleanup()
    show('admin', { state: 'overdue', invoiceNumber: 'NX-2026-0008', dueDate: '2026-12-01' })
    expect((await screen.findByTestId('billing-banner')).getAttribute('data-state')).toBe('overdue')
  })

  it('ok : rien', async () => {
    show('admin', { state: 'ok', invoiceNumber: null, dueDate: null })
    await waitFor(() => expect(getMock).toHaveBeenCalled())
    expect(screen.queryByTestId('billing-banner')).toBeNull()
  })

  it('l’événement 402 affiche un message transitoire', async () => {
    show('employee', { state: 'locked', invoiceNumber: 'NX-1', dueDate: null })
    await screen.findByTestId('billing-banner')
    act(() => { window.dispatchEvent(new CustomEvent('nexusrh:billing-locked', { detail: { message: 'Lecture seule !' } })) })
    expect((await screen.findByTestId('billing-toast')).textContent).toContain('Lecture seule !')
  })
})
