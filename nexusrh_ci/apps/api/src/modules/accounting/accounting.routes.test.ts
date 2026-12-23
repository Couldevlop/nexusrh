/** Journal de paie : droits, agrégat envoyé au service, refus traduits. */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock, financeMock, scopeMock } = vi.hoisted(() => ({
  queryMock: vi.fn(), scopeMock: vi.fn(), financeMock: { json: vi.fn(), file: vi.fn() } }))
vi.mock('../../db/pool.js', () => ({ pool: { query: queryMock } }))
vi.mock('../../utils/tenant-schema-hook.js', () => ({ ensureTenantSchemaHook: async () => undefined }))
vi.mock('../../utils/audit-log.js', () => ({ auditTenant: vi.fn(), auditPlatform: vi.fn() }))
vi.mock('../../utils/hr-scope.js', () => ({ requestHrScope: scopeMock }))
vi.mock('../../utils/classification-guard.js', () => ({ CATEGORIES: { payslips: 'payslips' }, refuserExportSiClassifie: vi.fn().mockResolvedValue(false) }))
vi.mock('../../utils/schema-migrations.js', () => ({ ensurePlatformSchema: vi.fn(), ensureTenantSchema: vi.fn() }))
vi.mock('../../services/finance.service.js', async original => ({
  ...await original<typeof import('../../services/finance.service.js')>(), requireFinance: () => financeMock,
}))

import { FinanceServiceError } from '@nexusrhci/shared/finance-client'
import accountingRoutes from './accounting.routes.js'

const TENANT = '22222222-2222-4222-8222-222222222222'
let app: FastifyInstance
let user: { sub: string; role: string; tenantId: string | null; schemaName: string }

beforeAll(async () => {
  app = Fastify()
  app.decorate('authorize', ((...roles: string[]) => async (request: { user: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    request.user = user
    if (!roles.includes(user.role)) return reply.status(403).send({ error: 'Accès interdit' })
    return undefined
  }) as never)
  await app.register(accountingRoutes, { prefix: '/accounting' })
})
afterAll(() => app.close())
beforeEach(() => {
  user = { sub: 'u1', role: 'hr_manager', tenantId: TENANT, schemaName: 'tenant_sotra' }
  scopeMock.mockReset().mockResolvedValue('TRUE')
  financeMock.json.mockReset().mockResolvedValue([{ code: 'PAIE' }])
  financeMock.file.mockReset().mockResolvedValue(Buffer.from('ok'))
  queryMock.mockReset()
    .mockResolvedValueOnce({ rows: [{ entity_key: 'a', entity: 'SOTRA', payslips: '2', net: '300', bare: '0', gross: '0', pension: '0', its: '0', pension_pat: '0', at_pat: '0', total_pat: '0' }] })
    .mockResolvedValueOnce({ rows: [
      { entity_key: 'a', code: '1000', label: 'Salaire', type: 'earning', amount: '300' },
      { entity_key: 'a', code: '9999', label: 'X', type: 'inconnu', amount: '5' },
      { entity_key: 'b', code: '1000', label: 'Salaire', type: 'earning', amount: '1' }] })
    .mockResolvedValueOnce({ rows: [{ open: '3', foreign: '1' }] })
})
const get = (url: string) => app.inject({ method: 'GET', url })

describe('/accounting', () => {
  it.each(['employee', 'manager', 'hr_officer', 'readonly', 'raf_site'])('refuse le rôle %s', async (role) => {
    user.role = role
    for (const url of ['/accounting/payroll-journal?month=2026-11', '/accounting/payroll-journal/export?month=2026-11&format=CSV', '/accounting/accounts']) {
      expect((await get(url)).statusCode).toBe(403)
    }
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('envoie la paie agrégée de sa seule entreprise et signale les bulletins écartés', async () => {
    scopeMock.mockResolvedValue("e.legal_entity_id = 'x'")
    const res = await get('/accounting/payroll-journal?month=2026-11')
    expect(res.json()).toMatchObject({ month: '2026-11', openPayslips: 3, otherCurrencyPayslips: 1, journals: [{ code: 'PAIE' }] })
    const [method, path, payrolls] = financeMock.json.mock.calls[0] as [string, string, unknown]
    expect([method, path]).toEqual(['POST', `/accounting/payroll-journals/${TENANT}`])
    expect(payrolls).toEqual([expect.objectContaining({ entity: 'SOTRA', netPayable: 300, lines: [{ code: '1000', label: 'Salaire', type: 'EARNING', amount: 300 }] })])
    for (const [sql] of queryMock.mock.calls) expect(String(sql)).toContain("e.legal_entity_id = 'x'")
  })

  it('refuse un mois mal formé ou un format inconnu', async () => {
    expect((await get("/accounting/payroll-journal?month=2026-13")).statusCode).toBe(400)
    expect((await get('/accounting/payroll-journal/export?month=2026-11&format=PDF')).statusCode).toBe(400)
  })

  it('exporte un fichier nommé par le serveur ; 404 sans paie clôturée', async () => {
    const res = await get('/accounting/payroll-journal/export?month=2026-11&format=XLSX')
    expect(res.headers['content-disposition']).toBe('attachment; filename="journal-paie_2026-11.xlsx"')
    queryMock.mockReset().mockResolvedValue({ rows: [] })
    expect((await get('/accounting/payroll-journal/export?month=2026-10&format=CSV')).statusCode).toBe(404)
  })

  it('traduit une panne du service sans en exposer le détail', async () => {
    financeMock.json.mockRejectedValue(new FinanceServiceError(503, 'UNAVAILABLE'))
    const res = await get('/accounting/payroll-journal?month=2026-11')
    expect([res.statusCode, res.json().reason]).toEqual([503, 'UNAVAILABLE'])
  })

  it('refuse un numéro de compte invalide avant tout appel', async () => {
    const res = await app.inject({ method: 'PUT', url: '/accounting/accounts', payload: { SALARY: '=1+1' } })
    expect(res.statusCode).toBe(400)
    expect(financeMock.json).not.toHaveBeenCalled()
  })
})
