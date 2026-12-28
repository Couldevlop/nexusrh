import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, useRef, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '@/lib/api'
import { apiErrorMessage } from '@/lib/signed-contracts'
import { useAuthStore } from '@/stores/authStore'
import {
  Receipt, Upload, RefreshCw, Save, CheckCircle2, GripVertical, Eye, Globe, ChevronUp, ChevronDown, Image as ImageIcon,
} from 'lucide-react'

// ── Modèle ────────────────────────────────────────────────────────────────────
interface Block { id: string; enabled: boolean; text?: string }
interface ScopeCfg {
  accentColor: string | null; logoAssetId: string | null
  showBaseColumn: boolean; showCodeColumn: boolean
  showEmployerCost: boolean; showAnnualCumuls: boolean
  footerText: string | null; blocks: Block[]
  // null = tableau standard (colonnes Base et Code selon les deux réglages ci-dessus).
  columns: Column[] | null
  tableStyle: string; headerStyle: string; logoPosition: string; textSize: string; cumulsLayout: string
  lineLabels: Record<string, string>
  showEmployeeDetails: boolean; showSubtotals: boolean
}
interface Rubric { code: string; label: string }
interface ApiResp {
  multiCountry: boolean; countries: string[]; defaultCountry: string
  defaultAccent: string; assetBase: string
  // Mois d'effet du modèle courant, et premier mois autorisé pour un nouveau
  // modèle (null = aucune paie clôturée : le modèle vaut pour tous les mois).
  effectiveFrom: string | null; minEffectiveMonth: string | null
  rubrics?: Rubric[]
  config: Partial<ScopeCfg> & { byCountry?: Record<string, Partial<ScopeCfg>> }
}

// Catalogue des blocs. `locked` = bloc légal obligatoire (non désactivable).
const BLOCKS: Record<string, { locked?: boolean; hasText?: boolean }> = {
  identity: { locked: true }, table: { locked: true }, recap: { locked: true }, net: { locked: true },
  employerCost: {}, payment: {}, cumuls: {}, freeText: { hasText: true }, leave: {}, signature: {},
}
// Mêmes valeurs que l'API (payslip-template.service.ts), la première est le défaut.
const COLUMNS = [
  'code', 'label', 'quantity', 'base', 'rate', 'gain', 'deduction', 'employerRate', 'employer', 'cumul',
] as const
type Column = typeof COLUMNS[number]
const LOCKED_COLUMNS: readonly Column[] = ['label', 'gain', 'deduction']
const STYLE_OPTIONS = {
  tableStyle: ['standard', 'striped', 'grid', 'plain'],
  headerStyle: ['solid', 'light'],
  logoPosition: ['left', 'right'],
  textSize: ['normal', 'small', 'large'],
  cumulsLayout: ['rows', 'columns'],
} as const
type StyleKey = keyof typeof STYLE_OPTIONS
const STYLE_KEYS = Object.keys(STYLE_OPTIONS) as StyleKey[]

function shownColumns(s: ScopeCfg): Column[] {
  return s.columns ?? COLUMNS.filter(c => LOCKED_COLUMNS.includes(c)
    || (c === 'code' && s.showCodeColumn) || (c === 'base' && s.showBaseColumn))
}
const TOGGLES = ['showEmployeeDetails', 'showSubtotals'] as const

/**
 * Modèles prêts à l'emploi : présentation seulement. Logo, couleur, mentions,
 * intitulés et ordre des blocs du client ne sont jamais touchés.
 */
interface Preset {
  scope: Pick<ScopeCfg, 'columns' | 'tableStyle' | 'headerStyle' | 'textSize' | 'cumulsLayout' | typeof TOGGLES[number]>
  blocks: Record<string, boolean>
}
const PRESETS: Record<'standard' | 'detailed' | 'coded' | 'twoSided', Preset> = {
  standard: {
    scope: { columns: null, tableStyle: 'standard', headerStyle: 'solid', textSize: 'normal', cumulsLayout: 'rows', showEmployeeDetails: false, showSubtotals: false },
    blocks: { leave: false, signature: false },
  },
  detailed: {
    scope: {
      columns: ['label', 'base', 'rate', 'gain', 'deduction', 'cumul'],
      tableStyle: 'grid', headerStyle: 'light', textSize: 'normal', cumulsLayout: 'columns', showEmployeeDetails: true, showSubtotals: true,
    },
    blocks: { leave: false, signature: true },
  },
  coded: {
    scope: {
      columns: ['code', 'label', 'quantity', 'base', 'rate', 'deduction', 'gain'],
      tableStyle: 'plain', headerStyle: 'light', textSize: 'normal', cumulsLayout: 'columns', showEmployeeDetails: true, showSubtotals: true,
    },
    blocks: { leave: true, signature: false },
  },
  twoSided: {
    scope: {
      columns: ['label', 'base', 'employerRate', 'employer', 'rate', 'deduction', 'gain'],
      tableStyle: 'grid', headerStyle: 'light', textSize: 'normal', cumulsLayout: 'rows', showEmployeeDetails: false, showSubtotals: true,
    },
    blocks: { leave: false, signature: false },
  },
}
const PRESET_KEYS = Object.keys(PRESETS) as Array<keyof typeof PRESETS>

