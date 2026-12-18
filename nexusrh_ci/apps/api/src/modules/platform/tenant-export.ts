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
 *  - Mémoire bornée avec `includeFiles` : une table qui porte des fichiers est
 *    lue UNE ligne à la fois et chaque ligne est émise dès sa sérialisation.
 *    Un fichier plus gros que `maxFileBytes` n'est pas embarqué (taille et
 *    empreinte restent, `omitted: "file_too_large"`) — PostgreSQL ne l'encode
 *    même pas. Au-delà de `maxArchiveBytes` de fichiers embarqués, les suivants
 *    sont listés sans contenu (`omitted: "archive_limit"`) et l'archive porte
 *    `filesTruncated: true`. Les deux plafonds viennent de la configuration
 *    (TENANT_EXPORT_MAX_FILE_MB, TENANT_EXPORT_MAX_ARCHIVE_MB).
 *  - La transaction est TOUJOURS terminée (COMMIT, ou ROLLBACK dans le
 *    `finally`, y compris quand le client coupe le flux : le générateur est
 *    alors clos par `return()`, qui saute un `catch`). L'appelant détruit la
 *    connexion si ce ROLLBACK échoue (cf. platform.routes.ts).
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
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024
const DEFAULT_MAX_ARCHIVE_BYTES = 2048 * 1024 * 1024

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
  opts: { tenant: Record<string, unknown>; includeFiles: boolean; maxFileBytes?: number; maxArchiveBytes?: number },
): AsyncGenerator<string> {
  if (!SAFE_SCHEMA.test(schema)) throw new Error(`Schéma invalide : ${schema}`)
  const maxFileBytes = Math.max(0, Math.floor(opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES))
  const maxArchiveBytes = Math.max(0, Math.floor(opts.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES))
  let embeddedBytes = 0
  let filesTruncated = false
  let finished = false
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
        // Entier validé ci-dessus : interpolation sûre. Un fichier trop gros n'est pas encodé.
        if (opts.includeFiles) parts.push(`CASE WHEN octet_length(${q}) <= ${maxFileBytes} THEN encode(${q}, 'base64') END AS "${c.name}__base64"`)
        return parts.join(', ')
      })

      yield `${firstTable ? '' : ','}${JSON.stringify(table)}:{"columns":${JSON.stringify(kept.map((c) => c.name))}`
      yield `,"excludedColumns":${JSON.stringify(excludedColumns)},"rows":[`
      firstTable = false

      let rowCount = 0
      let undecryptable = 0
      if (select.length > 0) {
        await client.query(`DECLARE export_cur NO SCROLL CURSOR FOR SELECT ${select.join(', ')} FROM "${schema}"."${table}"`)
        // Fichiers embarqués : une ligne par FETCH, pour borner la mémoire à un fichier.
        const fetchSize = opts.includeFiles && binary.size > 0 ? 1 : FETCH_SIZE
        for (;;) {
          const batch = await client.query(`FETCH ${fetchSize} FROM export_cur`)
          if (batch.rows.length === 0) break
          for (const raw of batch.rows) {
            const row: Record<string, unknown> = {}
            for (const c of kept) {
              if (binary.has(c.name)) {
                const size = raw[`${c.name}__size`]
                if (size === null || size === undefined) { row[c.name] = null; continue }
                const file: Record<string, unknown> = { size: Number(size), sha256: raw[`${c.name}__sha256`] }
                if (opts.includeFiles) {
                  const b64 = raw[`${c.name}__base64`]
                  if (typeof b64 !== 'string') {
                    file['omitted'] = 'file_too_large'
                  } else if (embeddedBytes + Number(size) > maxArchiveBytes) {
                    file['omitted'] = 'archive_limit'
                    filesTruncated = true
                  } else {
                    file['base64'] = b64
                    embeddedBytes += Number(size)
                  }
                }
                row[c.name] = file
                continue
              }
              const { value, failed } = clearValue(raw[c.name])
              if (failed) undecryptable += 1
              row[c.name] = value
            }
            // Émise aussitôt : rien ne s'accumule au-delà d'un lot.
            yield `${rowCount === 0 ? '' : ','}${JSON.stringify(row)}`
            rowCount += 1
          }
        }
        await client.query('CLOSE export_cur')
      }
      yield `],"rowCount":${rowCount},"undecryptable":${undecryptable}}`
    }
    await client.query('COMMIT')
    finished = true
    yield `},"filesTruncated":${filesTruncated ? 'true' : 'false'},"maxFileBytes":${maxFileBytes},"complete":true}`
  } finally {
    // Erreur OU flux coupé par le client (return() du générateur) : la
    // transaction et le curseur ne doivent jamais revenir au pool ouverts.
    if (!finished) await client.query('ROLLBACK')
  }
}
