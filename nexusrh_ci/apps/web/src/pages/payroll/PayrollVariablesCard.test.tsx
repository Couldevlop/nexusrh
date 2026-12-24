import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, putMock } = vi.hoisted(() => ({ getMock: vi.fn(), putMock: vi.fn() }))
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<object>()), api: { get: getMock, put: putMock } }))
vi.mock('react-i18next', async (orig) => ({ ...(await orig<object>()), useTranslation: () => ({ t: (k: string) => k }) }))

import { PayrollVariablesCard } from './PayrollVariablesCard'

const sheet = (editable = true) => ({ data: { data: {
  month: '2026-12', status: 'open', editable,
  codes: [{ code: 'PRIME_RENDEMENT', label: 'Prime de rendement' }, { code: 'C_P01', label: 'Prime de salissure' }],
  rows: [{ id: 'e1', name: 'Awa Koné', values: { C_P01: 5000 } }, { id: 'e2', name: 'Yao Kouassi', values: {} }],
} } })
const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PayrollVariablesCard /></QueryClientProvider>)

beforeEach(() => { getMock.mockReset().mockResolvedValue(sheet()); putMock.mockReset().mockResolvedValue({ data: {} }) })
afterEach(() => cleanup())

describe('PayrollVariablesCard', () => {
  it('liste les salariés, filtre par nom et enregistre la saisie', async () => {
    show()
    await screen.findByText('Awa Koné')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'awa' } })
    expect(screen.queryByText('Yao Kouassi')).toBeNull()
    fireEvent.click(screen.getByText('variables.edit'))
    fireEvent.change(screen.getByLabelText('Prime de rendement'), { target: { value: '12 000' } })
    fireEvent.click(screen.getByText('variables.save'))
    await waitFor(() => expect(putMock).toHaveBeenCalledWith('/payroll/periods/2026-12/variables/e1', { values: { PRIME_RENDEMENT: 12000, C_P01: 5000 } }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
  it('refuse une saisie décimale sans appeler le serveur', async () => {
    show()
    await screen.findByText('Awa Koné')
    fireEvent.click(screen.getAllByText('variables.edit')[0]!)
    fireEvent.change(screen.getByLabelText('Prime de rendement'), { target: { value: '12,5' } })
    fireEvent.click(screen.getByText('variables.save'))
    expect(screen.getByRole('alert').textContent).toBe('variables.invalid')
    expect(putMock).not.toHaveBeenCalled()
  })
  it('affiche le refus du serveur et garde la fenêtre ouverte', async () => {
    putMock.mockRejectedValue({ response: { data: { error: 'Clôture lancée' } } })
    show()
    await screen.findByText('Awa Koné')
    fireEvent.click(screen.getAllByText('variables.edit')[0]!)
    fireEvent.click(screen.getByText('variables.save'))
    expect(await screen.findByText('Clôture lancée')).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
  it('clôture lancée → consultation seule', async () => {
    getMock.mockResolvedValue(sheet(false))
    show()
    expect(await screen.findByText('variables.locked')).toBeTruthy()
    expect(screen.queryByText('variables.edit')).toBeNull()
  })
})
