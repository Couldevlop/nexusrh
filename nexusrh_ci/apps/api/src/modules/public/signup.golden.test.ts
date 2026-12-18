/**
 * GOLDEN — Inscription en ligne (essai de 30 jours).
 *
 * Verrouille : aucune création avant la preuve de l'adresse, réponse identique
 * (pas d'énumération), jeton à usage unique revendiqué atomiquement, échec fermé
 * de l'interrupteur « Inscriptions ouvertes », mot de passe jamais envoyé par
 * courriel, attribution du code partenaire sans accès au tenant.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }) }))

const { consumeOnceMock } = vi.hoisted(() => ({ consumeOnceMock: vi.fn() }))
vi.mock('../../services/redis.js', () => ({
  consumeOnce: consumeOnceMock,
  blacklistTokenSafe: vi.fn(), isTokenBlacklisted: vi.fn().mockResolvedValue(false),
}))

const { verifyMailMock, notifyMailMock } = vi.hoisted(() => ({
  verifyMailMock: vi.fn(), notifyMailMock: vi.fn(),
}))
vi.mock('../../services/email.js', () => ({
  sendDemoRequestEmail: vi.fn(),
  sendSignupVerificationEmail: verifyMailMock,
  sendSignupNotificationEmail: notifyMailMock,
}))

vi.mock('../../utils/schema-migrations.js', () => ({
  ensurePlatformSchema: vi.fn().mockResolvedValue(undefined),
  ensureTenantSchema:   vi.fn().mockResolvedValue(undefined),
}))

const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn() }))
vi.mock('../../utils/audit-log.js', () => ({ auditPlatform: auditMock }))

const { breachedMock } = vi.hoisted(() => ({ breachedMock: vi.fn() }))
vi.mock('../../services/breach-check.service.js', () => ({ isPasswordBreached: breachedMock }))

const { createTenantMock } = vi.hoisted(() => ({ createTenantMock: vi.fn() }))
vi.mock('../../services/tenant-provisioning.service.js', async () => {
  class TenantSlugConflictError extends Error {}
  return { createTenantWithSchema: createTenantMock, TenantSlugConflictError }
})

vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    appUrl: 'https://app.example.test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
    smtp: { from: 'NexusRH <no-reply@openlabconsulting.com>' },
  },
}))

import signupRoutes from './signup.routes.js'
import demoRoutes from './demo.routes.js'
import { hashSignupToken } from '../../services/signup.service.js'
import { TenantSlugConflictError } from '../../services/tenant-provisioning.service.js'

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(demoRoutes, { prefix: '/public/demo' })
  await app.register(signupRoutes, { prefix: '/public/signup' })
  await app.ready()
})
afterAll(async () => { await app.close() })

/** État de la base simulée. */
interface Db {
  open: boolean | null | 'error'
  recentPending: boolean
  claimRow: Record<string, unknown> | null
  alreadyRegistered: boolean
  takenSchemas: string[]
  partner: { id: string; label: string } | null
  breachCheck: boolean
  sql: string[]
  params: unknown[][]
}
let db: Db

const ROW = {
  id: 'req-1', company: 'Société Ivoirienne de Test', country_code: 'CIV', city: 'Abidjan', headcount: '21-50',
  first_name: 'Awa', last_name: 'Koné', email: 'awa@acme.ci', phone: null, plan: 'business', partner_code_raw: 'CAB-01',
}

