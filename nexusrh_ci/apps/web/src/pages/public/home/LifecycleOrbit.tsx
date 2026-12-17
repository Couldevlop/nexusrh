/**
 * Bloc « Cycle de vie RH » : anneau intérieur de 9 étapes, anneau extérieur de
 * 15 modules transverses qui tourne lentement, carte de l'étape courante.
 *
 * Rendu serveur : tout le texte est dans le HTML (aucune dépendance à window).
 * Mobile < 900 px : géré en CSS (media query) pour que le HTML serveur reste
 * identique. Mouvement réduit : ni rotation, ni minuterie, étape 1 fixe.
 */
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { User } from 'lucide-react'
import { useStage, useTicker } from './useStage'
import {
  CATALOG_MODULE_COUNT, HOME_ANCHORS, LIFECYCLE_STAGES, RING_MODULES,
} from '../home-content'

import './LifecycleOrbit.css'

const SIZE = 640
const C = SIZE / 2
const R_IN = 205
const R_OUT = 298
const CIRC = 2 * Math.PI * R_IN
const STEP_MS = 4200
const WALK_MS = 900
const N = LIFECYCLE_STAGES.length

const stageAngle = (i: number): number => ((-90 + (i * 360) / N) * Math.PI) / 180
const pct = (v: number): string => `${(v / SIZE) * 100}%`
const stagePos = (i: number): { left: string; top: string } => ({
  left: pct(C + R_IN * Math.cos(stageAngle(i))),
  top: pct(C + R_IN * Math.sin(stageAngle(i))),
})



