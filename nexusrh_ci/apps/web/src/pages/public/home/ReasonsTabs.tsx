/**
 * Bloc « Trois raisons » : trois onglets qui défilent seuls (7 s) et dont le
 * panneau change : bulletin de paie, échéances, périmètres d'accès.
 *
 * Rendu serveur : les trois onglets (avec leur texte, dont la mention UEMOA) et
 * les trois panneaux sont dans le HTML ; seule la classe `on` indique l'actif.
 * Clavier : flèches gauche/droite (et haut/bas), Début, Fin. Mouvement réduit :
 * pas de défilement automatique, pas d'animation.
 */
import type { CSSProperties, KeyboardEvent } from 'react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatFCFA } from '@/lib/api'
import { HOME_ANCHORS, PAYSLIP_EXAMPLE } from '../home-content'
import { useStage, useTicker } from './useStage'

import './ReasonsTabs.css'

const PERIOD_MS = 7000
const TAB_KEYS = ['payroll', 'deadlines', 'access'] as const
const WHO_KEYS = ['hr', 'manager', 'employee', 'raf'] as const
const DUE_ROWS = [
  { key: 'cnps', days: 'in6', width: '78%', ok: false },
  { key: 'its', days: 'in9', width: '52%', ok: false },
  { key: 'fdfp', days: 'in9', width: '40%', ok: false },
  { key: 'disa', days: 'ready', width: '100%', ok: true },
] as const


interface RowProps { label: string; amount: string; delay: number; neg?: boolean }
function Row({ label, amount, delay, neg }: RowProps) {
  return (
    <div className={`rt-row${neg ? ' neg' : ''}`} style={{ animationDelay: `${delay}s` }}>
      <span>{label}</span>
      <b>{neg ? '− ' : ''}{amount}</b>
    </div>
  )
}

export default function ReasonsTabs() {
  const { t } = useTranslation('home')
  const { ref, active } = useStage<HTMLElement>()
  // WCAG 2.2.2 : l'avance automatique cesse après toute action manuelle et se
  // suspend au survol / au focus du bloc.
  const [manual, setManual] = useState(false)
  const [held, setHeld] = useState(false)
  const auto = active && !manual && !held
  const [index, setIndex] = useTicker(auto, PERIOD_MS, TAB_KEYS.length)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const select = (i: number, focus: boolean): void => {
    const next = (i + TAB_KEYS.length) % TAB_KEYS.length
    setManual(true)
    setIndex(next)
    if (focus) tabRefs.current[next]?.focus()
  }
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number): void => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); select(i + 1, true) }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); select(i - 1, true) }
    else if (e.key === 'Home') { e.preventDefault(); select(0, true) }
    else if (e.key === 'End') { e.preventDefault(); select(TAB_KEYS.length - 1, true) }
  }

  const rootClass = `rt${active ? ' rt-anim' : ''}${auto ? ' rt-auto' : ''}`
  const panelClass = (i: number): string => `rt-panel${index === i ? ' on' : ''}`

  return (
    <section
      ref={ref} id={HOME_ANCHORS.reasons} className={rootClass} aria-label={t('reasons.title')}
      onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false) }}
    >
      <div className="rt-wrap">
        <span className="rt-eyebrow">{t('reasons.eyebrow')}</span>
        <h2>{t('reasons.title')}</h2>
        <p className="rt-lead">{t('reasons.lead')}</p>

        <div className="rt-grid">
          <div className="rt-tabs" role="tablist" aria-label={t('reasons.tabsLabel')}>
            {TAB_KEYS.map((k, i) => {
              const on = index === i
              return (
                <button
                  key={k} type="button" role="tab" id={`rt-tab-${k}`} aria-selected={on}
                  aria-controls={`rt-panel-${k}`} tabIndex={on ? 0 : -1}
                  ref={(el) => { tabRefs.current[i] = el }}
                  className={`rt-tab${on ? ' on' : ''}`}
                  onClick={() => select(i, false)} onKeyDown={(e) => onKeyDown(e, i)}
                >
                  <h3>{t(`reasons.tabs.${k}.title`)}</h3>
                  <p>{t(`reasons.tabs.${k}.text`)}</p>
                  {k === 'payroll' && <p className="rt-scope">{t('reasons.tabs.payroll.scope')}</p>}
                  <span className="rt-bar" aria-hidden="true" />
                </button>
              )
            })}
          </div>

          <div className="rt-stage">
            <div role="tabpanel" id="rt-panel-payroll" aria-labelledby="rt-tab-payroll" className={panelClass(0)} aria-hidden={index !== 0}>
              <div className="rt-card rt-slip">
                <header><span>{t('reasons.slip.title')}</span><span className="rt-tag">{t('reasons.slip.tag')}</span></header>
                <Row label={t('reasons.slip.base')} amount={formatFCFA(PAYSLIP_EXAMPLE.gross)} delay={0.2} />
                <Row label={t('reasons.slip.retirement')} amount={formatFCFA(PAYSLIP_EXAMPLE.retirement)} neg delay={0.5} />
                <Row label={t('reasons.slip.its')} amount={formatFCFA(PAYSLIP_EXAMPLE.its)} neg delay={0.8} />
                <Row label={t('reasons.slip.cmu')} amount={formatFCFA(PAYSLIP_EXAMPLE.cmu)} neg delay={1.1} />
                <div className="rt-net" style={{ animationDelay: '1.6s' }}>
                  <span>{t('reasons.slip.net')}</span>
                  <b>{formatFCFA(PAYSLIP_EXAMPLE.net)}</b>
                </div>
              </div>
              <div className="rt-badges">
                <span className="rt-badge"><i className="rt-dot" aria-hidden="true" />{t('reasons.slip.badgeOk')}</span>
                <span className="rt-badge">{t('reasons.slip.badgeSmig')}</span>
              </div>
            </div>

            <div role="tabpanel" id="rt-panel-deadlines" aria-labelledby="rt-tab-deadlines" className={panelClass(1)} aria-hidden={index !== 1}>
              <div className="rt-card">
                <ul className="rt-due">
                  {DUE_ROWS.map((d, i) => (
                    <li key={d.key} style={{ animationDelay: `${0.2 + i * 0.3}s` }}>
                      <span>{t(`reasons.due.${d.key}`)}</span>
                      <span className={`days${d.ok ? ' ok' : ''}`}>{t(`reasons.due.${d.days}`)}</span>
                      <span className="rt-track" style={{ '--w': d.width } as CSSProperties}><i /></span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="rt-badges">
                <span className="rt-badge">{t('reasons.due.tag')}</span>
                <span className="rt-badge"><i className="rt-dot" aria-hidden="true" />{t('reasons.due.alert')}</span>
              </div>
            </div>

            <div role="tabpanel" id="rt-panel-access" aria-labelledby="rt-tab-access" className={panelClass(2)} aria-hidden={index !== 2}>
              <div className="rt-who">
                {WHO_KEYS.map((w, i) => (
                  <div key={w} className="rt-card rt-p" style={{ animationDelay: `${0.2 + i * 0.3}s` }}>
                    <span><b>{t(`reasons.who.${w}.name`)}</b> · {t(`reasons.who.${w}.role`)}</span>
                    <span className={`rt-chip${w === 'raf' ? ' no' : ''}`}>{t(`reasons.who.${w}.scope`)}</span>
                  </div>
                ))}
              </div>
              <div className="rt-card rt-approve">
                <span>{t('reasons.who.request')}</span>
                <span className="rt-btn">{t('reasons.who.approve')}</span>
              </div>
              <div className="rt-badges">
                <span className="rt-badge">{t('reasons.who.badge')}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