beforeEach(() => {
  db = { open: true, recentPending: false, claimRow: { ...ROW }, alreadyRegistered: false, takenSchemas: [], partner: { id: 'pc-1', label: 'Cabinet Expert' }, breachCheck: false, sql: [], params: [] }
  queryMock.mockReset().mockImplementation(async (sql: string, params: unknown[] = []) => {
    db.sql.push(sql); db.params.push(params)
    if (sql.includes('allow_new_tenants')) {
      if (db.open === 'error') throw new Error('db down')
      return { rows: db.open === null ? [] : [{ allow_new_tenants: db.open }] }
    }
    if (sql.includes('breach_check_enabled') || sql.includes('FROM platform.platform_settings')) {
      return { rows: [{ breach_check_enabled: db.breachCheck }] }
    }
    if (sql.includes('platform.platform_users')) return { rows: db.alreadyRegistered ? [{ x: 1 }] : [] }
    if (sql.includes('information_schema.schemata')) return { rows: db.takenSchemas.includes(String(params[0])) ? [{ x: 1 }] : [] }
    if (sql.includes('SELECT 1 FROM platform.signup_requests')) return { rows: db.recentPending ? [{ x: 1 }] : [] }
    if (sql.includes('INSERT INTO platform.signup_requests')) return { rows: [{ id: 'req-1' }] }
    if (sql.includes("SET status = 'provisioning'")) return { rows: db.claimRow ? [db.claimRow] : [] }
    if (sql.includes('SELECT schema_name FROM platform.tenants')) return { rows: [] }
    if (sql.includes('FROM platform.partner_codes')) return { rows: db.partner ? [db.partner] : [] }
    return { rows: [] }
  })
  consumeOnceMock.mockReset().mockResolvedValue(true)
  verifyMailMock.mockReset().mockResolvedValue(undefined)
  notifyMailMock.mockReset().mockResolvedValue(undefined)
  auditMock.mockReset()
  breachedMock.mockReset().mockResolvedValue(false)
  createTenantMock.mockReset().mockResolvedValue({
    id: 'tenant-1', slug: 'societe-ivoirienne-de-test', schemaName: 'tenant_societe_ivoirienne_de_test',
    name: ROW.company, planType: 'trial', adminEmail: ROW.email, tempPassword: null,
  })
})

async function solvedChallenge(): Promise<{ captchaToken: string; captchaAnswer: string }> {
  const res = await app.inject({ method: 'GET', url: '/public/demo/captcha' })
  const { token, question } = JSON.parse(res.body) as { token: string; question: string }
  const WORDS: Record<string, number> = { un: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9 }
  const parts = question.replace('?', '').trim().split(/\s+/)
  const num = (s: string): number => (/^\d+$/.test(s) ? Number(s) : WORDS[s.toLowerCase()] ?? NaN)
  const a = num(parts[0]!), op = parts[1]!, b = num(parts[2]!)
  return { captchaToken: token, captchaAnswer: String(op === '+' ? a + b : a * b) }
}

const FORM = {
  company: 'Société Ivoirienne de Test', countryCode: 'CIV', city: 'Abidjan', headcount: '21-50',
  firstName: 'Awa', lastName: 'Koné', email: 'Awa@ACME.ci', phone: '', plan: 'business',
  partnerCode: 'cab-01', acceptTerms: true, acceptDataProcessing: true, lang: 'fr', website: '',
}

