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
  rubrics: [{ code: '1000', label: 'Salaire de base' }, { code: '2000', label: 'Retraite' }],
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

  it('ouvrir puis enregistrer un ancien modèle ne change pas sa présentation', async () => {
    show()
    await screen.findByText('payslipTemplate.save')
    save()
    await waitFor(() => expect(putMock).toHaveBeenCalled())
    expect(body()).toMatchObject({
      columns: null, tableStyle: 'standard', headerStyle: 'solid', logoPosition: 'left', textSize: 'normal',
      cumulsLayout: 'rows', lineLabels: {}, showEmployeeDetails: false, showSubtotals: false,
    })
    for (const id of ['leave', 'signature']) expect(body().blocks.find((b) => b.id === id)?.enabled, id).toBe(false)
  })

  it('colonnes, style et intitulés choisis partent à l’enregistrement et à l’aperçu', async () => {
    show()
    const rate = await screen.findByLabelText<HTMLInputElement>('payslipTemplate.column.rate')
    expect(screen.getByLabelText<HTMLInputElement>('payslipTemplate.column.gain').disabled).toBe(true)
    fireEvent.click(rate)
    fireEvent.click(screen.getByLabelText('payslipTemplate.moveUp : payslipTemplate.column.rate'))
    fireEvent.change(screen.getByLabelText('payslipTemplate.tableStyle.title'), { target: { value: 'grid' } })
    const label = screen.getByLabelText<HTMLInputElement>('1000 Salaire de base')
    fireEvent.change(label, { target: { value: 'Appointements' } })
    fireEvent.change(screen.getByLabelText('2000 Retraite'), { target: { value: '  ' } })
    save()
    await waitFor(() => expect(putMock).toHaveBeenCalled())
    const wanted = {
      columns: ['code', 'label', 'base', 'gain', 'rate', 'deduction'], tableStyle: 'grid', lineLabels: { 1000: 'Appointements' },
    }
    expect(body()).toMatchObject(wanted)
    await waitFor(() => expect(postMock.mock.lastCall?.[1]).toMatchObject(wanted), { timeout: 3000 })
    fireEvent.click(screen.getByText('payslipTemplate.columnsReset'))
    save()
    await waitFor(() => expect(body().columns).toBeNull())
  })

  it('modèle prêt à l’emploi : change la présentation, garde les choix du client ; retour au standard', async () => {
    show({ config: {
      accentColor: '#123456', footerText: 'Ma mention', lineLabels: { 1000: 'Appointements' },
      blocks: [{ id: 'net', enabled: true }, { id: 'freeText', enabled: true, text: 'Bonjour' }],
    } as unknown as typeof RESP.config })
    const kept = { accentColor: '#123456', footerText: 'Ma mention', lineLabels: { 1000: 'Appointements' } }
    fireEvent.click(await screen.findByText('payslipTemplate.preset.detailed.title'))
    save()
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1))
    expect(body()).toMatchObject({ ...kept, showSubtotals: true, showEmployeeDetails: true, tableStyle: 'grid' })
    expect(body().columns).toContain('cumul')
    expect(body().blocks.slice(0, 2)).toEqual([{ id: 'net', enabled: true }, { id: 'freeText', enabled: true, text: 'Bonjour' }])
    expect(body().blocks.find((b) => b.id === 'signature')?.enabled).toBe(true)
    fireEvent.click(screen.getByText('payslipTemplate.preset.standard.title'))
    save()
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(2))
    expect(body()).toMatchObject({ ...kept, columns: null, tableStyle: 'standard', headerStyle: 'solid', showSubtotals: false })
    expect(body().blocks.find((b) => b.id === 'signature')?.enabled).toBe(false)
  })

  it('le taux patronal amène la part patronale, et part avec elle', async () => {
    show()
    const rate = await screen.findByLabelText<HTMLInputElement>('payslipTemplate.column.employerRate')
    const share = () => screen.getByLabelText<HTMLInputElement>('payslipTemplate.column.employer')
    fireEvent.click(rate)
    expect(share().checked).toBe(true)
    fireEvent.click(share())
    expect(screen.getByLabelText<HTMLInputElement>('payslipTemplate.column.employerRate').checked).toBe(false)
  })

  it('affiche le refus du serveur', async () => {
    putMock.mockRejectedValue({ response: { data: { error: 'Mois clôturé.' } } })
    show()
    await screen.findByText('payslipTemplate.save')
    save()
    expect((await screen.findByRole('alert')).textContent).toBe('Mois clôturé.')
  })
})
