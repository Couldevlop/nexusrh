/** Onglet FNE : la clé ne revient jamais, un résultat inconnu exige une vérification humaine. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, postMock, putMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), putMock: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: { get: getMock, post: postMock, put: putMock }, formatFCFA: (n: number) => `${n} FCFA` }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'fr' } }) }))

import FneTab from './FneTab'
import frPlatform from '@/i18n/locales/fr/platform.json'
import enPlatform from '@/i18n/locales/en/platform.json'

const B = '/platform/billing/finance'
const PLATFORM = { url: 'http://dgi.test/ws', hasKey: true, pointOfSale: 'Siège', establishment: 'OpenLab', paymentMethod: 'TRANSFER', enabled: false, stickerBalance: null, stickerWarning: false, testNcc: null }
const DOC = { documentId: 'd1', number: 'NX-2026-0001', customer: 'SOTRA', amountFcfa: 1000, status: 'UNKNOWN', errorCode: 'TIMEOUT', errorDetail: null, reference: null, verificationUrl: 'javascript:alert(1)' }

const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FneTab /></QueryClientProvider>)
beforeEach(() => {
  postMock.mockReset().mockResolvedValue({ data: {} })
  putMock.mockReset().mockResolvedValue({ data: PLATFORM })
  getMock.mockReset().mockImplementation((url: string) => Promise.resolve({
    data: url.startsWith(`${B}/platforms`) ? PLATFORM : url === `${B}/certifications` ? [DOC] : [] }))
})
afterEach(cleanup)

describe('FneTab', () => {
  it('enregistre sans clé si elle n’est pas ressaisie, avec la clé sinon', async () => {
    show()
    fireEvent.click(await screen.findByTestId('fne-TEST-save'))
    await waitFor(() => expect(putMock).toHaveBeenCalled())
    expect(putMock.mock.calls[0]?.[1]).not.toHaveProperty('apiKey')
    const key = screen.getByTestId('fne-TEST-key') as HTMLInputElement
    expect([key.type, key.value]).toEqual(['password', ''])
    fireEvent.change(key, { target: { value: ' ma-cle ' } })
    fireEvent.click(screen.getByTestId('fne-TEST-save'))
    await waitFor(() => expect(putMock.mock.calls[1]?.[1]).toMatchObject({ apiKey: 'ma-cle' }))
    await waitFor(() => expect(key.value).toBe(''))
  })

  it('le compte contribuable des pièces de test se saisit, et seulement côté test', async () => {
    show()
    fireEvent.change(await screen.findByTestId('fne-TEST-testNcc'), { target: { value: '7654321B' } })
    fireEvent.click(screen.getByTestId('fne-TEST-save'))
    await waitFor(() => expect(putMock.mock.calls[0]?.[1]).toMatchObject({ testNcc: '7654321B' }))
    expect(screen.queryByTestId('fne-PRODUCTION-testNcc')).toBeNull()
    fireEvent.click(screen.getByTestId('fne-PRODUCTION-save'))
    await waitFor(() => expect(putMock.mock.calls[1]?.[1]).not.toHaveProperty('testNcc'))
  })

  it('ne renvoie une facture incertaine qu’après confirmation de son absence sur le portail', async () => {
    show()
    fireEvent.click(await screen.findByTestId('fne-decide-d1'))
    const retry = screen.getByTestId('fne-retry') as HTMLButtonElement
    expect(retry.disabled).toBe(true)
    fireEvent.click(screen.getByTestId('fne-absent'))
    fireEvent.click(retry)
    await waitFor(() => expect(postMock).toHaveBeenCalledWith(`${B}/certifications/d1/retry`, { confirmedAbsentFromPortal: true }))
  })

  it('envoie les pièces de test, et attend le résultat si le proxy coupe avant la DGI', async () => {
    show()
    const run = await screen.findByTestId('fne-specimens-run')
    postMock.mockResolvedValueOnce({ data: [{ reference: 'A1' }] })
    fireEvent.click(run)
    expect(await screen.findByText('billing.fne.specimens.done')).toBeTruthy()
    postMock.mockRejectedValueOnce(Object.assign(new Error('504'), { response: { status: 504 } }))
    fireEvent.click(run)
    expect(await screen.findByText('billing.fne.specimens.slow')).toBeTruthy()
  })

  it('n’affiche jamais un lien qui n’est pas une adresse web', async () => {
    show()
    await screen.findByTestId('fne-doc-d1')
    expect(screen.queryByText('billing.fne.verify')).toBeNull()
  })

  it('les textes existent dans les deux langues, avec les mêmes clés', () => {
    const keys = (o: object, p = ''): string[] => Object.entries(o).flatMap(([k, v]) => typeof v === 'object' && v ? keys(v, `${p}${k}.`) : [`${p}${k}`])
    expect(keys(enPlatform.billing)).toEqual(keys(frPlatform.billing))
  })
})
