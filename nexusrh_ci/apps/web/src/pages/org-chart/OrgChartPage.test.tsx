/**
 * Organigramme pyramidal — rendu, navigation, recherche, et fraîcheur après
 * un mouvement de personnel (invalidation de ['org-chart']).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

import OrgChartPage from './OrgChartPage'
import { affectsOrgChart, listenOrgChartChanges, notifyOrgChartChanged } from '@/lib/org-chart-sync'
import type { Pyramid, PyramidNode } from './org-chart-tree'

const node = (id: string, p: Partial<PyramidNode> = {}): PyramidNode => ({
  id, kind: 'employee', refId: id.slice(2), name: id, title: null, code: null, departmentName: null,
  headcount: 0, inferred: false, isHead: false, children: [], ...p,
})

/** Comparable à SOTRA : DG → services ; un Chef Dépôt avec 30 chauffeurs. */
function pyramid(chiefName = 'Chef Depot'): Pyramid {
  const drivers = Array.from({ length: 30 }, (_, i) => node(`e:ch${i}`, { name: `Chauffeur ${i}`, title: 'Chauffeur' }))
  const chief = node('e:chef', { name: chiefName, title: 'Chef Dépôt', isHead: true, inferred: true, children: drivers, headcount: 30 })
  const expl = node('d:expl', { kind: 'department', name: 'Exploitation', inferred: true, children: [chief], headcount: 31 })
  const daf = node('e:daf', { name: 'Awa Diallo', title: 'DAF', isHead: true, inferred: true })
  const fin = node('d:fin', { kind: 'department', name: 'Finance', inferred: true, children: [daf], headcount: 1 })
  const dg = node('e:dg', { name: 'Nadege Coulibaly', title: 'Directrice Générale', isHead: true, children: [expl, fin], headcount: 32 })
  const dgDept = node('d:dg', { kind: 'department', name: 'Direction Générale', children: [dg], headcount: 33 })
  return {
    root: node('company', { kind: 'company', refId: null, name: 'SOTRA', children: [dgDept], headcount: 33 }),
    gaps: {
      employeesWithoutManager: [{ id: 'daf', name: 'Awa Diallo', title: 'DAF', departmentName: 'Finance', reason: 'no_manager' }],
      departmentsWithoutManager: [{ id: 'fin', name: 'Finance', inferredHeadName: 'Awa Diallo' }],
    },
    stats: { employees: 33, departments: 3, inferredLinks: 4 },
  }
}

let current: Pyramid
function mockApi() {
  getMock.mockImplementation((url: string) => {
    if (url === '/org-chart/pyramid') return Promise.resolve({ data: { data: current } })
    if (url === '/org-chart/reporting') {
      return Promise.resolve({ data: { data: [
        { id: 'a', name: 'Racine A', title: null, departmentName: null, photoUrl: null, children: [] },
        { id: 'b', name: 'Racine B', title: null, departmentName: null, photoUrl: null, children: [] },
      ] } })
    }
    return Promise.resolve({ data: { data: [] } })
  })
}

function renderPage(qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(<MemoryRouter><QueryClientProvider client={qc}><OrgChartPage /></QueryClientProvider></MemoryRouter>)
  return qc
}

