/**
 * Onglet « Bornes QR » : création de borne avec lien d'appairage affiché une
 * fois, révocation, émission/impression des badges, et visibilité de
 * l'onglet réservée à admin / hr_manager / hr_officer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, postMock, patchMock, confirmMock } = vi.hoisted(() => ({
  getMock: vi.fn(), postMock: vi.fn(), patchMock: vi.fn(), confirmMock: vi.fn(),
}))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: postMock, patch: patchMock, put: vi.fn(), delete: vi.fn() },
  formatDate: (d: string) => d,
}))
vi.mock('@/components/shared/ConfirmDialog', () => ({ confirmDialog: confirmMock }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
}))

import AttendanceKiosksTab from './AttendanceKiosksTab'
import AttendancePage from './AttendancePage'
import { useAuthStore, type AuthUser } from '@/stores/authStore'

const KIOSK = {
  id: 'k1', name: 'Entrée principale', legal_entity_id: null, mode_phone: true, mode_badge: true,
  geo_lat: null, geo_lng: null, geo_radius_m: null,
  created_at: '2026-12-01', token_rotated_at: '2026-12-01', last_seen_at: null, revoked_at: null,
}
const EMP = { employee_id: 'e1', first_name: 'Awa', last_name: 'Koné', employee_number: 'M001', badge_id: null, issued_at: null, last_used_at: null }

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

beforeEach(() => {
  getMock.mockReset().mockImplementation((url: string) => {
    if (url === '/attendance/kiosks') return Promise.resolve({ data: { data: [KIOSK] } })
    if (url === '/attendance/badges') return Promise.resolve({ data: { data: [EMP] } })
    return Promise.resolve({ data: { data: [] } })
  })
  postMock.mockReset()
  patchMock.mockReset()
  confirmMock.mockReset().mockResolvedValue(true)
  useAuthStore.setState({ tenantConfig: { name: 'SOTRA', slug: 'sotra', primaryColor: '#E85D04', secondaryColor: '#000', logoUrl: null } })
})
afterEach(() => cleanup())

describe('AttendanceKiosksTab — bornes', () => {
  it('création : lien d’appairage affiché une seule fois, puis masqué', async () => {
    postMock.mockResolvedValue({ data: { data: { id: 'k2', name: 'Hall', pairingUrl: 'https://app.example/borne#pair=nxq_x' } } })
    wrap(<AttendanceKiosksTab onFlash={vi.fn()} />)
    fireEvent.click(await screen.findByText('kiosks.new'))
    fireEvent.change(screen.getByPlaceholderText('kiosks.form.namePlaceholder'), { target: { value: 'Hall' } })
    fireEvent.click(screen.getByText('kiosks.form.submit'))
    const box = await screen.findByTestId('pairing-link')
    expect((box.querySelector('input') as HTMLInputElement).value).toContain('#pair=')
    expect(postMock).toHaveBeenCalledWith('/attendance/kiosks', { name: 'Hall', legalEntityId: null, modePhone: true, modeBadge: true, geofence: null })
    fireEvent.click(screen.getByText('kiosks.pairingDone'))
    expect(screen.queryByTestId('pairing-link')).toBeNull()
  })

  it('création avec géorepérage : « Utiliser la position de cet appareil » remplit les champs (rayon 150 m)', async () => {
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      getCurrentPosition: (ok: PositionCallback) => ok({ coords: { latitude: 5.3201234, longitude: -4.0204567, accuracy: 10 } } as GeolocationPosition),
    } })
    postMock.mockResolvedValue({ data: { data: { id: 'k2', name: 'Hall', pairingUrl: 'https://app.example/borne#pair=nxq_x' } } })
    wrap(<AttendanceKiosksTab onFlash={vi.fn()} />)
    fireEvent.click(await screen.findByText('kiosks.new'))
    fireEvent.change(screen.getByPlaceholderText('kiosks.form.namePlaceholder'), { target: { value: 'Hall' } })
    fireEvent.click(screen.getByLabelText('kiosks.geo.enable'))
    // Activé mais vide : création bloquée.
    expect((screen.getByText('kiosks.form.submit') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByText('kiosks.geo.useHere'))
    fireEvent.click(screen.getByText('kiosks.form.submit'))
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/attendance/kiosks', expect.objectContaining({
      geofence: { lat: 5.320123, lng: -4.020457, radiusM: 150 },
    })))
  })

  it('modification du géorepérage d’une borne existante puis désactivation', async () => {
    patchMock.mockResolvedValue({ data: { data: { id: 'k1', updated: true } } })
    wrap(<AttendanceKiosksTab onFlash={vi.fn()} />)
    fireEvent.click(await screen.findByTitle('kiosks.geo.edit'))
    const editor = await screen.findByTestId('geo-editor')
    fireEvent.click(editor.querySelector('input[type="checkbox"]') as HTMLInputElement)
    const [lat, lng, radius] = Array.from(editor.querySelectorAll('input:not([type])')) as HTMLInputElement[]
    fireEvent.change(lat!, { target: { value: '5,31' } })
    fireEvent.change(lng!, { target: { value: '-4.01' } })
    fireEvent.change(radius!, { target: { value: '300' } })
    fireEvent.click(screen.getByText('kiosks.geo.save'))
    await waitFor(() => expect(patchMock).toHaveBeenCalledWith('/attendance/kiosks/k1', { geofence: { lat: 5.31, lng: -4.01, radiusM: 300 } }))
  })

  it('création impossible sans aucun mode', async () => {
    wrap(<AttendanceKiosksTab onFlash={vi.fn()} />)
    fireEvent.click(await screen.findByText('kiosks.new'))
    fireEvent.change(screen.getByPlaceholderText('kiosks.form.namePlaceholder'), { target: { value: 'Hall' } })
    fireEvent.click(screen.getByLabelText('kiosks.form.modePhone'))
    fireEvent.click(screen.getByLabelText('kiosks.form.modeBadge'))
    expect((screen.getByText('kiosks.form.submit') as HTMLButtonElement).disabled).toBe(true)
  })

  it('révocation après confirmation', async () => {
    postMock.mockResolvedValue({ data: { data: { id: 'k1' } } })
    const onFlash = vi.fn()
    wrap(<AttendanceKiosksTab onFlash={onFlash} />)
    fireEvent.click(await screen.findByTitle('kiosks.revoke'))
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/attendance/kiosks/k1/revoke'))
    await waitFor(() => expect(onFlash).toHaveBeenCalledWith(true, 'kiosks.revoked'))
  })

  it('erreur API (403 périmètre) : message affiché, jamais un silence', async () => {
    postMock.mockRejectedValue({ response: { status: 403, data: { error: 'Votre périmètre impose de rattacher la borne à une filiale.' } } })
    const onFlash = vi.fn()
    wrap(<AttendanceKiosksTab onFlash={onFlash} />)
    fireEvent.click(await screen.findByText('kiosks.new'))
    fireEvent.change(screen.getByPlaceholderText('kiosks.form.namePlaceholder'), { target: { value: 'Hall' } })
    fireEvent.click(screen.getByText('kiosks.form.submit'))
    await waitFor(() => expect(onFlash).toHaveBeenCalledWith(false, 'Votre périmètre impose de rattacher la borne à une filiale.'))
  })
})

describe('AttendanceKiosksTab — badges', () => {
  it('émission : page d’impression avec QR, nom et matricule', async () => {
    postMock.mockResolvedValue({ data: { data: { reissued: 0, badges: [
      { employeeId: 'e1', firstName: 'Awa', lastName: 'Koné', employeeNumber: 'M001', qrSvg: '<svg/>', issuedAt: '2026-12-20' },
    ] } } })
    wrap(<AttendanceKiosksTab onFlash={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Awa Koné'))
    fireEvent.click(screen.getByText('badges.issueSelected'))
    const grid = await screen.findByTestId('badge-print-grid')
    expect(postMock).toHaveBeenCalledWith('/attendance/badges/issue', { employeeIds: ['e1'] })
    expect(grid.textContent).toContain('Awa Koné')
    expect(grid.textContent).toContain('M001')
    expect(grid.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
    // Aucune confirmation demandée : le salarié n'avait pas de badge.
    expect(confirmMock).not.toHaveBeenCalled()
  })

  it('réémission : confirmation demandée (l’ancien badge cessera de fonctionner)', async () => {
    getMock.mockImplementation((url: string) => url === '/attendance/badges'
      ? Promise.resolve({ data: { data: [{ ...EMP, badge_id: 'b1', issued_at: '2026-12-01' }] } })
      : Promise.resolve({ data: { data: [] } }))
    confirmMock.mockResolvedValue(false)
    wrap(<AttendanceKiosksTab onFlash={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Awa Koné'))
    fireEvent.click(screen.getByText('badges.issueSelected'))
    await waitFor(() => expect(confirmMock).toHaveBeenCalled())
    expect(postMock).not.toHaveBeenCalled()
  })
})

describe('AttendancePage — onglet « Bornes QR » selon le rôle', () => {
  it.each(['admin', 'hr_manager', 'hr_officer'] as const)('visible pour %s', async (role) => {
    useAuthStore.setState({ user: { role } as AuthUser })
    wrap(<AttendancePage />)
    expect(await screen.findByText('tabs.kiosks')).toBeTruthy()
  })
  it.each(['manager', 'readonly', 'dg'] as const)('masqué pour %s', async (role) => {
    useAuthStore.setState({ user: { role } as AuthUser })
    wrap(<AttendancePage />)
    await screen.findByText('tabs.config')
    expect(screen.queryByText('tabs.kiosks')).toBeNull()
  })
})
