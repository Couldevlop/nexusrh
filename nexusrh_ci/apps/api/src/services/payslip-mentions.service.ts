/**
 * Mentions obligatoires du bulletin de paie (Code du travail CI) qui ne sont
 * pas portées par la ligne `pay_slips` : date d'embauche / ancienneté,
 * catégorie professionnelle, temps de travail de la période, solde de congés
 * payés, RCCM et N° de compte contribuable (DGI) de l'employeur.
 *
 * Lecture seule, « au mieux » : chaque requête a son repli — une mention
 * indisponible (tenant ancien, table absente) n'empêche jamais l'édition du
 * bulletin. Aucune donnée de paie n'est recalculée ici (le moteur reste seul
 * maître des montants) : le temps de travail est une base de présentation.
 */
import { assertValidSchemaName } from '../utils/schema-name.js'
import { categoryDisplayLabel } from './category-minimum.service.js'
import { JOB_LEVEL_LABELS } from './qualification-levels.service.js'

/** Libellé imprimable d'un niveau de poste (« agent_maitrise » → « Agent de maîtrise »). */
function jobLevelLabel(level: string): string {
  const label = new Map<string, string>(Object.entries(JOB_LEVEL_LABELS)).get(level)
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : level
}
import { parseProfessionalCategories } from './professional-categories.service.js'

interface Queryable {
  query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: R[] }>
}

export interface PayslipMentions {
  employee: { hireDate: string | null; category: string | null }
  employer: { rccm: string | null; dgiNumber: string | null }
  worked:   { days: number; hours: number } | null
  leaveBalance: { year: number; acquired: number; taken: number; remaining: number } | null
}

/** Base mensuelle conventionnelle CI : 30 jours ; heures = horaire hebdo × 52 / 12. */
const MONTH_BASE_DAYS = 30

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** Période AAAA-MM → [premier jour, dernier jour] (dates ISO). */
function monthBounds(month: string): [string, string] | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month)
  if (!m) return null
  const y = Number(m[1]); const mo = Number(m[2])
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate()
  return [`${m[1]}-${m[2]}-01`, `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}`]
}

