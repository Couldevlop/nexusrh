/**
 * Bloc « Le 25 du mois » : une scène de jour de paie qui bascule entre
 * « sans NexusRH » (tableur faux, messages en rafale, tampon de majoration)
 * et « avec NexusRH » (contrôles verts, 84 / 84 bulletins validés).
 *
 * Rendu serveur : tout le texte est dans le HTML, les deux vues sont présentes
 * et seule la classe `calm` change. Notifications masquées < 900 px par CSS.
 * Mouvement réduit : pas de bascule automatique, pas d'animation.
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, MessageCircle, Smartphone } from 'lucide-react'
import { useStage } from './useStage'

const WITHOUT_MS = 8000
const WITH_MS = 6500
const MESSAGE_KEYS = ['m1', 'm2', 'm3', 'm4'] as const
const CHECK_KEYS = ['c1', 'c2', 'c3', 'c4', 'c5'] as const
const ROW_KEYS = ['r1', 'r2', 'r3', 'r4'] as const
const MONO = 'ui-monospace,"JetBrains Mono",Consolas,monospace'

const CSS = `
.pds{--ink:#0F1214;--muted:#5A6672;--soft:#6B7785;--line:#E4E8EB;--brand:#C43C08;--brand2:#F04E10;--red:#B91C1C;--redbg:#FEE2E2;--ok:#15803D;--bg2:#FFF7ED;border-bottom:1px solid var(--line);color:var(--ink)}
.pds .pds-wrap{max-width:1160px;margin:0 auto;padding:60px 24px}
.pds .pds-eyebrow{display:flex;gap:12px;align-items:center;font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--brand);font-family:${MONO}}
.pds .pds-eyebrow:before{content:"";width:32px;height:3px;background:var(--brand2)}
.pds h2{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:10px 0 8px;text-wrap:balance}
.pds .pds-lead{color:var(--muted);font-size:16px;max-width:820px;line-height:1.5;margin:0}
.pds .pds-switch{display:inline-flex;margin-top:18px;border:2px solid var(--ink);border-radius:999px;padding:4px;gap:4px;background:#fff}
.pds .pds-switch button{border:0;background:transparent;border-radius:999px;padding:9px 18px;font-weight:800;font-size:13px;cursor:pointer;color:var(--ink);transition:background .3s,color .3s}
.pds .pds-switch button:focus-visible{outline:3px solid #0E7490;outline-offset:2px}
.pds .pds-switch button.on.sans{background:var(--red);color:#fff}
.pds .pds-switch button.on.avec{background:var(--ok);color:#fff}
.pds .pds-desk{position:relative;margin-top:20px;border:2px solid var(--ink);border-radius:16px;min-height:470px;overflow:hidden;background:var(--bg2);box-shadow:12px 12px 0 0 var(--brand2);transition:background .6s}
.pds .pds-desk.calm{background:#F2FBF5}
.pds .pds-clock{position:absolute;right:22px;top:18px;display:flex;gap:10px;align-items:center;font-weight:800;font-size:13px;padding:8px 14px;border-radius:999px;background:#fff;border:2px solid var(--ink);z-index:6}
.pds .pds-clock b{font-size:18px;font-family:${MONO}}
.pds.pds-anim .pds-desk:not(.calm) .pds-clock{animation:pds-throb 1s infinite}
.pds .pds-sheet{position:absolute;left:26px;top:26px;width:52%;background:#fff;border:1px solid #CBD5DD;border-radius:8px;overflow:hidden;font-size:12px;box-shadow:0 18px 40px -22px rgba(0,0,0,.4);transition:transform .7s cubic-bezier(.2,.7,.2,1),opacity .6s}
.pds .pds-sheet header{background:#1D6F42;color:#fff;padding:7px 10px;font-weight:700;font-size:11px}
.pds .pds-sheet table{border-collapse:collapse;width:100%}
.pds .pds-sheet th{background:#F1F5F9;text-align:left;font-size:11px;padding:5px 8px;border:1px solid #E2E8F0}
.pds .pds-sheet td{border:1px solid #E2E8F0;padding:6px 8px;white-space:nowrap}
.pds .pds-sheet td.n{text-align:right;font-family:${MONO}}
.pds .pds-sheet td.err{background:var(--redbg);color:var(--red);font-weight:800}
.pds.pds-anim .pds-sheet td.err{animation:pds-blink 1.2s infinite}
.pds .pds-formula{padding:6px 10px;border-bottom:1px solid #E2E8F0;font-family:${MONO};color:var(--red)}
.pds .pds-desk.calm .pds-sheet{transform:translate(-30px,40px) rotate(-6deg) scale(.86);opacity:0;pointer-events:none}
.pds .pds-notifs{position:absolute;right:22px;top:70px;width:40%;display:flex;flex-direction:column;gap:10px;z-index:5}
.pds .pds-msg{display:flex;gap:10px;align-items:flex-start;background:#fff;border-radius:12px;padding:10px 12px;font-size:13px;box-shadow:0 12px 28px -16px rgba(0,0,0,.45);border-left:4px solid #25D366}
.pds .pds-msg.alert{border-left-color:var(--red)}
.pds .pds-msg i{width:28px;height:28px;border-radius:50%;background:#E2E8F0;display:flex;align-items:center;justify-content:center;flex:none}
.pds .pds-msg small{display:block;color:var(--soft);font-size:11px}
.pds.pds-anim .pds-msg{opacity:0;transform:translateX(30px);animation:pds-in .45s cubic-bezier(.3,1.4,.5,1) forwards}
.pds .pds-desk.calm .pds-msg{opacity:0;transform:translateX(30px);animation:none;transition:opacity .4s,transform .4s;pointer-events:none}
.pds .pds-stamp{position:absolute;left:30%;bottom:34px;transform:rotate(-8deg);border:4px solid var(--red);color:var(--red);font-weight:900;font-size:22px;padding:8px 18px;border-radius:8px;letter-spacing:.06em;z-index:7;background:rgba(255,255,255,.85)}
.pds.pds-anim .pds-stamp{opacity:0;animation:pds-stamp .35s cubic-bezier(.3,1.5,.5,1) 3.6s forwards}
.pds .pds-desk.calm .pds-stamp{opacity:0!important;animation:none}
.pds .pds-calmview{position:absolute;inset:80px 26px 26px 26px;display:grid;grid-template-columns:1.1fr .9fr;gap:16px;opacity:0;transform:translateY(24px) scale(.97);transition:opacity .6s .25s,transform .6s .25s;pointer-events:none}
.pds .pds-desk.calm .pds-calmview{opacity:1;transform:none;pointer-events:auto}
.pds .pds-panel{background:#fff;border:1px solid var(--line);border-radius:12px;padding:16px;box-shadow:0 12px 30px -20px rgba(0,0,0,.35)}
.pds .pds-panel h4{margin:0 0 10px;font-size:13px}
.pds .pds-check{display:flex;justify-content:space-between;align-items:center;padding:9px 0;border-bottom:1px dashed var(--line);font-size:13px}
.pds .pds-check b{color:var(--ok);display:inline-flex}
.pds.pds-anim .pds-desk.calm .pds-check{opacity:0;animation:pds-up .4s ease forwards}
.pds .pds-ring{display:flex;align-items:center;gap:16px}
.pds .pds-ring svg{width:110px;height:110px;transform:rotate(-90deg);flex:none}
.pds .pds-ring circle{fill:none;stroke-width:12}
.pds .pds-ring .bg{stroke:#E8EEF1}
.pds .pds-ring .fg{stroke:var(--ok);stroke-linecap:round;stroke-dasharray:302;stroke-dashoffset:302;transition:stroke-dashoffset 1.4s cubic-bezier(.2,.7,.2,1) .5s}
.pds .pds-desk.calm .pds-ring .fg{stroke-dashoffset:0}
.pds .pds-ring strong{font-size:22px;font-family:${MONO}}
.pds .pds-ring span{display:block;font-size:12px;color:var(--muted)}
.pds .pds-self{margin-top:12px;font-size:12px;color:var(--muted);display:flex;gap:8px;align-items:center}
@keyframes pds-throb{50%{transform:scale(1.06)}}
@keyframes pds-blink{50%{background:#fff}}
@keyframes pds-in{to{opacity:1;transform:none}}
@keyframes pds-up{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes pds-stamp{from{opacity:0;transform:rotate(-8deg) scale(2.2)}to{opacity:1;transform:rotate(-8deg) scale(1)}}
@media (prefers-reduced-motion:reduce){
.pds.pds-anim .pds-desk:not(.calm) .pds-clock,.pds.pds-anim .pds-sheet td.err,.pds.pds-anim .pds-stamp{animation:none}
.pds.pds-anim .pds-msg{opacity:1;transform:none;animation:none}
.pds.pds-anim .pds-stamp{opacity:1}
.pds.pds-anim .pds-desk.calm .pds-check{opacity:1;animation:none}
.pds .pds-desk,.pds .pds-sheet,.pds .pds-calmview,.pds .pds-ring .fg{transition:none}
}
.pds.pds-paused,.pds.pds-paused *,.pds.pds-paused *::before,.pds.pds-paused *::after{animation-play-state:paused !important}
@media (max-width:899px){
.pds .pds-sheet{width:90%}
.pds .pds-notifs{display:none}
.pds .pds-calmview{grid-template-columns:1fr;overflow:auto}
}
`

export default function PayDayScene() {
  const { t } = useTranslation('home')
  const { ref, active, reducedMotion } = useStage<HTMLElement>()
  const [calm, setCalm] = useState(false)
  const [auto, setAuto] = useState(true)

  useEffect(() => {
    if (!active || !auto) return
    const id = setTimeout(() => setCalm((c) => !c), calm ? WITH_MS : WITHOUT_MS)
    return () => clearTimeout(id)
  }, [active, auto, calm])

  const force = (v: boolean): void => { setAuto(false); setCalm(v) }
  const rootClass = ['pds', reducedMotion ? '' : 'pds-anim', active ? '' : 'pds-paused'].filter(Boolean).join(' ')

  return (
    <section ref={ref} className={rootClass} aria-label={t('payday.title')}>
      <style>{CSS}</style>
      <div className="pds-wrap">
        <span className="pds-eyebrow">{t('payday.eyebrow')}</span>
        <h2>{t('payday.title')}</h2>
        <p className="pds-lead">{t('payday.lead')}</p>

        <div className="pds-switch" role="group" aria-label={t('payday.switchLabel')}>
          <button type="button" className={`sans${calm ? '' : ' on'}`} aria-pressed={!calm} onClick={() => force(false)}>
            {t('payday.without')}
          </button>
          <button type="button" className={`avec${calm ? ' on' : ''}`} aria-pressed={calm} onClick={() => force(true)}>
            {t('payday.with')}
          </button>
        </div>

        <div className={`pds-desk${calm ? ' calm' : ''}`}>
          <div className="pds-clock" aria-live="polite">
            <span>{t('payday.clock.label')}</span>
            <b>{calm ? t('payday.calm.ready') : t('payday.clock.value')}</b>
          </div>

          <div className="pds-sheet" aria-hidden={calm}>
            <header>{t('payday.sheet.file')}</header>
            <div className="pds-formula">{t('payday.sheet.formula')}</div>
            <table>
              <thead>
                <tr>
                  <th>{t('payday.sheet.cols.employee')}</th>
                  <th>{t('payday.sheet.cols.gross')}</th>
                  <th>{t('payday.sheet.cols.cnps')}</th>
                  <th>{t('payday.sheet.cols.its')}</th>
                </tr>
              </thead>
              <tbody>
                {ROW_KEYS.map((r) => {
                  const cells = [
                    t(`payday.sheet.rows.${r}.gross`),
                    t(`payday.sheet.rows.${r}.cnps`),
                    t(`payday.sheet.rows.${r}.its`),
                  ]
                  return (
                    <tr key={r}>
                      <td>{t(`payday.sheet.rows.${r}.name`)}</td>
                      {cells.map((c, i) => (
                        <td key={i} className={c.startsWith('#') || c.replace(/\D/g, '') === '4410' ? 'n err' : 'n'}>{c}</td>
                      ))}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="pds-notifs">
            {MESSAGE_KEYS.map((m, i) => (
              <div
                key={m} className={`pds-msg${m === 'm4' ? ' alert' : ''}`}
                style={{ animationDelay: `${0.6 + i * 0.7}s` }}
              >
                <i aria-hidden="true">{m === 'm4' ? <Smartphone size={14} /> : <MessageCircle size={14} />}</i>
                <div>
                  <b>{t(`payday.messages.${m}.author`)}</b> {t(`payday.messages.${m}.text`)}
                  <small>{t(`payday.messages.${m}.meta`)}</small>
                </div>
              </div>
            ))}
          </div>

          <div className="pds-stamp" aria-hidden="true">{t('payday.stamp')}</div>

          <div className="pds-calmview" aria-hidden={!calm}>
            <div className="pds-panel">
              <h4>{t('payday.calm.checksTitle')}</h4>
              {CHECK_KEYS.map((c, i) => (
                <div key={c} className="pds-check" style={{ animationDelay: `${0.4 + i * 0.25}s` }}>
                  <span>{t(`payday.calm.checks.${c}`)}</span>
                  <b aria-hidden="true"><Check size={16} /></b>
                </div>
              ))}
            </div>
            <div className="pds-panel">
              <h4>{t('payday.calm.progressTitle')}</h4>
              <div className="pds-ring">
                <svg viewBox="0 0 110 110" aria-hidden="true" focusable="false">
                  <circle className="bg" cx="55" cy="55" r="48" />
                  <circle className="fg" cx="55" cy="55" r="48" />
                </svg>
                <div>
                  <strong>{t('payday.calm.done')}</strong>
                  <span>{t('payday.calm.doneLabel')}</span>
                </div>
              </div>
              <div className="pds-self">
                <Smartphone size={16} aria-hidden="true" />
                <span>{t('payday.calm.self')}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
