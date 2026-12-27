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
