/**
 * Bloc « Cycle de vie RH » : orbite de 9 étapes entourée de 15 modules.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen, fireEvent, within } from '@testing-library/react'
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

import LifecycleOrbit from './LifecycleOrbit'
import { CATALOG_MODULE_COUNT, HOME_ANCHORS, LIFECYCLE_STAGES, RING_MODULES } from '../home-content'
import fr from '@/i18n/locales/fr/home.json'

type IoCallback = (entries: Array<Pick<IntersectionObserverEntry, 'isIntersecting'>>) => void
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

const L = fr.lifecycle
const stageKey = (i: number): string => LIFECYCLE_STAGES[i]?.key ?? ''
const stageLabel = (i: number): string =>
  (L.stages as Record<string, { label: string }>)[stageKey(i)]?.label ?? ''
const stageTitle = (i: number): string =>
  (L.stages as Record<string, { title: string }>)[stageKey(i)]?.title ?? ''
const ringLabel = (k: string): string => (L.ringModules as Record<string, string>)[k] ?? ''

beforeEach(() => {
  ioCallbacks = []
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  mockReducedMotion(false)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('LifecycleOrbit — contenu', () => {
  it('rend les 9 étapes, les 15 modules et le texte de l\'étape 1 (client et serveur)', () => {
    const html = renderToString(<LifecycleOrbit />)
    const { container } = render(<LifecycleOrbit />)
    const dom = container.innerHTML
    for (const out of [html, dom]) {
      for (let i = 0; i < 9; i++) expect(out).toContain(stageLabel(i))
      for (const k of RING_MODULES) expect(out).toContain(ringLabel(k).replace('&', '&amp;'))
      expect(out).toContain(stageTitle(0))
    }
    expect(html).toContain(`id="${HOME_ANCHORS.cycle}"`)
    expect(html).not.toContain('{{')
  })

  it('région live stable : polie hors lecture, muette pendant la lecture, polie dès que le visiteur pilote', () => {
    const { container } = render(<LifecycleOrbit />)
    const region = (): Element | null => container.querySelector('.lco-live')
    const first = region()
    expect(first?.getAttribute('aria-live')).toBe('polite')
    setIntersecting(true)
    expect(region()?.getAttribute('aria-live')).toBe('off')
    fireEvent.click(screen.getByRole('button', { name: /Suivant/ }))
    expect(region()?.getAttribute('aria-live')).toBe('polite')
    // Même nœud DOM après changement d'étape : la région n'est pas remontée.
    expect(region()).toBe(first)
    expect(container.querySelector('.lco-swap')?.getAttribute('aria-live')).toBeNull()
    expect(container.querySelector('.lco-progress')?.hasAttribute('aria-label')).toBe(false)
  })

  it('pause : la région live redevient polie', () => {
    const { container } = render(<LifecycleOrbit />)
    setIntersecting(true)
    expect(container.querySelector('.lco-live')?.getAttribute('aria-live')).toBe('off')
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    expect(container.querySelector('.lco-live')?.getAttribute('aria-live')).toBe('polite')
  })

  it('trois tuiles de chiffres', () => {
    const { container } = render(<LifecycleOrbit />)
    const tiles = container.querySelector('[data-testid="lco-counters"]') as HTMLElement
    expect(within(tiles).getByText('9')).toBeTruthy()
    expect(within(tiles).getByText(String(CATALOG_MODULE_COUNT))).toBeTruthy()
    expect(tiles.textContent).toContain('CI + UEMOA')
    expect(tiles.textContent).toContain("Côte d'Ivoire intégrée, extensible à l'UEMOA")
  })
})

describe('LifecycleOrbit — animation', () => {
  it('avance à l\'étape 2 après 4 200 ms et allume ses modules', () => {
    vi.useFakeTimers()
    const { container } = render(<LifecycleOrbit />)
    setIntersecting(true)
    expect(container.textContent).toContain(stageTitle(0))
    act(() => { vi.advanceTimersByTime(4200) })
    expect(container.textContent).toContain(stageTitle(1))
    const lit = Array.from(container.querySelectorAll('[data-lit="true"]')).map((e) => e.getAttribute('data-module'))
    expect(lit.sort()).toEqual([...LIFECYCLE_STAGES[1].uses].sort())
  })

  it('Pause arrête l\'avance automatique, Suivant / Précédent naviguent', () => {
    vi.useFakeTimers()
    const { container } = render(<LifecycleOrbit />)
    setIntersecting(true)
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    act(() => { vi.advanceTimersByTime(9000) })
    expect(container.textContent).toContain(stageTitle(0))
    expect(screen.getByRole('button', { name: /Lecture/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Suivant/ }))
    expect(container.textContent).toContain(stageTitle(1))
    fireEvent.click(screen.getByRole('button', { name: /Précédent/ }))
    fireEvent.click(screen.getByRole('button', { name: /Précédent/ }))
    expect(container.textContent).toContain(stageTitle(8))
  })

  it('clic sur une étape l\'active (bouton natif : Entrée et Espace sont gérés par le navigateur)', () => {
    const { container } = render(<LifecycleOrbit />)
    const stageBtn = (i: number) => screen.getByRole('button', { name: stageLabel(i) })
    fireEvent.click(stageBtn(3))
    expect(container.textContent).toContain(stageTitle(3))
    expect(stageBtn(5).tagName).toBe('BUTTON')
    fireEvent.click(stageBtn(5))
    expect(container.textContent).toContain(stageTitle(5))
  })
})

describe('LifecycleOrbit — mouvement réduit', () => {
  it('aucune rotation, étape 1 fixe, boutons fonctionnels', () => {
    mockReducedMotion(true)
    vi.useFakeTimers()
    const { container } = render(<LifecycleOrbit />)
    setIntersecting(true)
    expect(container.querySelector('.lco-anim')).toBeNull()
    act(() => { vi.advanceTimersByTime(9000) })
    expect(container.textContent).toContain(stageTitle(0))
    fireEvent.click(screen.getByRole('button', { name: /Suivant/ }))
    expect(container.textContent).toContain(stageTitle(1))
  })
})

describe('LifecycleOrbit — pause hors écran et mouvement réduit', () => {
  it('classe lco-paused hors écran, retirée en vue', () => {
    const { container } = render(<LifecycleOrbit />)
    const root = container.querySelector('section') as HTMLElement
    expect(root.classList.contains('lco-paused')).toBe(true)
    setIntersecting(true)
    expect(root.classList.contains('lco-paused')).toBe(false)
  })

  it('le HTML serveur embarque le repli prefers-reduced-motion (points de carte visibles)', () => {
    expect(lcoCss).toMatch(/prefers-reduced-motion:reduce\)\{[^@]*\.lco-card li\{opacity:1/)
  })
})
