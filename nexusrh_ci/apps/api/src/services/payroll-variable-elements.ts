/**
 * Lecture des éléments variables d'un bulletin avec l'assujettissement
 * CNPS / ITS paramétré par le tenant sur la rubrique correspondante
 * (`payroll_rules.subject_social` / `subject_tax`, NULL = règle du pack).
 * Une seule requête : la rubrique est jointe par sa formule `VAR:<code>`.
 */
import { PAYROLL_VARIABLE_CODES, type CustomPayItem, type VariableTreatmentOverride } from './payroll-engine-ci.js'
import type { Pool } from 'pg'

export interface VariableElementRow {
  rule_code: string
  amount: string
  subject_social?: boolean | null
  subject_tax?: boolean | null
  item_code?: string | null
  item_label?: string | null
  item_type?: string | null
}

/** SELECT des éléments variables (alias `ve`) à compléter par un WHERE. */
export const VARIABLE_ELEMENTS_SQL = (schema: string): string =>
  `SELECT ve.rule_code, ve.amount, pr.subject_social, pr.subject_tax,
          pr.code AS item_code, pr.label AS item_label, pr.type AS item_type
     FROM "${schema}".variable_elements ve
     LEFT JOIN LATERAL (
       SELECT r.subject_social, r.subject_tax, r.code, r.label, r.type FROM "${schema}".payroll_rules r
        WHERE r.formula = 'VAR:' || ve.rule_code AND r.is_active = true
        ORDER BY r."order" LIMIT 1
     ) pr ON true`

/** Surcharges tenant (champ par champ) à passer à `calculatePayrollCI`. */
export function treatmentFromRows(rows: readonly VariableElementRow[]): VariableTreatmentOverride | undefined {
  const out: Record<string, { social?: boolean; tax?: boolean }> = {}
  for (const r of rows) {
    const social = typeof r.subject_social === 'boolean' ? r.subject_social : undefined
    const tax    = typeof r.subject_tax === 'boolean' ? r.subject_tax : undefined
    if (social === undefined && tax === undefined) continue
    out[r.rule_code] = { ...(social !== undefined ? { social } : {}), ...(tax !== undefined ? { tax } : {}) }
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * Variables portées par une rubrique standard ou par la feuille des filiales,
 * que le moteur traite autrement : jamais des rubriques propres au client.
 */
const RESERVED_VARIABLES: ReadonlySet<string> = new Set([...PAYROLL_VARIABLE_CODES, 'RETENUE_ABSENCE', 'ABSENCE_INJ'])

/** Forme attendue d'une rubrique saisie chaque mois : `VAR:<CODE>`. */
export const VARIABLE_FORMULA_RE = /^VAR:([A-Z][A-Z0-9_]{0,29})$/

export function isCustomVariable(code: string): boolean {
  return !RESERVED_VARIABLES.has(code)
}

/** Montants du mois des rubriques propres au client, à passer au moteur. */
export function customItemsFromRows(rows: readonly VariableElementRow[]): CustomPayItem[] {
  return rows.flatMap((r) => {
    if (!isCustomVariable(r.rule_code) || !r.item_code) return []
    if (r.item_type !== 'earning' && r.item_type !== 'deduction') return []
    return [{
      code: r.item_code, label: r.item_label ?? r.item_code, type: r.item_type,
      amount: parseInt(r.amount, 10) || 0,
      social: r.subject_social ?? true, tax: r.subject_tax ?? true,
    }]
  })
}

export interface CustomVariable { code: string; label: string }

/** Rubriques actives du client à proposer à la saisie mensuelle. */
export async function loadCustomVariables(db: Pick<Pool, 'query'>, schema: string): Promise<CustomVariable[]> {
  const res = await db.query<{ formula: string; label: string }>(
    `SELECT formula, label FROM "${schema}".payroll_rules
      WHERE is_active = true AND type IN ('earning', 'deduction') AND formula LIKE 'VAR:%'
      ORDER BY "order", code`,
  )
  const out = new Map<string, CustomVariable>()
  for (const r of res?.rows ?? []) {
    const code = VARIABLE_FORMULA_RE.exec(r.formula ?? '')?.[1]
    if (code && isCustomVariable(code) && !out.has(code)) out.set(code, { code, label: r.label })
  }
  return [...out.values()]
}
