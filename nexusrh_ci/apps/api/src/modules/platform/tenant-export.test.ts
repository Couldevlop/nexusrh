/**
 * Archive de restitution d'un tenant (loi CI 2013-450 ; étude ARTCI, écart E-03).
 *
 * Invariants : toutes les tables du schéma, lues dans UN instantané (transaction
 * REPEATABLE READ READ ONLY, curseur) ; colonnes secrètes et tables de jetons
 * exclues et déclarées ; octets de fichier remplacés par taille + SHA-256 par
 * défaut, embarqués en base64 seulement sur demande ; valeurs chiffrées rendues
 * en clair ; marqueur de fin pour détecter une archive tronquée.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@nexusrhci/shared/crypto', () => ({
  decryptStoredValue: (v: string | null) => {
    if (v === null) return null
    if (v === 'enc:bad') throw new Error('bad tag')
    return v.startsWith('enc:') ? v.slice(4) : v
  },
}))

import { streamTenantExport, isSecretColumn, isExcludedTable, type ExportClient } from './tenant-export.js'

interface Col { table_name: string; column_name: string; data_type: string }

function fakeClient(cols: Col[], data: Record<string, Array<Record<string, unknown>>>) {
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  let current: string | null = null
  let served = false
  const client: ExportClient = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params })
      if (sql.includes('information_schema.columns')) return { rows: cols }
      const decl = /DECLARE export_cur .* FROM "tenant_x"\."([a-z_]+)"/s.exec(sql)
      if (decl) { current = decl[1] ?? null; served = false; return { rows: [] } }
      if (sql.startsWith('FETCH')) {
        if (served || !current) return { rows: [] }
        served = true
        return { rows: data[current] ?? [] }
      }
      return { rows: [] }
    }) as unknown as ExportClient['query'],
  }
  return { client, calls }
}

async function collect(gen: AsyncGenerator<string>): Promise<string> {
  let out = ''
  for await (const chunk of gen) out += chunk
  return out
}

const COLS: Col[] = [
  { table_name: 'employees', column_name: 'id', data_type: 'uuid' },
  { table_name: 'employees', column_name: 'nni', data_type: 'character varying' },
  { table_name: 'employees', column_name: 'iban', data_type: 'text' },
  { table_name: 'users', column_name: 'email', data_type: 'character varying' },
  { table_name: 'users', column_name: 'password_hash', data_type: 'character varying' },
  { table_name: 'users', column_name: 'mfa_secret', data_type: 'character varying' },
  { table_name: 'employee_documents', column_name: 'id', data_type: 'uuid' },
  { table_name: 'employee_documents', column_name: 'bytes', data_type: 'bytea' },
  { table_name: 'refresh_tokens', column_name: 'token_hash', data_type: 'character varying' },
  { table_name: 'mobile_money_config', column_name: 'api_key_enc', data_type: 'text' },
]

describe('classification des colonnes et tables', () => {
  it('secrets reconnus par le nom', () => {
    for (const c of ['password_hash', 'mfa_secret', 'api_key_enc', 'headers_enc', 'token_hash', 'key_hash', 'mfa_backup_codes', 'smtp_pass_enc']) {
      expect(isSecretColumn(c)).toBe(true)
    }
    for (const c of ['nni', 'iban', 'email', 'first_name', 'bytes']) expect(isSecretColumn(c)).toBe(false)
  })
  it('tables de jetons et d\'historique de mots de passe exclues', () => {
    expect(isExcludedTable('refresh_tokens')).toBe(true)
    expect(isExcludedTable('password_history')).toBe(true)
    expect(isExcludedTable('employees')).toBe(false)
  })
})

describe('streamTenantExport', () => {
  it('JSON valide, instantané unique, secrets exclus et déclarés, valeurs déchiffrées', async () => {
    const { client, calls } = fakeClient(COLS, {
      employees: [{ id: 'e1', nni: 'enc:CI123', iban: 'FR76 clair' }],
      users: [{ email: 'a@sotra.ci' }],
      employee_documents: [{ id: 'd1', bytes__size: 3, bytes__sha256: 'abc' }],
    })
    const raw = await collect(streamTenantExport(client, 'tenant_x', { tenant: { slug: 'x', claude_api_key_enc: 'zz' }, includeFiles: false }))
    const doc = JSON.parse(raw)
    expect(calls[0]?.sql).toMatch(/BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/)
    expect(doc.complete).toBe(true)
    expect(doc.tenant.slug).toBe('x')
    expect(doc.tenant.claude_api_key_enc).toBeUndefined()
    expect(doc.tables.employees.rows[0].nni).toBe('CI123')
    expect(doc.tables.employees.rows[0].iban).toBe('FR76 clair')
    expect(doc.tables.users.rows[0].password_hash).toBeUndefined()
    expect(doc.tables.users.excludedColumns).toEqual(['password_hash', 'mfa_secret'])
    expect(doc.tables.refresh_tokens).toBeUndefined()
    expect(doc.excludedTables).toContain('refresh_tokens')
    expect(doc.tables.employee_documents.rows[0]).toEqual({ id: 'd1', bytes: { size: 3, sha256: 'abc' } })
    // Les secrets ne sont même pas lus : aucune requête ne les sélectionne.
    expect(calls.some((c) => /SELECT[^;]*"password_hash"/.test(c.sql))).toBe(false)
    expect(calls.some((c) => c.sql.includes('"refresh_tokens"'))).toBe(false)
  })

  it('fichiers : taille + empreinte par défaut, base64 sur demande', async () => {
    const def = fakeClient(COLS, {})
    await collect(streamTenantExport(def.client, 'tenant_x', { tenant: {}, includeFiles: false }))
    const sel = def.calls.find((c) => c.sql.includes('"employee_documents"'))?.sql ?? ''
    expect(sel).toContain('octet_length("bytes")')
    expect(sel).toContain('sha256("bytes")')
    expect(sel).not.toContain("encode(\"bytes\", 'base64')")

    const inc = fakeClient(COLS, { employee_documents: [{ id: 'd1', bytes__size: 3, bytes__sha256: 'abc', bytes__base64: 'eA==' }] })
    const doc = JSON.parse(await collect(streamTenantExport(inc.client, 'tenant_x', { tenant: {}, includeFiles: true })))
    const sel2 = inc.calls.find((c) => c.sql.includes('"employee_documents"'))?.sql ?? ''
    expect(sel2).toContain("encode(\"bytes\", 'base64')")
    expect(sel2).toMatch(/CASE WHEN octet_length\("bytes"\) <= \d+ THEN/)
    expect(doc.tables.employee_documents.rows[0].bytes).toEqual({ size: 3, sha256: 'abc', base64: 'eA==' })
    expect(doc.filesIncluded).toBe(true)
  })

  it('valeur chiffrée illisible : null et signalée, jamais le cryptogramme', async () => {
    const { client } = fakeClient(COLS, { employees: [{ id: 'e1', nni: 'enc:bad', iban: null }] })
    const doc = JSON.parse(await collect(streamTenantExport(client, 'tenant_x', { tenant: {}, includeFiles: false })))
    expect(doc.tables.employees.rows[0].nni).toBeNull()
    expect(doc.tables.employees.undecryptable).toBe(1)
  })

  it('schéma au nom invalide → refus', async () => {
    const { client } = fakeClient(COLS, {})
    await expect(collect(streamTenantExport(client, 'tenant_x"; DROP', { tenant: {}, includeFiles: false }))).rejects.toThrow()
  })

  it('échec en cours de lecture → ROLLBACK et pas de marqueur de fin', async () => {
    const { client, calls } = fakeClient(COLS, {})
    const base = client.query
    client.query = async (sql: string, p?: unknown[]) => {
      if (sql.startsWith('FETCH')) throw new Error('boom')
      return base(sql, p)
    }
    let out = ''
    await expect((async () => { for await (const c of streamTenantExport(client, 'tenant_x', { tenant: {}, includeFiles: false })) out += c })()).rejects.toThrow('boom')
    expect(out).not.toContain('"complete":true')
    expect(calls.some((c) => c.sql === 'ROLLBACK')).toBe(true)
  })

  it('flux coupé par le client (return() du générateur) → ROLLBACK, transaction jamais laissée ouverte', async () => {
    const { client, calls } = fakeClient(COLS, { employees: [{ id: 'e1', nni: null, iban: null }] })
    const gen = streamTenantExport(client, 'tenant_x', { tenant: {}, includeFiles: false })
    await gen.next()
    await gen.return(undefined)
    expect(calls.some((c) => c.sql === 'ROLLBACK')).toBe(true)
    expect(calls.some((c) => c.sql === 'COMMIT')).toBe(false)
  })

  it('export complet → COMMIT et aucun ROLLBACK', async () => {
    const { client, calls } = fakeClient(COLS, {})
    await collect(streamTenantExport(client, 'tenant_x', { tenant: {}, includeFiles: false }))
    expect(calls.some((c) => c.sql === 'COMMIT')).toBe(true)
    expect(calls.some((c) => c.sql === 'ROLLBACK')).toBe(false)
  })
})

describe('streamTenantExport — mémoire bornée avec includeFiles', () => {
  it('table à fichiers : FETCH 1, une ligne émise par morceau ; tables sans fichier : FETCH 500', async () => {
    const { client, calls } = fakeClient(COLS, {})
    const chunks: string[] = []
    for await (const c of streamTenantExport(client, 'tenant_x', { tenant: {}, includeFiles: true })) chunks.push(c)
    const fetches = calls.filter((c) => c.sql.startsWith('FETCH')).map((c) => c.sql)
    expect(fetches).toContain('FETCH 1 FROM export_cur')
    expect(fetches).toContain('FETCH 500 FROM export_cur')
  })

  it('chaque ligne est un morceau distinct (pas d\'accumulation du lot)', async () => {
    const rows = [{ id: 'e1', nni: null, iban: null }, { id: 'e2', nni: null, iban: null }]
    const { client } = fakeClient(COLS, { employees: rows })
    const chunks: string[] = []
    for await (const c of streamTenantExport(client, 'tenant_x', { tenant: {}, includeFiles: false })) chunks.push(c)
    expect(chunks.filter((c) => c.includes('"id":"e1"'))).toHaveLength(1)
    expect(chunks.some((c) => c.includes('"id":"e1"') && c.includes('"id":"e2"'))).toBe(false)
  })

  it('fichier au-delà de maxFileBytes : non embarqué, signalé file_too_large', async () => {
    const { client, calls } = fakeClient(COLS, { employee_documents: [{ id: 'd1', bytes__size: 900, bytes__sha256: 'h', bytes__base64: null }] })
    const doc = JSON.parse(await collect(streamTenantExport(client, 'tenant_x', { tenant: {}, includeFiles: true, maxFileBytes: 100 })))
    expect(calls.find((c) => c.sql.includes('"employee_documents"'))?.sql).toContain('<= 100 THEN')
    expect(doc.tables.employee_documents.rows[0].bytes).toEqual({ size: 900, sha256: 'h', omitted: 'file_too_large' })
    expect(doc.maxFileBytes).toBe(100)
  })

  it('plafond de l\'archive atteint : fichiers suivants listés sans contenu, filesTruncated', async () => {
    const { client } = fakeClient(COLS, {
      employee_documents: [
        { id: 'd1', bytes__size: 60, bytes__sha256: 'a', bytes__base64: 'AAAA' },
        { id: 'd2', bytes__size: 60, bytes__sha256: 'b', bytes__base64: 'BBBB' },
      ],
    })
    const doc = JSON.parse(await collect(streamTenantExport(client, 'tenant_x', { tenant: {}, includeFiles: true, maxArchiveBytes: 100 })))
    const [r1, r2] = doc.tables.employee_documents.rows
    expect(r1.bytes.base64).toBe('AAAA')
    expect(r2.bytes).toEqual({ size: 60, sha256: 'b', omitted: 'archive_limit' })
    expect(doc.filesTruncated).toBe(true)
    expect(doc.complete).toBe(true)
  })
})
