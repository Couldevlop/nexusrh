/**
 * Page CNPS — périmètre Côte d'Ivoire en multi-filiales :
 *  - « Valider les données » envoie le mois (périodicité mensuelle) et la filiale ;
 *  - filiale obligatoire pour valider / générer en multi-filiales ;
 *  - filiales hors CI (Burkina, Bénin) proposées désactivées ;
 *  - tuiles de synthèse filtrées sur la filiale choisie ;
 *  - message d'erreur de l'API affiché (plus d'échec silencieux).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const { getMock, postMock, authState } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  authState: {
    tenantConfig: { hasSubsidiaries: true } as { hasSubsidiaries: boolean },
    user: undefined as { role: string } | undefined,
  },
}))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: postMock, patch: vi.fn(), delete: vi.fn(), put: vi.fn() },
  formatFCFA: (n: number) => `${n} FCFA`,
}))
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (sel: (s: typeof authState) => unknown) => sel(authState),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: unknown) => (typeof o === 'string' ? o : o ? `${k} ${JSON.stringify(o)}` : k),
  }),
  Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
}))

import CnpsPage from './CnpsPage'

const ABJ = '11111111-1111-4111-8111-111111111111'
const BKE = '33333333-3333-4333-8333-333333333333'
const BFA = '22222222-2222-4222-8222-222222222222'
const BEN = '44444444-4444-4444-8444-444444444444'

const ENTITIES = [
  { id: ABJ, name: 'SOTRA Abidjan', cnps_number: 'CI-ABJ', country_code: 'CIV', legislation_pack_code: 'CIV-2024' },
  { id: BKE, name: 'SOTRA Bouaké', cnps_number: 'CI-BKE', country_code: 'CIV', legislation_pack_code: null },
  { id: BFA, name: 'SOTRA Burkina', cnps_number: 'BF-1', country_code: 'BFA', legislation_pack_code: 'BFA-2024' },
  { id: BEN, name: 'SOTRA Bénin', cnps_number: null, country_code: 'BEN', legislation_pack_code: 'BEN-2024' },
]

const VALID_RESULT = {
  valid: true, year: 2026, quarter: 2, employerCnps: 'CI-ABJ', totalPayslips: 12,
  errors: [], warnings: [], summary: { blocking: 0, warnings: 0, message: 'Déclaration prête' },
}

function setup(hasSubsidiaries = true) {
  authState.tenantConfig = { hasSubsidiaries }
  getMock.mockImplementation((url: string) => {
    if (url === '/settings/legal-entities') return Promise.resolve({ data: { data: ENTITIES } })
    if (url === '/cnps/summary') return Promise.resolve({ data: { data: [], totals: { gross: 1000, cnpsSal: 63, cnpsPat: 77, its: 10 }, year: 2026 } })
    if (url.startsWith('/cnps/validate/')) return Promise.resolve({ data: VALID_RESULT })
    return Promise.resolve({ data: { data: [] } })
  })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <CnpsPage />
    </QueryClientProvider>,
  )
}

function validateCalls() {
  return getMock.mock.calls.filter(([url]) => String(url).startsWith('/cnps/validate/'))
}

beforeEach(() => {
  getMock.mockReset()
  postMock.mockReset()
  authState.user = undefined
})
afterEach(() => cleanup())

describe('CnpsPage — validateur pré-DSN multi-filiales', () => {
  it('filiales hors CI désactivées avec la mention « non prise en charge »', async () => {
    setup()
    await screen.findByRole('option', { name: /SOTRA Abidjan/ }, { timeout: 5000 })
    const select = screen.getByRole('combobox', { name: 'validator.subsidiary' })
    const byId = (id: string) => select.querySelector(`option[value="${id}"]`) as HTMLOptionElement
    const burkina = byId(BFA)
    const benin = byId(BEN)
    const abidjan = byId(ABJ)
    const bouake = byId(BKE)
    expect(burkina.disabled).toBe(true)
    expect(benin.disabled).toBe(true)
    expect(burkina.textContent).toContain('déclaration non prise en charge pour ce pays')
    expect(abidjan.disabled).toBe(false)
    expect(bouake.disabled).toBe(false)
  })

  it('« Valider » est bloqué tant qu’aucune filiale CI n’est choisie', async () => {
    setup()
    await screen.findByRole('option', { name: /SOTRA Abidjan/ })
    const btn = screen.getByRole('button', { name: /validator.validateData/ })
    expect((btn as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /validator.generateDeclaration/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('mensuel + filiale : envoie month=AAAA-MM et legalEntityId au validateur', async () => {
    setup()
    await screen.findByRole('option', { name: /SOTRA Abidjan/ })
    fireEvent.click(screen.getByRole('button', { name: 'Mensuelle' }))
    const year = new Date().getFullYear()
    fireEvent.change(screen.getByRole('combobox', { name: 'Mois' }), { target: { value: '5' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'validator.subsidiary' }), { target: { value: ABJ } })
    fireEvent.click(screen.getByRole('button', { name: /validator.validateData/ }))

    await waitFor(() => expect(validateCalls()).toHaveLength(1))
    const [, opts] = validateCalls()[0]!
    expect(opts).toEqual({ params: { month: `${year}-05`, legalEntityId: ABJ } })
    expect(await screen.findByText('Déclaration prête')).toBeTruthy()
  })

  it('trimestriel : pas de month, filiale transmise ; tuiles filtrées sur la filiale', async () => {
    setup()
    await screen.findByRole('option', { name: /SOTRA Bouaké/ })
    fireEvent.change(screen.getByRole('combobox', { name: 'validator.subsidiary' }), { target: { value: BKE } })
    fireEvent.click(screen.getByRole('button', { name: /validator.validateData/ }))
    await waitFor(() => expect(validateCalls()).toHaveLength(1))
    expect(validateCalls()[0]![1]).toEqual({ params: { legalEntityId: BKE } })

    await waitFor(() => {
      const summaryCalls = getMock.mock.calls.filter(([url]) => url === '/cnps/summary')
      expect(summaryCalls.some(([, o]) => (o as { params?: { legalEntityId?: string } })?.params?.legalEntityId === BKE)).toBe(true)
    })
  })

  it('erreur API du validateur affichée à l’utilisateur', async () => {
    setup()
    getMock.mockImplementation((url: string) => {
      if (url === '/settings/legal-entities') return Promise.resolve({ data: { data: ENTITIES } })
      if (url.startsWith('/cnps/validate/')) {
        return Promise.reject(Object.assign(new Error('api'), { response: { data: { error: 'Filiale introuvable ou inactive' } } }))
      }
      return Promise.resolve({ data: { data: [], totals: {} } })
    })
    await screen.findByRole('option', { name: /SOTRA Abidjan/ })
    fireEvent.change(screen.getByRole('combobox', { name: 'validator.subsidiary' }), { target: { value: ABJ } })
    fireEvent.click(screen.getByRole('button', { name: /validator.validateData/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('Filiale introuvable ou inactive')
  })
})

describe('CnpsPage — NEVA / RNS / DISA scopés sur la filiale', () => {
  const DECL_ID = '99999999-9999-4999-8999-999999999999'

  beforeEach(() => {
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  })

  function setupWithDeclarations() {
    setup()
    getMock.mockImplementation((url: string) => {
      if (url === '/settings/legal-entities') return Promise.resolve({ data: { data: ENTITIES } })
      if (url === '/cnps/declarations') {
        return Promise.resolve({ data: { data: [{
          id: DECL_ID, year: 2026, quarter: 2, months: ['2026-04', '2026-05', '2026-06'],
          total_cotisations_salariales: '1', total_cotisations_patronales: '1', total_cotisations: '2',
          masse_salariale: '10', employees_count: 1, status: 'draft', submitted_at: null,
        }] } })
      }
      if (url === '/cnps/summary') return Promise.resolve({ data: { data: [], totals: {}, year: 2026 } })
      return Promise.resolve({ data: new Blob(['ok']) })
    })
  }

  it('sans filiale : RNS, DISA désactivés et liste des déclarations non chargée', async () => {
    setupWithDeclarations()
    await screen.findByRole('option', { name: /SOTRA Abidjan/ })
    for (const name of [/rns.downloadPdf/, /rns.exportCsv/, /Générer la DISA/, /Exporter \(CSV\)/, /Exporter \(Excel\)/]) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true)
    }
    expect(getMock.mock.calls.some(([url]) => url === '/cnps/declarations')).toBe(false)
    expect(screen.getByText('Choisissez une filiale pour afficher ses déclarations.')).toBeTruthy()
  })

  it('NEVA : la filiale choisie est transmise, la liste est filtrée sur elle', async () => {
    setupWithDeclarations()
    await screen.findByRole('option', { name: /SOTRA Abidjan/ })
    fireEvent.change(screen.getByRole('combobox', { name: 'validator.subsidiary' }), { target: { value: ABJ } })

    await waitFor(() => {
      const list = getMock.mock.calls.find(([url]) => url === '/cnps/declarations')
      expect(list?.[1]).toEqual({ params: { year: new Date().getFullYear(), legalEntityId: ABJ } })
    })
    fireEvent.click(await screen.findByRole('button', { name: /NEVA/ }))
    await waitFor(() => {
      const neva = getMock.mock.calls.find(([url]) => url === `/cnps/declarations/${DECL_ID}/neva`)
      expect(neva?.[1]).toEqual({ responseType: 'blob', params: { legalEntityId: ABJ } })
    })
  })

  it('NEVA refusé par l’API (déclaration d’une autre filiale) : message affiché', async () => {
    setupWithDeclarations()
    const base = getMock.getMockImplementation()!
    getMock.mockImplementation((url: string, opts?: unknown) => {
      if (url.endsWith('/neva')) {
        return Promise.reject(Object.assign(new Error('api'), { response: { data: new Blob([JSON.stringify({ error: 'Cette déclaration n\'a pas été générée pour la filiale « SOTRA Abidjan »' })]) } }))
      }
      return base(url, opts)
    })
    await screen.findByRole('option', { name: /SOTRA Abidjan/ })
    fireEvent.change(screen.getByRole('combobox', { name: 'validator.subsidiary' }), { target: { value: ABJ } })
    fireEvent.click(await screen.findByRole('button', { name: /NEVA/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('pas été générée pour la filiale')
  })

  it('RNS et DISA : téléchargements et génération pour la filiale choisie', async () => {
    setupWithDeclarations()
    postMock.mockResolvedValue({ data: { data: { employeesCount: 3 } } })
    await screen.findByRole('option', { name: /SOTRA Bouaké/ })
    fireEvent.change(screen.getByRole('combobox', { name: 'validator.subsidiary' }), { target: { value: BKE } })

    fireEvent.click(screen.getByRole('button', { name: /rns.downloadPdf/ }))
    await waitFor(() => {
      const rns = getMock.mock.calls.find(([url]) => String(url).startsWith('/cnps/rns/') && String(url).endsWith('/pdf'))
      expect(rns?.[1]).toEqual({ responseType: 'blob', params: { legalEntityId: BKE } })
    })

    fireEvent.click(screen.getByRole('button', { name: /Générer la DISA/ }))
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/cnps/disa/generate', { year: new Date().getFullYear() - 1, legalEntityId: BKE }))

    fireEvent.click(screen.getByRole('button', { name: /Exporter \(CSV\)/ }))
    await waitFor(() => {
      const disa = getMock.mock.calls.find(([url]) => String(url).startsWith('/cnps/disa/') && String(url).endsWith('/export'))
      expect(disa?.[1]).toEqual({ responseType: 'blob', params: { legalEntityId: BKE } })
    })
  })
})

describe('CnpsPage — tenant mono-entité', () => {
  it('valide sans filiale ni chargement des entités ; tuiles sans filtre filiale', async () => {
    setup(false)
    fireEvent.click(screen.getByRole('button', { name: /validator.validateData/ }))
    await waitFor(() => expect(validateCalls()).toHaveLength(1))
    expect(validateCalls()[0]![1]).toEqual({ params: {} })
    expect(getMock.mock.calls.some(([url]) => url === '/settings/legal-entities')).toBe(false)
    const summary = getMock.mock.calls.find(([url]) => url === '/cnps/summary')!
    expect(summary[1]).toEqual({ params: { year: new Date().getFullYear() } })
  })
})

describe('CnpsPage — clôture de la période avant « Générer »', () => {
  function setupClosure(closure: unknown) {
    authState.tenantConfig = { hasSubsidiaries: false }
    getMock.mockImplementation((url: string) => {
      if (url === '/cnps/declarations/closure') return Promise.resolve({ data: { data: closure } })
      if (url === '/cnps/summary') return Promise.resolve({ data: { data: [], totals: { gross: 1 }, unclosedMonths: ['2026-03'], year: 2026 } })
      return Promise.resolve({ data: { data: [] } })
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(<QueryClientProvider client={qc}><CnpsPage /></QueryClientProvider>)
  }
  const base = { totalMonths: 3, partialMonths: [], complete: false }

  it('aucun mois clôturé : alerte et « Générer » désactivé', async () => {
    setupClosure({ ...base, closedMonths: [], openMonths: ['2026-01'], emptyMonths: ['2026-02', '2026-03'], anyClosed: false })
    const alert = await screen.findByTestId('closure-warning')
    expect(alert.textContent).toContain('validator.closure.none')
    expect(alert.textContent).toContain('2026-01, 2026-02, 2026-03')
    expect((screen.getByRole('button', { name: /validator.generateDeclaration/ }) as HTMLButtonElement).disabled).toBe(true)
    const call = getMock.mock.calls.find(([url]) => url === '/cnps/declarations/closure')
    expect((call?.[1] as { params: Record<string, unknown> }).params).toHaveProperty('quarter')
  })

  it('période partiellement clôturée : avertissement, « Générer » reste possible', async () => {
    setupClosure({ ...base, closedMonths: ['2026-01', '2026-02'], openMonths: ['2026-03'], emptyMonths: [], anyClosed: true })
    const warn = await screen.findByTestId('closure-warning')
    expect(warn.textContent).toContain('"closed":2')
    expect(warn.textContent).toContain('2026-03')
    expect((screen.getByRole('button', { name: /validator.generateDeclaration/ }) as HTMLButtonElement).disabled).toBe(false)
    expect(await screen.findByText(/summary.closedOnly/)).toBeTruthy()
  })

  it('période complète : confirmation, pas d’avertissement', async () => {
    setupClosure({ ...base, complete: true, closedMonths: ['2026-01', '2026-02', '2026-03'], openMonths: [], emptyMonths: [], anyClosed: true })
    expect(await screen.findByTestId('closure-ok')).toBeTruthy()
    expect(screen.queryByTestId('closure-warning')).toBeNull()
  })
})

describe('CnpsPage — DISA : contrôles préalables (P1-4)', () => {
  it('salariés sans n° CNPS / date de naissance listés après la génération', async () => {
    setup(false)
    const refs = Array.from({ length: 12 }, (_, i) => ({ employee_id: `e${i}`, nom: `NOM${i}`, prenoms: 'P' }))
    postMock.mockResolvedValue({ data: { data: { employeesCount: 12, checks: { missingCnps: refs, missingBirthDate: [] } } } })
    fireEvent.click(screen.getByRole('button', { name: /Générer la DISA/ }))
    const box = await screen.findByTestId('disa-checks')
    expect(box.textContent).toContain('disa.checks.missingCnps')
    expect(box.textContent).toContain('NOM0 P')
    expect(box.textContent).not.toContain('NOM11')
    expect(box.textContent).toContain('disa.checks.more')
    expect(box.textContent).not.toContain('disa.checks.missingBirthDate')
  })

  it('n° CNPS employeur manquant : message 422 de l’API affiché', async () => {
    setup(false)
    postMock.mockRejectedValue(Object.assign(new Error('api'), { response: { data: { error: 'N° CNPS employeur manquant', code: 'EMPLOYER_CNPS_MISSING' } } }))
    fireEvent.click(screen.getByRole('button', { name: /Générer la DISA/ }))
    expect(await screen.findByText('N° CNPS employeur manquant')).toBeTruthy()
    expect(screen.queryByTestId('disa-checks')).toBeNull()
  })
})

describe('CnpsPage — DISA : cycle de vie draft → déposée (P1-3)', () => {
  const YEAR = new Date().getFullYear() - 1
  const DISA_ID = '55555555-5555-4555-8555-555555555555'
  function setupDisa(status: string, role = 'admin') {
    authState.tenantConfig = { hasSubsidiaries: false }
    authState.user = { role }
    getMock.mockImplementation((url: string) => {
      if (url === '/cnps/disa') {
        return Promise.resolve({ data: { data: [{
          id: DISA_ID, year: YEAR, status, updated_at: `${YEAR + 1}-01-15T08:00:00Z`,
          filed_at: status === 'filed' ? `${YEAR + 1}-03-10T09:00:00Z` : null,
        }] } })
      }
      if (url === '/cnps/summary') return Promise.resolve({ data: { data: [], totals: {}, year: YEAR } })
      return Promise.resolve({ data: { data: [] } })
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    return render(<QueryClientProvider client={qc}><CnpsPage /></QueryClientProvider>)
  }

  it('brouillon : « Marquer comme déposée » en deux temps, POST /cnps/disa/:id/file', async () => {
    setupDisa('draft')
    const box = await screen.findByTestId('disa-status')
    expect(box.textContent).toContain('disa.lifecycle.draft')
    expect(box.textContent).toContain(`15/01/${YEAR + 1}`)
    postMock.mockResolvedValue({ data: { data: { id: DISA_ID, status: 'filed' } } })
    fireEvent.click(screen.getByRole('button', { name: 'disa.lifecycle.markFiled' }))
    expect(postMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'disa.lifecycle.confirmYes' }))
    await waitFor(() => expect(postMock).toHaveBeenCalledWith(`/cnps/disa/${DISA_ID}/file`))
    expect(await screen.findByText(/disa\.lifecycle\.filedOk/)).toBeTruthy()
  })

  it('déposée : date de dépôt affichée, « Générer la DISA » désactivé, pas de bouton de dépôt', async () => {
    setupDisa('filed')
    const box = await screen.findByTestId('disa-status')
    expect(box.textContent).toContain('disa.lifecycle.filed')
    expect(box.textContent).toContain(`10/03/${YEAR + 1}`)
    expect((screen.getByRole('button', { name: /Générer la DISA/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'disa.lifecycle.markFiled' })).toBeNull()
  })

  it.each(['hr_officer', 'readonly'])('%s : statut visible, aucun bouton de dépôt', async (role) => {
    setupDisa('draft', role)
    await screen.findByTestId('disa-status')
    expect(screen.queryByRole('button', { name: 'disa.lifecycle.markFiled' })).toBeNull()
  })
})

describe('CnpsPage — DISA : rapprochement avec les déclarations (P1-2)', () => {
  it('écarts mois par mois, chevauchement et déclaration ancienne affichés', async () => {
    setup(false)
    const YEAR = new Date().getFullYear() - 1
    const amounts = (brut: number) => ({ brut, amPfAt: 0, retraite: 0, cotisations: 0 })
    getMock.mockImplementation((url: string) => {
      if (url === `/cnps/disa/${YEAR}/reconciliation`) {
        return Promise.resolve({ data: { data: {
          balanced: false, disaSource: 'disa', totals: { gap: amounts(4_210_000) },
          months: [
            { month: `${YEAR}-06`, disa: { ...amounts(4_200_000), slips: 2 }, declared: { ...amounts(0), slips: 0 },
              gap: amounts(4_200_000), status: 'gap', source: 'quarterly', overlap: false },
            { month: `${YEAR}-07`, disa: { ...amounts(1), slips: 1 }, declared: { ...amounts(1), slips: 1 },
              gap: amounts(0), status: 'ok', source: 'monthly', overlap: true },
          ],
          legacy: [{ declarationId: 'q4', months: [`${YEAR}-10`], partial: false, gap: { brut: 0, cotisations: 0 } }],
        } } })
      }
      return Promise.resolve({ data: { data: [] } })
    })
    fireEvent.click(screen.getByRole('button', { name: 'disa.recon.button' }))
    const box = await screen.findByTestId('disa-recon')
    expect(box.textContent).toContain('disa.recon.unbalanced')
    expect(screen.getByTestId(`recon-${YEAR}-06`).textContent).toContain('4200000 FCFA')
    expect(screen.getByTestId(`recon-${YEAR}-06`).textContent).toContain('disa.recon.status.gap')
    expect(screen.getByTestId(`recon-${YEAR}-07`).textContent).toContain('disa.recon.overlap')
    expect(box.textContent).toContain('disa.recon.legacy')
  })
})

describe('CnpsPage — DASC préparatoire (P1-1)', () => {
  it('mention « récapitulatif préparatoire » et export Excel de la filiale', async () => {
    setup(false)
    const YEAR = new Date().getFullYear() - 1
    expect(screen.getByTestId('dasc-note').textContent).toBe('disa.dasc.hint')
    getMock.mockResolvedValue({ data: new Blob(['x']) })
    const createUrl = vi.fn(() => 'blob:x')
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() })
    fireEvent.click(screen.getByRole('button', { name: 'disa.dasc.export' }))
    await waitFor(() => expect(getMock).toHaveBeenCalledWith(`/cnps/disa/${YEAR}/dasc`, { responseType: 'blob', params: { format: 'xlsx' } }))
  })
})
