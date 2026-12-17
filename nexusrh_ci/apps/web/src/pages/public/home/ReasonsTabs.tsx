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
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { formatFCFA } from '@/lib/api'
import { HOME_ANCHORS, PAYSLIP_EXAMPLE } from '../home-content'
import { useStage, useTicker } from './useStage'

const PERIOD_MS = 7000
const TAB_KEYS = ['payroll', 'deadlines', 'access'] as const
const WHO_KEYS = ['hr', 'manager', 'employee', 'raf'] as const
const DUE_ROWS = [
  { key: 'cnps', days: 'in6', width: '78%', ok: false },
  { key: 'its', days: 'in9', width: '52%', ok: false },
  { key: 'fdfp', days: 'in9', width: '40%', ok: false },
  { key: 'disa', days: 'ready', width: '100%', ok: true },
] as const
const MONO = 'ui-monospace,"JetBrains Mono",Consolas,monospace'

const CSS = `
.rt{--ink:#0F1214;--muted:#5A6672;--soft:#6B7785;--line:#E4E8EB;--brand:#C43C08;--brand2:#F04E10;--ok:#15803D;--warn:#B45309;--teal:#0E7490;--bg2:#FFF7ED;border-bottom:1px solid var(--line);color:var(--ink)}
.rt .rt-wrap{max-width:1120px;margin:0 auto;padding:60px 24px}
.rt .rt-eyebrow{display:flex;gap:12px;align-items:center;font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--brand);font-family:${MONO}}
.rt .rt-eyebrow:before{content:"";width:32px;height:3px;background:var(--brand2)}
.rt h2{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:10px 0 8px;text-wrap:balance}
.rt .rt-lead{color:var(--muted);font-size:16px;max-width:820px;line-height:1.5;margin:0}
.rt .rt-grid{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);gap:40px;margin-top:28px;align-items:start}
.rt .rt-tabs{display:flex;flex-direction:column;gap:12px}
.rt .rt-tab{position:relative;text-align:left;border:2px solid var(--line);background:#fff;border-radius:12px;padding:18px 20px;cursor:pointer;overflow:hidden;transition:border-color .3s,box-shadow .3s;font:inherit;color:inherit}
.rt .rt-tab:focus-visible{outline:3px solid var(--teal);outline-offset:2px}
.rt .rt-tab h3{margin:0;font-size:17px}
.rt .rt-tab p{margin:0;max-height:0;opacity:0;overflow:hidden;color:var(--muted);font-size:14px;line-height:1.55;transition:max-height .5s ease,opacity .4s ease,margin .4s}
.rt .rt-tab p.rt-scope{font-size:13px;color:var(--ink);font-weight:600}
.rt .rt-tab.on{border-color:var(--ink);box-shadow:6px 6px 0 0 var(--brand2)}
.rt .rt-tab.on p{max-height:180px;opacity:1;margin-top:8px}
.rt .rt-bar{position:absolute;left:0;bottom:0;height:3px;width:0;background:var(--brand2)}
.rt.rt-anim .rt-tab.on .rt-bar{animation:rt-fill ${PERIOD_MS}ms linear forwards}
.rt .rt-stage{position:relative;min-height:430px;border:2px solid var(--ink);border-radius:14px;background:var(--bg2);box-shadow:10px 10px 0 0 var(--brand2);overflow:hidden}
.rt .rt-panel{position:absolute;inset:0;padding:28px;opacity:0;transform:translateY(16px) scale(.98);transition:opacity .5s,transform .5s;pointer-events:none}
.rt .rt-panel.on{opacity:1;transform:none;pointer-events:auto}
.rt .rt-card{background:#fff;border:1px solid var(--line);border-radius:10px;box-shadow:0 12px 30px -18px rgba(15,18,20,.35)}
.rt .rt-slip{padding:18px 20px}
.rt .rt-slip header{display:flex;justify-content:space-between;align-items:center;font-weight:800;margin-bottom:6px}
.rt .rt-tag{font-size:10px;letter-spacing:.16em;text-transform:uppercase;padding:3px 8px;border-radius:4px;background:#FFF3EE;color:var(--brand);font-weight:700}
.rt .rt-row{display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px dashed var(--line);font-size:14px}
.rt .rt-row b{font-family:${MONO}}
.rt .rt-row.neg b{color:var(--brand)}
.rt .rt-net{display:flex;justify-content:space-between;margin-top:12px;padding:12px 14px;border-radius:8px;background:var(--ink);color:#fff;font-weight:700}
.rt.rt-anim .rt-panel.on .rt-row,.rt.rt-anim .rt-panel.on .rt-net,.rt.rt-anim .rt-panel.on .rt-due li,.rt.rt-anim .rt-panel.on .rt-p{opacity:0;animation:rt-in .45s ease forwards}
.rt .rt-badges{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}
.rt .rt-badge{display:inline-flex;gap:8px;align-items:center;background:#fff;border:2px solid var(--ink);border-radius:999px;padding:7px 14px;font-size:12px;font-weight:700}
.rt .rt-dot{width:8px;height:8px;border-radius:50%;background:var(--ok);display:inline-block}
.rt .rt-due{margin:0;padding:8px 0}
.rt .rt-due li{list-style:none;display:grid;grid-template-columns:1fr auto;gap:6px 12px;padding:14px 18px;border-bottom:1px solid var(--line);font-size:14px}
.rt .rt-due .days{font-weight:700;color:var(--warn)}
.rt .rt-due .days.ok{color:var(--ok)}
.rt .rt-track{grid-column:1/-1;height:6px;border-radius:3px;background:#EDF0F2;overflow:hidden}
.rt .rt-track i{display:block;height:100%;width:var(--w);background:var(--teal)}
.rt.rt-anim .rt-panel .rt-track i{width:0;transition:width 1.4s cubic-bezier(.2,.7,.2,1) .4s}
.rt.rt-anim .rt-panel.on .rt-track i{width:var(--w)}
.rt .rt-who{display:grid;gap:10px}
.rt .rt-p{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;font-size:14px}
.rt .rt-chip{font-size:11px;padding:4px 9px;border-radius:999px;font-weight:700;background:#DCFCE7;color:var(--ok)}
.rt .rt-chip.no{background:#F1F5F9;color:var(--soft)}
.rt .rt-approve{margin-top:14px;padding:14px 16px;display:flex;justify-content:space-between;align-items:center;font-size:13px}
.rt .rt-btn{border-radius:8px;padding:8px 14px;font-weight:700;font-size:12px;color:#fff;background:var(--ink)}
@keyframes rt-fill{to{width:100%}}
@keyframes rt-in{from{opacity:0;transform:translateX(-10px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){
.rt *{animation:none!important;transition:none!important}
.rt .rt-row,.rt .rt-net,.rt .rt-due li,.rt .rt-p{opacity:1!important;transform:none!important}
.rt .rt-track i{width:var(--w)!important}
.rt .rt-bar{display:none}
}
@media (max-width:899px){
.rt .rt-grid{grid-template-columns:1fr;gap:24px}
.rt .rt-stage{min-height:480px}
}
`

