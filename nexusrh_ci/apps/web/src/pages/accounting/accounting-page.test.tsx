/** Page « Écritures comptables » : journal, avertissements, comptes, panne du service. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, putMock } = vi.hoisted(() => ({ getMock: vi.fn(), putMock: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: { get: getMock, put: putMock }, formatFCFA: (n: number) => `${n} FCFA` }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))

import AccountingPage from './AccountingPage'
import fr from '@/i18n/locales/fr/accounting.json'
import en from '@/i18n/locales/en/accounting.json'

const JOURNAL = { code: 'PAIE', entity: 'SOTRA', total: 500, warnings: [{ code: 'UNKNOWN_PAY_LINE', detail: '9999 X', amount: 5 }],
  lines: [{ date: '2026-11-30', reference: 'PAIE-2026-11', account: '6611', label: 'Salaires', debit: 500, credit: 0 },
    { date: '2026-11-30', reference: 'PAIE-2026-11', account: '422', label: 'Net', debit: 0, credit: 500 }] }
const ACCOUNTS = [{ key: 'SALARY', label: 'Salaires', account: '6611', defaultAccount: '6611' }]
let journal: () => Promise<unknown>

const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AccountingPage /></QueryClientProvider>)
beforeEach(() => {
  journal = async () => ({ data: { month: '2026-11', journals: [JOURNAL], openPayslips: 2, otherCurrencyPayslips: 0 } })
  getMock.mockReset().mockImplementation((url: string) => url === '/accounting/accounts' ? Promise.resolve({ data: ACCOUNTS }) : journal())
  putMock.mockReset().mockResolvedValue({ data: ACCOUNTS })
})
afterEach(cleanup)

describe('AccountingPage', () => {
  it('affiche le journal, ses avertissements et les bulletins écartés', async () => {
    show()
    expect((await screen.findByTestId('journal')).textContent).toContain('6611')
    expect(screen.getByText('warnings.UNKNOWN_PAY_LINE')).toBeTruthy()
    expect(screen.getByText('openPayslips')).toBeTruthy()
    expect((screen.getByTestId('export-CSV') as HTMLButtonElement).disabled).toBe(false)
  })

  it('service absent : message clair, export fermé', async () => {
    journal = () => Promise.reject(Object.assign(new Error('503'), { response: { data: { reason: 'NOT_CONFIGURED' } } }))
    show()
    expect((await screen.findByTestId('accounting-error')).textContent).toBe('errors.NOT_CONFIGURED')
    expect((screen.getByTestId('export-XLSX') as HTMLButtonElement).disabled).toBe(true)
  })

  it('enregistre un compte modifié', async () => {
    show()
    fireEvent.change(await screen.findByTestId('account-SALARY'), { target: { value: '661100' } })
    fireEvent.click(screen.getByTestId('accounts-save'))
    await waitFor(() => expect(putMock).toHaveBeenCalledWith('/accounting/accounts', { SALARY: '661100' }))
  })

  it('les deux langues ont les mêmes clés', () => {
    const keys = (o: object, p = ''): string[] => Object.entries(o).flatMap(([k, v]) => typeof v === 'object' && v ? keys(v, `${p}${k}.`) : [`${p}${k}`])
    expect(keys(en)).toEqual(keys(fr))
  })
})
