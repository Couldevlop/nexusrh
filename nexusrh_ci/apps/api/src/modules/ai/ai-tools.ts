/**
 * Outils IA "données internes" — donnent à l'assistant un accès LECTURE SEULE
 * et scopé (tenant + rôle) aux données RH, pour répondre aux questions internes
 * ("la DRH a-t-elle validé la paie ?", "combien d'absents aujourd'hui ?",
 * "quel employé est à surveiller ?") en plus des questions générales.
 *
 * Sécurité (OWASP A01/A03) :
 *  - schemaName validé par la route AVANT tout appel (SCHEMA_NAME_RE) ;
 *  - chaque outil n'est exposé qu'aux rôles autorisés (matrice TOOL_ACCESS,
 *    alignée sur la matrice RBAC des modules — un manager n'obtient pas la paie) ;
 *  - les managers reçoivent des agrégats SANS liste nominative (leur périmètre
 *    RBAC est limité à leur équipe) ;
 *  - requêtes paramétrées uniquement, montants en FCFA entiers ;
 *  - exécution fail-soft : une erreur DB renvoie { error } à l'IA, jamais un 500.
 */
import type { Pool } from 'pg'
import { periodVisibilitySql } from '../../utils/period-visibility.js'

export interface AiToolContext {
  schemaName: string
  role: string
  /**
   * Habilitations RH : fragment SQL de périmètre filiale pour un alias de ligne
   * employé (`requestHrScopeFactory`). OBLIGATOIRE : les outils n'accèdent aux
   * données employés qu'à travers lui ('TRUE' = périmètre ouvert).
   */
  hrScope: (alias: string) => string
  /** Habilitations : vrai = montants de paie masqués (pas de case données sensibles). */
  maskSensitive?: boolean
}

// Format Anthropic Messages API (structurel — compatible Anthropic.Messages.Tool)
export interface AiToolDef {
  name: string
  description: string
  input_schema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
}

const ALL_TOOLS: AiToolDef[] = [
  {
    name: 'get_payroll_status',
    description:
      "Statut des périodes de paie du tenant : la période est-elle validée/clôturée, par qui et quand, totaux brut/net en FCFA. Utiliser pour répondre à « la DRH a-t-elle validé la paie ? », « où en est la paie de tel mois ? ».",
    input_schema: {
      type: 'object',
      properties: {
        month: {
          type: 'string',
          description: "Mois au format YYYY-MM (optionnel — par défaut les 3 dernières périodes)",
        },
      },
    },
  },
  {
    name: 'count_absences_today',
    description:
      "Nombre d'employés absents AUJOURD'HUI (absences approuvées couvrant la date du jour), avec le détail nominatif et le type d'absence si le rôle l'autorise.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_pending_requests',
    description:
      "Demandes en attente de validation : absences (pending/submitted) et notes de frais (submitted). Utiliser pour « qu'est-ce qui attend une validation ? ».",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_headcount',
    description:
      "Effectifs actifs du tenant : total et répartition par département.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_employees_at_risk',
    description:
      "Risques RH agrégés PAR DÉPARTEMENT (jamais nominatifs) : effectif évalué, nombre de salariés à risque de départ élevé (score ≥ 0,7) et à risque de surcharge élevé, issus du scoring IA nocturne. Utiliser pour « quelles équipes sont à surveiller ? ». Pour un cas individuel, renvoyer l'utilisateur vers la fiche salarié dans NexusRH.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_recruitment_pipeline',
    description:
      "Pipeline recrutement : offres ouvertes et candidatures par étape.",
    input_schema: { type: 'object', properties: {} },
  },
]

// Matrice rôle → outils (alignée RBAC modules : paie interdite aux managers,
// scoring rétention réservé admin/hr_manager/dg).
const TOOL_ACCESS: Record<string, ReadonlySet<string>> = {
  admin:      new Set(ALL_TOOLS.map(t => t.name)),
  hr_manager: new Set(ALL_TOOLS.map(t => t.name)),
  dg:         new Set(ALL_TOOLS.map(t => t.name)),
  hr_officer: new Set(['get_payroll_status', 'count_absences_today', 'get_pending_requests', 'get_headcount', 'get_recruitment_pipeline']),
  manager:    new Set(['count_absences_today', 'get_pending_requests', 'get_headcount']),
}

/** Seuil du score de départ (0–1) au-delà duquel un salarié compte comme « à risque ». */
const AT_RISK_DEPARTURE_THRESHOLD = 0.7
/** Effectif évalué minimal pour qu'un département apparaisse sous son nom. */
const AT_RISK_MIN_GROUP = 3
const AT_RISK_OTHERS_LABEL = `Autres (effectif < ${AT_RISK_MIN_GROUP})`

