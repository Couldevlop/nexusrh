/**
 * Blocs « Le 25 du mois » (PayDayScene) et « Six problèmes » (PainCards).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, fireEvent } from '@testing-library/react'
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

import PayDayScene from './PayDayScene'
import PainCards from './PainCards'
import { HOME_ANCHORS, PAYSLIP_PITFALLS } from '../home-content'
import fr from '@/i18n/locales/fr/home.json'

type IoCallback = (entries: Array<Pick<IntersectionObserverEntry, 'isIntersecting'>>) => void
import pdsCss from './PayDayScene.css?raw'
import pncCss from './PainCards.css?raw'
import lcoCss from './LifecycleOrbit.css?raw'
let ioCallbacks: IoCallback[] = []
class FakeIntersectionObserver {
  private readonly cb: IoCallback
  constructor(cb: IoCallback) { this.cb = cb; ioCallbacks.push(cb) }
  observe(): void { /* piloté par setIntersecting */ }
  unobserve(): void { /* sans effet */ }
  disconnect(): void { ioCallbacks = ioCallbacks.filter((c) => c !== this.cb) }
}
function setIntersecting(v: boolean): void {
  act(() => { for (const cb of ioCallbacks) cb([{ isIntersecting: v }]) })
}
function mockReducedMotion(reduced: boolean): void {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: reduced && q.includes('prefers-reduced-motion'), media: q,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined,
    onchange: null, dispatchEvent: () => false,
  }))
}
const unescape = (s: string): string => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')

