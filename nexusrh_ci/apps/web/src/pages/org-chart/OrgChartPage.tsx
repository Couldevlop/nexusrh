import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Link } from 'react-router-dom'
import {
  Network, FileDown, Image as ImageIcon, Users, Building2, Search, ChevronRight,
  Plus, Minus, ZoomIn, ZoomOut, Move, UnfoldVertical, FoldVertical, ArrowUp, ArrowDown, Home, Shrink,
  AlertTriangle,
} from 'lucide-react'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import {
  fromPyramid, fromDepartment, fromEmployee, withSingleRoot, indexTree, pathTo, siblingRows,
  searchableEmployees, findEmployee, collectParentIds, leafColumns, splitChildren, defaultFolding,
  type DeptNode, type EmpNode, type Pyramid, type VNode,
} from './org-chart-tree'

type Tab = 'pyramid' | 'reporting' | 'departments'

function initials(name: string): string {
  const parts = name.split(' ').filter(Boolean)
  return (parts.slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('')) || '?'
}

const ZOOM_MIN = 0.4
const ZOOM_MAX = 1.4
const ZOOM_STEP = 0.1

// Palette par niveau hiérarchique (cf. organigramme de référence) :
// Direction → orange, N-1 → or, N-2 → bleu, N-3 → vert, N-4 → violet, puis cycle.
const LEVEL_COLORS = ['#E8590C', '#F59F00', '#4C6EF5', '#2F9E44', '#AE3EC9', '#1098AD', '#E64980', '#5C7CFA']
const levelColor = (depth: number): string => LEVEL_COLORS[depth % LEVEL_COLORS.length]!

// Requêtes de l'organigramme : toujours fraîches à l'ouverture (l'API
// reconstruit l'arbre à chaque appel ; cf. lib/org-chart-sync.ts).
const FRESH = { staleTime: 0, refetchOnMount: 'always' as const }

// ─── Téléchargement d'un export (PDF/SVG) — même structure que l'écran ──────
async function downloadExport(type: Tab, format: 'pdf' | 'svg'): Promise<void> {
  const res = format === 'pdf'
    ? await api.get(`/org-chart/export.pdf?type=${type}`, { responseType: 'blob' })
    : await api.get(`/org-chart/export.svg?type=${type}`, { responseType: 'blob' })
  const url = URL.createObjectURL(res.data as Blob)
  const a = document.createElement('a')
  a.href = url; a.download = `organigramme-${type}.${format}`
  document.body.appendChild(a); a.click(); a.remove()
  URL.revokeObjectURL(url)
}

interface TreeCtx {
  collapsed: Set<string>
  leavesHidden: Set<string>
  onShowLeaves: (id: string) => void
  highlighted: Set<string>
  targetId: string | null
  onToggle: (id: string) => void
  onFocus: (id: string) => void
  t: TFunction<'orgChart'>
}

// ─── Cartes (effet « onglet » coloré par niveau) ─────────────────────────────
function Badges({ v, color, ctx }: { v: VNode; color: string; ctx: TreeCtx }) {
  if (!v.inferred && !v.headInferred) return null
  return (
    <span className="mt-0.5 flex flex-wrap justify-center gap-1">
      {v.inferred && (
        <span className="rounded-full border border-dashed border-amber-500 px-1.5 text-[9px] font-semibold text-amber-700 dark:text-amber-400">
          {ctx.t('node.inferred')}
        </span>
      )}
      {v.headInferred && (
        <span className="rounded-full px-1.5 text-[9px] font-semibold" style={{ backgroundColor: `${color}1A`, color }}>
          {ctx.t('node.headInferred')}
        </span>
      )}
    </span>
  )
}