interface AtRiskGroup { department: string; assessed: number; burnoutRiskHigh: number; departureRiskHigh: number }

/**
 * Agrège les compteurs par département et fond les petits groupes (< 3 salariés
 * évalués, ou département absent) dans « Autres » pour éviter la réidentification.
 */
function aggregateAtRisk(
  rows: ReadonlyArray<{ department: string | null; assessed: string; burnout_high: string; departure_high: string }>,
): { byDepartment: AtRiskGroup[]; totals: Omit<AtRiskGroup, 'department'> } {
  const named: AtRiskGroup[] = []
  const others: AtRiskGroup = { department: AT_RISK_OTHERS_LABEL, assessed: 0, burnoutRiskHigh: 0, departureRiskHigh: 0 }
  for (const r of rows) {
    const g = {
      assessed: parseInt(r.assessed, 10) || 0,
      burnoutRiskHigh: parseInt(r.burnout_high, 10) || 0,
      departureRiskHigh: parseInt(r.departure_high, 10) || 0,
    }
    if (r.department && g.assessed >= AT_RISK_MIN_GROUP) {
      named.push({ department: r.department, ...g })
    } else {
      others.assessed += g.assessed
      others.burnoutRiskHigh += g.burnoutRiskHigh
      others.departureRiskHigh += g.departureRiskHigh
    }
  }
  named.sort((a, b) => (b.burnoutRiskHigh + b.departureRiskHigh) - (a.burnoutRiskHigh + a.departureRiskHigh))
  const byDepartment = others.assessed > 0 ? [...named, others] : named
  const totals = byDepartment.reduce(
    (acc, g) => ({
      assessed: acc.assessed + g.assessed,
      burnoutRiskHigh: acc.burnoutRiskHigh + g.burnoutRiskHigh,
      departureRiskHigh: acc.departureRiskHigh + g.departureRiskHigh,
    }),
    { assessed: 0, burnoutRiskHigh: 0, departureRiskHigh: 0 },
  )
  return { byDepartment, totals }
}

export function buildToolsForRole(role: string): AiToolDef[] {
  const allowed = TOOL_ACCESS[role]
  if (!allowed) return []
  return ALL_TOOLS.filter(t => allowed.has(t.name))
}

function asMonth(input: unknown): string | null {
  if (input && typeof input === 'object') {
    const m = (input as Record<string, unknown>)['month']
    if (typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m)) return m
  }
  return null
}

/**
 * Exécute un outil pour le tenant courant. Vérifie l'autorisation rôle→outil
 * (defense in depth : même si le modèle hallucinait un appel non listé).
 */
