/**
 * « Demandes et partenaires » (super_admin) — rendu et actions.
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
  const fr = (await import('@/i18n/locales/fr/platform.json')).default as Record<string, unknown>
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

const DEMOS = [
  { id: 'd1', fullName: 'Awa Koné', company: 'ACME CI', email: 'awa@acme.ci', phone: null, headcount: '21-50',
    message: 'Paie multi-sites', plan: 'business', createdAt: '2026-12-18T10:00:00Z', contactedAt: null },
]

beforeEach(() => {
  getMock.mockReset().mockImplementation(async (url: string) => {
    if (url.includes('/demos')) return { data: { data: DEMOS } }
    return { data: { data: [] } }
  })
  patchMock.mockReset().mockResolvedValue({ data: { data: { id: 'd1' } } })
  postMock.mockReset()
})
afterEach(() => cleanup())

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}><MemoryRouter><PlatformLeads /></MemoryRouter></QueryClientProvider>)
}

describe('PlatformLeads', () => {
  it('ouvre sur les demandes de démo ; aucun onglet « Inscriptions »', async () => {
    mount()
    expect(await screen.findByText('ACME CI')).toBeTruthy()
    expect(screen.getByText('Business')).toBeTruthy()
    expect(screen.getAllByRole('tab').map(el => el.textContent)).toEqual(['Démos', 'Codes partenaires'])
    expect(getMock).not.toHaveBeenCalledWith(expect.stringContaining('/signups'))
  })

  it('« Marquer contacté » appelle l’API', async () => {
    mount()
    await screen.findByText('ACME CI')
    fireEvent.click(screen.getByText('Marquer contacté'))
    await waitFor(() => expect(patchMock).toHaveBeenCalledWith('/platform/leads/demos/d1', { contacted: true }))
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
