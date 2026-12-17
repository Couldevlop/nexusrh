/**
 * Bloc « Visite guidée par module » : à gauche quatre étapes qui défilent, à
 * droite un écran collant dont la scène suit l'étape lue.
 *
 * Suivi : un IntersectionObserver par étape (bande centrale du viewport), pas
 * `useStage` — le bloc est plus haut que 5 écrans. `useStage` ne sert que sur
 * l'écran collant (petit) pour savoir si les animations doivent tourner.
 *
 * Rendu serveur : les 4 étapes et les 4 scènes sont dans le HTML ; la scène 1
 * est active. < 900 px : pas d'écran collant, scènes empilées (CSS seul, donc
 * HTML identique). Mouvement réduit : pas d'animation, défilement instantané.
 */
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check } from 'lucide-react'
import { formatFCFA } from '@/lib/api'
import { HOME_ANCHORS } from '../home-content'
import { useStage } from './useStage'

const STEP_KEYS = ['payroll', 'leave', 'recruitment', 'mobileMoney'] as const
const POINT_KEYS = ['p1', 'p2', 'p3'] as const
const BARS = [48, 62, 55, 80, 70, 92] as const
const ABSENT_DAYS = [3, 4, 5] as const
const PAY_LINES = [
  { name: 'Wave', amount: 185_000 },
  { name: 'MTN MoMo', amount: 142_500 },
  { name: 'Orange Money', amount: 98_000 },
] as const
const MONO = 'ui-monospace,"JetBrains Mono",Consolas,monospace'