export async function loadPayslipMentions(
  db: Queryable, schema: string, employeeId: string, month: string,
): Promise<PayslipMentions> {
  assertValidSchemaName(schema)
  const out: PayslipMentions = {
    employee: { hireDate: null, category: null },
    employer: { rccm: null, dgiNumber: null },
    worked: null,
    leaveBalance: null,
  }
  const bounds = monthBounds(month)

  // 1. Fiche salarié : embauche, catégorie (classification conventionnelle,
  //    repli sur le niveau de poste), horaire hebdomadaire.
  let weeklyHours = 40
  let fallbackLevel: string | null = null
  try {
    const r = await db.query<{ hire_date: unknown; professional_category: unknown; job_level: unknown; weekly_hours: unknown }>(
      `SELECT hire_date::text AS hire_date, professional_category, job_level, weekly_hours
         FROM "${schema}".employees WHERE id = $1 LIMIT 1`, [employeeId],
    )
    const e = r.rows[0]
    if (e) {
      out.employee.hireDate = str(e.hire_date)
      const category = str(e.professional_category)
      if (category === null) fallbackLevel = str(e.job_level)
      out.employee.category = category ?? fallbackLevel
      weeklyHours = num(e.weekly_hours) ?? 40
    }
  } catch { /* mention indisponible */ }

  // 2. Temps de travail : base 30 jours moins les absences approuvées NON
  //    rémunérées (ou impactant le salaire) chevauchant la période.
  if (bounds) {
    let unpaidDays: number
    try {
      const r = await db.query<{ d: unknown }>(
        `SELECT COALESCE(SUM(LEAST(a.end_date, $3::date) - GREATEST(a.start_date, $2::date) + 1), 0) AS d
           FROM "${schema}".absences a
           JOIN "${schema}".absence_types t ON t.id = a.absence_type_id
          WHERE a.employee_id = $1 AND a.status = 'approved'
            AND (t.is_paid = false OR t.affects_salary = true)
            AND a.start_date <= $3::date AND a.end_date >= $2::date`,
        [employeeId, bounds[0], bounds[1]],
      )
      unpaidDays = Math.max(0, num(r.rows[0]?.d) ?? 0)
    } catch { unpaidDays = 0 }
    const days = Math.max(0, MONTH_BASE_DAYS - Math.min(unpaidDays, MONTH_BASE_DAYS))
    const monthlyHours = (weeklyHours * 52) / 12
    out.worked = {
      days,
      hours: Math.round(((monthlyHours * days) / MONTH_BASE_DAYS) * 100) / 100,
    }
  }

  // 3. Congés payés de l'année du bulletin (type CP).
  const year = Number(month.slice(0, 4))
  if (Number.isInteger(year)) {
    try {
      const r = await db.query<{ acquired: unknown; taken: unknown; remaining: unknown }>(
        `SELECT b.acquired, b.taken, b.remaining
           FROM "${schema}".absence_balances b
           JOIN "${schema}".absence_types t ON t.id = b.absence_type_id
          WHERE b.employee_id = $1 AND b.year = $2 AND t.code = 'CP'
          LIMIT 1`, [employeeId, year],
      )
      const b = r.rows[0]
      const acquired = num(b?.acquired); const taken = num(b?.taken); const remaining = num(b?.remaining)
      if (acquired !== null && taken !== null && remaining !== null) {
        out.leaveBalance = { year, acquired, taken, remaining }
      }
    } catch { /* pas de solde */ }
  }

  // 4. Employeur : RCCM + N° de compte contribuable (paramètres du tenant).
  try {
    const r = await db.query<{ rccm: unknown; dgi_number: unknown }>(
      `SELECT rccm, dgi_number FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schema],
    )
    out.employer.rccm = str(r.rows[0]?.rccm)
    out.employer.dgiNumber = str(r.rows[0]?.dgi_number)
  } catch { /* mention indisponible */ }

  // 5. Catégorie stockée sous sa clé de grille : le bulletin imprime le
  //    libellé, jamais la clé technique (texte libre historique inchangé).
  if (out.employee.category !== null) {
    try {
      const r = await db.query<{ professional_categories: unknown }>(
        `SELECT professional_categories FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schema],
      )
      out.employee.category = categoryDisplayLabel(out.employee.category, parseProfessionalCategories(r.rows[0]?.professional_categories))
    } catch { /* libellé brut */ }
    // Repli sur le niveau de poste, absent de la grille : libellé, pas le code.
    if (fallbackLevel !== null && out.employee.category === fallbackLevel) {
      out.employee.category = jobLevelLabel(fallbackLevel)
    }
  }

  return out
}

/** Service (département) du salarié ; null si absent ou indisponible. */
export async function loadPayslipDepartment(db: Queryable, schema: string, employeeId: string): Promise<string | null> {
  assertValidSchemaName(schema)
  try {
    const r = await db.query<{ name: unknown }>(
      `SELECT d.name FROM "${schema}".employees e
         JOIN "${schema}".departments d ON d.id = e.department_id
        WHERE e.id = $1 LIMIT 1`, [employeeId],
    )
    return str(r.rows[0]?.name)
  } catch { return null }
}

/**
 * Cumul de l'année par code de rubrique, jusqu'au mois du bulletin, sur les
 * seuls bulletins publiés. null si l'un d'eux n'a pas de détail (bulletin
 * importé) : un cumul partiel serait faux.
 */
export async function loadLineCumuls(
  db: Queryable, schema: string, employeeId: string, month: string, publishedStatus: string,
): Promise<Map<string, number> | null> {
  assertValidSchemaName(schema)
  try {
    const r = await db.query<{ lines: unknown }>(
      `SELECT ps.lines FROM "${schema}".pay_slips ps
         JOIN "${schema}".pay_periods pp ON pp.id = ps.period_id AND pp.status = $4
        WHERE ps.employee_id = $1 AND ps.month LIKE $2 AND ps.month <= $3`,
      [employeeId, `${month.slice(0, 4)}-%`, month, publishedStatus],
    )
    const out = new Map<string, number>()
    for (const row of r.rows) {
      // Certains bulletins anciens portent leurs lignes en texte JSON.
      const lines: unknown = typeof row.lines === 'string' ? JSON.parse(row.lines) : row.lines
      if (!Array.isArray(lines) || lines.length === 0) return null
      for (const l of lines as Array<{ code?: unknown; amount?: unknown } | null>) {
        const code = str(l?.code), amount = num(l?.amount)
        if (code !== null && amount !== null) out.set(code, (out.get(code) ?? 0) + amount)
      }
    }
    return out
  } catch { return null }
}
