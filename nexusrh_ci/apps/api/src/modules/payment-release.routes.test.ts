/**
 * Double validation des paiements (V2, étape E0.3) — câblage dans les deux
 * routes qui font sortir de l'argent :
 *   POST /mobile-money/campaigns/:reference/execute
 *   POST /bank-transfer/send
 *
 * Les chargeurs (période des bulletins, réglage du tenant) sont pilotés par le
 * test ; la DÉCISION est la vraie (decidePaymentRelease → decidePayrollActor).
 * Chaque refus est vérifié AVANT tout effet : aucun virement initié, aucun
 * email envoyé.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock, periodRowsMock, dualMock, initiateTransferMock, sendBankTransferEmailMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  periodRowsMock: vi.fn(),
  dualMock: vi.fn(),
  initiateTransferMock: vi.fn(),
  sendBankTransferEmailMock: vi.fn(),
}))

vi.mock('pg', () => ({
  Pool: vi.fn(function () {
    return { query: queryMock, connect: vi.fn().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() }), end: vi.fn() }
  }),
}))
vi.mock('../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
}))
vi.mock('../config.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
    smtp: { host: '', port: 587, secure: false, user: '', pass: '', from: 'NexusRH <no@reply>' },
    mobileMoney: {
      wave:   { apiKey: 'w', apiUrl: 'https://test', webhookSecret: 'wave-secret-test-32-chars-aaaaaa' },
      mtn:    { apiKey: 'm', apiUrl: 'https://test', subscriptionKey: 's', env: 'sandbox', webhookSecret: 'mtn-secret-test-32-chars-bbbbbbb' },
      orange: { apiKey: 'o', apiUrl: 'https://test', merchantKey: 'm', webhookSecret: 'orange-secret-test-32-chars-ccccc' },
    },
  },
}))
vi.mock('../services/payment-release.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/payment-release.service.js')>()
  return { ...actual, loadPaymentPeriodRows: periodRowsMock, loadPaymentDualApproval: dualMock }
})
vi.mock('../utils/schema-migrations.js', () => ({ ensureTenantSchema: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../services/mobile-money-providers.js', () => ({
  initiateTransfer: initiateTransferMock,
  verifyNumber: vi.fn(),
  normalizeMmProvider: () => 'wave',
  MM_PROVIDERS: ['wave', 'mtn_momo', 'orange_money'],
  CI_MM_PHONE_RE: /^\+2250[57]\d{8}$/,
}))
vi.mock('@nexusrhci/shared/crypto', () => ({
  decryptIfPresent: (v: string | null) => v,
  decryptStoredValue: (v: string | null) => v,
  encryptIfPresent: (v: string | null) => v,
}))
vi.mock('../services/email.js', () => ({ sendBankTransferEmail: sendBankTransferEmailMock }))

import authPlugin from '../plugins/auth.js'
import mobileMoneyRoutes from './mobile-money/mobile-money.routes.js'
import bankTransferRoutes from './bank-transfer/bank-transfer.routes.js'

const TENANT = 'tenant_sotra'
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ADMIN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SLIP = '11111111-1111-4111-8111-111111111111'

let app: FastifyInstance

function auth(sub: string, role = 'admin') {
  const token = app.jwt.sign({
    sub, tenantId: 't1', schemaName: TENANT, role,
    email: `${role}@sotra.ci`, firstName: 'T', lastName: 'U', employeeId: null,
  })
  return { authorization: `Bearer ${token}` }
}

const closedBy = (initiatedBy: string | null) => [{ status: 'closed', initiatedBy }]

function executeMm(sub: string, role = 'admin') {
  return app.inject({
    method: 'POST', url: '/mobile-money/campaigns/CAMP_202612_1/execute',
    headers: auth(sub, role), payload: { paySlipIds: [SLIP] },
  })
}
function sendBank(sub: string, role = 'admin') {
  return app.inject({
    method: 'POST', url: '/bank-transfer/send',
    headers: auth(sub, role), payload: { month: '2026-12', banks: [{ name: 'SGCI', email: 'virements@sgci.ci' }] },
  })
}

/** Réponses SQL d'une exécution Mobile Money qui aboutit (un bulletin). */
function mmHappyPath() {
  queryMock
    .mockResolvedValueOnce({ rows: [{
      id: SLIP, employee_id: ADMIN_B, net_payable: '150000', month: '2026-12', payment_status: 'pending',
      first_name: 'Awa', last_name: 'Koné', mobile_money_provider: 'wave', mobile_money_phone: '+2250711122233',
    }] })
    .mockResolvedValueOnce({ rows: [{ id: SLIP }] }) // bulletin réservé
    .mockResolvedValue({ rows: [] })
  initiateTransferMock.mockResolvedValueOnce({ success: true, status: 'completed', transactionId: 'TX1' })
}

