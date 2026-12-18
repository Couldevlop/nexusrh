/**
 * Page carrières — notice d'information du candidat (loi CI n° 2013-450, art. 28).
 * Le formulaire de candidature affiche le responsable, la durée de conservation,
 * le contact et l'usage de l'IA, et n'envoie rien sans la case d'acceptation.
 */
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: { get: getMock, post: postMock } }))
vi.mock('../../lib/api', () => ({ api: { get: getMock, post: postMock } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k) }),
  Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
}))
vi.mock('@/components/shared/LanguageSwitcher', () => ({ LanguageSwitcher: () => null }))
vi.mock('@/i18n', () => ({ default: { t: (k: string) => k } }))

import PublicCareersPage from './PublicCareersPage'

const JOB = {
  id: 'job-1', title: 'Comptable', location: 'Abidjan', contract_type: 'cdi', salary_min: null, salary_max: null,
  currency: 'XOF', description: 'Tenue', requirements: null, public_slug: null, created_at: new Date().toISOString(),
  published_at: null, applications_count: 0,
}

function renderPage(aiProcessing: boolean) {
  getMock.mockImplementation((url: string) => {
    if (url === '/recruitment/public/sotra/jobs') {
      return Promise.resolve({ data: {
        tenant: { name: 'SOTRA', slug: 'sotra', city: null, sector: null, primaryColor: '#E85D04', secondaryColor: '#F48C06', logoUrl: null },
        privacyNotice: { controller: 'SOTRA', retentionMonths: 12, contactEmail: 'dpo@sotra.ci', aiProcessing, version: '2026-12-18' },
        data: [JOB], count: 1,
      } })
    }
    return Promise.resolve({ data: { data: { ...JOB, interviewSim: { enabled: false, token: null } } } })
  })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/carrieres/sotra']}>
        <Routes><Route path="/carrieres/:tenantSlug" element={<PublicCareersPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function openApply(): Promise<void> {
  fireEvent.click(await screen.findByText('card.viewOffer'))
  fireEvent.click(await screen.findByText('detail.apply'))
}

beforeEach(() => { getMock.mockReset(); postMock.mockReset(); postMock.mockResolvedValue({ data: { data: { id: 'a1' } } }) })
afterEach(() => cleanup())

describe('Page carrières — notice d\'information candidat', () => {
  it('affiche responsable, destinataires, durée, contact et IA', async () => {
    renderPage(true)
    await openApply()
    expect(screen.getByText('privacy.title')).toBeTruthy()
    expect(screen.getByText(/privacy\.controller.*SOTRA/)).toBeTruthy()
    expect(screen.getByText('privacy.recipients')).toBeTruthy()
    expect(screen.getByText(/privacy\.retention.*12/)).toBeTruthy()
    expect(screen.getByText(/privacy\.rightsWithContact.*dpo@sotra\.ci/)).toBeTruthy()
    expect(screen.getByText('privacy.ai')).toBeTruthy()
  })

  it('sans module IA, la mention IA disparaît', async () => {
    renderPage(false)
    await openApply()
    expect(screen.queryByText('privacy.ai')).toBeNull()
  })

  it('envoi impossible sans la case ; une fois cochée, privacy_consent part avec la candidature', async () => {
    renderPage(true)
    await openApply()
    const submit = screen.getByText('apply.submit').closest('button') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    const inputs = document.querySelectorAll('form input:not([type=file]):not([type=checkbox])')
    fireEvent.change(inputs[0] as HTMLInputElement, { target: { value: 'Awa' } })
    fireEvent.change(inputs[1] as HTMLInputElement, { target: { value: 'Kone' } })
    fireEvent.change(inputs[2] as HTMLInputElement, { target: { value: 'awa@example.ci' } })
    fireEvent.click(screen.getByRole('checkbox'))
    expect(submit.disabled).toBe(false)
    fireEvent.submit(submit.closest('form') as HTMLFormElement)
    await waitFor(() => expect(postMock).toHaveBeenCalled())
    const [, body] = postMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(body['privacy_consent']).toBe(true)
  })
})
