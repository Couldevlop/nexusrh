/**
 * Écran « Facturation » du super_admin. t() renvoie la clé : les assertions ciblent les clés i18n.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { readFileSync } from 'fs'
import { join } from 'path'

const { getMock, postMock, putMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), putMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: postMock, put: putMock },
  formatFCFA: (n: number) => `${n} FCFA`,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

import PlatformBilling from './PlatformBilling'

const INVOICES = [
  { id: 'inv-1', number: 'NX-2026-0001', kind: 'invoice', tenantId: 't1', tenantName: 'SOTRA', reason: 'first',
    installmentNo: 0, periodStart: '2026-01-01', periodEnd: '2027-01-01', dueDate: '2020-01-31', amountFcfa: 150000,
    status: 'due', creditOf: null, issuedAt: '2026-01-01T00:00:00.000Z', paidFcfa: 50000 },
]
const SUBS = [
  { tenantId: 't1', tenantName: 'SOTRA', tenantPlanType: 'business', billingEnabled: true, planType: null, tierIndex: null,
    negotiatedPriceFcfa: null, cycle: 'annual', periodStart: null, periodEnd: null, state: 'pending',
    employeesCounted: null, billingEmail: 'compta@sotra.ci', balanceDueFcfa: 0, nextDueDate: null },
  { tenantId: 't2', tenantName: 'Cabinet', tenantPlanType: 'starter', billingEnabled: true, planType: 'starter', tierIndex: null,
    negotiatedPriceFcfa: null, cycle: 'annual', periodStart: '2026-01-01', periodEnd: '2027-01-01', state: 'active',
    employeesCounted: 12, billingEmail: null, balanceDueFcfa: 0, nextDueDate: null },
]

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

beforeEach(() => {
  getMock.mockReset(); postMock.mockReset(); putMock.mockReset()
  getMock.mockImplementation((url: string) => {
    if (url.startsWith('/platform/billing/invoices')) return Promise.resolve({ data: INVOICES })
    if (url === '/platform/billing/subscriptions') return Promise.resolve({ data: SUBS })
    if (url === '/platform/billing/alerts') return Promise.resolve({ data: [] })
    if (url === '/platform/billing/settings') return Promise.resolve({ data: { quarterlySurchargePct: 5, taxMention: 'TVA non applicable' } })
    return Promise.reject(new Error(`unexpected ${url}`))
  })
})
afterEach(() => cleanup())

describe('PlatformBilling', () => {
  it('« Payé » envoie le reste dû (montant − payé) avec la date du jour', async () => {
    postMock.mockResolvedValue({ data: { status: 'paid' } })
    wrap(<PlatformBilling />)
    await waitFor(() => screen.getByTestId('invoice-pay-inv-1'))
    expect(getMock.mock.calls.some(c => String(c[0]).includes('status=due'))).toBe(true)
    fireEvent.click(screen.getByTestId('invoice-pay-inv-1'))
    expect((screen.getByTestId('pay-amount') as HTMLInputElement).value).toBe('100000')
    fireEvent.click(screen.getByTestId('pay-confirm'))
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1))
    const [url, body] = postMock.mock.calls[0] as [string, { amountFcfa: number; receivedOn: string }]
    expect(url).toBe('/platform/billing/invoices/inv-1/payments')
    expect(body.amountFcfa).toBe(100000)
    expect(body.receivedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('une activation refusée en 409 no_price affiche « Prix non renseigné »', async () => {
    postMock.mockRejectedValue({ response: { status: 409, data: { reason: 'no_price' } } })
    wrap(<PlatformBilling />)
    fireEvent.click(await screen.findByTestId('tab-subscriptions'))
    fireEvent.click(await screen.findByTestId('sub-activate-t1'))
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/platform/billing/subscriptions/t1/activate'))
    await waitFor(() => expect(screen.getByTestId('activate-result-t1').textContent).toBe('billing.subscriptions.noPrice'))
    expect(screen.queryByTestId('sub-reissue-t1')).toBeNull()
    expect(screen.getByTestId('sub-reissue-t2')).toBeTruthy()
  })

  it('onglet alertes : le type d’alerte est affiché par son libellé traduit (pending_activation compris)', async () => {
    getMock.mockImplementation((url: string) => {
      if (url === '/platform/billing/alerts') {
        return Promise.resolve({ data: [{ id: 'al-1', tenantId: 't1', tenantName: 'SOTRA', kind: 'pending_activation', message: 'Abonnement jamais activé', createdAt: '2027-01-16T06:00:00.000Z' }] })
      }
      if (url.startsWith('/platform/billing/invoices')) return Promise.resolve({ data: [] })
      return Promise.resolve({ data: [] })
    })
    wrap(<PlatformBilling />)
    fireEvent.click(await screen.findByTestId('tab-alerts'))
    const item = await screen.findByTestId('alert-al-1')
    expect(item.textContent).toContain('billing.alerts.kinds.pending_activation')
    const root = join(import.meta.dirname, '..', '..')
    for (const lng of ['fr', 'en']) {
      const json = JSON.parse(readFileSync(join(root, 'i18n', 'locales', lng, 'platform.json'), 'utf8')) as { billing: { alerts: { kinds: Record<string, string> } } }
      for (const kind of ['missing_price', 'zero_amount', 'no_recipient', 'public_sector_over_limit', 'overpayment', 'pending_activation']) {
        expect(json.billing.alerts.kinds[kind], `${lng}:${kind}`).toBeTruthy()
      }
    }
  })

  it('la route /platform/billing et l’entrée de navigation existent', () => {
    const root = join(import.meta.dirname, '..', '..')
    expect(readFileSync(join(root, 'App.tsx'), 'utf8')).toContain('path="billing"')
    expect(readFileSync(join(root, 'components', 'layout', 'PlatformLayout.tsx'), 'utf8')).toContain("'/platform/billing'")
  })
})