/** Réponses SQL d'un envoi bancaire qui aboutit (une banque, une ligne). */
function bankHappyPath() {
  queryMock.mockImplementation((sql: string) => {
    if (sql.includes('net_payable') && sql.includes('pay_slips')) {
      return Promise.resolve({ rows: [{
        first_name: 'Awa', last_name: 'Koné', employee_number: 'EMP-1', job_title: 'Agent', department: 'Finance',
        nni: 'CI123', iban: 'CI0710', bank_name: 'SGCI', net_payable: '300000', gross_salary: '420000',
      }] })
    }
    return Promise.resolve({ rows: [] })
  })
  sendBankTransferEmailMock.mockResolvedValueOnce(undefined)
}

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(mobileMoneyRoutes, { prefix: '/mobile-money' })
  await app.register(bankTransferRoutes, { prefix: '/bank-transfer' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => {
  queryMock.mockReset().mockResolvedValue({ rows: [] })
  periodRowsMock.mockReset()
  dualMock.mockReset().mockResolvedValue(true)
  initiateTransferMock.mockReset()
  sendBankTransferEmailMock.mockReset()
})

describe.each([
  ['Mobile Money', executeMm, () => initiateTransferMock],
  ['virement bancaire', sendBank, () => sendBankTransferEmailMock],
] as const)('%s — double validation', (_label, call, effect) => {
  it('un seul acteur (il a initié la paie ET veut la payer) : refus 403, aucun paiement', async () => {
    periodRowsMock.mockResolvedValue(closedBy(ADMIN_A))
    const res = await call(ADMIN_A)
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ reason: 'initiator' })
    expect(effect()).not.toHaveBeenCalled()
  })

  it('l’initiateur d’une des périodes du lot (multi-filiales) : refus 403', async () => {
    periodRowsMock.mockResolvedValue([...closedBy(ADMIN_B), ...closedBy(ADMIN_A)])
    const res = await call(ADMIN_A)
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ reason: 'initiator' })
    expect(effect()).not.toHaveBeenCalled()
  })

  it('période non clôturée : refus 409, même double validation désactivée', async () => {
    dualMock.mockResolvedValue(false)
    periodRowsMock.mockResolvedValue([{ status: 'pending_validation', initiatedBy: ADMIN_B }])
    const res = await call(ADMIN_A)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'period_not_closed' })
    expect(effect()).not.toHaveBeenCalled()
  })

  it('aucune période pour ces bulletins : refus 409', async () => {
    periodRowsMock.mockResolvedValue([{ status: null, initiatedBy: null }])
    const res = await call(ADMIN_B)
    expect(res.statusCode).toBe(409)
    expect(effect()).not.toHaveBeenCalled()
  })

  it('initiateur inconnu avec double validation : refus 409 (fermé par défaut)', async () => {
    periodRowsMock.mockResolvedValue(closedBy(null))
    const res = await call(ADMIN_B)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'initiator_unknown' })
    expect(effect()).not.toHaveBeenCalled()
  })

  it('second acteur distinct de l’initiateur : paiement exécuté', async () => {
    periodRowsMock.mockResolvedValue(closedBy(ADMIN_A))
    if (call === executeMm) mmHappyPath(); else bankHappyPath()
    const res = await call(ADMIN_B, 'hr_manager')
    expect(res.statusCode).toBe(200)
    expect(effect()).toHaveBeenCalledTimes(1)
  })

  it('tenant à double validation désactivée : l’acteur unique paie seul', async () => {
    dualMock.mockResolvedValue(false)
    periodRowsMock.mockResolvedValue(closedBy(ADMIN_A))
    if (call === executeMm) mmHappyPath(); else bankHappyPath()
    const res = await call(ADMIN_A)
    expect(res.statusCode).toBe(200)
    expect(effect()).toHaveBeenCalledTimes(1)
  })

  it('le refus est tracé dans la piste d’audit', async () => {
    periodRowsMock.mockResolvedValue(closedBy(ADMIN_A))
    await call(ADMIN_A)
    // Écriture d'audit asynchrone (non bloquante) : laisser la file se vider.
    await new Promise((r) => setTimeout(r, 20))
    const audit = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(JSON.stringify(audit?.[1] ?? [])).toMatch(/refused/)
  })
})