const CSS = `
.mt{--ink:#0F1214;--muted:#5A6672;--soft:#6B7785;--line:#E4E8EB;--brand:#C43C08;--brand2:#F04E10;--ok:#15803D;--warn:#B45309;--teal:#0E7490;--bg2:#FFF7ED;border-bottom:1px solid var(--line);color:var(--ink)}
.mt .mt-wrap{max-width:1120px;margin:0 auto;padding:60px 24px 0}
.mt .mt-eyebrow{display:flex;gap:12px;align-items:center;font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--brand);font-family:${MONO}}
.mt .mt-eyebrow:before{content:"";width:32px;height:3px;background:var(--brand2)}
.mt h2{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:10px 0 8px;text-wrap:balance}
.mt .mt-lead{color:var(--muted);font-size:16px;max-width:820px;line-height:1.5;margin:0}
.mt .mt-grid{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);gap:64px;margin-top:8px}
.mt .mt-step{min-height:62vh;display:flex;flex-direction:column;justify-content:center;opacity:.25;transition:opacity .4s}
.mt .mt-step.on{opacity:1}
.mt .mt-tag{align-self:flex-start;font-size:10px;letter-spacing:.16em;text-transform:uppercase;padding:3px 8px;border-radius:4px;background:#FFF3EE;color:var(--brand);font-weight:700}
.mt .mt-step h3{font-size:26px;letter-spacing:-.02em;margin:8px 0}
.mt .mt-step p{margin:0;color:var(--muted);line-height:1.5}
.mt .mt-step ul{padding:0;margin:14px 0 0}
.mt .mt-step li{list-style:none;padding:7px 0 7px 26px;position:relative;color:var(--muted)}
.mt .mt-step li:before{content:"";position:absolute;left:0;top:15px;width:14px;height:3px;background:var(--brand2)}
.mt .mt-sticky{position:sticky;top:12vh;height:76vh;display:flex;align-items:center}
.mt .mt-screen{position:relative;width:100%;aspect-ratio:4/3;border:2px solid var(--ink);border-radius:14px;background:#fff;box-shadow:12px 12px 0 0 var(--brand2)}
.mt .mt-top{display:flex;gap:6px;padding:10px 14px;border-bottom:1px solid var(--line)}
.mt .mt-top i{width:9px;height:9px;border-radius:50%;background:var(--line)}
.mt .mt-scene{position:absolute;inset:38px 0 0 0;padding:20px;opacity:0;transform:translateY(20px);transition:opacity .55s,transform .55s;pointer-events:none;overflow:hidden}
.mt .mt-scene.on{opacity:1;transform:none;pointer-events:auto}
.mt .mt-badge{display:inline-flex;gap:8px;align-items:center;background:#fff;border:2px solid var(--ink);border-radius:999px;padding:7px 14px;font-size:12px;font-weight:700;margin-top:14px}
.mt .mt-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.mt .mt-kpi{padding:12px;border:1px solid var(--line);border-radius:8px}
.mt .mt-kpi b{display:block;font-size:20px;color:var(--teal)}
.mt .mt-kpi span{font-size:11px;color:var(--soft)}
.mt .mt-bars{display:flex;align-items:flex-end;gap:8px;height:140px;margin-top:16px;padding:10px;border:1px solid var(--line);border-radius:8px}
.mt .mt-bars i{flex:1;background:var(--teal);border-radius:3px 3px 0 0;height:var(--h)}
.mt.mt-anim .mt-bars i{height:0;transition:height .9s cubic-bezier(.2,.7,.2,1)}
.mt.mt-anim .mt-scene.on .mt-bars i{height:var(--h)}
.mt .mt-month{font-weight:800;margin-bottom:10px}
.mt .mt-cal{display:grid;grid-template-columns:repeat(7,1fr);gap:5px}
.mt .mt-cal i{aspect-ratio:1.3;border-radius:5px;background:#EDF0F2;font-style:normal;font-size:10px;display:flex;align-items:center;justify-content:center;color:var(--soft)}
.mt .mt-cal i.ab{background:var(--brand2);color:#fff}
.mt.mt-anim .mt-cal i.ab{transform:scale(0);transition:transform .35s}
.mt.mt-anim .mt-scene.on .mt-cal i.ab{transform:scale(1)}
.mt .mt-kan{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.mt .mt-col{background:var(--bg2);border-radius:8px;padding:8px;min-height:170px}
.mt .mt-col h5{margin:0 0 8px;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--soft)}
.mt .mt-cand{background:#fff;border:1px solid var(--line);border-radius:6px;padding:8px;font-size:12px;margin-bottom:6px}
.mt .mt-cand.out{color:var(--soft);text-decoration:line-through}
.mt.mt-anim .mt-scene.on .mt-cand.move{animation:mt-slide 2.6s 1s ease-in-out infinite alternate;position:relative;z-index:2;box-shadow:0 8px 18px -10px rgba(0,0,0,.4)}
.mt .mt-pay{display:grid;gap:8px}
.mt .mt-line{display:grid;grid-template-columns:1fr auto 80px;gap:10px;align-items:center;padding:10px 12px;border:1px solid var(--line);border-radius:8px;font-size:13px}
.mt .mt-st{font-size:11px;font-weight:700;text-align:right;color:var(--ok)}
.mt.mt-anim .mt-scene.on .mt-st{animation:mt-status 4s infinite}
.mt.mt-anim .mt-scene.on .mt-line:nth-child(2) .mt-st{animation-delay:.4s}
.mt.mt-anim .mt-scene.on .mt-line:nth-child(3) .mt-st{animation-delay:.8s}
.mt .mt-nav{position:absolute;right:-40px;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:10px}
.mt .mt-nav button{width:12px;height:12px;border-radius:50%;border:2px solid var(--ink);background:#fff;cursor:pointer;padding:0}
.mt .mt-nav button[aria-current="true"]{background:var(--brand2);border-color:var(--brand2)}
.mt .mt-nav button:focus-visible{outline:3px solid var(--teal);outline-offset:2px}
@keyframes mt-slide{0%,30%{transform:none}70%,100%{transform:translateX(calc(100% + 26px))}}
@keyframes mt-status{0%,40%{color:var(--warn)}50%,100%{color:var(--ok)}}
@media (prefers-reduced-motion:reduce){
.mt *{animation:none!important;transition:none!important}
.mt .mt-bars i{height:var(--h)!important}
.mt .mt-cal i.ab{transform:none!important}
}
@media (max-width:899px){
.mt .mt-grid{grid-template-columns:1fr;gap:24px}
.mt .mt-step{min-height:0;opacity:1;padding:18px 0}
.mt .mt-sticky{position:static;height:auto;display:block}
.mt .mt-screen{aspect-ratio:auto;border:0;box-shadow:none;background:none;display:grid;gap:24px}
.mt .mt-top{display:none}
.mt .mt-scene{position:static;opacity:1;transform:none;pointer-events:auto;border:2px solid var(--ink);border-radius:14px;box-shadow:6px 6px 0 0 var(--brand2);background:#fff}
.mt .mt-nav{display:none}
}
`

