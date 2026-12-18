/**
 * Archive de restitution des données d'un tenant — GET /platform/tenants/:id/export
 * (loi CI n° 2013-450 : restitution au client responsable du traitement en fin
 * de contrat ; étude ARTCI du 18/12/2026, écart E-03).
 *
 * Produit, en flux, un document JSON unique :
 *   { format, generatedAt, schema, filesIncluded, tenant, excludedTables,
 *     tables: { <table>: { columns, excludedColumns, rows, rowCount, undecryptable } },
 *     complete: true }
 *
 * CHOIX
 *  - Toutes les tables du schéma (information_schema), lues dans UN instantané :
 *    transaction REPEATABLE READ READ ONLY + curseur, 500 lignes à la fois, pour
 *    tenir en mémoire quel que soit le volume.
 *  - Secrets jamais restitués (hash de mot de passe, MFA, clés et jetons, colonnes
 *    *_enc) ; tables de jetons et d'historique de mots de passe exclues. Les deux
 *    listes figurent dans l'archive : le client sait ce qui manque et pourquoi.
 *  - Fichiers (colonnes bytea : CV, documents, contrats signés, logos, photos) :
 *    par défaut taille + SHA-256 seulement (archive légère, inventaire vérifiable) ;
 *    `includeFiles` embarque les octets en base64 (archive complète, volumineuse).
 *  - Valeurs chiffrées au repos (NNI, IBAN… colonne mixte clair/chiffré) rendues
 *    en clair via decryptStoredValue ; une valeur illisible devient null et est
 *    comptée (`undecryptable`) — jamais de cryptogramme dans une restitution.
 *  - `complete: true` est écrit en dernier : son absence signale une archive
 *    tronquée (erreur en cours de flux, le statut HTTP étant déjà parti).
 */
import { decryptStoredValue } from '@nexusrhci/shared/crypto'

export interface ExportClient {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
}

const SAFE_SCHEMA = /^[a-z][a-z0-9_]{0,62}$/
const SAFE_IDENT = /^[a-z_][a-z0-9_]{0,62}$/
const SECRET_COLUMN = /(password|secret|token|api_key|_enc$|key_hash|backup_codes|otp)/i
const EXCLUDED_TABLE = /(token|password)/i
const FETCH_SIZE = 500

export function isSecretColumn(name: string): boolean {
  return SECRET_COLUMN.test(name)
}

export function isExcludedTable(name: string): boolean {
  return EXCLUDED_TABLE.test(name)
}

function clearValue(value: unknown): { value: unknown; failed: boolean } {
  if (typeof value !== 'string') return { value, failed: false }
  try {
    return { value: decryptStoredValue(value), failed: false }
  } catch {
    return { value: null, failed: true }
  }
}

/** Ligne de platform.tenants sans ses secrets (clés IA, SMTP…). */
function withoutSecrets(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) if (!isSecretColumn(k)) out[k] = v
  return out
}

export async function* streamTenantExport(
  client: ExportClient,
  schema: string,
  opts: { tenant: Record<string, unknown>; includeFiles: boolean },
): AsyncGenerator<string> {
  if (!SAFE_SCHEMA.test(schema)) throw new Error(`Schéma invalide : ${schema}`)
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    const colsRes = await client.query(
      `SELECT c.table_name, c.column_name, c.data_type
         FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = $1 AND t.table_type = 'BASE TABLE'
        ORDER BY c.table_name, c.ordinal_position`,
      [schema],
    )
    const tables = new Map<string, Array<{ name: string; type: string }>>()
    for (const r of colsRes.rows) {
      const t = String(r['table_name'])
      const list = tables.get(t) ?? []
      list.push({ name: String(r['column_name']), type: String(r['data_type']) })
      tables.set(t, list)
    }
    const excludedTables = [...tables.keys()].filter((t) => isExcludedTable(t) || !SAFE_IDENT.test(t))

    yield `{"format":"nexusrh-tenant-export-v1","generatedAt":${JSON.stringify(new Date().toISOString())}`
    yield `,"schema":${JSON.stringify(schema)},"filesIncluded":${opts.includeFiles ? 'true' : 'false'}`
    yield `,"tenant":${JSON.stringify(withoutSecrets(opts.tenant))}`
    yield `,"excludedTables":${JSON.stringify(excludedTables)},"tables":{`

    let firstTable = true
    for (const [table, columns] of tables) {
      if (excludedTables.includes(table)) continue
      const kept = columns.filter((c) => !isSecretColumn(c.name) && SAFE_IDENT.test(c.name))
      const excludedColumns = columns.filter((c) => !kept.includes(c)).map((c) => c.name)
      const binary = new Set(kept.filter((c) => c.type === 'bytea').map((c) => c.name))
      const select = kept.map((c) => {
        const q = `"${c.name}"`
        if (!binary.has(c.name)) return q
        const parts = [`octet_length(${q}) AS "${c.name}__size"`, `encode(sha256(${q}), 'hex') AS "${c.name}__sha256"`]
        if (opts.includeFiles) parts.push(`encode(${q}, 'base64') AS "${c.name}__base64"`)
        return parts.join(', ')
      })

      yield `${firstTable ? '' : ','}${JSON.stringify(table)}:{"columns":${JSON.stringify(kept.map((c) => c.name))}`
      yield `,"excludedColumns":${JSON.stringify(excludedColumns)},"rows":[`
      firstTable = false

      let rowCount = 0
      let undecryptable = 0
      if (select.length > 0) {
        await client.query(`DECLARE export_cur NO SCROLL CURSOR FOR SELECT ${select.join(', ')} FROM "${schema}"."${table}"`)
        for (;;) {
          const batch = await client.query(`FETCH ${FETCH_SIZE} FROM export_cur`)
          if (batch.rows.length === 0) break
          let chunk = ''
          for (const raw of batch.rows) {
            const row: Record<string, unknown> = {}
            for (const c of kept) {
              if (binary.has(c.name)) {
                const size = raw[`${c.name}__size`]
                row[c.name] = size === null || size === undefined
                  ? null
                  : {
                      size: Number(size),
                      sha256: raw[`${c.name}__sha256`],
                      ...(opts.includeFiles ? { base64: raw[`${c.name}__base64`] } : {}),
                    }
                continue
              }
              const { value, failed } = clearValue(raw[c.name])
              if (failed) undecryptable += 1
              row[c.name] = value
            }
            chunk += `${rowCount === 0 ? '' : ','}${JSON.stringify(row)}`
            rowCount += 1
          }
          yield chunk
        }
        await client.query('CLOSE export_cur')
      }
      yield `],"rowCount":${rowCount},"undecryptable":${undecryptable}}`
    }
    await client.query('COMMIT')
    yield '},"complete":true}'
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  }
}