export async function executeAiTool(
  pool: Pool,
  ctx: AiToolContext,
  toolName: string,
  input: unknown,
): Promise<Record<string, unknown>> {
  const allowed = TOOL_ACCESS[ctx.role]
  if (!allowed || !allowed.has(toolName)) {
    return { error: `Outil non autorisé pour le rôle ${ctx.role}` }
  }
  const s = ctx.schemaName
  // Périmètre filiale : sur l'alias employé `e`, sur une colonne employee_id
  // (EXISTS) ou sur la filiale cible d'une offre.
  const empScope = ctx.hrScope('e')
  const jobScope = ctx.hrScope('j')
  const viaEmployee = (col: string): string => {
    const scope = ctx.hrScope('hs')
    return scope === 'TRUE' ? 'TRUE' : `EXISTS (SELECT 1 FROM "${s}".employees hs WHERE hs.id = ${col} AND ${scope})`
  }
  // Les managers ne reçoivent que des agrégats (pas de liste nominative).
  const includeNames = ctx.role !== 'manager'

  try {
    switch (toolName) {
      case 'get_payroll_status': {
        const month = asMonth(input)
        // Totaux de la période : ceux de la paie entière en périmètre ouvert, sinon
        // la somme des seuls bulletins du périmètre filiale.
        const slipTotal = (col: string, openCol: string): string => empScope === 'TRUE' ? `p.total_${openCol}` : `(
          SELECT SUM(ps.${col}) FROM "${s}".pay_slips ps JOIN "${s}".employees e ON e.id = ps.employee_id
           WHERE ps.period_id IN (SELECT c.id FROM "${s}".pay_periods c WHERE c.id = p.id OR c.parent_period_id = p.id)
             AND ${empScope})`
        const res = await pool.query<{
          month: string; status: string; closed_at: string | null
          total_gross: string | null; total_net: string | null
          closed_by_name: string | null
        }>(
          `SELECT p.month, p.status, p.closed_at,
                  ${slipTotal('gross_salary', 'gross')} AS total_gross, ${slipTotal('net_payable', 'net')} AS total_net,
                  CASE WHEN u.id IS NULL THEN NULL
                       ELSE u.first_name || ' ' || u.last_name END AS closed_by_name
             FROM "${s}".pay_periods p
             -- closed_by est varchar(100) (uuid de user OU libellé hérité) :
             -- cast côté users, jamais uuid = varchar (erreur d'opérateur PG).
             LEFT JOIN "${s}".users u ON u.id::text = p.closed_by
            WHERE p.parent_period_id IS NULL AND ${periodVisibilitySql(s, 'p', ctx.hrScope)}
              AND ($1::text IS NULL OR p.month = $1)
            ORDER BY p.month DESC
            LIMIT 3`,
          [month],
        )
        return {
          periods: res.rows.map(r => ({
            month: r.month,
            status: r.status,
            validated: r.status === 'closed',
            closedAt: r.closed_at,
            closedBy: r.closed_by_name,
            totalGrossFcfa: !ctx.maskSensitive && r.total_gross ? Number(r.total_gross) : null,
            totalNetFcfa:   !ctx.maskSensitive && r.total_net ? Number(r.total_net) : null,
            ...(ctx.maskSensitive ? { maskedFields: ['totalGrossFcfa', 'totalNetFcfa'] } : {}),
          })),
          note: "status 'closed' = paie validée et clôturée ; 'open' = en cours",
        }
      }

      case 'count_absences_today': {
        const res = await pool.query<{
          first_name: string; last_name: string; type_name: string | null
          start_date: string; end_date: string
        }>(
          `SELECT e.first_name, e.last_name, at.label AS type_name, a.start_date, a.end_date
             FROM "${s}".absences a
             JOIN "${s}".employees e ON e.id = a.employee_id
             LEFT JOIN "${s}".absence_types at ON at.id = a.absence_type_id
            WHERE a.status = 'approved' AND ${empScope}
              AND a.start_date <= CURRENT_DATE AND a.end_date >= CURRENT_DATE
            ORDER BY e.last_name
            LIMIT 100`,
        )
        return {
          absentToday: res.rows.length,
          ...(includeNames
            ? {
                details: res.rows.map(r => ({
                  employee: `${r.first_name} ${r.last_name}`,
                  type: r.type_name,
                  from: r.start_date,
                  to: r.end_date,
                })),
              }
            : { note: 'Détail nominatif non disponible pour votre rôle' }),
        }
      }

      case 'get_pending_requests': {
        const abs = await pool.query<{ count: string }>(
          `SELECT count(*) FROM "${s}".absences WHERE status IN ('pending', 'submitted') AND ${viaEmployee('absences.employee_id')}`,
        )
        const exp = await pool.query<{ count: string }>(
          `SELECT count(*) FROM "${s}".expense_reports WHERE status = 'submitted' AND ${viaEmployee('expense_reports.employee_id')}`,
        )
        const out: Record<string, unknown> = {
          pendingAbsences: parseInt(abs.rows[0]?.count ?? '0'),
          pendingExpenseReports: parseInt(exp.rows[0]?.count ?? '0'),
        }
        if (includeNames) {
          const detail = await pool.query<{
            first_name: string; last_name: string; start_date: string; end_date: string
          }>(
            `SELECT e.first_name, e.last_name, a.start_date, a.end_date
               FROM "${s}".absences a
               JOIN "${s}".employees e ON e.id = a.employee_id
              WHERE a.status IN ('pending', 'submitted') AND ${empScope}
              ORDER BY a.created_at DESC LIMIT 10`,
          )
          out['pendingAbsencesDetails'] = detail.rows.map(r => ({
            employee: `${r.first_name} ${r.last_name}`, from: r.start_date, to: r.end_date,
          }))
        }
        return out
      }

      case 'get_headcount': {
        const total = await pool.query<{ count: string }>(
          `SELECT count(*) FROM "${s}".employees e WHERE e.is_active = true AND ${empScope}`,
        )
        const byDept = await pool.query<{ name: string | null; count: string }>(
          `SELECT d.name, count(e.id) AS count
             FROM "${s}".employees e
             LEFT JOIN "${s}".departments d ON d.id = e.department_id
            WHERE e.is_active = true AND ${empScope}
            GROUP BY d.name ORDER BY count DESC`,
        )
        return {
          activeEmployees: parseInt(total.rows[0]?.count ?? '0'),
          byDepartment: byDept.rows.map(r => ({
            department: r.name ?? 'Sans département',
            count: parseInt(r.count),
          })),
        }
      }

      case 'get_employees_at_risk': {
        // Loi CI n° 2013-450, art. 21 et 26 : le risque de burn-out est une
        // inférence relative à la santé, et le fournisseur d'IA peut être situé
        // hors CEDEAO. Cet outil ne lit donc AUCUNE colonne d'identité et ne
        // renvoie que des agrégats par département. Les départements de moins de
        // AT_RISK_MIN_GROUP salariés évalués sont fondus dans un groupe commun :
        // un compteur sur deux personnes désignerait l'une d'elles.
        const res = await pool.query<{
          department: string | null; assessed: string; burnout_high: string; departure_high: string
        }>(
          `SELECT d.name AS department,
                  count(*) AS assessed,
                  count(*) FILTER (WHERE e.burnout_risk = 'high') AS burnout_high,
                  count(*) FILTER (WHERE e.retention_score >= ${AT_RISK_DEPARTURE_THRESHOLD}) AS departure_high
             FROM "${s}".employees e
             LEFT JOIN "${s}".departments d ON d.id = e.department_id
            WHERE e.is_active = true AND ${empScope}
              AND (e.retention_score IS NOT NULL OR e.burnout_risk IS NOT NULL)
            GROUP BY d.name`,
        )
        if (res.rows.length === 0) {
          return { byDepartment: [], note: 'Aucun scoring IA disponible (le job nocturne n\'a pas encore tourné)' }
        }
        return {
          ...aggregateAtRisk(res.rows),
          note: 'Agrégats anonymes par département (scoring IA nocturne). Aucune donnée nominative n\'est transmise ; '
            + 'les cas individuels se consultent dans NexusRH par un utilisateur habilité.',
        }
      }

      case 'get_recruitment_pipeline': {
        const jobs = await pool.query<{ count: string }>(
          `SELECT count(*) FROM (SELECT status, target_legal_entity_id AS legal_entity_id FROM "${s}".recruitment_jobs) j
            WHERE j.status = 'open' AND ${jobScope}`,
        )
        const byStage = await pool.query<{ stage: string | null; count: string }>(
          `SELECT a.stage, count(*) AS count
             FROM "${s}".applications a
             JOIN (SELECT id, status, target_legal_entity_id AS legal_entity_id FROM "${s}".recruitment_jobs) j ON j.id = a.job_id
            WHERE j.status = 'open' AND ${jobScope}
            GROUP BY a.stage ORDER BY count DESC`,
        )
        return {
          openJobs: parseInt(jobs.rows[0]?.count ?? '0'),
          applicationsByStage: byStage.rows.map(r => ({
            stage: r.stage ?? 'new',
            count: parseInt(r.count),
          })),
        }
      }

      default:
        return { error: `Outil inconnu : ${toolName}` }
    }
  } catch {
    return { error: 'Données indisponibles pour cette question (erreur interne ou module non provisionné)' }
  }
}

