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

import './PayDayScene.css'

const WITHOUT_MS = 8000
const WITH_MS = 6500
const MESSAGE_KEYS = ['m1', 'm2', 'm3', 'm4'] as const
const CHECK_KEYS = ['c1', 'c2', 'c3', 'c4', 'c5'] as const
const ROW_KEYS = ['r1', 'r2', 'r3', 'r4'] as const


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
          <div className="pds-clock">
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
