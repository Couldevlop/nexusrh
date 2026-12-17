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

const MIN = 4
const MAX = 96
const STEP = 5
const SWING_MIN = 30
const SWING_MAX = 70
const TICK_MS = 50
const MONO = 'ui-monospace,"JetBrains Mono",Consolas,monospace'

const CSS = `
.pc{--ink:#0F1214;--muted:#5A6672;--line:#E4E8EB;--brand:#C43C08;--brand2:#F04E10;--ok:#15803D;--bg2:#FFF7ED;border-bottom:1px solid var(--line);color:var(--ink)}
.pc .pc-wrap{max-width:1120px;margin:0 auto;padding:60px 24px}
.pc .pc-eyebrow{display:flex;gap:12px;align-items:center;font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--brand);font-family:${MONO}}
.pc .pc-eyebrow:before{content:"";width:32px;height:3px;background:var(--brand2)}
.pc h2{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:10px 0 8px;text-wrap:balance}
.pc .pc-lead{color:var(--muted);font-size:16px;max-width:820px;line-height:1.5;margin:0 0 28px}
.pc .pc-stage{position:relative;max-width:760px;margin:0 auto;border:2px solid var(--ink);border-radius:14px;overflow:hidden;box-shadow:10px 10px 0 0 var(--brand2);touch-action:pan-y;user-select:none;background:#fff}
.pc .pc-side{padding:26px 28px 30px}
.pc .pc-side h3{margin:0 0 14px;font-size:16px}
.pc .pc-after{background:var(--bg2)}
.pc .pc-before{position:absolute;inset:0;background:#F1F5F9;clip-path:inset(0 var(--pc-right,50%) 0 0)}
.pc .pc-row{display:grid;grid-template-columns:1fr auto;gap:2px 12px;padding:10px 0;border-bottom:1px dashed var(--line);font-size:14px}
.pc .pc-row b{font-family:${MONO};text-align:right}
.pc .pc-why{grid-column:1/-1;font-size:12px;color:var(--muted)}
.pc .pc-before .pc-why{color:#B91C1C}
.pc .pc-after .pc-why{color:var(--ok)}
.pc .pc-before .pc-row b{color:#B91C1C}
.pc .pc-net{display:flex;justify-content:space-between;margin-top:14px;padding:12px 14px;border-radius:8px;background:var(--ink);color:#fff;font-weight:700}
.pc .pc-net.bad{background:#7F1D1D}
.pc .pc-handle{position:absolute;top:0;bottom:0;left:var(--pc-left,50%);width:44px;margin-left:-22px;cursor:ew-resize;display:flex;align-items:center;justify-content:center;background:transparent;border:0;padding:0}
.pc .pc-handle:before{content:"";position:absolute;top:0;bottom:0;left:50%;width:3px;margin-left:-1.5px;background:var(--brand2)}
.pc .pc-knob{position:relative;width:34px;height:34px;border-radius:50%;background:var(--brand2);border:3px solid #fff;box-shadow:0 2px 8px rgba(15,18,20,.4);color:#fff;font-size:13px;font-weight:800;display:flex;align-items:center;justify-content:center}
.pc .pc-handle:focus-visible{outline:3px solid #0E7490;outline-offset:-3px}
.pc.pc-anim .pc-knob{animation:pc-pulse 2.4s ease-in-out infinite}
@keyframes pc-pulse{0%,100%{box-shadow:0 2px 8px rgba(15,18,20,.4),0 0 0 0 rgba(240,78,16,.5)}50%{box-shadow:0 2px 8px rgba(15,18,20,.4),0 0 0 10px rgba(240,78,16,0)}}
@media (prefers-reduced-motion:reduce){
.pc *{animation:none!important;transition:none!important}
}
@media (max-width:599px){
.pc .pc-side{padding:20px 16px 24px}
.pc h2{font-size:28px}
}
`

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
      <style>{CSS}</style>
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