beforeEach(() => {
  getMock.mockReset()
  current = pyramid()
  mockApi()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('OrgChartPage — pyramide resserrée', () => {
  it('le sommet est la Direction Générale (service + responsable fusionnés en une carte)', async () => {
    renderPage()
    expect((await screen.findAllByText('Nadege Coulibaly')).length).toBeGreaterThan(0)
    expect(getMock).toHaveBeenCalledWith('/org-chart/pyramid')
    // Une seule branche : l'entreprise n'ajoute pas de niveau inutile.
    expect(screen.queryByText('SOTRA', { selector: 'span' })).toBeNull()
    expect(screen.getByText('Direction Générale')).toBeTruthy()
  })

  it('repli par défaut : l\'équipe d\'un direct est résumée par un compteur, ouverte au clic', async () => {
    renderPage()
    await screen.findByText('Chef Depot')
    expect(screen.queryByText('Chauffeur 0')).toBeNull()
    fireEvent.click(screen.getByTestId('org-leaves-folded'))
    expect(await screen.findByText('Chauffeur 0')).toBeTruthy()
  })

  it('les feuilles sont empilées en colonnes (3 au plus), jamais en rangée', async () => {
    renderPage()
    await screen.findByText('Chef Depot')
    fireEvent.click(screen.getByTestId('org-leaves-folded'))
    const last = await screen.findByText('Chauffeur 29')
    const group = last.closest('[data-testid="org-leaves"]') as HTMLElement
    const cols = within(group).getAllByTestId('org-leaf-column')
    expect(cols.length).toBeLessThanOrEqual(3)
    expect(cols.length).toBeGreaterThan(1)
    for (const c of cols) expect(c.querySelectorAll('[data-org-card="leaf"]').length).toBeLessThanOrEqual(10)
  })

  it('marque les rattachements déduits (trait pointillé + badge)', async () => {
    renderPage()
    await screen.findByText('Awa Diallo')
    expect(screen.getAllByTestId('org-link-inferred').length).toBeGreaterThan(0)
    expect(screen.getAllByText('node.inferred').length).toBeGreaterThan(0)
  })

  it('affiche les données à compléter avec un lien vers la fiche', async () => {
    renderPage()
    fireEvent.click(await screen.findByText('gaps.summary'))
    const link = screen.getByRole('link', { name: 'Awa Diallo' })
    expect(link.getAttribute('href')).toBe('/employees/daf')
  })

  it('cliquer un nœud le recentre ; fil d\'Ariane et « remonter » ramènent au sommet', async () => {
    renderPage()
    fireEvent.click(await screen.findByText('Chef Depot'))
    const nav = screen.getByRole('navigation', { name: 'nav.breadcrumb' })
    expect(within(nav).getByText('Chef Depot')).toBeTruthy()
    expect(screen.queryByText('Awa Diallo')).toBeNull() // Finance hors du sous-arbre
    fireEvent.click(screen.getByText('nav.up'))
    await waitFor(() => expect(screen.getByText('Awa Diallo')).toBeTruthy())
  })

  it('la recherche ouvre et met en évidence le chemin jusqu\'au sommet', async () => {
    renderPage()
    await screen.findByText('Chef Depot')
    expect(screen.queryByText('Chauffeur 7')).toBeNull()
    fireEvent.change(screen.getByLabelText('search.label'), { target: { value: 'chauffeur 7' } })
    fireEvent.click(screen.getByText('search.submit'))
    expect(await screen.findByText('Chauffeur 7')).toBeTruthy()
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
  })

  it('« Tout déployer » ouvre toutes les équipes', async () => {
    renderPage()
    await screen.findByText('Chef Depot')
    fireEvent.click(screen.getByText('controls.expandAll'))
    expect(await screen.findByText('Chauffeur 12')).toBeTruthy()
  })

  it('la hiérarchie réelle à plusieurs racines est regroupée sous un sommet', async () => {
    renderPage()
    await screen.findAllByText('Nadege Coulibaly')
    fireEvent.click(screen.getByText('tabs.reporting'))
    expect(await screen.findByText('Racine A')).toBeTruthy()
    expect(screen.getAllByText('SOTRA').length).toBeGreaterThan(0)
  })
})

describe('Organigramme — mise à jour après un mouvement', () => {
  it('une écriture sur un salarié, un service, une mobilité ou une sortie concerne l\'organigramme', () => {
    expect(affectsOrgChart('post', '/employees')).toBe(true)
    expect(affectsOrgChart('patch', '/employees/123')).toBe(true)
    expect(affectsOrgChart('delete', '/employees/123')).toBe(true)
    expect(affectsOrgChart('put', '/settings/departments/1')).toBe(true)
    expect(affectsOrgChart('post', '/settings/import/employees')).toBe(true)
    expect(affectsOrgChart('patch', '/mobility/requests/1')).toBe(true)
    expect(affectsOrgChart('patch', '/offboarding/1')).toBe(true)
    expect(affectsOrgChart('patch', '/recruitment/applications/1/status')).toBe(true)
    expect(affectsOrgChart('post', '/api/settings/users')).toBe(true)
    expect(affectsOrgChart('get', '/employees')).toBe(false)
    expect(affectsOrgChart('post', '/absences')).toBe(false)
  })

  it('un mouvement invalide [\'org-chart\'] et la pyramide affichée se met à jour sans recharger', async () => {
    const qc = renderPage()
    const stop = listenOrgChartChanges(qc)
    await screen.findByText('Chef Depot')
    current = pyramid('Kone Regulateur')
    notifyOrgChartChanged()
    expect(await screen.findByText('Kone Regulateur')).toBeTruthy()
    stop()
  })
})