export default function LifecycleOrbit() {
  const { t } = useTranslation('home')
  const { ref, active, reducedMotion } = useStage<HTMLElement>()
  const [playing, setPlaying] = useState(true)
  // Le visiteur pilote la carte (précédent / suivant / clic sur une étape).
  const [driven, setDriven] = useState(false)
  const [index, setTickIndex] = useTicker(active && playing, STEP_MS, N)
  const setIndex = (i: number): void => { setDriven(true); setTickIndex(i) }
  // Région live STABLE : muette pendant la lecture automatique, polie sinon.
  const live = active && playing && !driven ? 'off' : 'polite'

  const stage = LIFECYCLE_STAGES[index] ?? LIFECYCLE_STAGES[0]
  const sk = `lifecycle.stages.${stage.key}`
  const StageIcon = stage.icon
  const lit = new Set<string>(stage.uses)

  // Déplacement du salarié : rAF uniquement si le bloc est actif, sinon placement direct.
  const walkerRef = useRef<HTMLDivElement>(null)
  const walkAngle = useRef(stageAngle(0))
  useEffect(() => {
    const el = walkerRef.current
    if (!el) return
    const place = (a: number): void => {
      el.style.left = pct(C + R_IN * Math.cos(a))
      el.style.top = pct(C + R_IN * Math.sin(a))
    }
    const to = stageAngle(index)
    if (!active) { walkAngle.current = to; place(to); return }
    const from = walkAngle.current
    let target = to
    while (target < from - 1e-9) target += 2 * Math.PI
    let raf = 0
    const t0 = performance.now()
    const frame = (now: number): void => {
      const p = Math.min(1, (now - t0) / WALK_MS)
      const e = 1 - Math.pow(1 - p, 3)
      place(from + (target - from) * e)
      if (p < 1) raf = requestAnimationFrame(frame)
      else walkAngle.current = to
    }
    raf = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(raf)
      walkAngle.current = to
    }
  }, [index, active])

  const rootClass = ['lco', reducedMotion ? '' : 'lco-anim', active ? '' : 'lco-paused'].filter(Boolean).join(' ')

  return (
    <section ref={ref} id={HOME_ANCHORS.cycle} className={rootClass} aria-label={t('lifecycle.title')}>
      <div className="lco-wrap">
        <span className="lco-eyebrow">{t('lifecycle.eyebrow')}</span>
        <h2>{t('lifecycle.title')}</h2>
        <p className="lco-lead">{t('lifecycle.lead')}</p>

        <div className="lco-layout">
          <div className="lco-orbit" role="group" aria-label={t('lifecycle.orbitLabel')}>
            <svg viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true" focusable="false">
              <circle cx={C} cy={C} r={R_OUT} className="lco-ring-out" />
              <circle cx={C} cy={C} r={R_IN} className="lco-ring-in" />
              <circle
                cx={C} cy={C} r={R_IN} className="lco-ring-prog"
                transform={`rotate(-90 ${C} ${C})`}
                strokeDasharray={CIRC}
                strokeDashoffset={CIRC * (1 - (index + 1) / N)}
              />
              {LIFECYCLE_STAGES.map((s, i) => (
                <line
                  key={s.key} x1={C} y1={C}
                  x2={C + R_IN * Math.cos(stageAngle(i))} y2={C + R_IN * Math.sin(stageAngle(i))}
                  className={i === index ? 'lco-spoke on' : 'lco-spoke'}
                />
              ))}
            </svg>

            <div className="lco-spin">
              {RING_MODULES.map((m, i) => {
                const a = ((-90 + (i * 360) / RING_MODULES.length) * Math.PI) / 180
                return (
                  <div
                    key={m} className="lco-mod" data-module={m} data-lit={lit.has(m) ? 'true' : 'false'}
                    style={{ left: pct(C + R_OUT * Math.cos(a)), top: pct(C + R_OUT * Math.sin(a)) }}
                  >
                    <span>{t(`lifecycle.ringModules.${m}`)}</span>
                  </div>
                )
              })}
            </div>

            <div className="lco-hub">
              <i className="lco-pulse" /><i className="lco-pulse d" />
              <b>Nexus<span>RH</span></b>
              <small>{t('lifecycle.hub.small')}</small>
            </div>

            {LIFECYCLE_STAGES.map((s, i) => {
              const Icon = s.icon
              const label = t(`lifecycle.stages.${s.key}.label`)
              const select = (): void => setIndex(i)
              return (
                <button
                  key={s.key} type="button"
                  className={`lco-stage${i === index ? ' on' : ''}${i < index ? ' done' : ''}`}
                  style={stagePos(i)}
                  aria-label={label}
                  aria-current={i === index ? 'step' : undefined}
                  onClick={select}
                >
                  <span className="lco-ic"><Icon size={22} aria-hidden="true" /></span>
                  <span className="lco-lb" aria-hidden="true">{label}</span>
                </button>
              )
            })}

            <div ref={walkerRef} className="lco-walker" style={stagePos(0)} aria-hidden="true">
              <User size={15} />
            </div>
          </div>

          <div className="lco-card">
            <div className="lco-live" aria-live={live} aria-atomic="true">
            <div className="lco-swap" key={stage.key}>
              <div className="lco-stepn">
                {t('lifecycle.stepOf', { n: index + 1, total: N, label: t(`${sk}.label`) })}
              </div>
              <h3><StageIcon size={24} aria-hidden="true" />{t(`${sk}.title`)}</h3>
              <p>{t(`${sk}.text`)}</p>
              <ul>
                {(['p1', 'p2', 'p3'] as const).map((p, k) => (
                  <li key={p} style={{ animationDelay: `${0.15 + k * 0.15}s` }}>{t(`${sk}.points.${p}`)}</li>
                ))}
              </ul>
              <div className="lco-uses" aria-label={t('lifecycle.usesLabel')}>
                {stage.uses.map((u) => <span key={u}>{t(`lifecycle.ringModules.${u}`)}</span>)}
              </div>
            </div>
            </div>
            <div className="lco-progress" role="presentation">
              {LIFECYCLE_STAGES.map((s, k) => (
                <i
                  key={`${s.key}-${k === index ? index : 'x'}`}
                  className={k < index ? 'done' : k === index && playing && active ? 'on' : ''}
                />
              ))}
            </div>
            <div className="lco-ctrl">
              <button type="button" onClick={() => setIndex(index - 1)}>{t('lifecycle.controls.prev')}</button>
              <button type="button" onClick={() => setPlaying((p) => !p)}>
                {playing ? t('lifecycle.controls.pause') : t('lifecycle.controls.play')}
              </button>
              <button type="button" onClick={() => setIndex(index + 1)}>{t('lifecycle.controls.next')}</button>
            </div>
          </div>
        </div>

        <div className="lco-counters" data-testid="lco-counters">
          <div><b>{N}</b><span>{t('lifecycle.counters.stages')}</span></div>
          <div><b>{CATALOG_MODULE_COUNT}</b><span>{t('lifecycle.counters.modules')}</span></div>
          <div><b>{t('lifecycle.counters.scope.value')}</b><span>{t('lifecycle.counters.scope.label')}</span></div>
        </div>
      </div>
    </section>
  )
}
