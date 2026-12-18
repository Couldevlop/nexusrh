/**
 * « Demandes et inscriptions » (super_admin) — rendu et actions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, patchMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), patchMock: vi.fn(), postMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: postMock, put: vi.fn(), patch: patchMock, delete: vi.fn() },
}))

vi.mock('react-i18next', async () => {
  const fr = (await import('@/i18n/locales/fr/signup.json')).default as Record<string, unknown>
  const resolve = (key: string, opts?: Record<string, string>): string => {
    const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], fr)
    if (typeof v !== 'string') return opts?.defaultValue ?? key
    return v.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => opts?.[k] ?? '')
  }
  return {
    useTranslation: () => ({ t: resolve, i18n: { language: 'fr', changeLanguage: vi.fn() } }),
    initReactI18next: { type: '3rdParty', init: () => {} },
  }
})

import PlatformLeads from './PlatformLeads'

const SIGNUPS = [
  { id: 's1', company: 'ACME CI', countryCode: 'CIV', city: 'Abidjan', headcount: '21-50', firstName: 'Awa', lastName: 'Koné',
    email: 'awa@acme.ci', phone: null, plan: 'business', partnerCodeRaw: 'CAB-01', partnerCode: 'CAB-01', partnerLabel: 'Cabinet Expert',
    status: 'created', tenantId: 't1', tenantSlug: 'acme-ci', createdAt: '2026-12-18T10:00:00Z', confirmedAt: null, contactedAt: null },
  { id: 's2', company: 'Beta', countryCode: 'SEN', city: 'Dakar', headcount: '1-20', firstName: 'M', lastName: 'D',
    email: 'm@beta.sn', phone: null, plan: null, partnerCodeRaw: 'ZZZ', partnerCode: null, partnerLabel: null,
    status: 'abandoned', tenantId: null, tenantSlug: null, createdAt: '2026-12-10T10:00:00Z', confirmedAt: null, contactedAt: null },
]

beforeEach(() => {
  getMock.mockReset().mockImplementation(async (url: string) => {
    if (url.includes('/signups')) return { data: { data: SIGNUPS } }
    return { data: { data: [] } }
  })
  patchMock.mockReset().mockResolvedValue({ data: { data: { id: 's1' } } })
  postMock.mockReset()
})
afterEach(() => cleanup())

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}><MemoryRouter><PlatformLeads /></MemoryRouter></QueryClientProvider>)
}

describe('PlatformLeads', () => {
  it('liste les inscriptions avec statut calculé, code reconnu ou non, lien vers l’espace', async () => {
    mount()
    expect(await screen.findByText('ACME CI')).toBeTruthy()
    expect(screen.getByText('Créée')).toBeTruthy()
    expect(screen.getByText('Abandonnée')).toBeTruthy()
    expect(screen.getByText('Cabinet Expert')).toBeTruthy()
    expect(screen.getByText(/non reconnu/)).toBeTruthy()
    expect(screen.getByText('acme-ci').closest('a')?.getAttribute('href')).toBe('/platform/tenants/t1')
  })

  it('« Marquer contacté » appelle l’API', async () => {
    mount()
    await screen.findByText('ACME CI')
    fireEvent.click(screen.getAllByText('Marquer contacté')[0]!)
    await waitFor(() => expect(patchMock).toHaveBeenCalledWith('/platform/leads/signups/s1', { contacted: true }))
  })

  it('onglet codes : création d’un code partenaire', async () => {
    postMock.mockResolvedValue({ data: { data: { id: 'c1', code: 'CAB-02' } } })
    mount()
    fireEvent.click(screen.getByRole('tab', { name: 'Codes partenaires' }))
    fireEvent.change(await screen.findByLabelText(/Code \(lettres/), { target: { value: 'cab-02' } })
    fireEvent.change(screen.getByLabelText(/^Libellé$/), { target: { value: 'Cabinet Deux' } })
    fireEvent.click(screen.getByText('Créer le code'))
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/platform/leads/partner-codes', expect.objectContaining({ code: 'CAB-02', label: 'Cabinet Deux', agencyId: null })))
  })
})