const DEFAULT_BLOCKS: Block[] = [
  { id: 'identity', enabled: true }, { id: 'table', enabled: true },
  { id: 'recap', enabled: true }, { id: 'net', enabled: true },
  { id: 'employerCost', enabled: true }, { id: 'payment', enabled: true },
  { id: 'cumuls', enabled: true }, { id: 'freeText', enabled: false, text: '' },
  { id: 'leave', enabled: false }, { id: 'signature', enabled: false },
]

function normalizeScope(s: Partial<ScopeCfg> | undefined, defaultAccent: string): ScopeCfg {
  const blocks = Array.isArray(s?.blocks) && s!.blocks!.length
    ? (s!.blocks as Block[]).map(b => ({ ...b, enabled: BLOCKS[b.id]?.locked ? true : b.enabled }))
    : DEFAULT_BLOCKS.map(b => ({ ...b }))
  // Garantit la présence de tous les blocs du catalogue (les nouveaux en queue).
  for (const id of Object.keys(BLOCKS)) {
    if (!blocks.some(b => b.id === id)) blocks.push({ id, enabled: !!BLOCKS[id]?.locked, text: BLOCKS[id]?.hasText ? '' : undefined })
  }
  return {
    accentColor: s?.accentColor ?? defaultAccent,
    logoAssetId: s?.logoAssetId ?? null,
    showBaseColumn: s?.showBaseColumn !== false,
    showCodeColumn: s?.showCodeColumn !== false,
    showEmployerCost: s?.showEmployerCost !== false,
    showAnnualCumuls: s?.showAnnualCumuls !== false,
    footerText: s?.footerText ?? null,
    blocks,
    columns: s?.columns?.length ? s.columns : null,
    tableStyle: s?.tableStyle ?? STYLE_OPTIONS.tableStyle[0],
    headerStyle: s?.headerStyle ?? STYLE_OPTIONS.headerStyle[0],
    logoPosition: s?.logoPosition ?? STYLE_OPTIONS.logoPosition[0],
    textSize: s?.textSize ?? STYLE_OPTIONS.textSize[0],
    cumulsLayout: s?.cumulsLayout ?? STYLE_OPTIONS.cumulsLayout[0],
    lineLabels: s?.lineLabels ?? {},
    showEmployeeDetails: s?.showEmployeeDetails === true,
    showSubtotals: s?.showSubtotals === true,
  }
}