interface RowProps { label: string; amount: string; currency: string; delay: number; neg?: boolean }
function Row({ label, amount, currency, delay, neg }: RowProps) {
  return (
    <div className={`rt-row${neg ? ' neg' : ''}`} style={{ animationDelay: `${delay}s` }}>
      <span>{label}</span>
      <b>{neg ? '− ' : ''}{amount} {currency}</b>
    </div>
  )
}

export default function ReasonsTabs() {
  const { t } = useTranslation('home')
  const { ref, active } = useStage<HTMLElement>()
  const [index, setIndex] = useTicker(active, PERIOD_MS, TAB_KEYS.length)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const select = (i: number, focus: boolean): void => {
    const next = (i + TAB_KEYS.length) % TAB_KEYS.length
    setIndex(next)
    if (focus) tabRefs.current[next]?.focus()
  }
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number): void => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); select(i + 1, true) }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); select(i - 1, true) }
    else if (e.key === 'Home') { e.preventDefault(); select(0, true) }
    else if (e.key === 'End') { e.preventDefault(); select(TAB_KEYS.length - 1, true) }
  }

  const cur = t('reasons.slip.currency')
  const rootClass = active ? 'rt rt-anim' : 'rt'
  const panelClass = (i: number): string => `rt-panel${index === i ? ' on' : ''}`

  return (
    <section ref={ref} id={HOME_ANCHORS.reasons} className={rootClass} aria-label={t('reasons.title')}>
      <style>{CSS}</style>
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
                <Row label={t('reasons.slip.base')} amount={formatFCFA(PAYSLIP_EXAMPLE.gross)} currency={cur} delay={0.2} />
                <Row label={t('reasons.slip.retirement')} amount={formatFCFA(PAYSLIP_EXAMPLE.retirement)} neg currency={cur} delay={0.5} />
                <Row label={t('reasons.slip.its')} amount={formatFCFA(PAYSLIP_EXAMPLE.its)} neg currency={cur} delay={0.8} />
                <Row label={t('reasons.slip.cmu')} amount={formatFCFA(PAYSLIP_EXAMPLE.cmu)} neg currency={cur} delay={1.1} />
                <div className="rt-net" style={{ animationDelay: '1.6s' }}>
                  <span>{t('reasons.slip.net')}</span>
                  <b>{formatFCFA(PAYSLIP_EXAMPLE.net)} {cur}</b>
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
