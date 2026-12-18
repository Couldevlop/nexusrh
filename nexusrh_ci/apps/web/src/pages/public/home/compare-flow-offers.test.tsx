/**
 * Blocs « Comparateur de bulletin » (PayslipCompare), « Flux en direct » (LiveFlow)
 * et « Offres » (PlanOffers + usePublicPlans).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderToString } from 'react-dom/server'

vi.mock('react-i18next', async () => {
  const fr = (await import('@/i18n/locales/fr/home.json')).default as Record<string, unknown>
  const t = (key: string, opts?: Record<string, string | number>): string => {
    const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], fr)
    if (typeof v !== 'string') return key
    return v.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(opts?.[name] ?? ''))
  }
  return {
    useTranslation: () => ({ t, i18n: { language: 'fr', changeLanguage: vi.fn() } }),
    initReactI18next: { type: '3rdParty', init: () => {} },
  }
})

import pcCss from './PayslipCompare.css?raw'
import lfCss from './LiveFlow.css?raw'
import poCss from './PlanOffers.css?raw'
const getMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/api')>()
  return { ...orig, api: { get: getMock } }
})

import PayslipCompare from './PayslipCompare'
import LiveFlow from './LiveFlow'
import PlanOffers from './PlanOffers'
import { HOME_ANCHORS } from '../home-content'
import { PLAN_OFFER_LIMITS } from '../plan-offers'
import type { PublicPlan } from '../plan-offers'

type IoCallback = (entries: Array<Pick<IntersectionObserverEntry, 'isIntersecting'>>) => void
interface Obs { cb: IoCallback; target: Element | null }
let observers: Obs[] = []
class FakeIntersectionObserver {
  private readonly o: Obs
  constructor(cb: IoCallback) { this.o = { cb, target: null }; observers.push(this.o) }
  observe(el: Element): void { this.o.target = el }
  unobserve(): void { /* sans effet */ }
  disconnect(): void { observers = observers.filter((x) => x !== this.o) }
}
function intersectAll(v: boolean): void {
  act(() => { for (const o of observers) o.cb([{ isIntersecting: v }]) })
}

beforeEach(() => {
  observers = []
  getMock.mockReset()
  getMock.mockRejectedValue(new Error('réseau'))
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false,
  }))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const norm = (s: string): string => s.replace(/[\u202F\u00A0]/g, ' ')

