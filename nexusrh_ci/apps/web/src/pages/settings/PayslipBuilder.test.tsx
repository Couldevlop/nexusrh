import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, putMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), putMock: vi.fn(), postMock: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: { get: getMock, put: putMock, post: postMock } }))
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (sel: (s: { user: { role: string } }) => unknown) => sel({ user: { role: 'admin' } }),
}))
vi.mock('react-i18next', () => {
  const t = (k: string) => k
  return { useTranslation: () => ({ t }) }
})

import PayslipBuilder from './PayslipBuilder'

const RESP = {
  multiCountry: false, countries: [], defaultCountry: 'CIV', defaultAccent: '#E85D04', assetBase: 'https://x/',
  effectiveFrom: null as string | null, minEffectiveMonth: '2026-11' as string | null,
  config: { blocks: [{ id: 'identity', enabled: true }, { id: 'net', enabled: false }] },
}
function show(over: Partial<typeof RESP> = {}) {
  getMock.mockResolvedValue({ data: { data: { ...RESP, ...over } } })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}><PayslipBuilder /></QueryClientProvider>)
}
const save = () => fireEvent.click(screen.getByText('payslipTemplate.save'))
const body = () => putMock.mock.lastCall![1] as Record<string, unknown> & { blocks: Array<{ id: string; enabled: boolean }> }

beforeEach(() => {
  getMock.mockReset(); putMock.mockReset().mockResolvedValue({ data: {} }); postMock.mockReset().mockRejectedValue(new Error('aperçu'))
})
afterEach(() => cleanup())

describe('PayslipBuilder — mois d’effet', () => {
  it('propose le premier mois non clôturé et envoie le mois choisi', async () => {
    show()
    const input = await screen.findByLabelText<HTMLInputElement>(/payslipTemplate\.effectiveMonth/)
    expect([input.value, input.min]).toEqual(['2026-11', '2026-11'])
    fireEvent.change(input, { target: { value: '2027-01' } })
    save()
    await waitFor(() => expect(putMock).toHaveBeenCalled())
    expect(body().effectiveMonth).toBe('2027-01')
  })

  it('garde un mois d’effet déjà programmé', async () => {
    show({ effectiveFrom: '2027-02' })
    expect((await screen.findByLabelText<HTMLInputElement>(/payslipTemplate\.effectiveMonth/)).value).toBe('2027-02')
  })

  it('aucune paie clôturée : pas de choix de mois ; les blocs obligatoires partent toujours activés', async () => {
    show({ minEffectiveMonth: null })
    await screen.findByText('payslipTemplate.save')
    expect(screen.queryByText('payslipTemplate.effectiveMonth')).toBeNull()
    save()
    await waitFor(() => expect(putMock).toHaveBeenCalled())
    expect(body()).not.toHaveProperty('effectiveMonth')
    for (const id of ['identity', 'table', 'recap', 'net']) {
      expect(body().blocks.find((b) => b.id === id)?.enabled, id).toBe(true)
    }
  })

  it('affiche le refus du serveur', async () => {
    putMock.mockRejectedValue({ response: { data: { error: 'Mois clôturé.' } } })
    show()
    await screen.findByText('payslipTemplate.save')
    save()
    expect((await screen.findByRole('alert')).textContent).toBe('Mois clôturé.')
  })
})
