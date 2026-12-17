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

const FLIP_MS = 2600
const KEYS = ['errors', 'deadlines', 'leave', 'payout', 'recruitment', 'dispute'] as const
const N = KEYS.length
const MONO = 'ui-monospace,"JetBrains Mono",Consolas,monospace'

const CSS = `
.pnc{--ink:#0F1214;--muted:#5A6672;--soft:#6B7785;--line:#E4E8EB;--brand:#C43C08;--brand2:#F04E10;--red:#B91C1C;border-bottom:1px solid var(--line);color:var(--ink)}
.pnc .pnc-wrap{max-width:1160px;margin:0 auto;padding:60px 24px}
.pnc .pnc-eyebrow{display:flex;gap:12px;align-items:center;font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--brand);font-family:${MONO}}
.pnc .pnc-eyebrow:before{content:"";width:32px;height:3px;background:var(--brand2)}
.pnc h2{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:10px 0 8px;text-wrap:balance}
.pnc .pnc-lead{color:var(--muted);font-size:16px;max-width:820px;line-height:1.5;margin:0}
.pnc .pnc-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:20px;margin-top:28px}
.pnc .pnc-card{perspective:1200px;height:290px;cursor:pointer;border-radius:14px}
.pnc .pnc-card:focus-visible{outline:3px solid #0E7490;outline-offset:4px}
.pnc .pnc-inner{position:relative;width:100%;height:100%;transition:transform .8s cubic-bezier(.2,.7,.2,1);transform-style:preserve-3d}
.pnc .pnc-card.flip .pnc-inner{transform:rotateY(180deg)}
.pnc .pnc-face{position:absolute;inset:0;border-radius:14px;padding:20px;backface-visibility:hidden;-webkit-backface-visibility:hidden;display:flex;flex-direction:column;border:2px solid var(--ink)}
.pnc .pnc-front{background:#fff}
.pnc .pnc-lbl{font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:var(--red);font-weight:800}
.pnc .pnc-front h3{margin:8px 0 6px;font-size:19px;letter-spacing:-.01em}
.pnc .pnc-front p{margin:0;color:var(--muted);font-size:13.5px;line-height:1.5}
.pnc .pnc-viz{margin-top:auto;font-family:${MONO};font-weight:800;font-size:15px;color:var(--red);overflow-wrap:anywhere}
.pnc.pnc-anim .pnc-card:not(.flip) .pnc-viz{animation:pnc-blink 1.6s infinite}
.pnc .pnc-back{background:var(--ink);color:#fff;transform:rotateY(180deg);box-shadow:8px 8px 0 0 var(--brand2)}
.pnc .pnc-back .pnc-lbl{color:#86EFAC}
.pnc .pnc-back h3{margin:8px 0 8px;font-size:19px}
.pnc .pnc-back p{margin:0;color:#C9D1D7;font-size:13.5px;line-height:1.5}
.pnc .pnc-proof{margin-top:auto;font-size:12px;color:#F9A27A;font-weight:700}
@keyframes pnc-blink{50%{opacity:.45}}
.pnc.pnc-paused,.pnc.pnc-paused *,.pnc.pnc-paused *::before,.pnc.pnc-paused *::after{animation-play-state:paused !important}
@media (prefers-reduced-motion:reduce){.pnc.pnc-anim .pnc-card:not(.flip) .pnc-viz{animation:none}}
@media (max-width:899px){.pnc .pnc-grid{grid-template-columns:1fr}}
@media (prefers-reduced-motion:reduce){.pnc .pnc-inner{transition:none}}
`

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
      <style>{CSS}</style>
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