/**
 * Lecture DIRECTE des données du tenant, sans passer par le modèle.
 *
 * Les outils ci-dessus ne partent que si le modèle émet un `tool_call`. Or le
 * modèle de secours est servi par une API OpenAI-compatible qui IGNORE le bloc
 * `tools` : le déclencheur ne se produit jamais, et le modèle — faute de
 * chiffres — en invente (constaté le 19/11/2026 : « effectif actif = masse
 * salariale totale − employés »). La base était accessible, personne ne
 * l'interrogeait.
 *
 * On exécute donc les outils NOUS-MÊMES et on injecte le résultat dans le
 * contexte. Mêmes fonctions, mêmes garde-fous : `executeAiTool` revérifie
 * l'autorisation rôle→outil et applique le périmètre filiale. Rien n'est
 * accessible ici qui ne le serait par un appel d'outil ordinaire.
 *
 * Réservé au modèle AUTO-HÉBERGÉ : les données restent alors chez
 * l'exploitant. Vers un fournisseur externe capable d'appeler les outils, on
 * garde l'appel à la demande, qui n'envoie que ce dont la question a besoin.
 */
export async function readTenantSnapshot(
  pool: Pool,
  ctx: AiToolContext,
): Promise<string | null> {
  const outils = buildToolsForRole(ctx.role)
  if (outils.length === 0) return null

  const resultats = await Promise.all(
    outils.map(async (t) => {
      // Un outil en échec ne doit jamais faire tomber la réponse entière :
      // `executeAiTool` renvoie déjà { error } plutôt que de lever.
      const r = await executeAiTool(pool, ctx, t.name, {})
      return { nom: t.name, valeur: r }
    }),
  )

  const utiles = resultats.filter(r => !('error' in r.valeur))
  if (utiles.length === 0) return null

  const lignes = utiles.map(r => `- ${r.nom} : ${JSON.stringify(r.valeur)}`)
  return lignes.join('\n')
}

/** Noms des outils effectivement lus par `readTenantSnapshot`. */
export function snapshotToolNames(role: string): string[] {
  return buildToolsForRole(role).map(t => t.name)
}
