/**
 * Organigramme dynamique — routes Fastify (prefix /org-chart).
 *
 * Lecture seule : l'organigramme est dérivé en direct de `departments` et
 * `employees` (mise à jour automatique selon les mouvements de personnel, sans
 * table dédiée → aucune migration). Deux vues :
 *   - /org-chart/departments : organigramme par direction / service.
 *   - /org-chart/reporting    : hiérarchie « qui reporte à qui » (manager_id).
 *   - /org-chart/pyramid      : pyramide de l'organisation (entreprise → DG →
 *     directions/services → responsables → équipes), avec rattachements
 *     DÉDUITS marqués et la liste des données à compléter. Rien n'est écrit.
 * Exports : SVG (image) et PDF — exigence DAO « export PDF/image ».
 *
 * SÉCURITÉ
 *  - OWASP A01 : `fastify.authorize(...)` restreint aux rôles RH/encadrement
 *    (l'organigramme général est une donnée de niveau 1, mais on évite tout de
 *    même de l'exposer en self-service employé par défaut).
 *  - OWASP A02 : la requête SQL ne sélectionne QUE des champs non sensibles
 *    (nom, poste, service, photo) — jamais base_salary / nni / iban.
 *  - OWASP A03 : `schemaName` du token déjà validé par le plugin auth ;
 *    interpolation entre guillemets d'identifiant uniquement.
 *  - OWASP A09 : chaque export est journalisé dans audit_log (non bloquant).
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { pool as rawPool } from '../../db/pool.js'
import {
  buildDepartmentTree,
  buildReportingTree,
  buildPyramid,
  compactPyramid,
  toExportTree,
  pyramidLines,
  layoutForest,
  renderSvg,
  deptLines,
  empLines,
  type DeptRow,
  type EmpRow,
  type DeptNode,
  type EmpNode,
  type PyramidNode,
  type Layout,
} from './org-chart.service.js'
import { renderOrgChartPdf } from './org-chart-pdf.js'
import { requestHrScope } from '../../utils/hr-scope.js'
import { auditTenant } from '../../utils/audit-log.js'
import { ensureTenantSchemaHook } from '../../utils/tenant-schema-hook.js'

const READ_ROLES = ['admin', 'hr_manager', 'hr_officer', 'manager', 'readonly'] as const

const exportQuerySchema = z.object({
  type: z.enum(['pyramid', 'departments', 'reporting']).default('pyramid'),
  rootEmployeeId: z.guid().optional(),
})

const SELECT_DEPTS = (schema: string) =>
  `SELECT id, name, code, manager_id, parent_id FROM "${schema}".departments ORDER BY name`

// OWASP A02 — aucun champ sensible (base_salary, nni, iban…) n'est sélectionné.
// Habilitations : `scopeSql` = périmètre filiale de l'utilisateur (alias `e`).
const SELECT_EMPS = (schema: string, scopeSql: string) =>
  `SELECT e.id, e.first_name, e.last_name, e.job_title, e.job_level, e.department_id, e.manager_id,
          e.profile_photo_url, e.user_id
   FROM "${schema}".employees e
   WHERE e.is_active = true AND e.deleted_at IS NULL AND ${scopeSql}`

function auditExport(
  schema: string,
  userId: string | undefined,
  format: string,
  type: string,
  ip: string | null,
): void {
  auditTenant(schema, { userId: userId ?? null, action: 'orgchart.export', entity: 'org_chart', entityId: null, changes: { format, type }, ip: ip })
}

async function fetchData(request: FastifyRequest): Promise<{ depts: DeptRow[]; emps: EmpRow[]; scoped: boolean }> {
  const schema = request.user.schemaName
  const scopeSql = await requestHrScope(request, 'e')
  const [d, e] = await Promise.all([
    rawPool.query<DeptRow>(SELECT_DEPTS(schema)),
    rawPool.query<EmpRow>(SELECT_EMPS(schema, scopeSql)),
  ])
  return { depts: d.rows, emps: e.rows, scoped: scopeSql.trim() !== 'TRUE' }
}

/**
 * Périmètre restreint (habilitations) : la pyramide ne montre que les services
 * qui contiennent au moins un salarié visible, et leurs services parents. Ne
 * jamais élargir la visibilité (OWASP A01).
 */
function departmentsInScope(depts: DeptRow[], emps: EmpRow[]): DeptRow[] {
  const byId = new Map(depts.map((d) => [d.id, d]))
  const keep = new Set<string>()
  for (const e of emps) {
    let cursor = e.department_id
    const seen = new Set<string>()
    while (cursor && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor)
      keep.add(cursor)
      cursor = byId.get(cursor)?.parent_id ?? null
    }
  }
  return depts.filter((d) => keep.has(d.id))
}

async function companyName(schema: string): Promise<string> {
  try {
    const r = await rawPool.query<{ name: string }>(
      'SELECT name FROM platform.tenants WHERE schema_name = $1 LIMIT 1', [schema],
    )
    return r.rows[0]?.name ?? 'Entreprise'
  } catch {
    return 'Entreprise'
  }
}