/** Carte d'encadrant / service / entreprise (~176 px). */
function ManagerBox({ v, color, ctx }: { v: VNode; color: string; ctx: TreeCtx }) {
  const isCollapsed = ctx.collapsed.has(v.id)
  const subtitle = v.kind === 'department'
    ? (v.subtitle ? ctx.t('node.manager', { name: v.subtitle }) : ctx.t('node.noManager'))
    : v.kind === 'company' ? ctx.t('node.company') : (v.subtitle ?? ctx.t('node.noTitle'))
  const meta = v.kind === 'employee' ? v.departmentName : null
  return (
    <div className="relative" id={`org-node-${v.id}`} data-org-card="manager">
      <div aria-hidden className="absolute -left-1 -top-1 h-full w-full rounded-lg" style={{ backgroundColor: color }} />
      <button
        type="button"
        onClick={() => ctx.onFocus(v.id)}
        title={ctx.t('controls.focusNode')}
        className={cn(
          'relative flex w-44 flex-col items-center rounded-lg border-2 bg-card px-2 py-1.5 text-center shadow-sm transition-shadow hover:shadow-md',
          ctx.highlighted.has(v.id) && 'ring-2 ring-primary ring-offset-1',
          ctx.targetId === v.id && 'ring-4',
        )}
        style={{ borderColor: color, ...(v.inferred ? { borderStyle: 'dashed' } : {}) }}
      >
        {v.kind === 'employee' ? (
          <span className="mb-0.5 flex h-7 w-7 items-center justify-center rounded-full text-[10px] font-bold"
            style={{ backgroundColor: `${color}1A`, color }}>{initials(v.name)}</span>
        ) : (
          <span className="mb-0.5 flex h-7 w-7 items-center justify-center rounded-md" style={{ backgroundColor: `${color}1A`, color }}>
            {v.kind === 'company' ? <Network className="h-4 w-4" /> : <Building2 className="h-4 w-4" />}
          </span>
        )}
        <span className="w-full truncate text-xs font-semibold text-foreground">{v.name}</span>
        <span className="w-full truncate text-[11px] text-muted-foreground">{subtitle}</span>
        {meta && <span className="w-full truncate text-[10px] font-medium" style={{ color }}>{meta}</span>}
        <Badges v={v} color={color} ctx={ctx} />
      </button>
      {v.children.length > 0 && (
        <button
          type="button"
          onClick={() => ctx.onToggle(v.id)}
          aria-expanded={!isCollapsed}
          aria-label={isCollapsed ? ctx.t('controls.expand') : ctx.t('controls.collapse')}
          className="absolute -bottom-2.5 left-1/2 z-10 flex h-5 w-5 -translate-x-1/2 items-center justify-center rounded-full border-2 bg-card shadow-sm hover:scale-110"
          style={{ borderColor: color, color }}
        >
          {isCollapsed ? <Plus className="h-3 w-3" /> : <Minus className="h-3 w-3" />}
        </button>
      )}
      {isCollapsed && v.headcount > 0 && (
        <span className="absolute -right-2 -top-2 flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[10px] font-bold text-white"
          title={ctx.t('controls.hiddenCount', { count: v.headcount })}
          style={{ backgroundColor: color }}>{v.headcount}</span>
      )}
    </div>
  )
}

/** Carte compacte d'une feuille (~160 px) : nom + poste. */
function LeafBox({ v, color, ctx }: { v: VNode; color: string; ctx: TreeCtx }) {
  return (
    <div className="relative" id={`org-node-${v.id}`} data-org-card="leaf">
      <button
        type="button"
        onClick={() => ctx.onFocus(v.id)}
        title={v.subtitle ? `${v.name} — ${v.subtitle}` : v.name}
        className={cn(
          'flex w-40 items-center gap-1.5 rounded-md border bg-card px-1.5 py-1 text-left shadow-sm hover:shadow',
          ctx.highlighted.has(v.id) && 'ring-2 ring-primary',
          ctx.targetId === v.id && 'ring-4',
        )}
        style={{ borderColor: color, borderLeftWidth: 3, ...(v.inferred ? { borderStyle: 'dashed' } : {}) }}
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[9px] font-bold"
          style={{ backgroundColor: `${color}1A`, color }}>{initials(v.name)}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[11px] font-semibold leading-tight text-foreground">{v.name}</span>
          <span className="block truncate text-[10px] leading-tight text-muted-foreground">{v.subtitle ?? ctx.t('node.noTitle')}</span>
        </span>
        {v.inferred && <span className="sr-only">{ctx.t('node.inferred')}</span>}
      </button>
    </div>
  )
}

/** Branche verticale vers un enfant (pointillée si le rattachement est déduit). */
function Drop({ inferred }: { inferred: boolean }) {
  return (
    <span
      aria-hidden
      data-testid={inferred ? 'org-link-inferred' : 'org-link'}
      className={cn('absolute left-1/2 top-0 h-4 -translate-x-1/2 border-l-2 border-border', inferred && 'border-dashed border-amber-500')}
    />
  )
}

/**
 * Équipe « feuilles » empilée en colonnes (1 à 3) sous le chef : un bus
 * vertical par colonne et un connecteur latéral par personne.
 */
