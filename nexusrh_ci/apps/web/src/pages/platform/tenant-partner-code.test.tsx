/**
 * Code partenaire d'un tenant (super_admin) : choix à la création (wizard) et
 * modification sur la fiche tenant.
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

import { TenantPartnerCodeCard } from './TenantPartnerCodeCard'
import PlatformTenantNew from './PlatformTenantNew'

const ACTIVE = { id: 'pc-active', code: 'CAB-01', label: 'Cabinet Expert', isActive: true }
const INACTIVE = { id: 'pc-off', code: 'OLD-01', label: 'Ancien apporteur', isActive: false }
const OTHER_INACTIVE = { id: 'pc-off-2', code: 'OLD-02', label: 'Autre', isActive: false }

beforeEach(() => {
  getMock.mockReset().mockImplementation(async (url: string) => {
    if (url === '/platform/leads/partner-codes') return { data: { data: [ACTIVE, INACTIVE, OTHER_INACTIVE] } }
    return { data: { data: [] } }
  })
  patchMock.mockReset().mockResolvedValue({ data: { data: {} } })
  postMock.mockReset().mockResolvedValue({ data: { tempPassword: 'CI_X!', adminEmail: 'admin@newco.ci', data: {} } })
})
afterEach(() => cleanup())

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>)
}

const optionLabels = (select: HTMLElement): string[] =>
  Array.from((select as HTMLSelectElement).options).map(o => o.textContent ?? '')

describe('TenantPartnerCodeCard (fiche tenant)', () => {
  it('affiche le code rattaché, propose les codes actifs + le code actuel même désactivé', async () => {
    wrap(<TenantPartnerCodeCard tenantId="t1" partnerCodeId="pc-off" />)
    await waitFor(() => expect(screen.getByTestId('partner-code-current').textContent).toBe('OLD-01 · Ancien apporteur (désactivé)'))
    const select = screen.getByRole('combobox', { name: 'Code partenaire' })
    expect(optionLabels(select)).toEqual(['Aucun', 'CAB-01 · Cabinet Expert', 'OLD-01 · Ancien apporteur (désactivé)'])
    // Valeur inchangée : rien à enregistrer.
    expect((screen.getByRole('button', { name: /Enregistrer/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('rattacher un code actif → PATCH partner_code_id', async () => {
    wrap(<TenantPartnerCodeCard tenantId="t1" partnerCodeId={null} />)
    const select = await screen.findByRole('combobox', { name: 'Code partenaire' })
    await waitFor(() => expect(optionLabels(select)).toContain('CAB-01 · Cabinet Expert'))
    expect(screen.getByTestId('partner-code-current').textContent).toBe('Aucun')
    fireEvent.change(select, { target: { value: 'pc-active' } })
    fireEvent.click(screen.getByRole('button', { name: /Enregistrer/ }))
    await waitFor(() => expect(patchMock).toHaveBeenCalledWith('/platform/tenants/t1', { partner_code_id: 'pc-active' }))
    expect(await screen.findByRole('status')).toBeTruthy()
  })

  it('détacher → PATCH null ; refus API → message d’erreur', async () => {
    patchMock.mockRejectedValueOnce({ response: { status: 400, data: { error: 'Code partenaire inconnu ou désactivé' } } })
    wrap(<TenantPartnerCodeCard tenantId="t1" partnerCodeId="pc-active" />)
    const select = await screen.findByRole('combobox', { name: 'Code partenaire' })
    await waitFor(() => expect(screen.getByTestId('partner-code-current').textContent).toBe('CAB-01 · Cabinet Expert'))
    fireEvent.change(select, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /Enregistrer/ }))
    await waitFor(() => expect(patchMock).toHaveBeenCalledWith('/platform/tenants/t1', { partner_code_id: null }))
    expect((await screen.findByRole('alert')).textContent).toContain('code inconnu ou désactivé')
  })
})

describe('PlatformTenantNew (création)', () => {
  const fill = (container: HTMLElement, name: string, value: string): void => {
    const el = container.querySelector(`[name="${name}"]`)
    if (!el) throw new Error(`champ ${name} absent`)
    fireEvent.change(el, { target: { value } })
  }

  it('ne propose que les codes actifs et transmet le code choisi', async () => {
    const { container } = wrap(<PlatformTenantNew />)
    const select = await screen.findByLabelText('Code partenaire (facultatif)')
    await waitFor(() => expect(optionLabels(select)).toEqual(['Aucun', 'CAB-01 · Cabinet Expert']))
    fill(container, 'name', 'NewCo')
    fill(container, 'adminEmail', 'admin@newco.ci')
    fill(container, 'adminFirstName', 'Awa')
    fill(container, 'adminLastName', 'Koné')
    fireEvent.change(select, { target: { value: 'pc-active' } })
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1))
    expect(postMock.mock.calls[0]![0]).toBe('/platform/tenants')
    expect(postMock.mock.calls[0]![1]).toMatchObject({ name: 'NewCo', slug: 'newco', partnerCodeId: 'pc-active' })
  })

  it('sans code choisi : le champ n’est pas envoyé', async () => {
    const { container } = wrap(<PlatformTenantNew />)
    await screen.findByLabelText('Code partenaire (facultatif)')
    fill(container, 'name', 'NewCo')
    fill(container, 'adminEmail', 'admin@newco.ci')
    fill(container, 'adminFirstName', 'Awa')
    fill(container, 'adminLastName', 'Koné')
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1))
    expect(postMock.mock.calls[0]![1]).not.toHaveProperty('partnerCodeId')
  })
})
