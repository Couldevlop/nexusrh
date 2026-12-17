/**
 * Hooks d'animation de la vitrine : `useStage` (bloc visible + onglet visible +
 * mouvement non réduit) et `useTicker` (index qui boucle tant que le bloc est actif).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, renderHook } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'
import { useStage, useTicker } from './useStage'

type IoCallback = (entries: Array<Pick<IntersectionObserverEntry, 'isIntersecting'>>) => void
let ioCallbacks: IoCallback[] = []

class FakeIntersectionObserver {
  private readonly cb: IoCallback
  constructor(cb: IoCallback) { this.cb = cb; ioCallbacks.push(cb) }
  observe(): void { /* piloté par setIntersecting */ }
  unobserve(): void { /* sans effet */ }
  disconnect(): void { ioCallbacks = ioCallbacks.filter((c) => c !== this.cb) }
}

function setIntersecting(isIntersecting: boolean): void {
  act(() => { for (const cb of ioCallbacks) cb([{ isIntersecting }]) })
}

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
}

function mockReducedMotion(reduced: boolean): void {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: reduced && q.includes('prefers-reduced-motion'),
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  }))
}

function Probe({ onState }: { onState: (s: { active: boolean; reducedMotion: boolean }) => void }) {
  const { ref, active, reducedMotion } = useStage<HTMLDivElement>()
  onState({ active, reducedMotion })
  return <div ref={ref} data-testid="probe" />
}

describe('useStage', () => {
  beforeEach(() => {
    ioCallbacks = []
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
    mockReducedMotion(false)
    setHidden(false)
  })
  afterEach(() => { vi.unstubAllGlobals(); setHidden(false) })

  function mount() {
    let last = { active: false, reducedMotion: false }
    render(<Probe onState={(s) => { last = s }} />)
    return () => last
  }

  it('inactif tant que le bloc est hors écran', () => {
    const get = mount()
    setIntersecting(false)
    expect(get().active).toBe(false)
  })

  it('actif quand le bloc est dans l’écran', () => {
    const get = mount()
    setIntersecting(true)
    expect(get().active).toBe(true)
    expect(get().reducedMotion).toBe(false)
  })

  it('redevient inactif quand le bloc sort de l’écran', () => {
    const get = mount()
    setIntersecting(true)
    setIntersecting(false)
    expect(get().active).toBe(false)
  })

  it('inactif quand l’onglet est masqué, puis actif au retour', () => {
    const get = mount()
    setIntersecting(true)
    setHidden(true)
    expect(get().active).toBe(false)
    setHidden(false)
    expect(get().active).toBe(true)
  })

  it('mouvement réduit : jamais actif, reducedMotion vrai', () => {
    mockReducedMotion(true)
    const get = mount()
    setIntersecting(true)
    expect(get().active).toBe(false)
    expect(get().reducedMotion).toBe(true)
  })

  it('rendu serveur : active = false, reducedMotion = false, sans accès à window', () => {
    let seen = { active: true, reducedMotion: true }
    const html = renderToString(createElement(Probe, { onState: (s) => { seen = s } }))
    expect(seen).toEqual({ active: false, reducedMotion: false })
    expect(html).toContain('data-testid="probe"')
  })
})

describe('useTicker', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('avance de 0 à 1 après periodMs puis revient à 0 après count', () => {
    const { result } = renderHook(() => useTicker(true, 1000, 3))
    expect(result.current[0]).toBe(0)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(result.current[0]).toBe(1)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(result.current[0]).toBe(2)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(result.current[0]).toBe(0)
  })

  it('n’avance pas tant que le bloc est inactif', () => {
    const { result } = renderHook(() => useTicker(false, 1000, 3))
    act(() => { vi.advanceTimersByTime(5000) })
    expect(result.current[0]).toBe(0)
  })

  it('setIndex saute à une position et relance la minuterie', () => {
    const { result } = renderHook(() => useTicker(true, 1000, 4))
    act(() => { result.current[1](2) })
    expect(result.current[0]).toBe(2)
    act(() => { vi.advanceTimersByTime(999) })
    expect(result.current[0]).toBe(2)
    act(() => { vi.advanceTimersByTime(1) })
    expect(result.current[0]).toBe(3)
  })

  it('s’arrête quand le bloc devient inactif', () => {
    const { result, rerender } = renderHook(({ on }) => useTicker(on, 1000, 3), { initialProps: { on: true } })
    act(() => { vi.advanceTimersByTime(1000) })
    expect(result.current[0]).toBe(1)
    rerender({ on: false })
    act(() => { vi.advanceTimersByTime(5000) })
    expect(result.current[0]).toBe(1)
  })
})