export default function PayslipBuilder() {
  const { t } = useTranslation('settings')
  const qc = useQueryClient()
  const role = useAuthStore(s => s.user?.role ?? '')
  const canEdit = role === 'admin'

  const { data: resp } = useQuery<{ data: ApiResp }>({
    queryKey: ['settings-payslip-template'],
    queryFn: () => api.get('/settings/payslip-template').then(r => r.data),
  })

  const [model, setModel] = useState<{ group: ScopeCfg; byCountry: Record<string, ScopeCfg> } | null>(null)
  const [scope, setScope] = useState('group')
  const [uploading, setUploading] = useState(false)
  const [saved, setSaved] = useState(false)
  // Mois d'effet choisi ; null = valeur proposée par défaut.
  const [chosenMonth, setChosenMonth] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const dragIndex = useRef<number | null>(null)

  // Initialise le modèle au chargement.
  useEffect(() => {
    if (!resp?.data || model) return
    const d = resp.data
    const byCountry: Record<string, ScopeCfg> = {}
    for (const [c, sc] of Object.entries(d.config.byCountry ?? {})) byCountry[c] = normalizeScope(sc, d.defaultAccent)
    setModel({ group: normalizeScope(d.config, d.defaultAccent), byCountry })
  }, [resp, model])

  const meta = resp?.data
  const minMonth = meta?.minEffectiveMonth ?? null
  // Un mois d'effet déjà programmé est conservé, sinon premier mois non clôturé.
  const effectiveMonth = chosenMonth
    ?? (minMonth && meta?.effectiveFrom && meta.effectiveFrom > minMonth ? meta.effectiveFrom : minMonth)
  const active: ScopeCfg | undefined = !model ? undefined : scope === 'group' ? model.group : model.byCountry[scope]

  function patch(p: Partial<ScopeCfg>) {
    setModel(m => {
      if (!m) return m
      if (scope === 'group') return { ...m, group: { ...m.group, ...p } }
      const base = m.byCountry[scope] ?? { ...m.group, blocks: m.group.blocks.map(b => ({ ...b })) }
      return { ...m, byCountry: { ...m.byCountry, [scope]: { ...base, ...p } } }
    })
  }
  function selectScope(s: string) {
    // À l'ouverture d'un pays sans modèle, on l'initialise depuis le Groupe.
    if (s !== 'group') {
      setModel(m => (m && !m.byCountry[s])
        ? { ...m, byCountry: { ...m.byCountry, [s]: { ...m.group, blocks: m.group.blocks.map(b => ({ ...b })) } } } : m)
    }
    setScope(s)
  }

  // Aperçu PDF live (debounce) du scope courant.
  useEffect(() => {
    if (!active) return
    let cancelled = false
    // Toutes les erreurs sont captées dans la fonction (aperçu best-effort) :
    // la promesse ne peut pas être rejetée, d'où le `void`.
    const renderPreview = async () => {
      setPreviewing(true)
      try {
        const res = await api.post('/settings/payslip-template/preview', {
          ...active,
          ...(scope === 'group' ? {} : { country: scope }),
        }, { responseType: 'blob' })
        if (cancelled) return
        const url = URL.createObjectURL(res.data as Blob)
        setPreviewUrl(prev => { if (prev) URL.revokeObjectURL(prev); return url })
      } catch { /* aperçu best-effort */ } finally { if (!cancelled) setPreviewing(false) }
    }
    const handle = setTimeout(() => { void renderPreview() }, 600)
    return () => { cancelled = true; clearTimeout(handle) }
  }, [active, scope])

  const saveMut = useMutation({
    mutationFn: async () => {
      if (!model) return
      const body: Record<string, unknown> = { ...model.group }
      if (meta?.multiCountry && Object.keys(model.byCountry).length) body.byCountry = model.byCountry
      if (minMonth && effectiveMonth) body.effectiveMonth = effectiveMonth
      await api.put('/settings/payslip-template', body)
    },
    // Même en échec : le mois autorisé a pu changer (paie clôturée entre-temps).
    onError: () => { void qc.invalidateQueries({ queryKey: ['settings-payslip-template'] }) },
    onSuccess: () => { setSaved(true); setTimeout(() => setSaved(false), 2500); void qc.invalidateQueries({ queryKey: ['settings-payslip-template'] }) },
  })

  async function handleLogo(e: React.ChangeEvent<HTMLInputElement>) {
    // Élément capturé AVANT l'await : c'est lui qu'on remet à zéro ensuite.
    const input = e.target
    const file = input.files?.[0]
    if (!file) return
    setUploading(true)
    try {
      const fd = new FormData(); fd.append('file', file)
      const res = await api.post('/settings/payslip-template/logo', fd, { headers: { 'Content-Type': 'multipart/form-data' } })
      patch({ logoAssetId: (res.data as { data: { logoAssetId: string } }).data.logoAssetId })
    } finally { setUploading(false); input.value = '' }
  }

  // Réordonnancement par glisser-déposer (setData obligatoire Firefox ; pas de
  // setState dans dragStart pour ne pas avorter le drag sous Chromium).
  function onDrop(toIdx: number) {
    const from = dragIndex.current
    dragIndex.current = null
    if (from == null || from === toIdx || !active) return
    const blocks = active.blocks.slice()
    const [moved] = blocks.splice(from, 1)
    if (!moved) return
    blocks.splice(toIdx, 0, moved)
    patch({ blocks })
  }
  function toggleBlock(idx: number, on: boolean) {
    const blocks = active!.blocks.slice()
    const b = blocks[idx]; if (!b) return
    blocks[idx] = { ...b, enabled: on }; patch({ blocks })
  }
  function setBlockText(idx: number, text: string) {
    const blocks = active!.blocks.slice()
    const b = blocks[idx]; if (!b) return
    blocks[idx] = { ...b, text }; patch({ blocks })
  }

  function setColumn(c: Column, on: boolean) {
    const cur = shownColumns(active!)
    // Le taux patronal va toujours avec le montant patronal.
    if (on) patch({ columns: [...cur, c, ...(c === 'employerRate' && !cur.includes('employer') ? ['employer' as const] : [])] })
    else patch({ columns: cur.filter(x => x !== c && !(c === 'employer' && x === 'employerRate')) })
  }
  function applyPreset(k: keyof typeof PRESETS) {
    const { scope: look, blocks } = PRESETS[k]
    patch({ ...look, blocks: active!.blocks.map(b => ({ ...b, enabled: blocks[b.id] ?? b.enabled })) })
  }
  function moveColumn(c: Column, delta: -1 | 1) {
    const cols = [...shownColumns(active!)]
    const i = cols.indexOf(c), j = i + delta
    const other = cols[j]
    if (!other) return
    cols[j] = c; cols[i] = other
    patch({ columns: cols })
  }
  function setLineLabel(code: string, value: string) {
    const { [code]: _old, ...rest } = active!.lineLabels
    patch({ lineLabels: value.trim() ? { ...rest, [code]: value } : rest })
  }

  if (!model || !active || !meta) return <div className="p-6 text-sm text-muted-foreground">{t('loading', 'Chargement…')}</div>

  const columns = shownColumns(active)
  const known = meta.rubrics ?? []
  // Un intitulé déjà choisi reste modifiable même si sa rubrique n'est plus active.
  const rubrics: Rubric[] = [...known, ...Object.keys(active.lineLabels)
    .filter(code => !known.some(r => r.code === code)).map(code => ({ code, label: code }))]
  const logoUrl = active.logoAssetId ? `${meta.assetBase}${active.logoAssetId}` : null

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center gap-2">
        <Receipt className="h-5 w-5 text-primary" />
        <div>
          <h2 className="font-semibold">{t('payslipTemplate.title', 'Constructeur de bulletin')}</h2>
          <p className="text-xs text-muted-foreground">{t('payslipTemplate.subtitle', 'Assemblez le bulletin : glissez les blocs, activez/désactivez, personnalisez le logo et les couleurs. Aperçu en direct.')}</p>
        </div>
      </div>

      {/* Portée : Groupe + pays (auto-détecté). Masqué si mono-pays. */}
      {meta.multiCountry && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/30 p-2">
          <span className="flex items-center gap-1 px-2 text-xs font-medium text-muted-foreground"><Globe className="h-3.5 w-3.5" /> {t('payslipTemplate.scope', 'Portée')}</span>
          {['group', ...meta.countries].map(s => (
            <button key={s} onClick={() => selectScope(s)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium ${scope === s ? 'bg-card shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
              {s === 'group' ? t('payslipTemplate.scopeGroup', 'Groupe') : s}
            </button>
          ))}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Colonne édition */}
        <div className="space-y-4">
          {/* Modèles prêts à l'emploi */}
          {canEdit && (
            <div className="rounded-xl border border-border bg-card p-4">
              <h3 className="text-sm font-semibold">{t('payslipTemplate.presets', 'Partir d\'un modèle prêt à l\'emploi')}</h3>
              <p className="mb-2 text-xs text-muted-foreground">{t('payslipTemplate.presetsHint', '')}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {PRESET_KEYS.map(k => (
                  <button key={k} type="button" onClick={() => applyPreset(k)}
                    className="rounded-lg border border-border bg-background px-3 py-2 text-left hover:bg-accent">
                    <span className="block text-sm font-medium">{t(`payslipTemplate.preset.${k}.title`)}</span>
                    <span className="block text-xs text-muted-foreground">{t(`payslipTemplate.preset.${k}.desc`)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Blocs */}
          <div className="rounded-xl border border-border bg-card p-4">
            <h3 className="mb-2 text-sm font-semibold">{t('payslipTemplate.blocks', 'Blocs du bulletin (glisser pour réordonner)')}</h3>
            <ul className="space-y-1.5">
              {active.blocks.map((b, idx) => {
                const meta2 = BLOCKS[b.id] ?? {}
                return (
                  <li key={b.id}
                    draggable={canEdit}
                    onDragStart={e => { dragIndex.current = idx; e.dataTransfer.setData('text/plain', String(idx)); e.dataTransfer.effectAllowed = 'move' }}
                    onDragOver={e => e.preventDefault()}
                    onDrop={() => onDrop(idx)}
                    className="rounded-lg border border-border bg-background px-3 py-2">
                    <div className="flex items-center gap-2">
                      <GripVertical className={`h-4 w-4 shrink-0 ${canEdit ? 'cursor-grab text-muted-foreground' : 'text-muted'}`} />
                      <span className="flex-1 text-sm">{t(`payslipTemplate.block.${b.id}`, b.id)}</span>
                      {meta2.locked
                        ? <span className="rounded bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">{t('payslipTemplate.required', 'obligatoire')}</span>
                        : <input type="checkbox" disabled={!canEdit} checked={b.enabled} onChange={e => toggleBlock(idx, e.target.checked)} className="h-4 w-4 accent-primary" />}
                    </div>
                    {meta2.hasText && b.enabled && (
                      <textarea disabled={!canEdit} rows={2} maxLength={2000} value={b.text ?? ''}
                        onChange={e => setBlockText(idx, e.target.value)}
                        placeholder={t('payslipTemplate.freeTextPlaceholder', 'Texte libre (mention, message RH…)')}
                        className="mt-2 w-full rounded-md border border-input bg-background px-2 py-1.5 text-xs outline-none focus:ring-1 focus:ring-ring" />
                    )}
                  </li>
                )
              })}
            </ul>
          </div>

          {/* Logo + couleur + colonnes + pied de page */}
          <div className="rounded-xl border border-border bg-card p-4 space-y-3">
            <div className="flex items-center gap-3">
              {logoUrl
                ? <img src={logoUrl} alt="logo" className="h-12 max-w-[140px] rounded border border-border bg-white object-contain p-1" />
                : <div className="flex h-12 w-12 items-center justify-center rounded border border-dashed border-border text-muted-foreground"><ImageIcon className="h-5 w-5" /></div>}
              {canEdit && (
                <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-sm hover:bg-accent">
                  {uploading ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                  {t('payslipTemplate.uploadLogo', 'Logo (PNG/JPEG)')}
                  <input type="file" accept="image/png,image/jpeg" onChange={handleLogo} className="hidden" />
                </label>
              )}
              {logoUrl && canEdit && (
                <button onClick={() => patch({ logoAssetId: null })} className="text-xs text-muted-foreground underline">{t('payslipTemplate.removeLogo', 'Retirer')}</button>
              )}
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm">{t('payslipTemplate.accentColor', 'Couleur d\'accent')}</span>
              <input type="color" disabled={!canEdit} value={active.accentColor || '#E85D04'} onChange={e => patch({ accentColor: e.target.value })} className="h-8 w-14 rounded border border-border" />
            </div>
            {STYLE_KEYS.map(k => (
              <label key={k} className="flex items-center justify-between gap-3 text-sm">
                {t(`payslipTemplate.${k}.title`)}
                <select disabled={!canEdit} value={active[k]} onChange={e => patch({ [k]: e.target.value })}
                  className="rounded-lg border border-input bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring">
                  {STYLE_OPTIONS[k].map(v => <option key={v} value={v}>{t(`payslipTemplate.${k}.${v}`)}</option>)}
                </select>
              </label>
            ))}
            {TOGGLES.map(k => (
              <label key={k} className="flex items-center justify-between gap-3 text-sm">
                {t(`payslipTemplate.${k}`)}
                <input type="checkbox" disabled={!canEdit} checked={active[k]} onChange={e => patch({ [k]: e.target.checked })} className="h-4 w-4 accent-primary" />
              </label>
            ))}
            <div>
              <label className="mb-1 block text-sm font-medium">{t('payslipTemplate.footerText', 'Mention de pied de page')}</label>
              <textarea disabled={!canEdit} rows={2} maxLength={400} value={active.footerText ?? ''}
                onChange={e => patch({ footerText: e.target.value || null })}
                placeholder={t('payslipTemplate.footerPlaceholder', 'Vide = mention légale par défaut du pays.')}
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring" />
            </div>
          </div>

          {/* Colonnes du tableau */}
          <div className="rounded-xl border border-border bg-card p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t('payslipTemplate.columns', 'Colonnes du tableau')}</h3>
              {canEdit && active.columns && (
                <button type="button" onClick={() => patch({ columns: null })} className="text-xs text-muted-foreground underline">
                  {t('payslipTemplate.columnsReset', 'Revenir au tableau standard')}
                </button>
              )}
            </div>
            <ul className="space-y-1">
              {[...columns, ...COLUMNS.filter(c => !columns.includes(c))].map(c => {
                const pos = columns.indexOf(c)
                const name = t(`payslipTemplate.column.${c}`)
                return (
                  <li key={c} className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-1.5 text-sm">
                    <label className="flex flex-1 items-center gap-2">
                      <input type="checkbox" checked={pos >= 0} disabled={!canEdit || LOCKED_COLUMNS.includes(c)}
                        onChange={e => setColumn(c, e.target.checked)} className="h-4 w-4 accent-primary" />
                      {name}
                    </label>
                    {canEdit && pos >= 0 && ([-1, 1] as const).map(d => (
                      <button key={d} type="button" onClick={() => moveColumn(c, d)}
                        disabled={d < 0 ? pos === 0 : pos === columns.length - 1}
                        aria-label={`${d < 0 ? t('payslipTemplate.moveUp', 'Monter') : t('payslipTemplate.moveDown', 'Descendre')} : ${name}`}
                        className="rounded p-1 text-muted-foreground hover:text-foreground disabled:opacity-30">
                        {d < 0 ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                      </button>
                    ))}
                  </li>
                )
              })}
            </ul>
            <p className="mt-2 text-xs text-muted-foreground">{t('payslipTemplate.columnsHint', '')}</p>
          </div>

          {/* Intitulés des rubriques */}
          {rubrics.length > 0 && (
            <details className="rounded-xl border border-border bg-card p-4">
              <summary className="cursor-pointer text-sm font-semibold">{t('payslipTemplate.lineLabels', 'Intitulés des rubriques')}</summary>
              <p className="my-2 text-xs text-muted-foreground">{t('payslipTemplate.lineLabelsHint', '')}</p>
              <ul className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
                {rubrics.map(r => (
                  <li key={r.code}>
                    <label className="flex items-center gap-2 text-xs">
                      <span className="w-20 shrink-0 truncate font-mono text-muted-foreground" title={r.code}>{r.code}</span>
                      <input type="text" disabled={!canEdit} maxLength={60} value={active.lineLabels[r.code] ?? ''} placeholder={r.label}
                        aria-label={`${r.code} ${r.label}`} onChange={e => setLineLabel(r.code, e.target.value)}
                        className="w-full rounded-md border border-input bg-background px-2 py-1.5 outline-none focus:ring-1 focus:ring-ring" />
                    </label>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {canEdit && minMonth && (
            <div className="rounded-xl border border-border bg-card p-4">
              <label className="flex items-center justify-between gap-3 text-sm font-medium">
                {t('payslipTemplate.effectiveMonth', 'Appliquer à partir de la paie de')}
                <input type="month" min={minMonth} value={effectiveMonth ?? ''}
                  onChange={e => setChosenMonth(e.target.value || null)}
                  className="rounded-lg border border-input bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring" />
              </label>
              <p className="mt-1 text-xs text-muted-foreground">{t('payslipTemplate.effectiveMonthHint', 'Les bulletins des mois précédents gardent leur modèle.')}</p>
            </div>
          )}
          {saveMut.isError && (
            <p role="alert" className="text-sm text-destructive">{apiErrorMessage(saveMut.error, t('payslipTemplate.saveError', 'Enregistrement impossible. Réessayez.'))}</p>
          )}
          {canEdit && (
            <div className="flex items-center gap-3">
              <button onClick={() => saveMut.mutate()} disabled={saveMut.isPending}
                className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
                <Save className="h-4 w-4" /> {t('payslipTemplate.save', 'Enregistrer')}
              </button>
              {saved && <span className="flex items-center gap-1 text-sm text-emerald-600"><CheckCircle2 className="h-4 w-4" /> {t('payslipTemplate.saved', 'Enregistré')}</span>}
            </div>
          )}
        </div>

        {/* Colonne aperçu live : reste visible pendant le défilement des réglages */}
        <div className="rounded-xl border border-border bg-muted/20 p-3 lg:sticky lg:top-4 lg:self-start">
          <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <Eye className="h-4 w-4" /> {t('payslipTemplate.preview', 'Aperçu en direct')}
            {previewing && <RefreshCw className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
          </div>
          {previewUrl
            ? <iframe title="apercu-bulletin" src={previewUrl} className="h-[640px] w-full rounded-lg border border-border bg-white lg:h-[calc(100vh-12rem)]" />
            : <div className="flex h-[640px] lg:h-[calc(100vh-12rem)] items-center justify-center rounded-lg border border-dashed border-border text-sm text-muted-foreground">{t('payslipTemplate.previewLoading', 'Génération de l\'aperçu…')}</div>}
        </div>
      </div>
    </div>
  )
}
