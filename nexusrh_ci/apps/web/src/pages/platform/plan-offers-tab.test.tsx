/**
 * Onglet « Offres publiques » (super_admin) + tuile MRR « Non renseigné ».
 * t() renvoie la clé : les assertions ciblent les clés i18n.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, putMock } = vi.hoisted(() => ({ getMock: vi.fn(), putMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, put: putMock },
  formatFCFA: (n: number) => `${n} FCFA`,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))
vi.mock('recharts', () => ({
  LineChart: () => null, Line: () => null, XAxis: () => null, YAxis: () => null,
  Tooltip: () => null, ResponsiveContainer: () => null, CartesianGrid: () => null,
}))

import PlanOffersTab from './PlanOffersTab'
import PlatformDashboard from './PlatformDashboard'

const ROWS = [
  { planType: 'starter', priceFcfa: null, priceUnit: 'per_month', isPublished: true, isFeatured: false, updatedAt: null },
  { planType: 'business', priceFcfa: 150000, priceUnit: 'per_month', isPublished: true, isFeatured: true, updatedAt: null },
  { planType: 'enterprise', priceFcfa: null, priceUnit: 'per_month', isPublished: true, isFeatured: false, updatedAt: null },
  { planType: 'public_sector', priceFcfa: null, priceUnit: 'per_month', isPublished: true, isFeatured: false, updatedAt: null },
]

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

beforeEach(() => {
  getMock.mockReset(); putMock.mockReset()
  getMock.mockResolvedValue({ data: { data: ROWS } })
})
afterEach(() => cleanup())

describe('PlanOffersTab', () => {
  it('affiche 4 lignes, « Sur devis » pour un prix vide et les plafonds en lecture seule', async () => {
    wrap(<PlanOffersTab />)
    await waitFor(() => expect(screen.getAllByTestId(/^offer-row-/)).toHaveLength(4))
    expect((screen.getByTestId('price-starter') as HTMLInputElement).value).toBe('')
    expect(screen.getByTestId('quote-starter').textContent).toBe('offers.onQuote')
    expect(screen.queryByTestId('quote-business')).toBeNull()
    expect(screen.getByTestId('limits-starter').textContent).toContain('30')
    expect(screen.getByTestId('limits-business').textContent).toContain('150')
    expect(screen.getByTestId('limits-enterprise').textContent).toContain('offers.unlimited')
    expect(screen.getByTestId('limits-public_sector').textContent).toContain('500')
  })

  it('PUT avec priceFcfa entier (séparateurs ignorés) puis null quand le champ est vidé', async () => {
    putMock.mockResolvedValue({ data: { data: ROWS } })
    wrap(<PlanOffersTab />)
    await waitFor(() => screen.getByTestId('price-starter'))
    fireEvent.change(screen.getByTestId('price-starter'), { target: { value: '65 000' } })
    fireEvent.change(screen.getByTestId('price-business'), { target: { value: '' } })
    fireEvent.click(screen.getByTestId('offers-save'))
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1))
    const [url, body] = putMock.mock.calls[0] as [string, { offers: Array<{ planType: string; priceFcfa: number | null }> }]
    expect(url).toBe('/platform/plan-offers')
    expect(body.offers).toHaveLength(4)
    expect(body.offers.find(o => o.planType === 'starter')?.priceFcfa).toBe(65000)
    expect(body.offers.find(o => o.planType === 'business')?.priceFcfa).toBeNull()
  })

  it('cocher « Mise en avant » décoche les autres offres', async () => {
    wrap(<PlanOffersTab />)
    await waitFor(() => screen.getByTestId('featured-starter'))
    expect((screen.getByTestId('featured-business') as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByTestId('featured-starter'))
    expect((screen.getByTestId('featured-starter') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByTestId('featured-business') as HTMLInputElement).checked).toBe(false)
  })

  it('une réponse 400 affiche un message personnalisé et conserve les valeurs saisies', async () => {
    putMock.mockRejectedValue({ response: { status: 400, data: { error: 'Prix invalide' } } })
    wrap(<PlanOffersTab />)
    await waitFor(() => screen.getByTestId('price-starter'))
    fireEvent.change(screen.getByTestId('price-starter'), { target: { value: '65000' } })
    fireEvent.click(screen.getByTestId('offers-save'))
    await waitFor(() => screen.getByTestId('offers-error'))
    expect(screen.getByTestId('offers-error').textContent).toContain('offers.errors.invalid')
    expect((screen.getByTestId('price-starter') as HTMLInputElement).value).toBe('65000')
  })

  it('refuse un prix au-delà de 2 147 483 647 avec un message dédié, sans appeler l’API', async () => {
    wrap(<PlanOffersTab />)
    await waitFor(() => screen.getByTestId('price-starter'))
    fireEvent.change(screen.getByTestId('price-starter'), { target: { value: '2147483648' } })
    fireEvent.click(screen.getByTestId('offers-save'))
    await waitFor(() => screen.getByTestId('offers-error'))
    expect(screen.getByTestId('offers-error').textContent).toContain('offers.errors.tooBig')
    expect(putMock).not.toHaveBeenCalled()
  })

  it('refuse une saisie non numérique sans appeler l’API', async () => {
    wrap(<PlanOffersTab />)
    await waitFor(() => screen.getByTestId('price-starter'))
    fireEvent.change(screen.getByTestId('price-starter'), { target: { value: '12,5' } })
    fireEvent.click(screen.getByTestId('offers-save'))
    await waitFor(() => screen.getByTestId('offers-error'))
    expect(putMock).not.toHaveBeenCalled()
  })
})

describe('PlatformDashboard — tuile MRR', () => {
  it('estimatedMrr null → « Non renseigné »', async () => {
    getMock.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/platform/dashboard')
        ? { data: { data: { activeCount: 1, trialCount: 0, suspendedCount: 0, totalCount: 1, estimatedMrr: null } } }
        : { data: { data: [], total: 0 } }))
    wrap(<PlatformDashboard />)
    await waitFor(() => expect(screen.getByTestId('mrr-unset').textContent).toContain('dashboard.kpi.mrrUnset'))
  })

  it('estimatedMrr numérique → montant formaté', async () => {
    getMock.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/platform/dashboard')
        ? { data: { data: { activeCount: 1, trialCount: 0, suspendedCount: 0, totalCount: 1, estimatedMrr: 250000 } } }
        : { data: { data: [], total: 0 } }))
    wrap(<PlatformDashboard />)
    await waitFor(() => screen.getByText('250000 FCFA'))
    expect(screen.queryByTestId('mrr-unset')).toBeNull()
  })
})
