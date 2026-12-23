/**
 * Paie clôturée d'un mois, agrégée par filiale et par rubrique, pour le journal
 * comptable. AUCUN nom ni identifiant de salarié ne quitte ce module.
 */
import type { Pool } from 'pg'
import { assertValidSchemaName } from '../../utils/schema-name.js'

const LINE_TYPES: Record<string, string> = {
  earning: 'EARNING',
  employee_contribution: 'EMPLOYEE_CONTRIBUTION',
  employer_contribution: 'EMPLOYER_CONTRIBUTION',
  deduction: 'DEDUCTION',
  reimbursement: 'REIMBURSEMENT',
}

export interface PayrollSummary {
  entity: string
  month: string
  payslips: number
  netPayable: number
  lines: Array<{ code: string; label: string; type: string; amount: number }>
  withoutDetail: {
    payslips: number; gross: number; employeePension: number; wageTax: number
    employerPension: number; employerAccident: number; employerTotal: number
  }
}

export interface PayrollMonth {
  payrolls: PayrollSummary[]
  /** Bulletins du mois laissés de côté : période non clôturée, ou devise autre que le FCFA. */
  openPayslips: number
  otherCurrencyPayslips: number
}

interface TotalRow {
  entity_key: string; entity: string; payslips: string; net: string
  bare: string; gross: string; pension: string; its: string; pension_pat: string; at_pat: string; total_pat: string
}
interface LineRow { entity_key: string; code: string; label: string; type: string; amount: string }

/** `scopeSql` : fragment de `requestHrScope(request, 'e')`, jamais une saisie. */
export async function loadPayrollMonth(pool: Pick<Pool, 'query'>, schema: string, month: string, scopeSql: string): Promise<PayrollMonth> {
  assertValidSchemaName(schema)
  const source = `FROM "${schema}".pay_slips ps
       JOIN "${schema}".employees e ON e.id = ps.employee_id
       JOIN "${schema}".pay_periods pp ON pp.id = ps.period_id
       LEFT JOIN "${schema}".legal_entities le ON le.id = COALESCE(ps.legal_entity_id, e.legal_entity_id)
      WHERE ps.month = $1 AND ${scopeSql}`
  const franc = `COALESCE(ps.currency, 'XOF') = 'XOF'`
  // Certains bulletins portent leurs lignes sous forme de texte JSON dans la colonne jsonb.
  const lines = `CASE jsonb_typeof(ps.lines) WHEN 'string' THEN (ps.lines #>> '{}')::jsonb ELSE ps.lines END`
  const detailed = `(CASE WHEN jsonb_typeof(${lines}) = 'array' THEN jsonb_array_length(${lines}) ELSE 0 END) > 0`
  const key = `COALESCE(le.id::text, '')`
  const bare = (col: string) => `COALESCE(SUM(ROUND(ps.${col})) FILTER (WHERE NOT ${detailed}), 0)::bigint AS`

  const totals = await pool.query<TotalRow>(
    `SELECT ${key} AS entity_key,
            COALESCE(le.name, (SELECT t.name FROM platform.tenants t WHERE t.schema_name = $2 LIMIT 1), '') AS entity,
            COUNT(*) AS payslips, COALESCE(SUM(ROUND(ps.net_payable)), 0)::bigint AS net,
            COUNT(*) FILTER (WHERE NOT ${detailed}) AS bare,
            ${bare('gross_salary')} gross, ${bare('cnps_retraite_sal')} pension, ${bare('its')} its,
            ${bare('cnps_retraite_pat')} pension_pat, ${bare('cnps_at_pat')} at_pat, ${bare('total_cnps_pat')} total_pat
       ${source} AND pp.status = 'closed' AND ${franc}
      GROUP BY 1, 2 ORDER BY 2`,
    [month, schema],
  )
  const detail = await pool.query<LineRow>(
    `SELECT ${key} AS entity_key, COALESCE(l->>'code', '') AS code, MIN(l->>'label') AS label, l->>'type' AS type,
            SUM(ROUND((l->>'amount')::numeric))::bigint AS amount
       FROM (SELECT ps.*, ${lines} AS parsed ${source} AND pp.status = 'closed' AND ${franc} AND ${detailed}) ps
       JOIN "${schema}".employees e ON e.id = ps.employee_id
       LEFT JOIN "${schema}".legal_entities le ON le.id = COALESCE(ps.legal_entity_id, e.legal_entity_id)
       CROSS JOIN LATERAL jsonb_array_elements(ps.parsed) l
      WHERE l->>'amount' IS NOT NULL
      GROUP BY 1, 2, 4 ORDER BY 2`,
    [month],
  )
  const skipped = await pool.query<{ open: string; foreign: string }>(
    `SELECT COUNT(*) FILTER (WHERE pp.status <> 'closed') AS open,
            COUNT(*) FILTER (WHERE pp.status = 'closed' AND NOT ${franc}) AS foreign ${source}`,
    [month],
  )

  return {
    payrolls: totals.rows.map(t => ({
      entity: t.entity,
      month,
      payslips: Number(t.payslips),
      netPayable: Number(t.net),
      // Une ligne d'un type inconnu est écartée ici : l'écart qu'elle laisse apparaît
      // au compte d'attente du journal, avec un avertissement.
      lines: detail.rows.filter(l => l.entity_key === t.entity_key && LINE_TYPES[l.type] !== undefined)
        .map(l => ({ code: l.code, label: l.label ?? '', type: LINE_TYPES[l.type] as string, amount: Number(l.amount) })),
      withoutDetail: {
        payslips: Number(t.bare), gross: Number(t.gross), employeePension: Number(t.pension), wageTax: Number(t.its),
        employerPension: Number(t.pension_pat), employerAccident: Number(t.at_pat), employerTotal: Number(t.total_pat),
      },
    })),
    openPayslips: Number(skipped.rows[0]?.open ?? 0),
    otherCurrencyPayslips: Number(skipped.rows[0]?.foreign ?? 0),
  }
}