const requestSignup = async (over: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/public/signup/request', payload: { ...FORM, ...(await solvedChallenge()), ...over } })

const STRONG = 'Abidjan-2026-paie'
const confirm = (over: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/public/signup/confirm', payload: { token: 'x'.repeat(43), password: STRONG, ...over } })

describe('POST /public/signup/request', () => {
  it('enregistre la demande (empreinte seule) et envoie le lien de vérification dans le fragment', async () => {
    const res = await requestSignup()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ ok: true })
    const insertIdx = db.sql.findIndex(s => s.includes('INSERT INTO platform.signup_requests'))
    const params = db.params[insertIdx]!
    expect(params[6]).toBe('awa@acme.ci')            // adresse normalisée
    expect(params[9]).toBe('CAB-01')                 // code brut en majuscules
    expect(String(params[10])).toMatch(/^[0-9a-f]{64}$/) // empreinte, pas le jeton
    expect(verifyMailMock).toHaveBeenCalledTimes(1)
    const url = verifyMailMock.mock.calls[0]![0].verifyUrl as string
    expect(url).toMatch(/^https:\/\/app\.example\.test\/inscription\/confirmer#token=[A-Za-z0-9_-]{43}$/)
    const raw = url.split('#token=')[1]!
    expect(hashSignupToken(raw)).toBe(params[10])
    // Aucun tenant n'est créé à ce stade.
    expect(createTenantMock).not.toHaveBeenCalled()
  })

  it('délai par adresse : même réponse, aucun courriel, aucune ligne', async () => {
    db.recentPending = true
    const res = await requestSignup()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ ok: true })
    expect(verifyMailMock).not.toHaveBeenCalled()
    expect(db.sql.some(s => s.includes('INSERT INTO platform.signup_requests'))).toBe(false)
  })

  it('aucune recherche de l’adresse dans les tenants ni les comptes (pas d’énumération)', async () => {
    await requestSignup()
    expect(db.sql.some(s => s.includes('platform_users') || s.includes('schema_name FROM platform.tenants'))).toBe(false)
  })

  it('inscriptions fermées → 403 ; lecture impossible → 503 (échec fermé)', async () => {
    db.open = false
    const closed = await requestSignup()
    expect(closed.statusCode).toBe(403)
    expect(JSON.parse(closed.body).signupsClosed).toBe(true)
    db.open = 'error'
    expect((await requestSignup()).statusCode).toBe(503)
    expect(verifyMailMock).not.toHaveBeenCalled()
  })

  it('consentements obligatoires, champs surnuméraires et pays inconnu refusés', async () => {
    expect((await requestSignup({ acceptTerms: false })).statusCode).toBe(400)
    expect((await requestSignup({ acceptDataProcessing: undefined })).statusCode).toBe(400)
    expect((await requestSignup({ role: 'super_admin' })).statusCode).toBe(400)
    expect((await requestSignup({ countryCode: 'FRA' })).statusCode).toBe(400)
    expect((await requestSignup({ company: 'ACME\r\nBcc: x@y.z' })).statusCode).toBe(400)
  })

  it('captcha faux ou rejoué refusé ; piège à robots absorbé sans rien faire', async () => {
    expect((await requestSignup({ captchaAnswer: '999' })).statusCode).toBe(400)
    consumeOnceMock.mockResolvedValueOnce(false)
    expect((await requestSignup()).statusCode).toBe(400)
    const trap = await requestSignup({ website: 'http://spam' })
    expect(trap.statusCode).toBe(200)
    expect(verifyMailMock).not.toHaveBeenCalled()
  })

  it('courriel impossible : 502 et la ligne est retirée (l’adresse n’est pas bloquée)', async () => {
    verifyMailMock.mockRejectedValueOnce(new Error('smtp down'))
    const res = await requestSignup()
    expect(res.statusCode).toBe(502)
    expect(db.sql.some(s => s.includes('DELETE FROM platform.signup_requests WHERE id'))).toBe(true)
  })
})