// Chemins voisins qui font aussi sortir de l'argent : le fichier bancaire
// téléchargé (déposé tel quel au guichet) et la relance d'un paiement échoué.
describe('chemins voisins — même garde', () => {
  function downloadBank(sub: string, role = 'admin') {
    return app.inject({ method: 'GET', url: '/bank-transfer/file?month=2026-12&bank=SGCI', headers: auth(sub, role) })
  }
  function retryMm(sub: string, role = 'admin') {
    return app.inject({ method: 'PATCH', url: '/mobile-money/payments/22222222-2222-4222-8222-222222222222/retry', headers: auth(sub, role) })
  }
  function failedPayment() {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes("= 'processing'")) return Promise.resolve({ rows: [{ id: SLIP }] })
      if (sql.includes('mobile_money_payments mp')) {
        return Promise.resolve({ rows: [{
          id: '22222222-2222-4222-8222-222222222222', employee_id: ADMIN_B, pay_slip_id: SLIP, provider: 'wave',
          phone_number: '+2250711122233', amount: '150000', reference: 'REF1', status: 'failed',
          first_name: 'Awa', last_name: 'Koné',
        }] })
      }
      return Promise.resolve({ rows: [] })
    })
  }

  it('téléchargement du fichier bancaire par l’initiateur : refus 403, aucun fichier', async () => {
    bankHappyPath()
    periodRowsMock.mockResolvedValue(closedBy(ADMIN_A))
    const res = await downloadBank(ADMIN_A)
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ reason: 'initiator' })
    expect(periodRowsMock).toHaveBeenCalledWith(expect.anything(), TENANT, expect.stringContaining('e.bank_name = $2'), ['2026-12', 'SGCI'])
  })

  it('téléchargement sur une période non clôturée : refus 409', async () => {
    bankHappyPath()
    dualMock.mockResolvedValue(false)
    periodRowsMock.mockResolvedValue([{ status: 'pending_validation', initiatedBy: ADMIN_B }])
    const res = await downloadBank(ADMIN_A)
    expect(res.statusCode).toBe(409)
  })

  it('relance d’un paiement échoué par l’initiateur : refus 403, aucun virement', async () => {
    failedPayment()
    periodRowsMock.mockResolvedValue(closedBy(ADMIN_A))
    const res = await retryMm(ADMIN_A)
    expect(res.statusCode).toBe(403)
    expect(initiateTransferMock).not.toHaveBeenCalled()
    expect(periodRowsMock).toHaveBeenCalledWith(expect.anything(), TENANT, 'ps.id = ANY($1::uuid[])', [[SLIP]])
  })

  it('relance par un second acteur : virement relancé', async () => {
    failedPayment()
    periodRowsMock.mockResolvedValue(closedBy(ADMIN_A))
    initiateTransferMock.mockResolvedValueOnce({ success: true, status: 'completed', transactionId: 'TX2' })
    const res = await retryMm(ADMIN_B, 'hr_manager')
    expect(res.statusCode).toBe(200)
    expect(initiateTransferMock).toHaveBeenCalledTimes(1)
  })
})