describe('PayslipCompare', () => {
  const slider = (): HTMLElement => screen.getByRole('slider')
  const val = (): number => Number(slider().getAttribute('aria-valuenow'))

  it('poignée role=slider avec aria-valuenow, bornes 4 à 96', () => {
    render(<PayslipCompare />)
    expect(slider().getAttribute('aria-valuemin')).toBe('4')
    expect(slider().getAttribute('aria-valuemax')).toBe('96')
    expect(val()).toBe(50)
  })

  it('flèche droite +5, flèche gauche −5, bornée 4–96', () => {
    render(<PayslipCompare />)
    fireEvent.keyDown(slider(), { key: 'ArrowRight' })
    expect(val()).toBe(55)
    fireEvent.keyDown(slider(), { key: 'ArrowLeft' })
    fireEvent.keyDown(slider(), { key: 'ArrowLeft' })
    expect(val()).toBe(45)
    for (let i = 0; i < 30; i++) fireEvent.keyDown(slider(), { key: 'ArrowLeft' })
    expect(val()).toBe(4)
    for (let i = 0; i < 40; i++) fireEvent.keyDown(slider(), { key: 'ArrowRight' })
    expect(val()).toBe(96)
  })

  it("oscille seulement quand actif ; un appui clavier l'arrête", () => {
    vi.useFakeTimers()
    render(<PayslipCompare />)
    act(() => { vi.advanceTimersByTime(5000) })
    expect(val()).toBe(50)
    intersectAll(true)
    act(() => { vi.advanceTimersByTime(1500) })
    expect(val()).not.toBe(50)
    fireEvent.keyDown(slider(), { key: 'ArrowRight' })
    const after = val()
    act(() => { vi.advanceTimersByTime(5000) })
    expect(val()).toBe(after)
  })

  it("un appui souris l'arrête aussi", () => {
    vi.useFakeTimers()
    const { container } = render(<PayslipCompare />)
    intersectAll(true)
    act(() => { vi.advanceTimersByTime(1500) })
    const stage = container.querySelector('[data-stage]')
    expect(stage).not.toBeNull()
    fireEvent.pointerDown(stage as Element, { clientX: 10, pointerId: 1 })
    const frozen = val()
    act(() => { vi.advanceTimersByTime(5000) })
    expect(val()).toBe(frozen)
  })

  it('côté avant : 4 410, plafond AT/PF appliqué à la retraite, aucun net chiffré', () => {
    const { container } = render(<PayslipCompare />)
    const before = norm(container.querySelector('[data-side="before"]')?.textContent ?? '')
    expect(before).toContain('4 410')
    expect(before).toContain('plafond AT/PF appliqué à la retraite')
    expect(before).not.toContain('350 650')
  })

  it('côté NexusRH : 28 350, 70 500, 500, 350 650', () => {
    const { container } = render(<PayslipCompare />)
    const after = norm(container.querySelector('[data-side="after"]')?.textContent ?? '')
    for (const v of ['28 350', '70 500', '500', '350 650']) expect(after).toContain(v)
  })

  it('rendu serveur complet, animation seulement quand actif, mouvement réduit dans le CSS', () => {
    const html = renderToString(<PayslipCompare />)
    expect(html).toContain('role="slider"')
    expect(norm(html)).toContain('350 650')
    const { container } = render(<PayslipCompare />)
    const root = container.querySelector('section')
    expect(root?.className).not.toContain('pc-anim')
    intersectAll(true)
    expect(root?.className).toContain('pc-anim')
    const css = pcCss
    expect(css).toMatch(/@media \(prefers-reduced-motion:\s*reduce\)/)
    expect(css).toMatch(/\.pc-anim[^{]*\{[^}]*animation/)
    expect(css).not.toMatch(/(^|\})\s*\.pc-handle[^{]*\{[^}]*animation:/)
  })
})

describe('LiveFlow', () => {
  const entries = (c: HTMLElement): HTMLElement[] => Array.from(c.querySelectorAll<HTMLElement>('[data-entry]'))

  it('rend 4 nœuds au rendu serveur', () => {
    const html = renderToString(<LiveFlow />)
    expect((html.match(/data-node=/g) ?? []).length).toBe(4)
    expect(html).toContain('Une saisie, et tout suit.')
  })

  it('suspendu au survol / focus, et bouton Pause / Reprendre (WCAG 2.2.2)', () => {
    vi.useFakeTimers()
    const { container } = render(<LiveFlow />)
    intersectAll(true)
    const start = entries(container).length
    const section = container.querySelector('section') as HTMLElement
    fireEvent.mouseEnter(section)
    act(() => { vi.advanceTimersByTime(20000) })
    expect(entries(container).length).toBe(start)
    fireEvent.mouseLeave(section)
    act(() => { vi.advanceTimersByTime(2200) })
    expect(entries(container).length).toBe(start + 1)
    const btn = screen.getByRole('button', { name: /pause/i })
    expect(btn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(btn)
    expect(btn.getAttribute('aria-pressed')).toBe('true')
    act(() => { vi.advanceTimersByTime(20000) })
    expect(entries(container).length).toBe(start + 1)
    fireEvent.click(btn)
    act(() => { vi.advanceTimersByTime(2200) })
    expect(entries(container).length).toBe(start + 2)
  })

  it('actif : une entrée de journal ajoutée par étape, 7 au plus', () => {
    vi.useFakeTimers()
    const { container } = render(<LiveFlow />)
    const start = entries(container).length
    act(() => { vi.advanceTimersByTime(20000) })
    expect(entries(container).length).toBe(start)
    intersectAll(true)
    act(() => { vi.advanceTimersByTime(2200) })
    expect(entries(container).length).toBe(start + 1)
    act(() => { vi.advanceTimersByTime(2200) })
    expect(entries(container).length).toBe(start + 2)
    for (let i = 0; i < 12; i++) act(() => { vi.advanceTimersByTime(2200) })
    expect(entries(container).length).toBe(7)
  })

  it('animation seulement quand actif, mouvement réduit dans le CSS', () => {
    const { container } = render(<LiveFlow />)
    const root = container.querySelector('section')
    expect(root?.className).not.toContain('lf-anim')
    intersectAll(true)
    expect(root?.className).toContain('lf-anim')
    const css = lfCss
    expect(css).toMatch(/@media \(prefers-reduced-motion:\s*reduce\)/)
    expect(css).toMatch(/\.lf-anim[^{]*\{[^}]*animation/)
  })
})

describe('PlanOffers', () => {
  const cards = (c: HTMLElement): HTMLElement[] => Array.from(c.querySelectorAll<HTMLElement>('[data-plan]'))
  const plan = (p: Partial<PublicPlan> & Pick<PublicPlan, 'planType'>): PublicPlan => ({
    priceFcfa: null, priceUnit: 'per_year', featured: false,
    ...PLAN_OFFER_LIMITS[p.planType], ...p,
  })

  it("le chapeau mentionne « Côte d'Ivoire ou dans l'UEMOA » ; ancre offres", () => {
    const html = renderToString(<PlanOffers onPick={vi.fn()} />)
    expect(html.replace(/&#x27;/g, "'")).toContain("Côte d'Ivoire ou dans l'UEMOA")
    expect(html).toContain(`id="${HOME_ANCHORS.offers}"`)
  })

  it('rendu serveur : 4 cartes « Sur devis » avec plafonds (30 / 150 / Illimité / 500 salariés)', () => {
    const html = renderToString(<PlanOffers onPick={vi.fn()} />)
    expect((html.match(/data-plan=/g) ?? []).length).toBe(4)
    expect((html.match(/Sur devis/g) ?? []).length).toBe(4)
    expect(html).toContain('30 utilisateurs · 30 salariés')
    expect(html).toContain('100 utilisateurs · 150 salariés')
    expect(html).toContain('Utilisateurs et salariés illimités')
    expect(html).toContain('200 utilisateurs · 500 salariés')
  })

  it('starter à 300 000 : « 300 000 FCFA / an » sans « à partir de »', async () => {
    getMock.mockResolvedValue({ data: [plan({ planType: 'starter', priceFcfa: 300_000 }), plan({ planType: 'business' })] })
    const { container } = render(<PlanOffers onPick={vi.fn()} />)
    await waitFor(() => expect(norm(container.textContent ?? '')).toContain('300 000 FCFA / an'))
    expect(norm(container.textContent ?? '')).not.toContain('à partir de')
    expect(getMock).toHaveBeenCalledWith('/public/plans')
  })

  it('enterprise fromPrice : « à partir de 2 000 000 FCFA / an » ; prix nul → « Sur devis »', async () => {
    getMock.mockResolvedValue({ data: [
      plan({ planType: 'starter', priceFcfa: 300_000 }),
      plan({ planType: 'enterprise', priceFcfa: 2_000_000, fromPrice: true }),
      plan({ planType: 'business', priceFcfa: null }),
    ] })
    const { container } = render(<PlanOffers onPick={vi.fn()} />)
    await waitFor(() => expect(norm(container.textContent ?? '')).toContain('à partir de 2 000 000 FCFA / an'))
    expect(norm(container.querySelector('[data-plan="enterprise"]')?.textContent ?? '')).toContain('à partir de 2 000 000 FCFA / an')
    expect(norm(container.querySelector('[data-plan="starter"]')?.textContent ?? '')).toContain('300 000 FCFA / an')
    expect(container.querySelector('[data-plan="business"]')?.textContent).toContain('Sur devis')
  })

  it('appel en échec : « Sur devis » partout, aucun message d’erreur', async () => {
    const { container } = render(<PlanOffers onPick={vi.fn()} />)
    await waitFor(() => expect(getMock).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    expect(cards(container)).toHaveLength(4)
    expect((container.textContent ?? '').match(/Sur devis/g)?.length).toBe(4)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent ?? '').not.toMatch(/erreur|échec|impossible/i)
  })

  it('offre absente de plans : carte retirée', async () => {
    getMock.mockResolvedValue({ data: [plan({ planType: 'starter' }), plan({ planType: 'business' })] })
    const { container } = render(<PlanOffers onPick={vi.fn()} />)
    await waitFor(() => expect(cards(container)).toHaveLength(2))
    expect(container.querySelector('[data-plan="enterprise"]')).toBeNull()
  })

  it('plans = [] : grille absente, chapeau et « Demander un devis » présents', async () => {
    getMock.mockResolvedValue({ data: [] })
    const onPick = vi.fn()
    const { container } = render(<PlanOffers onPick={onPick} />)
    await waitFor(() => expect(cards(container)).toHaveLength(0))
    expect(container.textContent).toContain("Côte d'Ivoire ou dans l'UEMOA")
    fireEvent.click(screen.getByRole('button', { name: 'Demander un devis' }))
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(null)
  })

  it('clic « Recevoir un devis » sur Business → onPick(business)', () => {
    const onPick = vi.fn()
    const { container } = render(<PlanOffers onPick={onPick} />)
    const btn = container.querySelector('[data-plan="business"] button')
    expect(btn?.textContent).toBe('Recevoir un devis')
    fireEvent.click(btn as Element)
    expect(onPick).toHaveBeenCalledWith('business')
  })

  it('carte mise en avant : badge « Le plus choisi » ; CSS mouvement réduit', async () => {
    getMock.mockResolvedValue({ data: [plan({ planType: 'business', featured: true }), plan({ planType: 'starter' })] })
    const { container } = render(<PlanOffers onPick={vi.fn()} />)
    await waitFor(() => expect(container.textContent).toContain('Le plus choisi'))
    expect(poCss).toMatch(/@media \(prefers-reduced-motion:\s*reduce\)/)
  })
})
