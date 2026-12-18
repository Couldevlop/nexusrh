/**
 * Candidatures et loi CI n° 2013-450 (étude ARTCI du 18/12/2026, écart B-04).
 *
 *  - art. 28 : la candidature publique exige l'acceptation de la notice
 *    d'information ; l'horodatage et la version de la notice sont stockés ;
 *    la page carrières reçoit de quoi afficher la notice (responsable, durée,
 *    contact, traitement par IA) ;
 *  - art. 16, 43 : suppression définitive d'une candidature par admin/hr_manager,
 *    CV et traces liées compris ; supprimer une offre ne laisse plus de
 *    candidatures orphelines.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock, releaseMock } = vi.hoisted(() => ({ queryMock: vi.fn(), releaseMock: vi.fn() }))
vi.mock('pg', () => ({
  Pool: vi.fn(function () {
    return {
      query: queryMock,
      end: vi.fn(),
      connect: vi.fn(async () => ({ query: queryMock, release: releaseMock })),
    }
  }),
}))
vi.mock('../../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
}))
vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
    ai: { apiKey: 'sk-ant-test', model: 'claude-sonnet-4', maxTokens: 1024, temperature: 0.3 },
    mistral: { apiKey: '', model: 'mistral-large', apiUrl: 'https://api.mistral.ai/v1' },
  },
}))
vi.mock('../../db/provisioning.js', () => ({
  ensureRecruitmentSchemaMigrated: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../services/tenant-modules.service.js', async (orig) => ({
  ...(await orig<typeof import('../../services/tenant-modules.service.js')>()),
  getModulesForSchema: vi.fn(async () => ({ ai: true, interview_sim: false })),
}))

import authPlugin from '../../plugins/auth.js'
import recruitmentRoutes from './recruitment.routes.js'

const SLUG = 'sotra'
const SCHEMA = 'tenant_sotra'
const JOB = '11111111-1111-4111-8111-111111111111'
const APP = '22222222-2222-4222-8222-222222222222'

let app: FastifyInstance
beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(import('@fastify/multipart'), { limits: { fileSize: 10 * 1024 * 1024 } })
  await app.register(recruitmentRoutes, { prefix: '/recruitment' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => { queryMock.mockReset(); releaseMock.mockReset() })

function token(role: string): string {
  return app.jwt.sign({ sub: 'u-' + role, tenantId: 't1', schemaName: SCHEMA, role, email: `${role}@sotra.ci`, firstName: 'T', lastName: 'U', employeeId: null })
}

function mockApply(): void {
  queryMock.mockImplementation((sql: string) => {
    const s = String(sql)
    if (s.includes('FROM platform.tenants')) return Promise.resolve({ rows: [{ schema_name: SCHEMA, name: 'SOTRA', slug: SLUG, application_retention_months: null, recruitment_privacy_contact: 'rh@sotra.ci' }] })
    if (s.includes('recruitment_jobs') && s.includes('visibility')) return Promise.resolve({ rows: [{ id: JOB, title: 'Développeur', screening_questions: [] }] })
    if (s.includes('INSERT INTO') && s.includes('applications')) return Promise.resolve({ rows: [{ id: 'app-1' }] })
    return Promise.resolve({ rows: [] })
  })
}
const insertCall = () => queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO') && String(c[0]).includes('applications'))
const URL_APPLY = `/recruitment/public/${SLUG}/jobs/${JOB}/apply`
const BASE = { first_name: 'Awa', last_name: 'Kone', email: 'awa.kone@example.com' }

describe('art. 28 — consentement à la notice d\'information', () => {
  it('candidature SANS acceptation de la notice → 400, rien n\'est enregistré', async () => {
    mockApply()
    const res = await app.inject({ method: 'POST', url: URL_APPLY, payload: BASE })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/notice|données personnelles/i)
    expect(insertCall()).toBeFalsy()
  })
  it('acceptation explicitement refusée (false) → 400', async () => {
    mockApply()
    const res = await app.inject({ method: 'POST', url: URL_APPLY, payload: { ...BASE, privacy_consent: false } })
    expect(res.statusCode).toBe(400)
    expect(insertCall()).toBeFalsy()
  })
  it('JSON avec acceptation → 201, horodatage et version de la notice stockés', async () => {
    mockApply()
    const res = await app.inject({ method: 'POST', url: URL_APPLY, payload: { ...BASE, privacy_consent: true } })
    expect(res.statusCode).toBe(201)
    const sql = String(insertCall()?.[0])
    expect(sql).toContain('privacy_consent_at')
    expect(sql).toContain('privacy_notice_version')
    const params = insertCall()?.[1] as unknown[]
    expect(params[params.length - 1]).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
  it('multipart : la case cochée arrive en chaîne "true" → 201', async () => {
    mockApply()
    const boundary = '----privacy1'
    let body = ''
    for (const [k, v] of Object.entries({ ...BASE, privacy_consent: 'true' })) {
      body += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`
    }
    body += `--${boundary}--\r\n`
    const res = await app.inject({
      method: 'POST', url: URL_APPLY,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.from(body, 'utf-8'),
    })
    expect(res.statusCode).toBe(201)
  })
})

describe('art. 28 — la page carrières reçoit le contenu de la notice', () => {
  it('liste des offres : responsable, durée de conservation, contact, IA', async () => {
    queryMock.mockImplementation((sql: string) => {
      const s = String(sql)
      if (s.includes('FROM platform.tenants')) {
        return Promise.resolve({ rows: [{ schema_name: SCHEMA, name: 'SOTRA', slug: SLUG, application_retention_months: 12, recruitment_privacy_contact: 'dpo@sotra.ci' }] })
      }
      return Promise.resolve({ rows: [], rowCount: 0 })
    })
    const res = await app.inject({ method: 'GET', url: `/recruitment/public/${SLUG}/jobs` })
    expect(res.statusCode).toBe(200)
    expect(res.json().privacyNotice).toEqual({
      controller: 'SOTRA', retentionMonths: 12, contactEmail: 'dpo@sotra.ci', aiProcessing: true,
      version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) as unknown as string,
    })
  })
  it('durée non renseignée → 24 mois par défaut', async () => {
    queryMock.mockImplementation((sql: string) => {
      const s = String(sql)
      if (s.includes('FROM platform.tenants')) {
        return Promise.resolve({ rows: [{ schema_name: SCHEMA, name: 'SOTRA', slug: SLUG, application_retention_months: null, recruitment_privacy_contact: null }] })
      }
      return Promise.resolve({ rows: [], rowCount: 0 })
    })
    const res = await app.inject({ method: 'GET', url: `/recruitment/public/${SLUG}/jobs` })
    expect(res.json().privacyNotice.retentionMonths).toBe(24)
    expect(res.json().privacyNotice.contactEmail).toBeNull()
  })
})

describe('art. 16 et 43 — suppression définitive d\'une candidature', () => {
  it('réservée admin/hr_manager — hr_officer refusé (403)', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/recruitment/applications/${APP}`, headers: { authorization: `Bearer ${token('hr_officer')}` } })
    expect(res.statusCode).toBe(403)
  })
  it('candidature inconnue → 404', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    const res = await app.inject({ method: 'DELETE', url: `/recruitment/applications/${APP}`, headers: { authorization: `Bearer ${token('hr_manager')}` } })
    expect(res.statusCode).toBe(404)
  })
  it('candidature embauchée → 409 (dossier devenu salarié)', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (String(sql).includes('SELECT id, stage FROM')) return Promise.resolve({ rows: [{ id: APP, stage: 'hired' }] })
      return Promise.resolve({ rows: [] })
    })
    const res = await app.inject({ method: 'DELETE', url: `/recruitment/applications/${APP}`, headers: { authorization: `Bearer ${token('admin')}` } })
    expect(res.statusCode).toBe(409)
  })
  it('efface la candidature ET ses traces, en transaction, et journalise', async () => {
    queryMock.mockImplementation((sql: string) => {
      const s = String(sql)
      if (s.includes('SELECT id, stage FROM')) return Promise.resolve({ rows: [{ id: APP, stage: 'rejected' }] })
      if (s.includes('to_regclass')) return Promise.resolve({ rows: [{ contract_proposals: true, recruitment_decisions: true, onboarding_journeys: false, sourced_profiles: true, application_stage_history: true }] })
      if (s.includes(`DELETE FROM "${SCHEMA}".applications`)) return Promise.resolve({ rows: [], rowCount: 1 })
      return Promise.resolve({ rows: [], rowCount: 0 })
    })
    const res = await app.inject({ method: 'DELETE', url: `/recruitment/applications/${APP}`, headers: { authorization: `Bearer ${token('hr_manager')}` } })
    expect(res.statusCode).toBe(200)
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    expect(sqls).toContain('BEGIN')
    expect(sqls).toContain('COMMIT')
    expect(sqls.some((s) => s.includes(`DELETE FROM "${SCHEMA}".contract_proposals`))).toBe(true)
    expect(sqls.some((s) => s.includes(`DELETE FROM "${SCHEMA}".applications`))).toBe(true)
    const audit = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(audit?.[1]).toContain('recruitment.application_deleted')
    expect(releaseMock).toHaveBeenCalled()
  })
})

describe('suppression d\'une offre — plus de candidatures orphelines', () => {
  it('candidatures en cours ou embauches → 409, rien n\'est supprimé', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (String(sql).includes('count(*) FILTER')) return Promise.resolve({ rows: [{ active: 2, total: 5 }] })
      return Promise.resolve({ rows: [] })
    })
    const res = await app.inject({ method: 'DELETE', url: `/recruitment/jobs/${JOB}`, headers: { authorization: `Bearer ${token('admin')}` } })
    expect(res.statusCode).toBe(409)
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('DELETE FROM'))).toBe(false)
  })
  it('uniquement des candidatures rejetées → elles sont effacées avec l\'offre', async () => {
    queryMock.mockImplementation((sql: string) => {
      const s = String(sql)
      if (s.includes('count(*) FILTER')) return Promise.resolve({ rows: [{ active: 0, total: 3 }] })
      if (s.includes('SELECT id FROM') && s.includes('job_id = $1')) return Promise.resolve({ rows: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }] })
      if (s.includes('to_regclass')) return Promise.resolve({ rows: [{}] })
      if (s.includes(`DELETE FROM "${SCHEMA}".applications`)) return Promise.resolve({ rows: [], rowCount: 3 })
      return Promise.resolve({ rows: [], rowCount: 1 })
    })
    const res = await app.inject({ method: 'DELETE', url: `/recruitment/jobs/${JOB}`, headers: { authorization: `Bearer ${token('admin')}` } })
    expect(res.statusCode).toBe(200)
    expect(res.json().deletedApplications).toBe(3)
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    const delApps = sqls.findIndex((s) => s.includes(`DELETE FROM "${SCHEMA}".applications`))
    const delJob = sqls.findIndex((s) => s.includes(`DELETE FROM "${SCHEMA}".recruitment_jobs`))
    expect(delApps).toBeGreaterThan(-1)
    expect(delJob).toBeGreaterThan(delApps)
    expect(sqls).toContain('COMMIT')
  })
})
