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

import './ModuleTour.css'

const STEP_KEYS = ['payroll', 'leave', 'recruitment', 'mobileMoney'] as const
const POINT_KEYS = ['p1', 'p2', 'p3'] as const
const BARS = [48, 62, 55, 80, 70, 92] as const
const ABSENT_DAYS = [3, 4, 5] as const
const PAY_LINES = [
  { name: 'Wave', amount: 185_000 },
  { name: 'MTN MoMo', amount: 142_500 },
  { name: 'Orange Money', amount: 98_000 },
] as const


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