export default function ModuleTour() {
  const { t } = useTranslation('home')
  const { ref: screenRef, active, reducedMotion } = useStage<HTMLDivElement>()
  const [current, setCurrent] = useState(0)
  const stepRefs = useRef<Array<HTMLElement | null>>([])

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return
    const observers: IntersectionObserver[] = []
    stepRefs.current.forEach((el, i) => {
      if (!el) return
      const io = new IntersectionObserver((entries) => {
        const last = entries[entries.length - 1]
        if (last?.isIntersecting) setCurrent(i)
      }, { rootMargin: '-45% 0px -45% 0px', threshold: 0 })
      io.observe(el)
      observers.push(io)
    })
    return () => observers.forEach((io) => io.disconnect())
  }, [])

  const goTo = (i: number): void => {
    setCurrent(i)
    stepRefs.current[i]?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' })
  }
  const sceneClass = (i: number): string => `mt-scene${current === i ? ' on' : ''}`

  return (
    <section id={HOME_ANCHORS.modules} className={active ? 'mt mt-anim' : 'mt'} aria-label={t('tour.title')}>
      <style>{CSS}</style>
      <div className="mt-wrap">
        <span className="mt-eyebrow">{t('tour.eyebrow')}</span>
        <h2>{t('tour.title')}</h2>
        <p className="mt-lead">{t('tour.lead')}</p>

        <div className="mt-grid">
          <div className="mt-steps">
            {STEP_KEYS.map((k, i) => (
              <article
                key={k} data-step={i} ref={(el) => { stepRefs.current[i] = el }}
                className={`mt-step${current === i ? ' on' : ''}`}
              >
                <span className="mt-tag">{t(`tour.steps.${k}.tag`)}</span>
                <h3>{t(`tour.steps.${k}.title`)}</h3>
                <p>{t(`tour.steps.${k}.lead`)}</p>
                <ul>
                  {POINT_KEYS.map((p) => <li key={p}>{t(`tour.steps.${k}.points.${p}`)}</li>)}
                </ul>
              </article>
            ))}
          </div>

          <div className="mt-sticky">
            <div className="mt-screen" ref={screenRef}>
              <div className="mt-top" aria-hidden="true"><i /><i /><i /></div>

              <div className={sceneClass(0)} data-scene={0} aria-hidden={current !== 0}>
                <div className="mt-kpis">
                  <div className="mt-kpi"><b>84</b><span>{t('tour.scenes.payroll.payslips')}</span></div>
                  <div className="mt-kpi"><b>{t('tour.scenes.payroll.payrollMassValue')}</b><span>{t('tour.scenes.payroll.payrollMass')}</span></div>
                  <div className="mt-kpi"><b>0</b><span>{t('tour.scenes.payroll.anomalies')}</span></div>
                </div>
                <div className="mt-bars" aria-hidden="true">
                  {BARS.map((h, i) => <i key={i} style={{ ['--h' as string]: `${h}%` }} />)}
                </div>
                <span className="mt-badge"><Check size={14} aria-hidden="true" />{t('tour.scenes.payroll.badgeCnps')}</span>{' '}
                <span className="mt-badge">{t('tour.scenes.payroll.badgeClosed')}</span>
              </div>

              <div className={sceneClass(1)} data-scene={1} aria-hidden={current !== 1}>
                <div className="mt-month">{t('tour.scenes.leave.month')}</div>
                <div className="mt-cal" aria-hidden="true">
                  {Array.from({ length: 14 }, (_, d) => d + 1).map((d) => (
                    <i key={d} className={(ABSENT_DAYS as readonly number[]).includes(d) ? 'ab' : undefined}>{d}</i>
                  ))}
                </div>
                <span className="mt-badge">{t('tour.scenes.leave.balance')}</span>{' '}
                <span className="mt-badge">{t('tour.scenes.leave.approved')}</span>
                <p>{t('tour.scenes.leave.rule')}</p>
              </div>

              <div className={sceneClass(2)} data-scene={2} aria-hidden={current !== 2}>
                <div className="mt-kan">
                  <div className="mt-col">
                    <h5>{t('tour.scenes.recruitment.received')}</h5>
                    <div className="mt-cand move">A. Kouassi</div>
                    <div className="mt-cand">F. Diallo</div>
                    <div className="mt-cand out">{t('tour.scenes.recruitment.outOfCriteria')}</div>
                  </div>
                  <div className="mt-col">
                    <h5>{t('tour.scenes.recruitment.interview')}</h5>
                    <div className="mt-cand">M. Traoré</div>
                  </div>
                  <div className="mt-col">
                    <h5>{t('tour.scenes.recruitment.offer')}</h5>
                    <div className="mt-cand">S. Koné</div>
                  </div>
                </div>
                <span className="mt-badge">{t('tour.scenes.recruitment.badge')}</span>
              </div>

              <div className={sceneClass(3)} data-scene={3} aria-hidden={current !== 3}>
                <div className="mt-pay">
                  {PAY_LINES.map((l) => (
                    <div key={l.name} className="mt-line">
                      <span>{l.name}</span><b>{formatFCFA(l.amount)}</b>
                      <span className="mt-st">{t('tour.scenes.mobileMoney.sending')}</span>
                    </div>
                  ))}
                  <div className="mt-line"><span>{t('tour.scenes.mobileMoney.bank')}</span><b>{formatFCFA(310_000)}</b><span className="mt-st">✓</span></div>
                </div>
                <span className="mt-badge">{t('tour.scenes.mobileMoney.badge')}</span>
              </div>
            </div>

            <nav className="mt-nav" aria-label={t('tour.navLabel')}>
              {STEP_KEYS.map((k, i) => (
                <button
                  key={k} type="button" aria-label={t(`tour.steps.${k}.tag`)}
                  aria-current={current === i ? 'true' : undefined} onClick={() => goTo(i)}
                />
              ))}
            </nav>
          </div>
        </div>
      </div>
    </section>
  )
}
