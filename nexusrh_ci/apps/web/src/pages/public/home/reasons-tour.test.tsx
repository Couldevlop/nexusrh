/**
 * Blocs « Trois raisons » (ReasonsTabs) et « Visite guidée » (ModuleTour).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, fireEvent, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'

vi.mock('react-i18next', async () => {
  const fr = (await import('@/i18n/locales/fr/home.json')).default as Record<string, unknown>
  const t = (key: string): string => {
    const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], fr)
    return typeof v === 'string' ? v : key
  }
  return {
    useTranslation: () => ({ t, i18n: { language: 'fr', changeLanguage: vi.fn() } }),
    initReactI18next: { type: '3rdParty', init: () => {} },
  }
})

import ReasonsTabs from './ReasonsTabs'
import ModuleTour from './ModuleTour'
import { HOME_ANCHORS, PAYSLIP_EXAMPLE } from '../home-content'
import { formatFCFA } from '@/lib/api'
import fr from '@/i18n/locales/fr/home.json'

type IoCallback = (entries: Array<Pick<IntersectionObserverEntry, 'isIntersecting'>>) => void
import rtCss from './ReasonsTabs.css?raw'
import mtCss from './ModuleTour.css?raw'
interface Obs { cb: IoCallback; target: Element | null }
let observers: Obs[] = []
class FakeIntersectionObserver {
  private readonly o: Obs
  constructor(cb: IoCallback) { this.o = { cb, target: null }; observers.push(this.o) }
  observe(el: Element): void { this.o.target = el }
  unobserve(): void { /* sans effet */ }
  disconnect(): void { observers = observers.filter((x) => x !== this.o) }
}
function intersect(target: Element | null, v: boolean): void {
  act(() => { for (const o of observers) if (o.target === target) o.cb([{ isIntersecting: v }]) })
}
function intersectAll(v: boolean): void {
  act(() => { for (const o of observers) o.cb([{ isIntersecting: v }]) })
}

beforeEach(() => {
  observers = []
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false,
  }))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const at = <T,>(a: readonly T[], i: number): T => {
  const v = a[i]
  if (v === undefined) throw new Error(`élément ${i} absent`)
  return v
}
const norm = (s: string): string => s.replace(/[\u202F\u00A0]/g, ' ')

