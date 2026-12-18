import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: getMock },
  formatDate: (d: string) => d.slice(0, 10).split('-').reverse().join('/'),
  formatFCFA: (n: number) => `${n} FCFA`,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

import BillingTab from './BillingTab'

const ME = {
  subscription: { billingEnabled: true, planType: 'enterprise', tierIndex: 1, cycle: 'annual',
    periodStart: '2026-01-01', periodEnd: '2026-12-31', state: 'active', employeesCounted: 320 },
  invoices: [
    { id: 'i1', number: 'NX-2026-0001', kind: 'invoice', reason: 'renewal', installmentNo: 1, periodStart: '2026-01-01',
      periodEnd: '2026-12-31', dueDate: '2026-12-31', amountFcfa: 1_000_000, paidFcfa: 400_000, status: 'due', creditOf: null, issuedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'i2', number: 'NX-2025-0009', kind: 'invoice', reason: 'renewal', installmentNo: 1, periodStart: '2025-01-01',
      periodEnd: '2025-12-31', dueDate: '2025-12-31', amountFcfa: 900_000, paidFcfa: 900_000, status: 'paid', creditOf: null, issuedAt: '2025-12-01T00:00:00.000Z' },
  ],
  bank: { bankName: 'SGBCI', accountHolder: 'OpenLab', rib: 'CI000', iban: 'CI93X', swift: 'SGBCCIAB' },
  taxMention: 'TVA non applicable',
}

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}><BillingTab /></QueryClientProvider>)
}
beforeEach(() => { getMock.mockReset(); getMock.mockResolvedValue({ data: ME }) })
afterEach(() => cleanup())

describe('BillingTab', () => {
  it('liste les factures, le solde dû et les coordonnées bancaires', async () => {
    show()
    await screen.findByTestId('billing-invoice-i1')
    expect(screen.getByTestId('billing-invoice-i2')).toBeTruthy()
    expect(screen.getByTestId('billing-balance').textContent).toContain('600000 FCFA')
    expect(screen.getByTestId('billing-employees').textContent).toContain('320')
    expect(screen.getByTestId('billing-bank').textContent).toContain('CI93X')
    expect(getMock).toHaveBeenCalledWith('/billing/me')
  })

  it('le téléchargement PDF passe par l’instance axios en blob', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
    show()
    await screen.findByTestId('billing-invoice-i1')
    getMock.mockResolvedValueOnce({ data: new Blob(['%PDF']) })
    fireEvent.click(screen.getByTestId('billing-pdf-i1'))
    await waitFor(() => expect(getMock).toHaveBeenCalledWith('/billing/invoices/i1/pdf', { responseType: 'blob' }))
  })

  it('facturation désactivée : message dédié, pas de tableau', async () => {
    getMock.mockResolvedValue({ data: { ...ME, subscription: { ...ME.subscription, billingEnabled: false }, invoices: [] } })
    show()
    await screen.findByTestId('billing-disabled')
    expect(screen.queryByTestId('billing-invoice-i1')).toBeNull()
  })
})
