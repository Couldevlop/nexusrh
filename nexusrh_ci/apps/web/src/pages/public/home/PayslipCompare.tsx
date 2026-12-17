/**
 * Bloc « Comparateur » : le même bulletin vu par un tableur (règles confondues
 * ou périmées) et par NexusRH. Une poignée glissable (role="slider", 4 à 96 %)
 * révèle l'un ou l'autre côté. Sans action du visiteur, elle oscille doucement
 * tant que le bloc est actif ; tout appui (souris, toucher, clavier) l'arrête.
 *
 * Rendu serveur : les deux côtés sont dans le HTML (côté « avant » sans net
 * chiffré). Aucune animation CSS hors classe `pc-anim` ; mouvement réduit :
 * aucune oscillation (useStage) et bloc de neutralisation dans le CSS.
 */
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatFCFA } from '@/lib/api'
import { PAYSLIP_EXAMPLE, PAYSLIP_PITFALLS } from '../home-content'
import { useStage } from './useStage'

import './PayslipCompare.css'

const MIN = 4
const MAX = 96
const STEP = 5
const SWING_MIN = 30
const SWING_MAX = 70
const TICK_MS = 50


type RowKey = 'base' | 'retirement' | 'its' | 'cmu'
const ROWS: readonly RowKey[] = ['base', 'retirement', 'its', 'cmu']

function clamp(n: number): number {
  return Math.min(MAX, Math.max(MIN, n))
}

export default function PayslipCompare() {
  const { t } = useTranslation('home')
  const { ref, active } = useStage<HTMLElement>()
  const [pos, setPos] = useState(50)
  const [touched, setTouched] = useState(false)
  const stageRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  // Oscillation douce de la poignée : seulement actif et tant que personne n'a touché.
  useEffect(() => {
    if (!active || touched) return
    let dir = 1
    const id = setInterval(() => {
      setPos((p) => {
        let next = p + dir * 0.5
        if (next >= SWING_MAX) { next = SWING_MAX; dir = -1 }
        else if (next <= SWING_MIN) { next = SWING_MIN; dir = 1 }
        return next
      })
    }, TICK_MS)
    return () => clearInterval(id)
  }, [active, touched])

  const moveTo = (clientX: number): void => {
    const el = stageRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    setPos(clamp(((clientX - rect.left) / rect.width) * 100))
  }
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    setTouched(true)
    dragging.current = true
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { /* sans effet */ }
    moveTo(e.clientX)
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (dragging.current) moveTo(e.clientX)
  }
  const onPointerUp = (): void => { dragging.current = false }
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    let next: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = Math.round(pos) + STEP
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.round(pos) - STEP
    else if (e.key === 'Home') next = MIN
    else if (e.key === 'End') next = MAX
    if (next === null) return
    e.preventDefault()
    setTouched(true)
    setPos(clamp(next))
  }

  const cur = 'FCFA'
  const rounded = Math.round(pos)
  const styleVars = { '--pc-left': `${pos}%`, '--pc-right': `${100 - pos}%` } as CSSProperties
  const beforeValue = (k: RowKey): string => {
    if (k === 'base') return formatFCFA(PAYSLIP_EXAMPLE.gross).replace(/ FCFA$/, '') + ' ' + cur
    if (k === 'retirement') return formatFCFA(PAYSLIP_PITFALLS.wrongRetirement).replace(/ FCFA$/, '') + ' ' + cur
    return t(`compare.before.values.${k}`)
  }
  const afterValue = (k: RowKey): string => formatFCFA(PAYSLIP_EXAMPLE[k === 'base' ? 'gross' : k])

  return (
    <section ref={ref} className={active ? 'pc pc-anim' : 'pc'} aria-label={t('compare.title')}>
      <div className="pc-wrap">
        <span className="pc-eyebrow">{t('compare.eyebrow')}</span>
        <h2>{t('compare.title')}</h2>
        <p className="pc-lead">{t('compare.lead')}</p>

        <div
          ref={stageRef} className="pc-stage" data-stage style={styleVars}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove}
          onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
        >
          <div className="pc-side pc-after" data-side="after">
            <h3>{t('compare.after.title')}</h3>
            {ROWS.map((k) => (
              <div className="pc-row" key={k}>
                <span>{t(`compare.after.${k}`)}</span>
                <b>{afterValue(k)}</b>
                <span className="pc-why">{t(`compare.after.why.${k}`)}</span>
              </div>
            ))}
            <div className="pc-net">
              <span>{t('compare.after.net')}</span>
              <b>{formatFCFA(PAYSLIP_EXAMPLE.net)}</b>
            </div>
            <p className="pc-why" style={{ margin: '8px 0 0', fontSize: 12 }}>{t('compare.after.why.net')}</p>
          </div>

          <div className="pc-side pc-before" data-side="before">
            <h3>{t('compare.before.title')}</h3>
            {ROWS.map((k) => (
              <div className="pc-row" key={k}>
                <span>{t(`compare.before.${k}`)}</span>
                <b>{beforeValue(k)}</b>
                <span className="pc-why">{t(`compare.before.why.${k}`)}</span>
              </div>
            ))}
            <div className="pc-net bad">
              <span>{t('compare.before.net')}</span>
              <b>{t('compare.before.values.net')}</b>
            </div>
            <p className="pc-why" style={{ margin: '8px 0 0', fontSize: 12 }}>{t('compare.before.why.net')}</p>
          </div>

          <button
            type="button" role="slider" className="pc-handle"
            aria-label={t('compare.handleLabel')}
            aria-valuemin={MIN} aria-valuemax={MAX} aria-valuenow={rounded}
            aria-orientation="horizontal"
            onKeyDown={onKeyDown}
          >
            <span className="pc-knob" aria-hidden="true">{'<>'}</span>
          </button>
        </div>
      </div>
    </section>
  )
}