describe('ReasonsTabs', () => {
  it('rend au serveur trois onglets, trois panneaux et la mention UEMOA', () => {
    const html = renderToString(<ReasonsTabs />)
    expect(html).toContain(`id="${HOME_ANCHORS.reasons}"`)
    expect((html.match(/role="tab"/g) ?? []).length).toBe(3)
    expect((html.match(/role="tabpanel"/g) ?? []).length).toBe(3)
  })

  it("l'onglet Conformité contient « extensible aux pays de l'UEMOA »", () => {
    render(<ReasonsTabs />)
    const tab = at(screen.getAllByRole('tab'), 0)
    expect(tab.textContent).toContain("extensible aux pays de l'UEMOA")
  })

  it('tablist avec 3 tab, le premier sélectionné', () => {
    render(<ReasonsTabs />)
    expect(screen.getByRole('tablist')).toBeTruthy()
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(3)
    expect(at(tabs, 0).getAttribute('aria-selected')).toBe('true')
  })

  it('avance à 7 000 ms quand le bloc est visible', () => {
    vi.useFakeTimers()
    render(<ReasonsTabs />)
    intersectAll(true)
    act(() => { vi.advanceTimersByTime(6999) })
    expect(at(screen.getAllByRole('tab'), 0).getAttribute('aria-selected')).toBe('true')
    act(() => { vi.advanceTimersByTime(1) })
    expect(at(screen.getAllByRole('tab'), 1).getAttribute('aria-selected')).toBe('true')
  })

  it('le bulletin n\'affiche « FCFA » qu\'une seule fois par montant', () => {
    const { container } = render(<ReasonsTabs />)
    const text = norm(container.textContent ?? '')
    expect(text).not.toMatch(/FCFA\s+FCFA/)
    expect(norm(renderToString(<ReasonsTabs />))).not.toMatch(/FCFA\s+FCFA/)
  })

  it('après une action manuelle, l\'avance automatique cesse définitivement', () => {
    vi.useFakeTimers()
    const { container } = render(<ReasonsTabs />)
    intersectAll(true)
    expect(container.querySelector('section')?.className).toContain('rt-auto')
    fireEvent.click(at(screen.getAllByRole('tab'), 2))
    expect(container.querySelector('section')?.className).not.toContain('rt-auto')
    act(() => { vi.advanceTimersByTime(60000) })
    expect(at(screen.getAllByRole('tab'), 2).getAttribute('aria-selected')).toBe('true')
  })

  it('l\'avance automatique est suspendue au survol et au focus du bloc', () => {
    vi.useFakeTimers()
    const { container } = render(<ReasonsTabs />)
    intersectAll(true)
    const section = container.querySelector('section') as HTMLElement
    fireEvent.mouseEnter(section)
    act(() => { vi.advanceTimersByTime(30000) })
    expect(at(screen.getAllByRole('tab'), 0).getAttribute('aria-selected')).toBe('true')
    fireEvent.mouseLeave(section)
    act(() => { vi.advanceTimersByTime(7000) })
    expect(at(screen.getAllByRole('tab'), 1).getAttribute('aria-selected')).toBe('true')
    fireEvent.focus(at(screen.getAllByRole('tab'), 1))
    act(() => { vi.advanceTimersByTime(30000) })
    expect(at(screen.getAllByRole('tab'), 1).getAttribute('aria-selected')).toBe('true')
    fireEvent.blur(at(screen.getAllByRole('tab'), 1))
    act(() => { vi.advanceTimersByTime(7000) })
    expect(at(screen.getAllByRole('tab'), 2).getAttribute('aria-selected')).toBe('true')
  })

  it('ne tourne pas tant que le bloc est hors écran', () => {
    vi.useFakeTimers()
    render(<ReasonsTabs />)
    act(() => { vi.advanceTimersByTime(30000) })
    expect(at(screen.getAllByRole('tab'), 0).getAttribute('aria-selected')).toBe('true')
  })

  it('les flèches gauche / droite déplacent la sélection', () => {
    render(<ReasonsTabs />)
    const tabs = screen.getAllByRole('tab')
    fireEvent.keyDown(at(tabs, 0), { key: 'ArrowRight' })
    expect(at(screen.getAllByRole('tab'), 1).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(at(screen.getAllByRole('tab'), 1), { key: 'ArrowLeft' })
    expect(at(screen.getAllByRole('tab'), 0).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(at(screen.getAllByRole('tab'), 0), { key: 'ArrowLeft' })
    expect(at(screen.getAllByRole('tab'), 2).getAttribute('aria-selected')).toBe('true')
  })

  it('le panneau bulletin affiche le net et les 3 retenues en FCFA', () => {
    const { container } = render(<ReasonsTabs />)
    const text = norm(container.textContent ?? '')
    expect(text).toContain(norm(formatFCFA(PAYSLIP_EXAMPLE.net)))
    for (const v of [PAYSLIP_EXAMPLE.retirement, PAYSLIP_EXAMPLE.its, PAYSLIP_EXAMPLE.cmu]) {
      expect(text).toContain(norm(formatFCFA(v)))
    }
  })

  it('animation seulement quand actif, bloc reduced-motion présent', () => {
    const { container } = render(<ReasonsTabs />)
    const root = container.querySelector('section')
    expect(root?.className).not.toContain('rt-anim')
    intersectAll(true)
    expect(root?.className).toContain('rt-anim')
    expect(rtCss).toContain('prefers-reduced-motion')
  })
})

describe('ModuleTour', () => {
  const steps = (c: HTMLElement): HTMLElement[] => Array.from(c.querySelectorAll<HTMLElement>('[data-step]'))
  const scenes = (c: HTMLElement): HTMLElement[] => Array.from(c.querySelectorAll<HTMLElement>('[data-scene]'))

  it('rend au serveur 4 étapes et 4 scènes', () => {
    const html = renderToString(<ModuleTour />)
    expect(html).toContain(`id="${HOME_ANCHORS.modules}"`)
    expect((html.match(/data-step=/g) ?? []).length).toBe(4)
    expect((html.match(/data-scene=/g) ?? []).length).toBe(4)
    for (const s of Object.values(fr.tour.steps)) expect(html.replace(/&#x27;/g, "'").replace(/&amp;/g, "&")).toContain(s.tag)
  })

  it("l'étape 3 visible active la scène 3 et le point 3 (aria-current)", () => {
    const { container } = render(<ModuleTour />)
    expect(at(scenes(container), 0).className).toContain('on')
    intersect(at(steps(container), 2), true)
    expect(at(scenes(container), 2).className).toContain('on')
    expect(at(scenes(container), 0).className).not.toContain('on')
    const dots = Array.from(container.querySelectorAll('nav button'))
    expect(dots).toHaveLength(4)
    expect(at(dots, 2).getAttribute('aria-current')).toBe('true')
    expect(at(dots, 0).getAttribute('aria-current')).toBeNull()
  })

  it("un clic sur un point fait défiler jusqu'à l'étape correspondante", () => {
    const spy = vi.fn()
    Element.prototype.scrollIntoView = spy
    const { container } = render(<ModuleTour />)
    const dots = Array.from(container.querySelectorAll('nav button'))
    fireEvent.click(at(dots, 3))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.contexts[0]).toBe(at(steps(container), 3))
    expect(at(dots, 3).getAttribute('aria-current')).toBe('true')
  })

  it('< 900 px : écran non collant et scènes empilées (CSS)', () => {
    render(<ModuleTour />)
    const css = mtCss
    const mobile = css.slice(css.indexOf('@media (max-width:899px)'))
    expect(mobile).toMatch(/\.mt-sticky\{position:static/)
    expect(mobile).toMatch(/\.mt-scene\{position:static/)
    expect(css).toContain('prefers-reduced-motion')
  })

  it("animation seulement quand l'écran est visible", () => {
    const { container } = render(<ModuleTour />)
    const root = container.querySelector('section')
    expect(root?.className).not.toContain('mt-anim')
    intersect(container.querySelector('.mt-screen'), true)
    expect(root?.className).toContain('mt-anim')
  })
})

describe('CSS — animations conditionnées à l\'état actif', () => {
  const gated = (css: string, cls: string): string[] =>
    css.split('\n').filter((l) => /\banimation:/.test(l) && !/animation:none/.test(l) && !l.startsWith(`.${cls}.${cls}-anim`))
  it('chaque déclaration `animation:` est sous .rt.rt-anim / .mt.mt-anim', () => {
    expect(gated(rtCss, 'rt')).toEqual([])
    expect(gated(mtCss, 'mt')).toEqual([])
  })
})
