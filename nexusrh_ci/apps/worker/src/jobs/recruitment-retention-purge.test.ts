import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Job } from 'bullmq'

const { queryMock, releaseMock } = vi.hoisted(() => ({ queryMock: vi.fn(), releaseMock: vi.fn() }))
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}))

vi.mock('pg', () => ({
  Pool: vi.fn(function () {
    return { query: queryMock, end: vi.fn(), connect: vi.fn(async () => ({ query: queryMock, release: releaseMock })) }
  }),
}))
vi.mock('../logger.js', () => ({ logger: loggerMock }))

import { processRecruitmentRetentionPurgeJob } from './recruitment-retention-purge.js'

const job = { id: 'job-1', data: {} } as unknown as Job<unknown, void>

interface Fixture { schema: string; retention: number | null; expired: string[] }

function wire(tenants: Fixture[]): void {
  queryMock.mockImplementation((sql: unknown, params?: unknown[]) => {
    const s = String(sql)
    if (s.includes('FROM platform.tenants')) {
      return Promise.resolve({ rows: tenants.map((t) => ({ schema_name: t.schema, application_retention_months: t.retention })) })
    }
    const t = tenants.find((x) => s.includes(`"${x.schema}"`))
    if (!t) return Promise.resolve({ rows: [], rowCount: 0 })
    if (s.includes('SELECT a.id')) {
      // Premier lot = toutes les candidatures échues, lot suivant = vide.
      const rows = t.expired.map((id) => ({ id }))
      t.expired = []
      return Promise.resolve({ rows, months: params?.[0] })
    }
    if (s.includes('to_regclass')) return Promise.resolve({ rows: [{}] })
    if (s.includes(`DELETE FROM "${t.schema}".applications`)) {
      const ids = (params?.[0] as string[] | undefined) ?? []
      return Promise.resolve({ rows: [], rowCount: ids.length })
    }
    return Promise.resolve({ rows: [], rowCount: 0 })
  })
}

beforeEach(() => {
  queryMock.mockReset()
  releaseMock.mockReset()
  loggerMock.info.mockReset()
  loggerMock.error.mockReset()
  loggerMock.warn.mockReset()
})

describe('purge quotidienne des candidatures échues (loi CI 2013-450, art. 16 et 43)', () => {
  it('applique la durée du tenant, 24 mois par défaut', async () => {
    wire([
      { schema: 'tenant_a', retention: 12, expired: ['a1'] },
      { schema: 'tenant_b', retention: null, expired: [] },
    ])
    await processRecruitmentRetentionPurgeJob(job)
    const selects = queryMock.mock.calls.filter((c) => String(c[0]).includes('SELECT a.id'))
    const forA = selects.find((c) => String(c[0]).includes('"tenant_a"'))
    const forB = selects.find((c) => String(c[0]).includes('"tenant_b"'))
    expect(forA?.[1]?.[0]).toBe(12)
    expect(forB?.[1]?.[0]).toBe(24)
  })

  it('efface les candidatures échues en transaction et journalise un compte, jamais une identité', async () => {
    wire([{ schema: 'tenant_a', retention: 12, expired: ['a1', 'a2'] }])
    await processRecruitmentRetentionPurgeJob(job)
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    expect(sqls).toContain('BEGIN')
    expect(sqls).toContain('COMMIT')
    expect(sqls.some((s) => s.includes('DELETE FROM "tenant_a".applications'))).toBe(true)
    // Trace dans la piste d'audit du tenant : nombre seulement.
    const audit = queryMock.mock.calls.find((c) => String(c[0]).includes('"tenant_a".audit_log'))
    expect(audit).toBeTruthy()
    const changes = JSON.parse(String((audit?.[1] as unknown[])[2])) as Record<string, unknown>
    expect(changes).toEqual({ deleted: 2, retentionMonths: 12 })
    expect(JSON.stringify(audit?.[1])).not.toContain('a1')
    expect(loggerMock.info).toHaveBeenCalledWith(expect.objectContaining({ schema: 'tenant_a', deleted: 2 }), expect.any(String))
    expect(releaseMock).toHaveBeenCalled()
  })

  it('rien d\'échu : aucune transaction, aucun audit', async () => {
    wire([{ schema: 'tenant_a', retention: 12, expired: [] }])
    await processRecruitmentRetentionPurgeJob(job)
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    expect(sqls).not.toContain('BEGIN')
    expect(sqls.some((s) => s.includes('audit_log'))).toBe(false)
  })

  it('schéma invalide ignoré, un tenant en échec n\'arrête pas les autres', async () => {
    wire([
      { schema: 'BAD"; DROP', retention: 12, expired: ['x'] },
      { schema: 'tenant_ok', retention: 12, expired: ['b1'] },
    ])
    const base = queryMock.getMockImplementation()
    queryMock.mockImplementation((sql: unknown, params?: unknown[]) => {
      if (String(sql).includes('"tenant_ok"') && String(sql).includes('to_regclass')) return Promise.reject(new Error('boom'))
      return base ? base(sql, params) : Promise.resolve({ rows: [] })
    })
    await processRecruitmentRetentionPurgeJob(job)
    expect(loggerMock.warn).toHaveBeenCalled()
    expect(loggerMock.error).toHaveBeenCalled()
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    expect(sqls).toContain('ROLLBACK')
  })

  it('table absente (tenant sans recrutement) : repli silencieux', async () => {
    queryMock.mockImplementation((sql: unknown) => {
      const s = String(sql)
      if (s.includes('FROM platform.tenants')) return Promise.resolve({ rows: [{ schema_name: 'tenant_a', application_retention_months: null }] })
      if (s.includes('SELECT a.id')) return Promise.reject(Object.assign(new Error('relation does not exist'), { code: '42P01' }))
      return Promise.resolve({ rows: [] })
    })
    await processRecruitmentRetentionPurgeJob(job)
    expect(loggerMock.error).not.toHaveBeenCalled()
  })
})