beforeEach(() => {
  ioCallbacks = []
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  mockReducedMotion(false)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const P = fr.payday
const digits = (s: string): string => s.replace(/\D/g, '')

describe('PayDayScene — contenu', () => {
  it('rend au serveur les 4 messages, les 5 contrôles, le tableur et le tampon', () => {
    const html = unescape(renderToString(<PayDayScene />))
    for (const m of Object.values(P.messages)) expect(html).toContain(m.text)
    for (const c of Object.values(P.calm.checks)) expect(html).toContain(c)
    expect(html).toContain(P.stamp)
    expect(html).toContain(P.sheet.file)
    expect(html).not.toContain('{{')
  })

  it('le tableur affiche le CNPS erroné et la formule cite le plafond AT/PF', () => {
    expect(digits(P.sheet.rows.r1.cnps)).toBe(String(PAYSLIP_PITFALLS.wrongRetirement))
    expect(P.sheet.formula).toContain(String(PAYSLIP_PITFALLS.atPfOldCeiling))
    expect(P.sheet.formula).toMatch(/plafond AT\/PF appliqué à la retraite/)
    const { container } = render(<PayDayScene />)
    expect(container.textContent).toContain('4 410')
    expect(container.textContent).toContain('plafond AT/PF appliqué à la retraite')
  })
})

describe('PayDayScene — bascule', () => {
  it('état initial « sans », « avec » après 8 000 ms, retour à « sans » après 6 500 ms', () => {
    vi.useFakeTimers()
    const { container } = render(<PayDayScene />)
    setIntersecting(true)
    const desk = (): HTMLElement => container.querySelector('.pds-desk') as HTMLElement
    expect(desk().classList.contains('calm')).toBe(false)
    expect(container.querySelector('.pds-clock')?.textContent).toContain(P.clock.value)
    act(() => { vi.advanceTimersByTime(7999) })
    expect(desk().classList.contains('calm')).toBe(false)
    act(() => { vi.advanceTimersByTime(1) })
    expect(desk().classList.contains('calm')).toBe(true)
    expect(container.querySelector('.pds-clock')?.textContent).toContain(P.calm.ready)
    act(() => { vi.advanceTimersByTime(6500) })
    expect(desk().classList.contains('calm')).toBe(false)
  })

  it('l\'interrupteur force l\'état et arrête la bascule automatique', () => {
    vi.useFakeTimers()
    const { container, getByRole } = render(<PayDayScene />)
    setIntersecting(true)
    const desk = container.querySelector('.pds-desk') as HTMLElement
    fireEvent.click(getByRole('button', { name: P.with }))
    expect(desk.classList.contains('calm')).toBe(true)
    expect(getByRole('button', { name: P.with }).getAttribute('aria-pressed')).toBe('true')
    act(() => { vi.advanceTimersByTime(30000) })
    expect(desk.classList.contains('calm')).toBe(true)
    fireEvent.click(getByRole('button', { name: P.without }))
    act(() => { vi.advanceTimersByTime(30000) })
    expect(desk.classList.contains('calm')).toBe(false)
  })

  it('mouvement réduit : aucune bascule automatique, classe d\'animation absente', () => {
    mockReducedMotion(true)
    vi.useFakeTimers()
    const { container } = render(<PayDayScene />)
    setIntersecting(true)
    act(() => { vi.advanceTimersByTime(20000) })
    expect(container.querySelector('.pds-desk.calm')).toBeNull()
    expect(container.querySelector('.pds-anim')).toBeNull()
  })

  it('l\'horloge n\'est pas une région live (WCAG 2.2.2)', () => {
    const { container } = render(<PayDayScene />)
    expect(container.querySelector('[aria-live]')).toBeNull()
  })

  it('les notifications sont masquées sous 900 px par CSS seulement', () => {
    expect(pdsCss).toMatch(/@media \(max-width:899px\)\{[^@]*\.pds-notifs\{display:none\}/)
  })
})

const ITEM_KEYS = Object.keys(fr.pains.items) as Array<keyof typeof fr.pains.items>

describe('PainCards — contenu', () => {
  it('rend 6 cartes, recto et verso dans le HTML serveur', () => {
    const html = unescape(renderToString(<PainCards />))
    expect(html).toContain(`id="${HOME_ANCHORS.problems}"`)
    expect(ITEM_KEYS).toHaveLength(6)
    for (const k of ITEM_KEYS) {
      const it = fr.pains.items[k]
      expect(html).toContain(it.title)
      expect(html).toContain(it.text)
      expect(html).toContain(it.back.title)
      expect(html).toContain(it.back.proof)
    }
    expect(html).not.toContain('{{')
  })
})

describe('PainCards — animation', () => {
  const cards = (c: HTMLElement): HTMLElement[] => Array.from(c.querySelectorAll<HTMLElement>('.pnc-card'))
  const card = (c: HTMLElement, i: number): HTMLElement => {
    const el = cards(c)[i]
    if (!el) throw new Error(`carte ${i} absente`)
    return el
  }
  const flipped = (c: HTMLElement): number[] =>
    cards(c).flatMap((el, i) => (el.classList.contains('flip') ? [i] : []))

  it('la carte 1 se retourne à 2 600 ms, puis la 2', () => {
    vi.useFakeTimers()
    const { container } = render(<PainCards />)
    setIntersecting(true)
    expect(cards(container)).toHaveLength(6)
    expect(flipped(container)).toEqual([])
    act(() => { vi.advanceTimersByTime(2600) })
    expect(flipped(container)).toEqual([0])
    act(() => { vi.advanceTimersByTime(2600) })
    expect(flipped(container)).toEqual([1])
  })

  it('survol et focus clavier retournent la carte et suspendent l\'automatisme', () => {
    vi.useFakeTimers()
    const { container } = render(<PainCards />)
    setIntersecting(true)
    fireEvent.mouseEnter(card(container, 3))
    expect(flipped(container)).toEqual([3])
    act(() => { vi.advanceTimersByTime(20000) })
    expect(flipped(container)).toEqual([3])
    fireEvent.mouseLeave(card(container, 3))
    fireEvent.focus(card(container, 4))
    expect(flipped(container)).toEqual([4])
    act(() => { vi.advanceTimersByTime(20000) })
    expect(flipped(container)).toEqual([4])
  })

  it('mouvement réduit : aucune rotation automatique, verso au clic', () => {
    mockReducedMotion(true)
    vi.useFakeTimers()
    const { container } = render(<PainCards />)
    setIntersecting(true)
    act(() => { vi.advanceTimersByTime(30000) })
    expect(flipped(container)).toEqual([])
    fireEvent.click(card(container, 2))
    expect(flipped(container)).toEqual([2])
    fireEvent.click(card(container, 2))
    expect(flipped(container)).toEqual([])
  })
})

describe('animations suspendues hors écran et mouvement réduit', () => {
  it('PayDayScene : classe de pause tant que le bloc est hors écran, retirée en vue', () => {
    const { container } = render(<PayDayScene />)
    const root = container.querySelector('section') as HTMLElement
    expect(root.classList.contains('pds-paused')).toBe(true)
    setIntersecting(true)
    expect(root.classList.contains('pds-paused')).toBe(false)
    setIntersecting(false)
    expect(root.classList.contains('pds-paused')).toBe(true)
  })

  it('PainCards : classe de pause hors écran', () => {
    const { container } = render(<PainCards />)
    const root = container.querySelector('section') as HTMLElement
    expect(root.classList.contains('pnc-paused')).toBe(true)
    setIntersecting(true)
    expect(root.classList.contains('pnc-paused')).toBe(false)
  })

  it('chaque bloc embarque un repli prefers-reduced-motion dans son HTML serveur', () => {
    for (const css of [pdsCss, pncCss]) {
      expect(css).toContain('@media (prefers-reduced-motion:reduce)')
    }
    expect(pdsCss).toMatch(/prefers-reduced-motion:reduce\)\{[^@]*\.pds-msg\{opacity:1/)
  })
})

describe('la règle de pause l\'emporte sur toute animation déclarée', () => {
  const CSS = { pds: pdsCss, pnc: pncCss, lco: lcoCss } as const
  /** Sélecteurs de chaque règle dont le corps déclare `animation:` (hors @keyframes). */
  const animatedSelectors = (css: string): string[] => {
    const out: string[] = []
    const re = /([^{}@]+)\{([^{}]*)\}/g
    let m: RegExpExecArray | null
    while ((m = re.exec(css)) !== null) {
      if (/(^|;)\s*animation\s*:/.test(m[2] ?? '') && !/^\s*(from|to|\d+%)/.test(m[1] ?? '')) out.push((m[1] ?? '').trim())
    }
    return out
  }
  it.each([
    ['pds'],
    ['pnc'],
    ['lco'],
  ] as const)('%s : pause !important sur la racine, ses descendants et pseudo-éléments', (p) => {
    const css = CSS[p]
    expect(css).toContain(`.${p}.${p}-paused *::after`)
    expect(css).toMatch(new RegExp(`\\.${p}\\.${p}-paused,[^{]*\\{animation-play-state:paused !important\\}`))
    const sels = animatedSelectors(css)
    expect(sels.length).toBeGreaterThan(0)
    // Toute animation vit sous la racine du bloc, donc couverte par la règle de pause.
    for (const s of sels.flatMap((x) => x.split(','))) expect(s.trim().startsWith(`.${p}`)).toBe(true)
    // Aucune déclaration animation-play-state ne peut contredire la pause (non !important, hors survol).
    expect(css).not.toMatch(/animation-play-state:running/)
  })
})