function LeafGroup({ owner, leaves, depth, ctx }: { owner: VNode; leaves: VNode[]; depth: number; ctx: TreeCtx }) {
  const color = levelColor(depth)
  if (ctx.leavesHidden.has(owner.id)) {
    return (
      <button type="button" onClick={() => ctx.onShowLeaves(owner.id)}
        className="whitespace-nowrap rounded-full border-2 bg-card px-2 py-0.5 text-[11px] font-semibold shadow-sm hover:bg-accent"
        style={{ borderColor: color, color }} data-testid="org-leaves-folded">
        {ctx.t('controls.showTeam', { count: leaves.length })}
      </button>
    )
  }
  const cols = leafColumns(leaves)
  return (
    <div className="relative flex gap-2" data-testid="org-leaves">
      {cols.length === 1 && <span aria-hidden className="absolute left-2 right-1/2 top-0 h-0.5 bg-border" />}
      {cols.map((col, ci) => (
        <div key={ci} className="relative flex flex-col gap-1 pl-5 pt-2" data-testid="org-leaf-column">
          {cols.length > 1 && (
            <span aria-hidden className={cn('absolute top-0 h-0.5 bg-border', ci === cols.length - 1 ? 'left-0 w-2.5' : 'left-2 -right-2')} />
          )}
          {col.map((leaf, i) => (
            <div key={leaf.id} className="relative">
              <span aria-hidden className={cn('absolute -left-3 -top-2 w-0.5 bg-border', i === col.length - 1 ? 'h-[calc(50%+0.5rem)]' : 'bottom-0',
                leaf.inferred && 'bg-transparent border-l-2 border-dashed border-amber-500')} />
              <span aria-hidden data-testid={leaf.inferred ? 'org-link-inferred' : 'org-link'}
                className={cn('absolute -left-3 top-1/2 w-3 border-t-2 border-border', leaf.inferred && 'border-dashed border-amber-500')} />
              <LeafBox v={leaf} color={color} ctx={ctx} />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

// ─── Nœud récursif : encadrants en rangées, feuilles en colonnes ─────────────
function OrgNode({ node, depth, ctx }: { node: VNode; depth: number; ctx: TreeCtx }) {
  const color = levelColor(depth)
  if (node.children.length === 0 && depth > 0) return <LeafBox v={node} color={color} ctx={ctx} />
  const showChildren = node.children.length > 0 && !ctx.collapsed.has(node.id)
  const { managers, leaves } = splitChildren(node)
  // Une « case » par encadrant, plus une case pour l'équipe feuille.
  type Slot = { key: string; inferred: boolean; render: () => ReactNode }
  const slots: Slot[] = []
  if (leaves.length > 0) {
    slots.push({ key: `${node.id}:leaves`, inferred: false, render: () => <LeafGroup owner={node} leaves={leaves} depth={depth + 1} ctx={ctx} /> })
  }
  for (const m of managers) {
    slots.push({ key: m.id, inferred: m.inferred, render: () => <OrgNode node={m} depth={depth + 1} ctx={ctx} /> })
  }
  const rows = siblingRows(slots)
  const wrapped = rows.length > 1

  return (
    <div className="relative flex flex-col items-center">
      <ManagerBox v={node} color={color} ctx={ctx} />
      {showChildren && (
        <>
          <div className="h-4 w-0.5 bg-border" />
          {slots.length === 1 && leaves.length > 0 ? (
            // Seulement une équipe : la colonne part directement du tronc.
            <div className="relative flex flex-col items-center">{slots[0]?.render()}</div>
          ) : !wrapped ? (
            <div className="flex items-start justify-center" data-testid="org-row">
              {slots.map((slot, i) => (
                <div key={slot.key} className="relative flex flex-col items-center px-1.5 pt-4">
                  {slots.length > 1 && (
                    <span className={cn('absolute top-0 h-0.5 bg-border',
                      i === 0 ? 'left-1/2 right-0' : i === slots.length - 1 ? 'left-0 right-1/2' : 'left-0 right-0')} />
                  )}
                  <Drop inferred={slot.inferred} />
                  {slot.render()}
                </div>
              ))}
            </div>
          ) : (
            // Rangée d'encadrants trop longue : repli sur plusieurs lignes,
            // reliées par un bus vertical à gauche.
            <div className="relative flex flex-col items-start" data-testid="org-wrapped">
              <span aria-hidden className="absolute left-2 top-0 h-0.5 w-[calc(50%-0.5rem)] bg-border" />
              {rows.map((row, ri) => (
                <div key={ri} className="relative flex items-start pl-4" data-testid="org-row">
                  {ri < rows.length - 1 && <span aria-hidden className="absolute bottom-0 left-2 top-0 w-0.5 bg-border" />}
                  <span aria-hidden className="absolute left-2 top-0 h-0.5 w-2 bg-border" />
                  {row.map((slot, i) => (
                    <div key={slot.key} className="relative flex flex-col items-center px-1.5 pb-5 pt-4">
                      <span aria-hidden className={cn('absolute top-0 h-0.5 bg-border',
                        i === row.length - 1 ? 'left-0 right-1/2' : 'left-0 right-0')} />
                      <Drop inferred={slot.inferred} />
                      {slot.render()}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// ─── Données à compléter (pyramide) ──────────────────────────────────────────
function GapsPanel({ pyramid }: { pyramid: Pyramid }) {
  const { t } = useTranslation('orgChart')
  const [open, setOpen] = useState(false)
  const emps = pyramid.gaps.employeesWithoutManager
  const depts = pyramid.gaps.departmentsWithoutManager
  if (emps.length === 0 && depts.length === 0) {
    return <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">{t('gaps.none')}</p>
  }
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm dark:border-amber-800 dark:bg-amber-950/30">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
        className="flex w-full items-center gap-2 text-left font-medium text-amber-900 dark:text-amber-200">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span className="flex-1">{t('gaps.summary', { employees: emps.length, departments: depts.length })}</span>
        <ChevronRight className={cn('h-4 w-4 transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="mt-2 grid gap-4 md:grid-cols-2">
          <div>
            <p className="mb-1 text-xs font-semibold uppercase text-amber-800 dark:text-amber-300">{t('gaps.employeesTitle', { count: emps.length })}</p>
            <ul className="max-h-56 space-y-0.5 overflow-auto">
              {emps.map((g) => (
                <li key={g.id}>
                  <Link to={`/employees/${g.id}`} className="text-primary hover:underline">{g.name}</Link>
                  <span className="text-muted-foreground"> · {g.title ?? t('node.noTitle')}{g.departmentName ? ` · ${g.departmentName}` : ''}</span>
                  {g.reason === 'manager_unavailable' && <span className="text-amber-700 dark:text-amber-400"> · {t('gaps.managerUnavailable')}</span>}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className="mb-1 text-xs font-semibold uppercase text-amber-800 dark:text-amber-300">{t('gaps.departmentsTitle', { count: depts.length })}</p>
            <ul className="max-h-56 space-y-0.5 overflow-auto">
              {depts.map((d) => (
                <li key={d.id}>
                  <Link to="/settings?tab=departments" className="text-primary hover:underline">{d.name}</Link>
                  {d.inferredHeadName && <span className="text-muted-foreground"> · {t('gaps.inferredHead', { name: d.inferredHeadName })}</span>}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  )
}

export default function OrgChartPage() {
  const { t } = useTranslation('orgChart')
  const [tab, setTab] = useState<Tab>('pyramid')
  const [exporting, setExporting] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [leavesHidden, setLeavesHidden] = useState<Set<string>>(new Set())
  const [zoom, setZoom] = useState(1)
  // « Ajuster à l'écran » actif par défaut : pas de défilement horizontal à l'ouverture.
  const [fit, setFit] = useState(true)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [resizeTick, setResizeTick] = useState(0)
  const contentRef = useRef<HTMLDivElement>(null)
  const foldedFor = useRef<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [targetId, setTargetId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [notFound, setNotFound] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null)

  const pyrQ = useQuery({
    queryKey: ['org-chart', 'pyramid'],
    queryFn: async () => (await api.get('/org-chart/pyramid')).data.data as Pyramid,
    ...FRESH,
  })
  const repQ = useQuery({
    queryKey: ['org-chart', 'reporting'],
    queryFn: async () => (await api.get('/org-chart/reporting')).data.data as EmpNode[],
    enabled: tab === 'reporting',
    ...FRESH,
  })
  const deptQ = useQuery({
    queryKey: ['org-chart', 'departments'],
    queryFn: async () => (await api.get('/org-chart/departments')).data.data as DeptNode[],
    enabled: tab === 'departments',
    ...FRESH,
  })

  const active = tab === 'pyramid' ? pyrQ : tab === 'reporting' ? repQ : deptQ
  const companyName = pyrQ.data?.root.name ?? t('node.companyFallback')

  // Arbre complet, toujours à sommet unique.
  const fullRoot = useMemo<VNode | null>(() => {
    if (tab === 'pyramid') return pyrQ.data ? fromPyramid(pyrQ.data.root) : null
    if (tab === 'reporting') return withSingleRoot((repQ.data ?? []).map(fromEmployee), companyName)
    return withSingleRoot((deptQ.data ?? []).map(fromDepartment), companyName)
  }, [tab, pyrQ.data, repQ.data, deptQ.data, companyName])

  const index = useMemo(() => (fullRoot ? indexTree(fullRoot) : null), [fullRoot])

  // Repli par défaut au-delà du niveau 2, appliqué une fois par onglet (un
  // rechargement après un mouvement garde les choix de l'utilisateur).
  useEffect(() => {
    if (!fullRoot || foldedFor.current === tab) return
    foldedFor.current = tab
    const d = defaultFolding(fullRoot)
    setCollapsed(d.collapsed)
    setLeavesHidden(d.leavesHidden)
  }, [fullRoot, tab])
  // Le nœud mis au point peut disparaître après un mouvement : retour au sommet.
  const effectiveFocus = focusId && index?.byId.has(focusId) ? focusId : null
  const shownRoot = effectiveFocus && index ? index.byId.get(effectiveFocus) ?? fullRoot : fullRoot
  const breadcrumb = useMemo(
    () => (effectiveFocus && index ? pathTo(effectiveFocus, index.parentOf) : []),
    [effectiveFocus, index],
  )
  const highlighted = useMemo(
    () => new Set(targetId && index ? pathTo(targetId, index.parentOf) : []),
    [targetId, index],
  )
  const isEmpty = !active.isLoading && !active.isError && (!fullRoot || (fullRoot.kind === 'company' && fullRoot.children.length === 0))
  const allParentIds = useMemo(() => collectParentIds(shownRoot), [shownRoot])
  const anyFolded = leavesHidden.size > 0 || allParentIds.some((id) => collapsed.has(id))
  const employeesList = useMemo(() => (fullRoot ? searchableEmployees(fullRoot) : []), [fullRoot])

  const toggle = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }, [])
  const focus = useCallback((id: string | null) => {
    setFocusId(id)
    if (id) setCollapsed((prev) => { const next = new Set(prev); next.delete(id); return next })
    scrollRef.current?.scrollTo?.({ left: 0, top: 0 })
  }, [])

  const parentOfFocus = effectiveFocus && index ? index.parentOf.get(effectiveFocus) ?? null : null
  const firstChildWithTeam = shownRoot?.children.find((c) => c.children.length > 0) ?? shownRoot?.children[0] ?? null

  function switchTab(v: Tab) {
    foldedFor.current = null
    setTab(v); setCollapsed(new Set()); setLeavesHidden(new Set()); setFit(true); setFocusId(null); setTargetId(null); setNotFound(false)
  }
  const showLeaves = useCallback((id: string) => {
    setLeavesHidden((prev) => { const next = new Set(prev); next.delete(id); return next })
  }, [])
  async function handleExport(format: 'pdf' | 'svg') {
    try { setExporting(true); await downloadExport(tab, format) } finally { setExporting(false) }
  }
  function runSearch() {
    if (!fullRoot || !index) return
    const found = findEmployee(fullRoot, query)
    setNotFound(!found)
    if (!found) { setTargetId(null); return }
    const path = pathTo(found.id, index.parentOf)
    setFocusId(null)
    setCollapsed((prev) => { const next = new Set(prev); path.forEach((id) => next.delete(id)); return next })
    setLeavesHidden((prev) => { const next = new Set(prev); path.forEach((id) => next.delete(id)); return next })
    setTargetId(found.id)
  }

  // Met le salarié trouvé en vue.
  useEffect(() => {
    if (!targetId) return
    const el = document.getElementById(`org-node-${targetId}`)
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'center', inline: 'center' })
  }, [targetId, collapsed, focusId])

  // Déplacement par glisser (le schéma peut être plus large que l'écran).
  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest('button, a, input')) return
    const el = scrollRef.current
    if (!el) return
    drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop }
  }
  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const el = scrollRef.current
    if (!drag.current || !el) return
    el.scrollLeft = drag.current.left - (e.clientX - drag.current.x)
    el.scrollTop = drag.current.top - (e.clientY - drag.current.y)
  }
  const endDrag = () => { drag.current = null }

  // Mesure du schéma (taille non zoomée) et ajustement à la largeur visible.
  useLayoutEffect(() => {
    const el = contentRef.current
    const box = scrollRef.current
    if (!el || !box) return
    const w = el.scrollWidth
    const h = el.scrollHeight
    if (w !== size.w || h !== size.h) setSize({ w, h })
    if (fit && w > 0) {
      const avail = Math.max(0, box.clientWidth - 32)
      const next = Math.max(ZOOM_MIN, Math.min(1, avail > 0 ? avail / w : 1))
      if (Math.abs(next - zoom) > 0.01) setZoom(+next.toFixed(2))
    }
  }, [size.w, size.h, fit, zoom, shownRoot, collapsed, leavesHidden, resizeTick])

  // Redimensionnement de la fenêtre : on réajuste.
  useEffect(() => {
    const onResize = () => setResizeTick((x) => x + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const setManualZoom = (fn: (z: number) => number) => { setFit(false); setZoom(fn) }

  const ctx: TreeCtx = {
    collapsed, leavesHidden, onShowLeaves: showLeaves, highlighted, targetId,
    onToggle: toggle, onFocus: (id) => focus(id), t,
  }

  const TabButton = ({ value, label }: { value: Tab; label: string }) => (
    <button type="button" onClick={() => switchTab(value)}
      className={cn('rounded-lg px-3 py-1.5 text-sm font-medium transition-colors',
        tab === value ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:bg-accent')}>
      {label}
    </button>
  )
  const ctrl = 'inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-accent disabled:opacity-40'

  return (
    <div className="p-6 space-y-5">
      {/* En-tête */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary"><Network className="h-5 w-5" /></div>
          <div>
            <h1 className="text-xl font-bold">{t('title')}</h1>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" disabled={exporting || isEmpty} onClick={() => handleExport('pdf')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50">
            <FileDown className="h-4 w-4" /> {t('export.pdf')}
          </button>
          <button type="button" disabled={exporting || isEmpty} onClick={() => handleExport('svg')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-sm font-medium transition-colors hover:bg-accent disabled:opacity-50">
            <ImageIcon className="h-4 w-4" /> {t('export.svg')}
          </button>
        </div>
      </div>

      {/* Onglets + recherche */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex w-fit gap-1.5 rounded-xl border border-border bg-muted/40 p-1">
          <TabButton value="pyramid" label={t('tabs.pyramid')} />
          <TabButton value="reporting" label={t('tabs.reporting')} />
          <TabButton value="departments" label={t('tabs.departments')} />
        </div>
        {!isEmpty && employeesList.length > 0 && (
          <form className="flex items-center gap-1.5" role="search"
            onSubmit={(e) => { e.preventDefault(); runSearch() }}>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                list="org-chart-employees" value={query} aria-label={t('search.label')}
                onChange={(e) => { setQuery(e.target.value); setNotFound(false) }}
                placeholder={t('search.placeholder')}
                className="h-8 w-64 rounded-lg border border-border bg-card pl-7 pr-2 text-sm"
              />
              <datalist id="org-chart-employees">
                {employeesList.map((o) => <option key={o.id} value={o.label} />)}
              </datalist>
            </div>
            <button type="submit" className={ctrl}>{t('search.submit')}</button>
            {notFound && <span className="text-xs text-destructive">{t('search.notFound')}</span>}
          </form>
        )}
      </div>

      {tab === 'pyramid' && pyrQ.data && <GapsPanel pyramid={pyrQ.data} />}

      {/* Navigation + contrôles */}
      {!isEmpty && fullRoot && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <nav aria-label={t('nav.breadcrumb')} className="flex flex-wrap items-center gap-1 text-xs">
            <button type="button" onClick={() => focus(null)} className={cn('inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent', !effectiveFocus && 'font-semibold')}>
              <Home className="h-3.5 w-3.5" /> {fullRoot.name}
            </button>
            {breadcrumb.slice(1).map((id) => (
              <span key={id} className="inline-flex items-center gap-1">
                <ChevronRight className="h-3 w-3 text-muted-foreground" />
                <button type="button" onClick={() => focus(id)}
                  className={cn('rounded px-1.5 py-0.5 hover:bg-accent', id === effectiveFocus && 'font-semibold')}>
                  {index?.byId.get(id)?.name}
                </button>
              </span>
            ))}
          </nav>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={ctrl} disabled={!effectiveFocus}
              onClick={() => focus(parentOfFocus && parentOfFocus !== fullRoot.id ? parentOfFocus : null)}>
              <ArrowUp className="h-3.5 w-3.5" /> {t('nav.up')}
            </button>
            <button type="button" className={ctrl} disabled={!firstChildWithTeam}
              onClick={() => { if (firstChildWithTeam) focus(firstChildWithTeam.id) }}>
              <ArrowDown className="h-3.5 w-3.5" /> {t('nav.down')}
            </button>
            <button type="button" onClick={() => { setLeavesHidden(new Set()); setCollapsed(anyFolded ? new Set() : new Set(allParentIds)) }} className={ctrl}>
              {anyFolded ? <UnfoldVertical className="h-3.5 w-3.5" /> : <FoldVertical className="h-3.5 w-3.5" />}
              {anyFolded ? t('controls.expandAll') : t('controls.collapseAll')}
            </button>
            <button type="button" onClick={() => setFit(true)} aria-pressed={fit} className={cn(ctrl, fit && 'border-primary text-primary')}>
              <Shrink className="h-3.5 w-3.5" /> {t('controls.fit')}
            </button>
            <div className="flex items-center gap-0.5 rounded-lg border border-border bg-card p-0.5">
              <button type="button" onClick={() => setManualZoom((z) => Math.max(ZOOM_MIN, +(z - ZOOM_STEP).toFixed(2)))}
                disabled={zoom <= ZOOM_MIN} title={t('controls.zoomOut')} aria-label={t('controls.zoomOut')}
                className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-accent disabled:opacity-40"><ZoomOut className="h-4 w-4" /></button>
              <button type="button" onClick={() => setManualZoom(() => 1)} title={t('controls.zoomReset')}
                className="flex h-7 items-center justify-center rounded-md px-1.5 text-[11px] font-semibold tabular-nums hover:bg-accent">{Math.round(zoom * 100)}%</button>
              <button type="button" onClick={() => setManualZoom((z) => Math.min(ZOOM_MAX, +(z + ZOOM_STEP).toFixed(2)))}
                disabled={zoom >= ZOOM_MAX} title={t('controls.zoomIn')} aria-label={t('controls.zoomIn')}
                className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-accent disabled:opacity-40"><ZoomIn className="h-4 w-4" /></button>
            </div>
          </div>
        </div>
      )}

      {/* Contenu */}
      <div className="rounded-xl border border-border bg-card">
        {active.isLoading && <p className="py-10 text-center text-sm text-muted-foreground">{t('loading')}</p>}
        {active.isError && <p className="py-10 text-center text-sm text-destructive">{t('loadError')}</p>}
        {isEmpty && (
          <div className="flex flex-col items-center gap-2 py-12 text-center">
            <Users className="h-8 w-8 text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">{t('empty')}</p>
          </div>
        )}

        {!active.isLoading && !active.isError && !isEmpty && shownRoot && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 pt-3 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5"><Move className="h-3.5 w-3.5" /> {t('controls.hint')}</span>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className="inline-block h-0 w-6 border-t-2 border-border" /> {t('legend.real')}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className="inline-block h-0 w-6 border-t-2 border-dashed border-amber-500" /> {t('legend.inferred')}
              </span>
            </div>
            <div
              ref={scrollRef}
              className="max-h-[75vh] cursor-grab overflow-auto p-4 active:cursor-grabbing"
              onPointerDown={onPointerDown} onPointerMove={onPointerMove}
              onPointerUp={endDrag} onPointerLeave={endDrag}
              data-testid="org-canvas"
            >
              {/* Le cadre prend la taille ZOOMÉE : aucun défilement fantôme. */}
              <div className="relative mx-auto" style={size.w > 0 ? { width: size.w * zoom, height: size.h * zoom } : undefined}
                data-testid="org-frame" data-width={Math.round(size.w)}>
                <div ref={contentRef} className={cn('inline-flex origin-top-left items-start', size.w > 0 && 'absolute left-0 top-0')}
                  style={{ transform: `scale(${zoom})` }}>
                  <OrgNode node={shownRoot} depth={breadcrumb.length > 0 ? breadcrumb.length - 1 : 0} ctx={ctx} />
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
