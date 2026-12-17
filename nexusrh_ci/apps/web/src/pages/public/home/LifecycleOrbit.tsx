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

const MONO = 'ui-monospace,"JetBrains Mono",Consolas,monospace'

const CSS = `
.lco{--ink:#0F1214;--muted:#5A6672;--soft:#6B7785;--line:#E4E8EB;--brand:#C43C08;--brand2:#F04E10;--teal:#0E7490;--ok:#15803D;border-bottom:1px solid var(--line);color:var(--ink)}
.lco .lco-wrap{max-width:1180px;margin:0 auto;padding:56px 24px}
.lco .lco-eyebrow{display:flex;gap:12px;align-items:center;font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--brand);font-family:${MONO}}
.lco .lco-eyebrow:before{content:"";width:32px;height:3px;background:var(--brand2)}
.lco h2{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:10px 0 8px;text-wrap:balance}
.lco .lco-lead{color:var(--muted);font-size:16px;max-width:820px;line-height:1.5;margin:0}
.lco .lco-layout{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,.75fr);gap:40px;align-items:center;margin-top:16px}
.lco .lco-orbit{position:relative;width:100%;max-width:640px;aspect-ratio:1;margin:0 auto}
.lco .lco-orbit svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.lco .lco-ring-in{fill:none;stroke:#D5DCE1;stroke-width:2}
.lco .lco-ring-prog{fill:none;stroke:var(--brand2);stroke-width:4;stroke-linecap:round;transition:stroke-dashoffset .9s cubic-bezier(.2,.7,.2,1)}
.lco .lco-ring-out{fill:none;stroke:#E4E8EB;stroke-width:1.5;stroke-dasharray:3 7}
.lco .lco-spoke{stroke:var(--brand2);stroke-width:2;stroke-dasharray:4 6;opacity:0;transition:opacity .4s}
.lco .lco-spoke.on{opacity:.9}
.lco.lco-anim .lco-spoke{animation:lco-dash 1s linear infinite}
.lco .lco-hub{position:absolute;left:50%;top:50%;width:26%;aspect-ratio:1;transform:translate(-50%,-50%);border-radius:50%;background:var(--ink);color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;box-shadow:0 0 0 10px #fff,0 0 0 12px var(--ink),10px 10px 0 12px var(--brand2);z-index:4}
.lco .lco-hub b{font-size:clamp(16px,2.2vw,24px);letter-spacing:-.02em}
.lco .lco-hub b span{color:var(--brand2)}
.lco .lco-hub small{font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#9AA5AF;margin-top:6px}
.lco .lco-pulse{position:absolute;inset:0;border-radius:50%;border:2px solid var(--brand2);opacity:0}
.lco.lco-anim .lco-pulse{animation:lco-ripple 2.6s ease-out infinite}
.lco.lco-anim .lco-pulse.d{animation-delay:1.3s}
.lco .lco-stage{position:absolute;transform:translate(-50%,-50%);z-index:5;display:flex;flex-direction:column;align-items:center;gap:6px;cursor:pointer;background:none;border:0;padding:0;font:inherit;color:inherit}
.lco .lco-ic{width:52px;height:52px;border-radius:14px;background:#fff;border:2px solid var(--ink);display:flex;align-items:center;justify-content:center;transition:transform .35s cubic-bezier(.3,1.6,.5,1),background .3s,box-shadow .3s}
.lco .lco-lb{font-size:11px;font-weight:700;background:#fff;padding:2px 7px;border-radius:999px;white-space:nowrap;transition:color .3s}
.lco .lco-stage.done .lco-ic{background:#FFF3EE}
.lco .lco-stage.on .lco-ic{transform:scale(1.22);background:var(--brand2);color:#fff;box-shadow:6px 6px 0 0 var(--ink)}
.lco .lco-stage.on .lco-lb{color:var(--brand)}
.lco .lco-stage:focus-visible .lco-ic{outline:3px solid var(--teal);outline-offset:3px}
.lco .lco-walker{position:absolute;width:30px;height:30px;margin:-15px 0 0 -15px;border-radius:50%;background:#fff;border:2px solid var(--brand2);display:flex;align-items:center;justify-content:center;z-index:6;box-shadow:0 0 0 6px rgba(240,78,16,.18);pointer-events:none}
.lco .lco-spin{position:absolute;inset:0;z-index:3}
.lco.lco-anim .lco-spin{animation:lco-rot 60s linear infinite}
.lco.lco-anim.lco-paused .lco-spin,.lco.lco-anim.lco-paused .lco-mod{animation-play-state:paused}
.lco.lco-paused,.lco.lco-paused *,.lco.lco-paused *::before,.lco.lco-paused *::after{animation-play-state:paused !important}
.lco.lco-anim .lco-orbit:hover .lco-spin,.lco.lco-anim .lco-orbit:hover .lco-mod{animation-play-state:paused}
.lco .lco-mod{position:absolute;transform:translate(-50%,-50%)}
.lco.lco-anim .lco-mod{animation:lco-counter 60s linear infinite}
.lco .lco-mod span{display:inline-flex;gap:6px;align-items:center;font-size:11px;font-weight:600;padding:5px 10px;border-radius:999px;background:#fff;border:1.5px solid var(--line);white-space:nowrap;transition:border-color .3s,color .3s,box-shadow .3s}
.lco .lco-mod[data-lit="true"] span{border-color:var(--teal);color:var(--teal);box-shadow:0 6px 16px -8px rgba(14,116,144,.6)}
.lco .lco-card{border:2px solid var(--ink);border-radius:14px;padding:24px;box-shadow:10px 10px 0 0 var(--brand2);background:#fff}
.lco .lco-stepn{font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:var(--soft);font-family:${MONO}}
.lco .lco-card h3{font-size:26px;letter-spacing:-.02em;margin:8px 0 8px;display:flex;gap:10px;align-items:center}
.lco .lco-card p{color:var(--muted);line-height:1.6;margin:0}
.lco .lco-card ul{margin:16px 0 0;padding:0}
.lco .lco-card li{list-style:none;padding:6px 0 6px 24px;position:relative;font-size:14px}
.lco .lco-card li:before{content:"\\2713";position:absolute;left:0;color:var(--ok);font-weight:800}
.lco.lco-anim .lco-card li{opacity:0;transform:translateX(-8px);animation:lco-in .4s ease forwards}
.lco.lco-anim .lco-swap{animation:lco-in .45s ease}
.lco .lco-uses{margin-top:16px;display:flex;flex-wrap:wrap;gap:6px}
.lco .lco-uses span{font-size:11px;font-weight:700;color:var(--teal);background:#ECFEFF;border-radius:999px;padding:4px 9px}
.lco .lco-progress{display:flex;gap:4px;margin-top:20px}
.lco .lco-progress i{flex:1;height:4px;border-radius:2px;background:var(--line);overflow:hidden;position:relative}
.lco .lco-progress i.done{background:var(--brand2)}
.lco .lco-progress i.on:after{content:"";position:absolute;inset:0;background:var(--brand2);transform-origin:left;animation:lco-grow ${STEP_MS}ms linear forwards}
.lco .lco-ctrl{display:flex;gap:8px;margin-top:16px;flex-wrap:wrap}
.lco .lco-ctrl button{border:2px solid var(--ink);background:#fff;border-radius:8px;padding:7px 12px;font-weight:700;font-size:12px;cursor:pointer}
.lco .lco-ctrl button:focus-visible{outline:3px solid var(--teal);outline-offset:2px}
.lco .lco-counters{display:grid;grid-template-columns:repeat(3,1fr);gap:1px;background:var(--line);border:1px solid var(--line);border-radius:12px;overflow:hidden;margin-top:28px}
.lco .lco-counters div{background:#fff;padding:20px}
.lco .lco-counters b{font-size:28px;color:var(--teal);font-family:${MONO}}
.lco .lco-counters span{display:block;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:var(--brand);font-weight:700;margin-top:4px}
@keyframes lco-dash{to{stroke-dashoffset:-20}}
@keyframes lco-rot{to{transform:rotate(360deg)}}
@keyframes lco-counter{to{transform:translate(-50%,-50%) rotate(-360deg)}}
@keyframes lco-ripple{0%{transform:scale(1);opacity:.6}100%{transform:scale(1.5);opacity:0}}
@keyframes lco-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes lco-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@media (prefers-reduced-motion:reduce){
.lco.lco-anim .lco-spoke,.lco.lco-anim .lco-pulse,.lco.lco-anim .lco-spin,.lco.lco-anim .lco-mod,.lco.lco-anim .lco-swap{animation:none}
.lco.lco-anim .lco-card li{opacity:1;transform:none;animation:none}
.lco .lco-ring-prog,.lco .lco-ic{transition:none}
}
@media (max-width:899px){
.lco .lco-layout{grid-template-columns:1fr}
.lco .lco-lb{display:none}
.lco .lco-mod span{font-size:0;gap:0;padding:6px;border-width:2px}
.lco .lco-counters{grid-template-columns:1fr}
}
`

export default function LifecycleOrbit() {
  const { t } = useTranslation('home')
  const { ref, active, reducedMotion } = useStage<HTMLElement>()
  const [playing, setPlaying] = useState(true)
  const [index, setIndex] = useTicker(active && playing, STEP_MS, N)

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
      <style>{CSS}</style>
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
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); select() }
                  }}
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
            <div className="lco-swap" key={stage.key} aria-live="polite" aria-atomic="true">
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
            <div className="lco-progress" role="presentation" aria-label={t('lifecycle.progressLabel')}>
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