describe('decidePaymentRelease — cas purs', () => {
  it('lot vide : refus (rien à vérifier)', async () => {
    const { decidePaymentRelease } = await vi.importActual<typeof import('../services/payment-release.service.js')>('../services/payment-release.service.js')
    expect(decidePaymentRelease([], { userId: ADMIN_B, role: 'admin' }, false)).toMatchObject({ allowed: false, reason: 'period_not_closed' })
  })
  it('rôle hors équipe paie (hr_officer) distinct de l’initiateur : refus', async () => {
    const { decidePaymentRelease } = await vi.importActual<typeof import('../services/payment-release.service.js')>('../services/payment-release.service.js')
    expect(decidePaymentRelease(closedBy(ADMIN_A), { userId: ADMIN_B, role: 'hr_officer' }, true)).toMatchObject({ allowed: false, reason: 'role' })
  })
})

describe('loadPaymentPeriodRows / loadPaymentDualApproval — requêtes réelles', () => {
  it('relie le bulletin à SA période (ps.period_id), statut de la parente, clôtureur en repli', async () => {
    const { loadPaymentPeriodRows } = await vi.importActual<typeof import('../services/payment-release.service.js')>('../services/payment-release.service.js')
    const query = vi.fn().mockResolvedValue({ rows: [{ status: 'closed', initiated_by: ADMIN_A }, { status: null, initiated_by: null }] })
    const rows = await loadPaymentPeriodRows({ query } as never, TENANT, 'ps.id = ANY($1::uuid[])', [[SLIP]])
    expect(rows).toEqual([{ status: 'closed', initiatedBy: ADMIN_A }, { status: null, initiatedBy: null }])
    const sql = String(query.mock.calls[0]?.[0])
    // Pas de jointure mois + filiale : le seed SOTRA rattache des bulletins AVEC
    // filiale à la période globale du mois (sans filiale) — vérifié sur PostgreSQL 16.
    expect(sql).toMatch(/ON pp\.id = ps\.period_id/)
    expect(sql).not.toMatch(/pp\.month = ps\.month/)
    expect(sql).toMatch(/COALESCE\(parent\.status, pp\.status\)/)
    expect(sql).toMatch(/pp\.closed_by::text, parent\.closed_by::text/)
    expect(sql).toContain(`"${TENANT}".pay_slips`)
    expect(query.mock.calls[0]?.[1]).toEqual([[SLIP]])
  })

  it('réglage du tenant : seul false désactive ; absent, NULL ou erreur = double validation', async () => {
    const { loadPaymentDualApproval } = await vi.importActual<typeof import('../services/payment-release.service.js')>('../services/payment-release.service.js')
    const q = (r: Promise<unknown>) => ({ query: vi.fn().mockReturnValue(r) }) as never
    expect(await loadPaymentDualApproval(q(Promise.resolve({ rows: [{ payment_dual_approval: false }] })), TENANT)).toBe(false)
    expect(await loadPaymentDualApproval(q(Promise.resolve({ rows: [{ payment_dual_approval: true }] })), TENANT)).toBe(true)
    expect(await loadPaymentDualApproval(q(Promise.resolve({ rows: [{ payment_dual_approval: null }] })), TENANT)).toBe(true)
    expect(await loadPaymentDualApproval(q(Promise.resolve({ rows: [] })), TENANT)).toBe(true)
    expect(await loadPaymentDualApproval(q(Promise.reject(new Error('colonne absente'))), TENANT)).toBe(true)
  })
})