describe('POST /public/signup/confirm', () => {
  it('crée le tenant d’essai avec le mot de passe choisi, sans courriel de bienvenue, et attribue le code partenaire', async () => {
    const res = await confirm()
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, loginPath: '/login' })
    // Revendication atomique par empreinte.
    const claimIdx = db.sql.findIndex(s => s.includes("SET status = 'provisioning'"))
    expect(db.sql[claimIdx]).toContain("status = 'pending' AND expires_at > now()")
    expect(db.params[claimIdx]![0]).toBe(hashSignupToken('x'.repeat(43)))
    const [, input, opts] = createTenantMock.mock.calls[0]!
    expect(input).toMatchObject({ planType: 'trial', slug: 'societe-ivoirienne-de-test', defaultCountryCode: 'CIV', adminEmail: 'awa@acme.ci' })
    expect(opts.sendWelcomeEmail).toBe(false)
    expect(String(opts.adminPasswordHash)).toMatch(/^\$2[aby]\$12\$/)
    expect(opts.billingEnabled).toBeUndefined() // facturable, comme une création super_admin
    // Attribution, jamais d'accès cabinet.
    expect(db.sql.some(s => s.includes('agency_tenants'))).toBe(false)
    const attrIdx = db.sql.findIndex(s => s.includes('SET partner_code_id = $1, signup_request_id = $2'))
    expect(db.params[attrIdx]).toEqual(['pc-1', 'req-1', 'tenant-1'])
    expect(notifyMailMock).toHaveBeenCalledTimes(1)
    expect(notifyMailMock.mock.calls[0]![0]).toMatchObject({ partnerCode: 'CAB-01', partnerLabel: 'Cabinet Expert' })
    expect(JSON.stringify(notifyMailMock.mock.calls[0]![0])).not.toContain(STRONG)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'tenant.self_signup', entityId: 'tenant-1' }))
  })

  it('code partenaire inconnu : aucune attribution, aucune erreur pour le visiteur', async () => {
    db.partner = null
    const res = await confirm()
    expect(res.statusCode).toBe(201)
    const attrIdx = db.sql.findIndex(s => s.includes('SET partner_code_id = $1, signup_request_id = $2'))
    expect(db.params[attrIdx]![0]).toBeNull()
  })

  it('mot de passe faible ou compromis refusé AVANT de consommer le lien', async () => {
    const weak = await confirm({ password: 'motdepasse' })
    expect(weak.statusCode).toBe(400)
    expect(JSON.parse(weak.body).passwordError).toBe('too_short')
    db.breachCheck = true
    breachedMock.mockResolvedValueOnce(true)
    const breached = await confirm()
    expect(breached.statusCode).toBe(400)
    expect(JSON.parse(breached.body).passwordError).toBe('breached')
    expect(db.sql.some(s => s.includes("SET status = 'provisioning'"))).toBe(false)
  })

  it('lien invalide, expiré ou déjà utilisé → 410, rien n’est créé', async () => {
    db.claimRow = null
    const res = await confirm()
    expect(res.statusCode).toBe(410)
    expect(createTenantMock).not.toHaveBeenCalled()
  })

  it('adresse déjà cliente → 409, demande marquée refusée, rien n’est créé', async () => {
    db.alreadyRegistered = true
    const res = await confirm()
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).alreadyRegistered).toBe(true)
    expect(db.sql.some(s => s.includes("SET status = 'rejected'"))).toBe(true)
    expect(createTenantMock).not.toHaveBeenCalled()
  })

  it('inscriptions fermées entre-temps → 403 sans consommer le lien', async () => {
    db.open = false
    expect((await confirm()).statusCode).toBe(403)
    expect(db.sql.some(s => s.includes("SET status = 'provisioning'"))).toBe(false)
  })

  it('collision de slug : nouvelle tentative avec suffixe', async () => {
    createTenantMock.mockRejectedValueOnce(new TenantSlugConflictError('x'))
    const res = await confirm()
    expect(res.statusCode).toBe(201)
    expect(createTenantMock).toHaveBeenCalledTimes(2)
    expect(createTenantMock.mock.calls[1]![1].slug).toMatch(/^societe-ivoirienne-de-test-[0-9a-f]{4}$/)
  })

  it('schéma déjà présent pour le slug : jamais réutilisé, suffixe à la place', async () => {
    db.takenSchemas = ['tenant_societe_ivoirienne_de_test']
    const res = await confirm()
    expect(res.statusCode).toBe(201)
    expect(createTenantMock).toHaveBeenCalledTimes(1)
    expect(createTenantMock.mock.calls[0]![1].slug).toMatch(/^societe-ivoirienne-de-test-[0-9a-f]{4}$/)
  })

  it('échec de l’attribution : l’inscription passe tout de même « créée »', async () => {
    const base = queryMock.getMockImplementation()!
    queryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SET partner_code_id = $1, signup_request_id = $2')) throw new Error('column missing')
      return base(sql, params)
    })
    const res = await confirm()
    expect(res.statusCode).toBe(201)
    expect(db.sql.some(s => s.includes("SET status = 'created'"))).toBe(true)
  })

  it('échec de création : 500 générique et le lien est remis en jeu', async () => {
    createTenantMock.mockRejectedValueOnce(new Error('provision failed: secret detail'))
    const res = await confirm()
    expect(res.statusCode).toBe(500)
    expect(res.body).not.toContain('secret detail')
    expect(db.sql.some(s => s.includes("SET status = 'pending' WHERE id = $1 AND status = 'provisioning'"))).toBe(true)
  })

  it('corps surnuméraire refusé', async () => {
    expect((await confirm({ planType: 'enterprise' })).statusCode).toBe(400)
  })
})
