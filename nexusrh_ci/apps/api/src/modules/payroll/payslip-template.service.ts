/**
 * Modèle de bulletin d'un tenant (platform.tenants.payslip_config) : versions
 * par mois d'effet, surcharge par pays, blocs obligatoires. Fonctions pures.
 *
 * Le PDF est recréé à chaque ouverture : sans version, changer de modèle
 * changerait aussi la présentation des bulletins déjà remis. La config stockée est :
 *   { …modèle courant, byCountry, effectiveFrom?: 'AAAA-MM',
 *     history?: [{ from: 'AAAA-MM' | null, config }] }
 * `effectiveFrom` absent = modèle valable pour tous les mois. Une entrée de
 * `history` vaut de `from` (null = depuis toujours) jusqu'à la version suivante.
 */
import type { PayslipTemplateConfig } from './payslip-pdf.js'

export interface PayslipBlock { id: string; enabled?: boolean; text?: string }

interface PayslipModelVersion { from: string | null; config: Record<string, unknown> }

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
}

/** Sépare le modèle courant de ses métadonnées de version. */
export function splitPayslipConfig(stored: unknown): {
  current: Record<string, unknown>; effectiveFrom: string | null; history: PayslipModelVersion[]
} {
  const { effectiveFrom, history, ...current } = asRecord(stored)
  return {
    current,
    effectiveFrom: typeof effectiveFrom === 'string' && MONTH_RE.test(effectiveFrom) ? effectiveFrom : null,
    history: (Array.isArray(history) ? history as unknown[] : []).map(asRecord).map((h) => ({
      from: typeof h.from === 'string' && MONTH_RE.test(h.from) ? h.from : null,
      config: asRecord(h.config),
    })),
  }
}

/**
 * Modèle applicable à un bulletin : version en vigueur pour `month`, puis config
 * « Groupe » fusionnée avec la surcharge `byCountry[country]` si elle existe.
 */
export function resolvePayslipTemplateConfig(stored: unknown, country: string, month: string): Record<string, unknown> {
  const { current, effectiveFrom, history } = splitPayslipConfig(stored)
  let cfg = current
  if (effectiveFrom && month < effectiveFrom) {
    const past = history
      .filter((h) => h.from === null || h.from <= month)
      .sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''))
    cfg = past[past.length - 1]?.config ?? {}
  }
  const { byCountry, ...group } = cfg
  return { ...group, ...asRecord(asRecord(byCountry)[country]) }
}

/**
 * Config à stocker quand `next` entre en vigueur au mois `from` (null = tous
 * les mois). Le modèle remplacé est archivé ; les versions qui commenceraient
 * au même mois ou après sont remplacées.
 */
export function withNewPayslipModel(
  stored: unknown, next: Record<string, unknown>, from: string | null,
): Record<string, unknown> {
  if (from === null) return { ...next }
  const { current, effectiveFrom, history } = splitPayslipConfig(stored)
  const kept = [...history, { from: effectiveFrom, config: current }].filter((v) => v.from === null || v.from < from)
  return { ...next, effectiveFrom: from, history: kept }
}

/** Mois suivant 'AAAA-MM'. */
export function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number]
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

const MANDATORY_BLOCKS = ['identity', 'table', 'recap', 'net']

/**
 * Garantit les blocs légaux (identité, rubriques, récapitulatif, net à payer) :
 * activés, présents une seule fois, quoi que contienne la config du tenant.
 */
export function withMandatoryBlocks(blocks: PayslipBlock[]): PayslipBlock[] {
  const out: PayslipBlock[] = []
  for (const b of blocks) {
    if (!MANDATORY_BLOCKS.includes(b.id)) out.push(b)
    else if (!out.some((o) => o.id === b.id)) out.push({ ...b, enabled: true })
  }
  // Un bloc absent est inséré juste après celui qui le précède d'ordinaire.
  MANDATORY_BLOCKS.forEach((id, i) => {
    if (out.some((o) => o.id === id)) return
    const at = i === 0 ? 0 : out.findIndex((o) => o.id === MANDATORY_BLOCKS[i - 1]) + 1
    out.splice(at, 0, { id, enabled: true })
  })
  return out
}

