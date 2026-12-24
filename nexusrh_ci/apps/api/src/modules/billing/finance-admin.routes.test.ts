/** Routes FNE du super_admin : droits, clé jamais tracée, PDF des spécimens et des factures. */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { financeMock, auditMock, clientMock } = vi.hoisted(() => ({
  financeMock: { json: vi.fn(), file: vi.fn(), documentState: vi.fn() }, auditMock: vi.fn(), clientMock: vi.fn() }))
vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn() } }))
vi.mock('../../utils/audit-log.js', () => ({ auditPlatform: auditMock }))
vi.mock('../../utils/schema-migrations.js', () => ({ ensurePlatformSchema: vi.fn() }))
vi.mock('@nexusrhci/shared/finance-client', async original => ({
  ...await original<typeof import('@nexusrhci/shared/finance-client')>(), financeClientFromEnv: clientMock,
}))

import { FinanceServiceError } from '@nexusrhci/shared/finance-client'
import { financeAdminRoutes } from './finance-admin.routes.js'
import { FneNotReadyError, loadInvoicePdf } from './billing.service.js'

const ID = '33333333-3333-4333-8333-333333333333'
const SPECIMEN = { id: ID, kind: 'INVOICE', number: 'TEST-1', creditOf: null, customer: 'CLIENT FICTIF', label: 'Essai', amountFcfa: 1000,
  reference: '1234567A25000000019', verificationUrl: 'http://dgi.test/fr/verification/abc', createdAt: '2026-12-23T10:00:00Z' }
let app: FastifyInstance
let role = 'super_admin'

beforeAll(async () => {
  app = Fastify()
  app.decorate('authorize', ((...roles: string[]) => async (request: { user: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    request.user = { sub: 'u1', role }
    if (!roles.includes(role)) return reply.status(403).send({ error: 'Accès interdit' })
    return undefined
  }) as never)
  await app.register(financeAdminRoutes, { prefix: '/f' })
})
afterAll(() => app.close())
beforeEach(() => {
  role = 'super_admin'
  auditMock.mockReset()
  financeMock.json.mockReset().mockResolvedValue({ hasKey: true })
  financeMock.documentState.mockReset()
  clientMock.mockReset().mockReturnValue(financeMock)
})

describe('/platform/billing/finance', () => {
  it('réservé au super_admin', async () => {
    role = 'admin'
    for (const url of ['/f/platforms/TEST', '/f/certifications', '/f/specimens', '/f/accounts', '/f/sales-journal?from=2026-01-01&to=2026-12-31']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(403)
    }
  })

  it('transmet la clé au service sans jamais l’écrire dans la piste d’audit', async () => {
    const payload = { url: '', apiKey: 'CLE-SECRETE', pointOfSale: 'Siège', establishment: 'OpenLab', paymentMethod: 'TRANSFER', enabled: true, testNcc: '7654321B' }
    expect((await app.inject({ method: 'PUT', url: '/f/platforms/TEST', payload })).statusCode).toBe(200)
    expect(financeMock.json).toHaveBeenCalledWith('PUT', '/fne/platforms/TEST', payload)
    expect(JSON.stringify(auditMock.mock.calls)).not.toContain('CLE-SECRETE')
    expect(auditMock.mock.calls[0]?.[0]).toMatchObject({ action: 'fne.settings', changes: { keyChanged: true } })
  })

  it('service absent ou refus : message clair et code', async () => {
    clientMock.mockReturnValue(null)
    expect((await app.inject({ method: 'GET', url: '/f/platforms/TEST' })).json().reason).toBe('NOT_CONFIGURED')
    clientMock.mockReturnValue(financeMock)
    financeMock.json.mockRejectedValue(new FinanceServiceError(409, 'TRANSITION_REFUSED'))
    const res = await app.inject({ method: 'POST', url: `/f/certifications/${ID}/retry`, payload: { confirmedAbsentFromPortal: true } })
    expect([res.statusCode, res.json().reason]).toEqual([409, 'TRANSITION_REFUSED'])
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('rend le PDF d’un spécimen certifié', async () => {
    financeMock.json.mockResolvedValue([SPECIMEN])
    const res = await app.inject({ method: 'GET', url: `/f/specimens/${ID}/pdf` })
    expect(res.statusCode).toBe(200)
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
    financeMock.json.mockResolvedValue([{ ...SPECIMEN, reference: null }])
    expect((await app.inject({ method: 'GET', url: `/f/specimens/${ID}/pdf` })).statusCode).toBe(404)
  })
})

describe('PDF d’une facture soumise à la FNE', () => {
  const row = { number: 'NX-2026-0001', kind: 'invoice', pdf: null, credit_of_number: null, issued_on: '2026-12-23', snapshot: {
    seller: { legalName: 'OpenLab', bank: {} }, buyer: { name: 'SOTRA', address: null }, label: 'Abonnement', planType: 'starter', tierIndex: null,
    employeesCounted: 3, periodStart: '2026-12-23', periodEnd: '2027-12-23', dueDate: '2026-12-31', amountFcfa: 1000 } }
  const load = (r: object = row) => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [r] }).mockResolvedValue({ rows: [] })
    return { query, out: loadInvoicePdf({ query } as never, ID, null) }
  }

  it('n’est ni servi ni stocké tant que la DGI n’a pas répondu', async () => {
    financeMock.documentState.mockResolvedValue({ required: true, status: 'PENDING', reference: null, verificationUrl: null })
    const { query, out } = load()
    await expect(out).rejects.toMatchObject({ status: 409 })
    expect(query).toHaveBeenCalledTimes(1)
    financeMock.documentState.mockRejectedValue(new FinanceServiceError(503, 'UNAVAILABLE'))
    await expect(load().out).rejects.toBeInstanceOf(FneNotReadyError)
  })

  it('est rendu puis stocké une fois certifié, ou si la FNE ne s’applique pas', async () => {
    financeMock.documentState.mockResolvedValue({ required: true, status: 'CERTIFIED', reference: SPECIMEN.reference, verificationUrl: SPECIMEN.verificationUrl })
    const certified = load()
    const withFne = (await certified.out)?.pdf.length ?? 0
    expect(certified.query).toHaveBeenCalledTimes(2)
    financeMock.documentState.mockResolvedValue({ required: false, status: 'NOT_REQUIRED', reference: null, verificationUrl: null })
    expect(withFne).toBeGreaterThan((await load().out)?.pdf.length ?? 0)
  })

  it('un PDF déjà stocké reste servi même si le service est en panne', async () => {
    clientMock.mockImplementation(() => { throw new Error('ne doit pas être appelé') })
    expect((await load({ ...row, pdf: Buffer.from('%PDF-ancien') }).out)?.pdf.toString()).toBe('%PDF-ancien')
  })
})
