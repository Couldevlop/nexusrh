/**
 * Déclencheurs d'animation des blocs de la vitrine.
 *
 *   - `useStage` : un bloc n'anime que lorsqu'il est dans l'écran, que l'onglet
 *     est visible et que le visiteur n'a pas demandé de mouvement réduit.
 *   - `useTicker` : index qui avance en boucle tant que le bloc est actif.
 *
 * Rendu serveur (pré-rendu `renderToString`) : aucun accès à `window`/`document`
 * pendant le rendu ; tout part de `false` et ne change qu'après le montage, de
 * sorte que le HTML statique est complet et que l'hydratation est identique.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

export interface StageState<T extends HTMLElement> {
  ref: RefObject<T>
  /** Vrai seulement si : dans l'écran ET onglet visible ET mouvement non réduit. */
  active: boolean
  reducedMotion: boolean
}

const REDUCED_QUERY = '(prefers-reduced-motion: reduce)'

export function useStage<T extends HTMLElement>(): StageState<T> {
  const ref = useRef<T>(null)
  const [inView, setInView] = useState(false)
  const [tabVisible, setTabVisible] = useState(false)
  const [reducedMotion, setReducedMotion] = useState(false)

  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const mq = matchMedia(REDUCED_QUERY)
    setReducedMotion(mq.matches)
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches)
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  useEffect(() => {
    setTabVisible(!document.hidden)
    const onVisibility = () => setTabVisible(!document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (typeof IntersectionObserver === 'undefined') { setInView(true); return }
    const io = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1]
      if (last) setInView(last.isIntersecting)
    }, { threshold: 0.2 })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  return { ref, active: inView && tabVisible && !reducedMotion, reducedMotion }
}

/**
 * Index tournant : avance d'un cran toutes les `periodMs` tant que `active`, et
 * revient à 0 après `count - 1`. `setIndex` saute à une position et relance la
 * minuterie (le délai repart de zéro après une action manuelle).
 */
export function useTicker(
  active: boolean,
  periodMs: number,
  count: number,
): [index: number, setIndex: (i: number) => void] {
  const [index, setIndexState] = useState(0)
  const [epoch, setEpoch] = useState(0)
  const countRef = useRef(count)
  countRef.current = count

  useEffect(() => {
    if (!active || count < 2) return
    const id = setTimeout(() => {
      setIndexState((i) => (i + 1) % countRef.current)
      setEpoch((e) => e + 1)
    }, periodMs)
    return () => clearTimeout(id)
  }, [active, periodMs, count, index, epoch])

  const setIndex = useCallback((i: number) => {
    setIndexState(((i % countRef.current) + countRef.current) % countRef.current)
    setEpoch((e) => e + 1)
  }, [])

  return [index, setIndex]
}