/** Colonnes du tableau des rubriques, dans l'ordre proposé par défaut. */
export const PAYSLIP_COLUMNS = [
  'code', 'label', 'quantity', 'base', 'rate', 'gain', 'deduction', 'employerRate', 'employer', 'cumul',
] as const
export type PayslipColumn = typeof PAYSLIP_COLUMNS[number]

export const PAYSLIP_TABLE_STYLES = ['standard', 'striped', 'grid', 'plain'] as const
export const PAYSLIP_HEADER_STYLES = ['solid', 'light'] as const
export const PAYSLIP_LOGO_POSITIONS = ['left', 'right'] as const
export const PAYSLIP_TEXT_SIZES = ['small', 'normal', 'large'] as const
export const PAYSLIP_CUMULS_LAYOUTS = ['rows', 'columns'] as const

/**
 * Garantit libellé, gain et retenue, sans lesquels le bulletin est illisible,
 * et le montant patronal à côté de son taux. Sans doublon.
 */
export function withMandatoryColumns(columns: readonly PayslipColumn[]): PayslipColumn[] {
  const out = [...new Set(columns)]
  if (!out.includes('label')) out.splice(out[0] === 'code' ? 1 : 0, 0, 'label')
  if (!out.includes('gain')) out.splice(out.includes('deduction') ? out.indexOf('deduction') : out.length, 0, 'gain')
  if (!out.includes('deduction')) out.splice(out.indexOf('gain') + 1, 0, 'deduction')
  if (out.includes('employerRate') && !out.includes('employer')) out.splice(out.indexOf('employerRate') + 1, 0, 'employer')
  return out
}

function oneOf<T extends string>(allowed: readonly T[], v: unknown): T | undefined {
  return allowed.find((a) => a === v)
}

/**
 * Config stockée ou postée → options de rendu. Une valeur inconnue est ignorée :
 * le bulletin garde alors la présentation par défaut.
 */
export function toPayslipTemplate(
  raw: Record<string, unknown>, logo: { bytes: Uint8Array; mime: string } | null,
): PayslipTemplateConfig {
  const columns = (Array.isArray(raw.columns) ? raw.columns as unknown[] : [])
    .flatMap((c) => oneOf(PAYSLIP_COLUMNS, c) ?? [])
  const labels = Object.entries(asRecord(raw.lineLabels))
    .flatMap(([code, label]) => (typeof label === 'string' && label.trim() ? [[code, label.trim()] as const] : []))
  return {
    accentColor: typeof raw.accentColor === 'string' ? raw.accentColor : null,
    logo,
    showBaseColumn: raw.showBaseColumn !== false,
    showCodeColumn: raw.showCodeColumn !== false,
    showEmployerCost: raw.showEmployerCost !== false,
    showAnnualCumuls: raw.showAnnualCumuls !== false,
    footerText: typeof raw.footerText === 'string' ? raw.footerText : null,
    blocks: Array.isArray(raw.blocks) ? (raw.blocks as PayslipBlock[]) : undefined,
    columns: columns.length ? withMandatoryColumns(columns) : null,
    tableStyle: oneOf(PAYSLIP_TABLE_STYLES, raw.tableStyle),
    headerStyle: oneOf(PAYSLIP_HEADER_STYLES, raw.headerStyle),
    logoPosition: oneOf(PAYSLIP_LOGO_POSITIONS, raw.logoPosition),
    textSize: oneOf(PAYSLIP_TEXT_SIZES, raw.textSize),
    cumulsLayout: oneOf(PAYSLIP_CUMULS_LAYOUTS, raw.cumulsLayout),
    lineLabels: new Map(labels),
    showEmployeeDetails: raw.showEmployeeDetails === true,
    showSubtotals: raw.showSubtotals === true,
  }
}
