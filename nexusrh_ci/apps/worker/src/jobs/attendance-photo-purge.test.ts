import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Job } from 'bullmq'

const { queryMock, loggerMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  loggerMock: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}))
vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }) }))
vi.mock('../logger.js', () => ({ logger: loggerMock }))

import { processAttendancePhotoPurgeJob, PHOTO_RETENTION_DAYS } from './attendance-photo-purge.js'

const job = { id: 'j', data: {} } as unknown as Job

beforeEach(() => {
  queryMock.mockReset()
  loggerMock.info.mockReset(); loggerMock.error.mockReset(); loggerMock.warn.mockReset()
})

describe('attendance-photo-purge', () => {
  it('purge, pour chaque tenant, les photos de plus de 30 jours et les codes de plus d’un jour', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('platform.tenants')) return Promise.resolve({ rows: [{ schema_name: 'tenant_sotra' }, { schema_name: 'tenant_woyaa' }] })
      if (sql.includes('attendance_punch_photos')) return Promise.resolve({ rowCount: 3 })
      return Promise.resolve({ rowCount: 1 })
    })
    await processAttendancePhotoPurgeJob(job)
    const deletes = queryMock.mock.calls.filter((c) => String(c[0]).startsWith('DELETE'))
    expect(deletes).toHaveLength(4)
    const photo = deletes.find((c) => String(c[0]).includes('"tenant_sotra".attendance_punch_photos'))!
    expect(photo[1]).toEqual([PHOTO_RETENTION_DAYS])
    expect(PHOTO_RETENTION_DAYS).toBe(30)
    expect(loggerMock.info).toHaveBeenCalledWith({ tenants: 2, photos: 6, codes: 2 }, expect.any(String))
  })

  it('schéma invalide ignoré, table absente tolérée, panne d’un tenant isolée', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('platform.tenants')) {
        return Promise.resolve({ rows: [{ schema_name: 'bad"; DROP' }, { schema_name: 'tenant_new' }, { schema_name: 'tenant_down' }, { schema_name: 'tenant_ok' }] })
      }
      if (sql.includes('tenant_new')) return Promise.reject(Object.assign(new Error('absente'), { code: '42P01' }))
      if (sql.includes('tenant_down')) return Promise.reject(new Error('connexion perdue'))
      return Promise.resolve({ rowCount: 1 })
    })
    await processAttendancePhotoPurgeJob(job)
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('DROP'))).toBe(false)
    expect(loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(loggerMock.error).toHaveBeenCalledTimes(1)
    expect(loggerMock.info).toHaveBeenCalledWith({ tenants: 2, photos: 1, codes: 1 }, expect.any(String))
  })
})
