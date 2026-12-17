/**
 * Bloc « Flux en direct » : une absence validée se propage à la paie, à la CNPS
 * puis au versement. Quatre nœuds s'allument à tour de rôle et un journal gagne
 * une entrée à chaque étape (7 au plus : les plus récentes).
 *
 * Rendu serveur : les 4 nœuds et la première entrée du journal sont dans le HTML.
 * Le défilement n'avance que lorsque le bloc est actif (useStage) ; les
 * animations CSS ne sont posées que sous `.lf-anim`.
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useStage } from './useStage'

import './LiveFlow.css'

const STEP_MS = 2200
const MAX_ENTRIES = 7
const NODE_KEYS = ['absence', 'payroll', 'cnps', 'payout'] as const


export default function LiveFlow() {
  const { t } = useTranslation('home')
  const { ref, active } = useStage<HTMLElement>()
  const [step, setStep] = useState(0)
  // WCAG 2.2.2 : le flux se suspend au survol / au focus et peut être mis en pause.
  const [held, setHeld] = useState(false)
  const [paused, setPaused] = useState(false)
  const running = active && !held && !paused

  useEffect(() => {
    if (!running) return
    const id = setTimeout(() => setStep((s) => s + 1), STEP_MS)
    return () => clearTimeout(id)
  }, [running, step])

  const current = step % NODE_KEYS.length
  const first = Math.max(0, step - (MAX_ENTRIES - 1))
  const entries: number[] = []
  for (let s = step; s >= first; s--) entries.push(s)

  return (
    <section
      ref={ref} className={active ? 'lf lf-anim' : 'lf'} aria-label={t('flow.title')}
      onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false) }}
    >
      <div className="lf-wrap">
        <span className="lf-eyebrow">{t('flow.eyebrow')}</span>
        <h2>{t('flow.title')}</h2>
        <p className="lf-lead">{t('flow.lead')}</p>

        <div className="lf-grid">
          <ol className="lf-nodes" aria-label={t('flow.diagramLabel')}>
            {NODE_KEYS.map((k, i) => (
              <li key={k} data-node={k} className={`lf-node${i === current ? ' on' : ''}`}>
                <span className="lf-num" aria-hidden="true">{i + 1}</span>
                <span>
                  <b>{t(`flow.nodes.${k}.title`)}</b>
                  <small>{t(`flow.nodes.${k}.module`)}</small>
                </span>
              </li>
            ))}
          </ol>

          <div className="lf-log">
            <header>
              <span>{t('flow.journal.title')}</span>
              <span className="lf-live"><i aria-hidden="true" />{t('flow.journal.live')}</span>
              <button type="button" className="lf-pause" aria-pressed={paused} onClick={() => setPaused((p) => !p)}>
                {paused ? t('flow.journal.resume') : t('flow.journal.pause')}
              </button>
            </header>
            <ul className="lf-entries">
              {entries.map((s) => {
                const k = NODE_KEYS[s % NODE_KEYS.length] ?? 'absence'
                return (
                  <li key={s} data-entry={s} className="lf-entry">
                    <span className="lf-mod">{t(`flow.events.${k}.module`)}</span>
                    <span>{t(`flow.events.${k}.text`)}</span>
                  </li>
                )
              })}
            </ul>
          </div>
        </div>
      </div>
    </section>
  )
}
