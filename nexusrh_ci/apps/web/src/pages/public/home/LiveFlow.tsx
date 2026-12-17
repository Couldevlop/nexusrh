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

const STEP_MS = 2200
const MAX_ENTRIES = 7
const NODE_KEYS = ['absence', 'payroll', 'cnps', 'payout'] as const
const MONO = 'ui-monospace,"JetBrains Mono",Consolas,monospace'

const CSS = `
.lf{--ink:#0F1214;--muted:#5A6672;--line:#E4E8EB;--brand:#C43C08;--brand2:#F04E10;--ok:#15803D;--bg2:#FFF7ED;border-bottom:1px solid var(--line);color:var(--ink)}
.lf .lf-wrap{max-width:1120px;margin:0 auto;padding:60px 24px}
.lf .lf-eyebrow{display:flex;gap:12px;align-items:center;font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--brand);font-family:${MONO}}
.lf .lf-eyebrow:before{content:"";width:32px;height:3px;background:var(--brand2)}
.lf h2{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:10px 0 8px;text-wrap:balance}
.lf .lf-lead{color:var(--muted);font-size:16px;max-width:820px;line-height:1.5;margin:0}
.lf .lf-grid{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);gap:32px;margin-top:28px;align-items:start}
.lf .lf-nodes{list-style:none;margin:0;padding:0;display:grid;gap:14px;position:relative}
.lf .lf-node{position:relative;display:flex;gap:14px;align-items:center;border:2px solid var(--line);border-radius:12px;background:#fff;padding:14px 18px;transition:border-color .3s,box-shadow .3s}
.lf .lf-node:not(:last-child):after{content:"";position:absolute;left:30px;top:100%;height:14px;width:2px;background:var(--line)}
.lf .lf-num{flex:none;width:32px;height:32px;border-radius:50%;background:var(--bg2);border:2px solid var(--ink);display:flex;align-items:center;justify-content:center;font-weight:800;font-size:13px;font-family:${MONO}}
.lf .lf-node b{display:block;font-size:15px}
.lf .lf-node small{color:var(--muted);font-size:12px}
.lf .lf-node.on{border-color:var(--ink);box-shadow:6px 6px 0 0 var(--brand2)}
.lf .lf-node.on .lf-num{background:var(--brand2);color:#fff}
.lf .lf-log{border:2px solid var(--ink);border-radius:14px;background:#fff;overflow:hidden;box-shadow:10px 10px 0 0 var(--brand2)}
.lf .lf-log header{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;background:var(--ink);color:#fff;font-weight:700;font-size:14px}
.lf .lf-live{display:inline-flex;gap:8px;align-items:center;font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-family:${MONO}}
.lf .lf-live i{width:8px;height:8px;border-radius:50%;background:var(--ok);display:inline-block}
.lf .lf-entries{list-style:none;margin:0;padding:0;min-height:300px}
.lf .lf-entry{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;padding:12px 16px;border-bottom:1px solid var(--line);font-size:13px;line-height:1.4}
.lf .lf-mod{font-family:${MONO};font-size:11px;color:var(--brand);font-weight:700;text-transform:uppercase;letter-spacing:.08em}
.lf.lf-anim .lf-entry:first-child{animation:lf-in .5s ease both}
.lf.lf-anim .lf-node.on .lf-num{animation:lf-pulse 1.6s ease-in-out infinite}
.lf.lf-anim .lf-live i{animation:lf-blink 1.4s ease-in-out infinite}
@keyframes lf-in{from{opacity:0;transform:translateY(-10px)}to{opacity:1;transform:none}}
@keyframes lf-pulse{0%,100%{box-shadow:0 0 0 0 rgba(240,78,16,.5)}50%{box-shadow:0 0 0 8px rgba(240,78,16,0)}}
@keyframes lf-blink{0%,100%{opacity:1}50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){
.lf *{animation:none!important;transition:none!important}
}
@media (max-width:899px){
.lf .lf-grid{grid-template-columns:1fr;gap:24px}
.lf .lf-entries{min-height:0}
}
`

export default function LiveFlow() {
  const { t } = useTranslation('home')
  const { ref, active } = useStage<HTMLElement>()
  const [step, setStep] = useState(0)

  useEffect(() => {
    if (!active) return
    const id = setTimeout(() => setStep((s) => s + 1), STEP_MS)
    return () => clearTimeout(id)
  }, [active, step])

  const current = step % NODE_KEYS.length
  const first = Math.max(0, step - (MAX_ENTRIES - 1))
  const entries: number[] = []
  for (let s = step; s >= first; s--) entries.push(s)

  return (
    <section ref={ref} className={active ? 'lf lf-anim' : 'lf'} aria-label={t('flow.title')}>
      <style>{CSS}</style>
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
