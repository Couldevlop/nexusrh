/**
 * Droit d'accès et de portabilité — GET /me/data-export
 * (loi CI n° 2013-450, art. 29 et 38 ; étude ARTCI du 18/12/2026, écart E-02).
 *
 * Tout utilisateur d'un tenant télécharge, dans un format structuré (JSON), les
 * données personnelles que NexusRH détient sur lui : compte, fiche salarié
 * (NNI et IBAN déchiffrés), contrats, absences, notes de frais, formations,
 * évaluations, bulletins (métadonnées) et liste des documents de son dossier.
 *
 * SÉCURITÉ
 *  - OWASP A01 / IDOR : la personne est désignée EXCLUSIVEMENT par le jeton
 *    (`sub`, `employeeId`). La route n'accepte aucun paramètre d'identité ;
 *    personne ne peut exporter les données d'autrui par cette voie.
 *  - Contexte plateforme (super_admin, cabinet non scopé) : refusé en 403 par le
 *    hook global de app.ts (route tenant).
 *  - Aucun secret (hash de mot de passe, secret MFA, colonnes *_enc, jetons) ni
 *    octet de fichier : les fichiers sont listés, pas embarqués.
 *  - Un module désactivé pour le tenant donne une section `null`, sans requête.
 *  - Réponse `no-store` (pièce jointe) et journalisée (sections, jamais valeurs).
 */
import type { FastifyPluginAsync } from 'fastify'
import { decryptStoredValue } from '@nexusrhci/shared/crypto'
import { pool } from '../../db/pool.js'
import { getModulesForSchema } from '../../services/tenant-modules.service.js'
import { auditTenant } from '../../utils/audit-log.js'

type Row = Record<string, unknown>

/** Clés jamais exportées : secrets d'authentification et valeurs chiffrées techniques. */
const SECRET_KEY_RE = /password|mfa_secret|mfa_backup|totp|secret|token|_enc$|api_key/i

/** Déchiffre une colonne mixte clair/chiffré ; jamais de cryptogramme dans l'export. */
function readable(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return decryptStoredValue(value)
  } catch {
    return null
  }
}

/**
 * Retire secrets et binaires d'une ligne (un Buffer = octets de fichier) et rend
 * en clair TOUTE valeur chiffrée au repos (NNI, IBAN… : la forme décide, cf.
 * decryptStoredValue) — une colonne chiffrée ajoutée demain sera couverte.
 */
function sanitizeRow(row: Row): Row {
  const out: Row = {}
  for (const [k, v] of Object.entries(row)) {
    if (SECRET_KEY_RE.test(k)) continue
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) continue
    out[k] = readable(v)
  }
  return out
}

const PG_UNDEFINED_TABLE = '42P01'

/**
 * Requête tolérante à une table jamais créée pour ce tenant (section vide).
 * Une colonne inexistante (42703) reste une ERREUR : l'avaler rendrait une
 * section silencieusement vide, donc un droit d'accès faussé.
 */
async function rows(sql: string, params: unknown[]): Promise<Row[]> {
  try {
    const r = await pool.query<Row>(sql, params)
    return r.rows.map(sanitizeRow)
  } catch (err) {
    if ((err as { code?: string }).code === PG_UNDEFINED_TABLE) return []
    throw err
  }
}

/** Colonnes du compte restituées : liste fermée (une colonne ajoutée par migration n'y entre pas d'office). */
const ACCOUNT_COLUMNS = 'id, email, first_name, last_name, role, employee_id, is_active, mfa_enabled, last_login_at, created_at, updated_at'


const dataExportRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/data-export', {
    preHandler: [fastify.authenticate],
    schema: { tags: ['privacy'], summary: 'Exporter mes données personnelles (loi CI 2013-450, art. 38)' },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const userId = request.user.sub
      const tokenEmployeeId = request.user.employeeId ?? null
      if (!schema || schema === 'platform') {
        return reply.status(403).send({ error: 'Action hors de votre périmètre' })
      }
      const s = `"${schema}"`
      try {
        let modules: Record<string, boolean> = {}
        try {
          modules = await getModulesForSchema(pool, schema)
        } catch { /* modules inconnus : tout est exporté (le droit d'accès prime) */ }
        const on = (key: string): boolean => modules[key] !== false

        const account = (await rows(
          `SELECT ${ACCOUNT_COLUMNS} FROM ${s}.users WHERE id = $1`, [userId],
        ))[0] ?? null

        // Même repli que les routes self-service (bulletins) : jeton sans
        // employeeId → fiche retrouvée par l'email DU JETON, jamais d'un paramètre.
        let employeeId = tokenEmployeeId
        if (!employeeId && request.user.email) {
          const me = await rows(`SELECT id FROM ${s}.employees WHERE email = $1 LIMIT 1`, [request.user.email])
          employeeId = typeof me[0]?.['id'] === 'string' ? me[0]['id'] : null
        }

        let profile: Row | null = null
        const sections: Record<string, Row[] | null> = {
          contracts: null, absences: null, expenses: null, trainings: null,
          evaluations: null, payslips: null, documents: null,
        }
        if (employeeId) {
          const emp = (await rows(`SELECT * FROM ${s}.employees WHERE id = $1`, [employeeId]))[0]
          if (emp) profile = emp
          if (on('contracts')) {
            sections['contracts'] = await rows(`SELECT * FROM ${s}.contracts WHERE employee_id = $1 ORDER BY start_date`, [employeeId])
          }
          if (on('absences')) {
            sections['absences'] = await rows(`SELECT * FROM ${s}.absences WHERE employee_id = $1 ORDER BY start_date`, [employeeId])
          }
          if (on('expenses')) {
            const reports = await rows(`SELECT * FROM ${s}.expense_reports WHERE employee_id = $1 ORDER BY created_at`, [employeeId])
            const lines = await rows(
              `SELECT l.* FROM ${s}.expense_lines l JOIN ${s}.expense_reports r ON r.id = l.report_id
                WHERE r.employee_id = $1 ORDER BY l.date`,
              [employeeId],
            )
            sections['expenses'] = reports.map((r) => ({ ...r, lines: lines.filter((l) => l['report_id'] === r['id']) }))
          }
          if (on('training')) {
            sections['trainings'] = await rows(
              `SELECT e.*, ts.start_date AS session_start_date, ts.end_date AS session_end_date,
                      t.title AS training_title
                 FROM ${s}.training_enrollments e
                 LEFT JOIN ${s}.training_sessions ts ON ts.id = e.session_id
                 LEFT JOIN ${s}.trainings t ON t.id = ts.training_id
                WHERE e.employee_id = $1`,
              [employeeId],
            )
          }
          if (on('careers')) {
            sections['evaluations'] = await rows(`SELECT * FROM ${s}.evaluations WHERE employee_id = $1`, [employeeId])
          }
          if (on('payroll')) {
            // Métadonnées et montants du bulletin ; le PDF se télécharge dans « Mes bulletins ».
            sections['payslips'] = await rows(
              `SELECT id, month, base_salary, gross_salary, total_cnps_sal, its, total_deductions,
                      net_payable, currency, payment_method, payment_status, paid_at, status, generated_at
                 FROM ${s}.pay_slips WHERE employee_id = $1 ORDER BY month`,
              [employeeId],
            )
          }
          // Dossier salarié : liste des documents (sans les octets).
          sections['documents'] = await rows(
            `SELECT id, category, title, file_name, mime, size_bytes, version, is_current, created_at
               FROM ${s}.employee_documents WHERE employee_id = $1 ORDER BY created_at`,
            [employeeId],
          )
        }

        const exportedSections = ['account', 'profile', ...Object.keys(sections)]
          .filter((k) => (k === 'account' ? account : k === 'profile' ? profile : sections[k]) !== null)
        auditTenant(schema, {
          userId, action: 'privacy.data_export', entity: 'user', entityId: userId,
          changes: { sections: exportedSections }, ip: request.ip ?? null,
        })

        const generatedAt = new Date().toISOString()
        return reply
          .header('Content-Type', 'application/json; charset=utf-8')
          .header('Content-Disposition', `attachment; filename="mes-donnees-${generatedAt.slice(0, 10)}.json"`)
          .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
          .send({
            generatedAt,
            legalBasis: "Loi CI n° 2013-450, art. 29 (droit d'accès) et art. 38 (portabilité)",
            employeeLinked: employeeId !== null,
            account,
            profile,
            ...sections,
            note: 'Les fichiers (bulletins PDF, documents, CV) ne sont pas embarqués : ils sont listés et se téléchargent depuis Mon espace.',
          })
      } catch (err) {
        request.log.error(err)
        return reply.status(500).send({ error: "L'export de vos données a échoué. Réessayez ou contactez votre service RH." })
      }
    },
  })
}

export default dataExportRoutes
