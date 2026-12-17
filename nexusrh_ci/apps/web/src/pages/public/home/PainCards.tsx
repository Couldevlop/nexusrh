/**
 * Bloc « Six problèmes » : six cartes recto (problème) / verso (réponse NexusRH).
 * Une carte à la fois se retourne toutes les 2 600 ms tant que le bloc est
 * actif ; survol ou focus clavier la retourne et suspend l'automatisme.
 *
 * Rendu serveur : recto ET verso sont dans le HTML. Mouvement réduit : aucune
 * rotation automatique, le verso s'obtient au clic (ou Entrée / Espace).
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useStage, useTicker } from './useStage'
import { HOME_ANCHORS } from '../home-content'

import './PainCards.css'

const FLIP_MS = 2600
const KEYS = ['errors', 'deadlines', 'leave', 'payout', 'recruitment', 'dispute'] as const
const N = KEYS.length


export default function PainCards() {
  const { t } = useTranslation('home')
  const { ref, active, reducedMotion } = useStage<HTMLElement>()
  const [hover, setHover] = useState<number | null>(null)
  const [pinned, setPinned] = useState<ReadonlySet<number>>(new Set())
  // Indice 0 = aucune carte retournée ; i (1..N) = carte i - 1 retournée.
  const [step] = useTicker(active && hover === null, FLIP_MS, N + 1)
  const autoCard = active && hover === null && step > 0 ? step - 1 : -1

  const toggle = (i: number): void => {
    setPinned((prev) => {
      const next = new Set(prev)
      if (next.has(i)) next.delete(i)
      else next.add(i)
      return next
    })
  }

  return (
    <section
      ref={ref} id={HOME_ANCHORS.problems}
      className={['pnc', reducedMotion ? '' : 'pnc-anim', active ? '' : 'pnc-paused'].filter(Boolean).join(' ')} aria-label={t('pains.title')}
    >
      <div className="pnc-wrap">
        <span className="pnc-eyebrow">{t('pains.eyebrow')}</span>
        <h2>{t('pains.title')}</h2>
        <p className="pnc-lead">{t('pains.lead')}</p>

        <div className="pnc-grid">
          {KEYS.map((k, i) => {
            const p = `pains.items.${k}`
            const isFlipped = hover === i || pinned.has(i) || autoCard === i
            return (
              <div
                key={k}
                className={`pnc-card${isFlipped ? ' flip' : ''}`}
                role="button" tabIndex={0} aria-pressed={isFlipped}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={() => toggle(i)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(i) }
                }}
              >
                <div className="pnc-inner">
                  <div className="pnc-face pnc-front">
                    <span className="pnc-lbl">{t(`${p}.label`)}</span>
                    <h3>{t(`${p}.title`)}</h3>
                    <p>{t(`${p}.text`)}</p>
                    <div className="pnc-viz" aria-hidden="true">{t(`${p}.viz`)}</div>
                  </div>
                  <div className="pnc-face pnc-back">
                    <span className="pnc-lbl">{t('pains.backLabel')}</span>
                    <h3>{t(`${p}.back.title`)}</h3>
                    <p>{t(`${p}.back.text`)}</p>
                    <div className="pnc-proof">{t(`${p}.back.proof`)}</div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}