async function pyramidFor(request: FastifyRequest) {
  const { depts, emps, scoped } = await fetchData(request)
  const visibleDepts = scoped ? departmentsInScope(depts, emps) : depts
  return buildPyramid(visibleDepts, emps, await companyName(request.user.schemaName))
}

const EXPORT_TITLES = {
  pyramid: 'Organigramme pyramidal',
  departments: 'Organigramme par service',
  reporting: 'Organigramme hierarchique',
} as const

/** Même structure pyramidale pour PDF et SVG (sommet unique, frères répartis). */
async function exportLayout(
  request: FastifyRequest,
  type: 'pyramid' | 'departments' | 'reporting',
  rootEmployeeId: string | null,
): Promise<Layout> {
  if (type === 'pyramid') {
    const p = await pyramidFor(request)
    return layoutForest(toExportTree<PyramidNode>([compactPyramid(p.root)], pyramidLines, p.root.name, (n) => n.inferred))
  }
  const { depts, emps } = await fetchData(request)
  const name = await companyName(request.user.schemaName)
  if (type === 'reporting') {
    return layoutForest(toExportTree<EmpNode>(buildReportingTree(emps, rootEmployeeId, deptNameMap(depts)), empLines, name))
  }
  return layoutForest(toExportTree<DeptNode>(buildDepartmentTree(depts, emps), deptLines, name))
}

function deptNameMap(depts: DeptRow[]): Map<string, string> {
  const m = new Map<string, string>()
  for (const d of depts) m.set(d.id, d.name)
  return m
}

const orgChartRoutes: FastifyPluginAsync = async (fastify) => {
  // Migration lazy idempotente (cohérent avec les autres modules).
  fastify.addHook('preHandler', ensureTenantSchemaHook)

  // GET /org-chart/departments — organigramme par direction / service.
  fastify.get('/departments', {
    preHandler: [fastify.authorize(...READ_ROLES)],
    schema: { tags: ['org-chart'], summary: 'Organigramme par direction/service' },
    handler: async (request, reply) => {
      const { depts, emps } = await fetchData(request)
      const tree = buildDepartmentTree(depts, emps)
      return reply.send({ data: tree })
    },
  })

  // GET /org-chart/reporting — hiérarchie managériale (qui reporte à qui).
  fastify.get('/reporting', {
    preHandler: [fastify.authorize(...READ_ROLES)],
    schema: { tags: ['org-chart'], summary: 'Organigramme hiérarchique (managers)' },
    handler: async (request, reply) => {
      const { rootEmployeeId } = request.query as { rootEmployeeId?: string }
      const { depts, emps } = await fetchData(request)
      const tree = buildReportingTree(emps, rootEmployeeId ?? null, deptNameMap(depts))
      return reply.send({ data: tree })
    },
  })

  // GET /org-chart/pyramid — pyramide de l'organisation + données à compléter.
  fastify.get('/pyramid', {
    preHandler: [fastify.authorize(...READ_ROLES)],
    schema: { tags: ['org-chart'], summary: "Organigramme pyramidal (organisation de l'entreprise)" },
    handler: async (request, reply) => {
      return reply.send({ data: await pyramidFor(request) })
    },
  })

  // GET /org-chart/export.svg
  fastify.get('/export.svg', {
    preHandler: [fastify.authorize(...READ_ROLES)],
    schema: { tags: ['org-chart'], summary: 'Export SVG de l\'organigramme' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const q = exportQuerySchema.parse(request.query)
      const svg = renderSvg(await exportLayout(request, q.type, q.rootEmployeeId ?? null), EXPORT_TITLES[q.type])
      auditExport(schema, request.user.sub, 'svg', q.type, request.ip ?? null)
      reply.header('Content-Type', 'image/svg+xml; charset=utf-8')
      reply.header('Content-Disposition', 'attachment; filename="organigramme.svg"')
      return reply.send(svg)
    },
  })

  // GET /org-chart/export.pdf
  fastify.get('/export.pdf', {
    preHandler: [fastify.authorize(...READ_ROLES)],
    schema: { tags: ['org-chart'], summary: 'Export PDF de l\'organigramme' },
    handler: async (request, reply: FastifyReply) => {
      const schema = request.user.schemaName
      const q = exportQuerySchema.parse(request.query)
      const layout = await exportLayout(request, q.type, q.rootEmployeeId ?? null)
      const title = EXPORT_TITLES[q.type]
      const bytes = await renderOrgChartPdf(layout, title)
      auditExport(schema, request.user.sub, 'pdf', q.type, request.ip ?? null)
      reply.header('Content-Type', 'application/pdf')
      reply.header('Content-Disposition', 'attachment; filename="organigramme.pdf"')
      return reply.send(Buffer.from(bytes))
    },
  })
}

export default orgChartRoutes
