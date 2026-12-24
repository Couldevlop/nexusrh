import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))

// Borne d'attente email courte pour tester le comportement « SMTP qui pend »
// sans ralentir la suite (production : 8 s).
vi.hoisted(() => { process.env['EMAIL_WAIT_MS'] = '50' })
vi.mock('pg', () => ({
  Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }),
}))

const { setTokenEpochMock } = vi.hoisted(() => ({
  setTokenEpochMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../services/redis.js', () => ({
  blacklistToken:     vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
  setTokenEpoch:      setTokenEpochMock,
}))

vi.mock('../../db/provisioning.js', () => ({
  provisionTenantSchema: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../services/email.js', () => ({
  sendEmployeeWelcomeEmail: vi.fn().mockResolvedValue({ sent: true }),
  sendTestEmail:            vi.fn().mockResolvedValue(undefined),
}))

// Par défaut : hôte sortant/SMTP considéré sûr (pass-through). Les tests SSRF
// dédiés surchargent avec mockRejectedValueOnce(new SsrfBlockedError(...)).
vi.mock('@nexusrhci/shared/ssrf-guard', () => ({
  isSafeOutboundUrl:      vi.fn(async () => ({ ok: true as const })),
  assertSafeOutboundUrl:  vi.fn(async (raw: string) => new URL(raw)),
  assertSafeOutboundHost: vi.fn(async () => undefined),
  SsrfBlockedError:       class extends Error {},
}))

vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
  },
}))

import authPlugin from '../../plugins/auth.js'
import settingsRoutes from './settings.routes.js'
import { sendTestEmail, sendEmployeeWelcomeEmail } from '../../services/email.js'
import { assertSafeOutboundHost, SsrfBlockedError } from '@nexusrhci/shared/ssrf-guard'

const TENANT = 'tenant_sotra'
const UUID_A = '11111111-1111-1111-1111-111111111111'

function tokenFor(app: FastifyInstance, role: string, tenantId: string | null = 't1') {
  return app.jwt.sign({
    sub: 'u-' + role, tenantId, schemaName: TENANT, role,
    email: `${role}@sotra.ci`, firstName: 'A', lastName: 'B', employeeId: null,
  })
}

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(settingsRoutes, { prefix: '/settings' })
  await app.ready()
})

afterAll(async () => { await app.close() })

beforeEach(() => {
  queryMock.mockReset()
  vi.mocked(assertSafeOutboundHost).mockReset().mockResolvedValue(undefined)
  setTokenEpochMock.mockClear()
})

describe('PATCH /settings/tenant — Zod + audit (OWASP A03 + A09)', () => {
  it('refuse champs inconnus (.strict)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'OK', isAdmin: true },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse primary_color au format libre (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { primary_color: 'red' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse at_rate hors plage CNPS CI (0.02-0.05) — 400', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { at_rate: 0.5 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('un hr_manager NE PEUT PAS modifier le tenant (403)', async () => {
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Hack' },
    })
    expect(res.statusCode).toBe(403)
  })

  it('admin modifie + trace audit settings.tenant_updated', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 't1', name: 'Sotra v2', at_rate: '0.03' }] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }) // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Sotra v2', at_rate: 0.03, primary_color: '#E85D04' },
    })
    expect(res.statusCode).toBe(200)
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('settings.tenant_updated')
    const changes = JSON.parse(auditCall?.[1]?.[4] as string)
    expect(changes.modifiedFields).toEqual(expect.arrayContaining(['name', 'at_rate', 'primary_color']))
  })

  it.each(['2999-01-01', '1900-01-01', '15/03/2020', '2020-02-30'])(
    'P1-6 : date d\'affiliation CNPS invalide (%s) → 400', async (d) => {
      const res = await app.inject({
        method: 'PATCH', url: '/settings/tenant',
        headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
        payload: { cnps_affiliation_date: d },
      })
      expect(res.statusCode).toBe(400)
    })

  it.each([['2001-05-14', '2001-05-14'], ['', null], [null, null]])(
    'P1-6 : date d\'affiliation CNPS %j enregistrée → %j', async (input, stored) => {
      queryMock
        .mockResolvedValueOnce({ rows: [{ id: 't1' }] })
        .mockResolvedValueOnce({ rows: [] })
      const res = await app.inject({
        method: 'PATCH', url: '/settings/tenant',
        headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
        payload: { cnps_affiliation_date: input },
      })
      expect(res.statusCode).toBe(200)
      const upd = queryMock.mock.calls[0]!
      expect(String(upd[0])).toContain('cnps_affiliation_date = $1')
      expect((upd[1] as unknown[])[0]).toBe(stored)
    })

  it('admin active la génération de proposition de contrat (booléen strict)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 't1', contract_generation_enabled: true }] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }) // audit_log
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { contract_generation_enabled: true },
    })
    expect(res.statusCode).toBe(200)
    const update = queryMock.mock.calls.find((c) => String(c[0]).startsWith('UPDATE platform.tenants'))
    expect(String(update?.[0])).toContain('contract_generation_enabled = $1')
    expect(update?.[1]?.[0]).toBe(true)

    const bad = await app.inject({
      method: 'PATCH', url: '/settings/tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { contract_generation_enabled: 'oui' },
    })
    expect(bad.statusCode).toBe(400)
  })

  it('accepte un logo data URL réaliste (~60 Ko) — pas de 400 sur la borne max', async () => {
    // Régression : le plafond .max(8192) rejetait tout vrai logo (une data URL
    // base64 de 1 Mo ≈ 1,37 M car.), faisant échouer le PATCH complet — donc
    // ni le logo NI les couleurs ne s'appliquaient. Un logo modeste dépasse déjà.
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 't1', name: 'SOTRA' }] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }) // audit_log

    const logoDataUrl = 'data:image/png;base64,' + 'A'.repeat(60_000)
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { primary_color: '#E85D04', logo_url: logoDataUrl },
    })
    expect(res.statusCode).toBe(200)
  })
})

describe('GET /settings/legal-entities — date d\'affiliation CNPS (P1-6)', () => {
  it('renvoie la date en chaîne AAAA-MM-JJ (jamais un objet Date décalé par le fuseau)', async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 'le1', name: 'F', cnps_affiliation_date: '2001-05-14', employees_count: 0 }] })
    const res = await app.inject({
      method: 'GET', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data[0].cnps_affiliation_date).toBe('2001-05-14')
    const list = queryMock.mock.calls.find((c) => String(c[0]).includes('employees_count'))!
    expect(String(list[0])).toMatch(/le\.\*,[\s\S]*TO_CHAR\(le\.cnps_affiliation_date, 'YYYY-MM-DD'\) AS cnps_affiliation_date/)
  })
})

describe('POST /settings/legal-entities — Zod + audit + bornes AT (OWASP A03 + A04 + A09)', () => {
  it('refuse name vide (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: '' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse at_rate hors plage 0.02-0.05 (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Filiale Plateau', at_rate: 0.1 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse legal_form hors énum (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'F', legal_form: 'INC' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('création OK + audit settings.legal_entity_created', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'le-1', name: 'Filiale Cocody', at_rate: '0.03' }] }) // INSERT
      .mockResolvedValueOnce({ rows: [] }) // UPDATE platform.tenants (active has_subsidiaries)
      .mockResolvedValueOnce({ rows: [] }) // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Filiale Cocody', at_rate: 0.03, cnps_number: 'CI-123-X' },
    })
    expect(res.statusCode).toBe(201)
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('settings.legal_entity_created')
    // La 1re entité = l'entreprise elle-même : la bascule multi-filiales exige ≥ 2 entités
    const flip = queryMock.mock.calls.find((c) => String(c[0]).includes('has_subsidiaries = true'))
    expect(String(flip?.[0])).toMatch(/count\(\*\) FROM "[^"]+"\.legal_entities\) >= 2/)
  })

  it('création : le sous-groupe « RH Filiale <nom> » naît dans la MÊME instruction, noms passés en paramètres, siège exclu', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'le-1', name: 'Filiale Cocody', _hab_group_ok: true }] })
      .mockResolvedValue({ rows: [] })
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { name: 'Filiale Cocody' },
    })
    expect(res.statusCode).toBe(201)
    const ins = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO "tenant_sotra".legal_entities'))!
    const sql = String(ins[0])
    expect(sql).toContain('INSERT INTO "tenant_sotra".hab_subgroups')
    expect(sql).toContain('ins.is_head_office = false')
    expect(sql).toContain('ON CONFLICT (legal_entity_id) DO NOTHING')
    // Constantes partagées, pas de littéraux recopiés dans le SQL.
    expect(sql).not.toContain("'RH Filiale '")
    expect(sql).not.toContain("'DRH Groupe'")
    expect((ins[1] as unknown[]).slice(13)).toEqual(['DRH Groupe', 'RH Filiale ', null]) // $16 : date d'affiliation CNPS
    // L'indicateur interne n'est pas exposé.
    expect(JSON.parse(res.body).data._hab_group_ok).toBeUndefined()
  })

  it('création : groupe DRH introuvable => la filiale est créée quand même (201), anomalie journalisée', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'le-2', name: 'Filiale X', _hab_group_ok: false }] })
      .mockResolvedValue({ rows: [] })
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { name: 'Filiale X' },
    })
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body).data.id).toBe('le-2')
  })

  it('RAF de filiale : un utilisateur non éligible est refusé (400), aucune insertion', async () => {
    queryMock.mockResolvedValueOnce({ rows: [], rowCount: 0 }) // isValidRaf
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'RG Bénin', raf_user_id: '11111111-1111-4111-8111-111111111111' },
    })
    expect(res.statusCode).toBe(400)
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('INSERT INTO'))).toBe(false)
  })

  it('RAF de filiale : désigné à la modification (PATCH)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 }) // isValidRaf
      .mockResolvedValueOnce({ rows: [{ id: 'le-1', raf_user_id: '11111111-1111-4111-8111-111111111111' }] }) // UPDATE
      .mockResolvedValue({ rows: [] })
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/legal-entities/22222222-2222-4222-8222-222222222222',
      headers: { authorization: `Bearer ${token}` },
      payload: { raf_user_id: '11111111-1111-4111-8111-111111111111' },
    })
    expect(res.statusCode).toBe(200)
    const upd = queryMock.mock.calls.find((c) => String(c[0]).includes('UPDATE') && String(c[0]).includes('legal_entities'))
    expect(String(upd?.[0])).toContain('raf_user_id = $1')
  })

  it('taux AT borné par le pack du pays : 3,5 % refusé pour une filiale BF (taux légal 1,5 %)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'RG Burkina', country_code: 'BFA', legislation_pack_code: 'BFA-2024', at_rate: 0.035 },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('1,5')
  })

  it('taux AT 1,5 % accepté pour une filiale BF', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: 'le-bf', name: 'RG Burkina' }] }).mockResolvedValue({ rows: [] })
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'RG Burkina', country_code: 'BFA', legislation_pack_code: 'BFA-2024', at_rate: 0.015 },
    })
    expect(res.statusCode).toBe(201)
  })

  it('accepte legal_form « SASU » + at_rate en chaîne (régression mismatch front↔back)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'le-2', name: 'Filiale SASU', at_rate: '0.03' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/legal-entities',
      headers: { authorization: `Bearer ${token}` },
      // legal_form proposé par l'UI + at_rate envoyé en chaîne (coerce)
      payload: { name: 'Filiale SASU', legal_form: 'SASU', at_rate: '0.03' },
    })
    expect(res.statusCode).toBe(201)
  })
})

describe('PATCH /settings/legal-entities/:id — UUID + audit', () => {
  it('refuse id non-UUID (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: '/settings/legal-entities/not-uuid',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'X' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('update OK + audit settings.legal_entity_updated', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ legislation_pack_code: 'CIV-2024', country_code: 'CIV' }] }) // pack de la filiale (bornes AT)
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, at_rate: '0.04' }] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }) // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'PATCH', url: `/settings/legal-entities/${UUID_A}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { at_rate: 0.04 },
    })
    expect(res.statusCode).toBe(200)
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('settings.legal_entity_updated')
  })
})

describe('PATCH /settings/legal-entities/:id — siège social (isHeadOffice)', () => {
  it('{ isHeadOffice: true } -> 200, colonne is_head_office écrite, réponse isHeadOffice: true', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: UUID_A, is_head_office: true }] }) // UPDATE
      .mockResolvedValueOnce({ rows: [] }) // audit_log
    const res = await app.inject({
      method: 'PATCH', url: `/settings/legal-entities/${UUID_A}`,
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { isHeadOffice: true },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data.isHeadOffice).toBe(true)
    const upd = queryMock.mock.calls.find((c) => String(c[0]).includes('UPDATE') && String(c[0]).includes('legal_entities'))
    expect(String(upd?.[0])).toContain('is_head_office = $1')
    expect(upd?.[1]?.[0]).toBe(true)
  })

  it('isHeadOffice: "yes" -> 400', async () => {
    const res = await app.inject({
      method: 'PATCH', url: `/settings/legal-entities/${UUID_A}`,
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { isHeadOffice: 'yes' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('hr_manager ne peut pas modifier (admin uniquement)', async () => {
    const res = await app.inject({
      method: 'PATCH', url: `/settings/legal-entities/${UUID_A}`,
      headers: { authorization: `Bearer ${tokenFor(app, 'hr_manager')}` },
      payload: { isHeadOffice: true },
    })
    expect(res.statusCode).toBe(403)
  })
})

describe('POST /settings/payroll-rules — Zod + audit (taux cotisation critique)', () => {
  it('refuse type hors énum (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/payroll-rules',
      headers: { authorization: `Bearer ${token}` },
      payload: { code: '9999', name: 'Bonus', type: 'magic' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('création OK + audit settings.payroll_rule_created', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] }) // code libre
      .mockResolvedValueOnce({ rows: [{ id: 'rule-1', code: 'P01', name: 'Prime de salissure' }] })
      .mockResolvedValueOnce({ rows: [] }) // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/payroll-rules',
      headers: { authorization: `Bearer ${token}` },
      payload: { code: 'P01', name: 'Prime de salissure', type: 'earning' },
    })
    expect(res.statusCode).toBe(201)
    expect(JSON.stringify(queryMock.mock.calls)).toContain('VAR:C_P01')
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('settings.payroll_rule_created')
  })
})

describe('POST /settings/payroll-rules — jamais de rubrique sans effet', () => {
  const post = (payload: object) => app.inject({
    method: 'POST', url: '/settings/payroll-rules', headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` }, payload,
  })
  it.each([
    ['cotisation avec taux', { code: 'P02', name: 'X', type: 'employee_contribution', rate: 0.065 }],
    ['formule libre', { code: 'P02', name: 'X', type: 'earning', formula: 'BRUT * 0.05' }],
    ['variable du moteur', { code: 'P02', name: 'X', type: 'earning', formula: 'VAR:PRIME_PANIER' }],
    ['code standard', { code: '2000', name: 'X', type: 'earning' }],
    ['code trop long', { code: 'ABCDEFGHIJK', name: 'X', type: 'earning' }],
  ])('%s → 400', async (_n, payload) => {
    const res = await post(payload)
    expect(res.statusCode).toBe(400)
    expect(queryMock.mock.calls.some(c => String(c[0]).includes('payroll_rules'))).toBe(false)
  })
  it('code déjà pris → 409', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{}] })
    expect((await post({ code: 'P01', name: 'X', type: 'earning' })).statusCode).toBe(409)
  })
})

describe('POST /settings/import/:type — cap CSV + whitelist + audit (OWASP A03 + A04 + A09)', () => {
  it('refuse type hors whitelist (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/users',
      headers: { authorization: `Bearer ${token}` },
      payload: { headers: ['email'], rows: [['a@b.ci']] },
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toContain('Type d\'import invalide')
  })

  it('refuse > 10 000 lignes (413)', async () => {
    const token = tokenFor(app, 'admin')
    const tooManyRows = Array.from({ length: 10_001 }, (_, i) => [`emp${i}@sotra.ci`])
    const res = await app.inject({
      method: 'POST', url: '/settings/import/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: { headers: ['email'], rows: tooManyRows },
    })
    expect(res.statusCode).toBe(413)
  })

  it('refuse > 50 colonnes (413)', async () => {
    const token = tokenFor(app, 'admin')
    const tooManyHeaders = Array.from({ length: 51 }, (_, i) => `col${i}`)
    const res = await app.inject({
      method: 'POST', url: '/settings/import/employees',
      headers: { authorization: `Bearer ${token}` },
      payload: { headers: tooManyHeaders, rows: [['x']] },
    })
    expect(res.statusCode).toBe(413)
  })

  it('import departments OK + audit settings.import_completed', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] }) // SELECT existing department
      .mockResolvedValueOnce({ rows: [] }) // INSERT department
      .mockResolvedValueOnce({ rows: [] }) // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/departments',
      headers: { authorization: `Bearer ${token}` },
      payload: { headers: ['nom', 'code'], rows: [['Logistique', 'LOG']] },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.inserted).toBe(1)
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('settings.import_completed')
  })

  it('import departments avec responsable_email → lookup manager_id', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })                       // SELECT existing department
      .mockResolvedValueOnce({ rows: [{ id: 'usr-mgr-1' }] })    // SELECT users by email
      .mockResolvedValueOnce({ rows: [] })                       // INSERT department
      .mockResolvedValueOnce({ rows: [] })                       // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/departments',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['nom', 'code', 'responsable_email'],
        rows: [['Logistique', 'LOG', 'manager@sotra.ci']],
      },
    })
    expect(res.statusCode).toBe(200)
    const insertCall = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO') && String(c[0]).includes('departments'))
    expect(insertCall?.[1]?.[2]).toBe('usr-mgr-1')  // manager_id résolu
  })
})

describe('POST /settings/import/:type — nouveaux types (whitelist élargie)', () => {
  it('accepte type pay-slips (auparavant rejeté par whitelist)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })   // SELECT employees
      .mockResolvedValueOnce({ rows: [] })                   // SELECT existing pay_slip
      .mockResolvedValueOnce({ rows: [{ id: 'per-1' }] })   // SELECT pay_periods
      // Devise du pays du tenant (pack législatif) écrite sur le bulletin.
      .mockResolvedValueOnce({ rows: [{ id: 't1', default_country_code: 'CIV', at_rate: '0.020' }] })
      .mockResolvedValueOnce({ rows: [] })                   // INSERT pay_slips
      .mockResolvedValueOnce({ rows: [] })                   // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/pay-slips',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'periode', 'salaire_brut', 'cotis_cnps_sal', 'its', 'net_paye', 'cout_employeur'],
        rows: [['a@b.ci', '2024-06', '300000', '18900', '500', '280600', '342000']],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).inserted).toBe(1)
  })

  it('accepte type mobile-money + valide opérateur whitelist', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })   // SELECT employees
      .mockResolvedValueOnce({ rows: [] })                   // UPDATE employees mobile_money
      .mockResolvedValueOnce({ rows: [] })                   // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/mobile-money',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'operateur', 'numero_telephone'],
        rows: [['a@b.ci', 'wave', '+225 07 12 34 56']],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).inserted).toBe(1)
  })

  it('mobile-money refuse opérateur hors whitelist', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })   // SELECT employees
      .mockResolvedValueOnce({ rows: [] })                   // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/mobile-money',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'operateur', 'numero_telephone'],
        rows: [['a@b.ci', 'bitcoin', '+225 07 12 34 56']],
      },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.inserted).toBe(0)
    expect(body.errors[0]).toContain('bitcoin')
  })

  it('import contracts OK (handler nouveau)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })   // SELECT employees
      .mockResolvedValueOnce({ rows: [] })                   // INSERT contracts
      .mockResolvedValueOnce({ rows: [] })                   // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/contracts',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'type_contrat', 'date_debut', 'date_fin', 'salaire_base', 'periode_essai_jours', 'convention_collective', 'lieu_travail'],
        rows: [['a@b.ci', 'cdi', '2024-01-15', '', '450000', '60', 'Transport CI', 'Abidjan Plateau']],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).inserted).toBe(1)
  })

  it('contracts refuse type hors whitelist (OWASP A03)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })
      .mockResolvedValueOnce({ rows: [] })

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/contracts',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'type_contrat', 'date_debut', 'salaire_base'],
        rows: [['a@b.ci', 'esclavage', '2024-01-15', '450000']],
      },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.inserted).toBe(0)
    expect(body.errors[0]).toContain('esclavage')
  })

  it('contracts refuse salaire hors borne (OWASP A04)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })
      .mockResolvedValueOnce({ rows: [] })

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/contracts',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'type_contrat', 'date_debut', 'salaire_base'],
        rows: [['a@b.ci', 'cdi', '2024-01-15', '999999999']],
      },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.inserted).toBe(0)
    expect(body.errors[0]).toContain('hors borne')
  })

  it('import expenses OK (handler nouveau)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })   // SELECT employees
      .mockResolvedValueOnce({ rows: [] })                   // INSERT expense_reports
      .mockResolvedValueOnce({ rows: [] })                   // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/expenses',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'titre', 'mois', 'montant_total', 'statut'],
        rows: [['a@b.ci', 'Mission Yamoussoukro', '2024-06', '25000', 'approved']],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).inserted).toBe(1)
  })

  it('expenses refuse mois mal formé (anti SQL injection)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })   // SELECT employees
      .mockResolvedValueOnce({ rows: [] })                   // audit_log (auditLogSettings)

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/expenses',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'titre', 'mois', 'montant_total', 'statut'],
        rows: [['a@b.ci', 'X', '06/2024', '25000', 'approved']],
      },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.inserted).toBe(0)
    expect(body.errors[0]).toContain('06/2024')
  })

  it('expenses refuse statut hors énum (OWASP A03)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'emp-1' }] })   // SELECT employees
      .mockResolvedValueOnce({ rows: [] })                   // audit_log

    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/import/expenses',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        headers: ['email_employe', 'titre', 'mois', 'montant_total', 'statut'],
        rows: [['a@b.ci', 'X', '2024-06', '25000', 'magic_status']],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).errors[0]).toContain('magic_status')
  })

  it('refuse encore les types non whitelistés (defense in depth)', async () => {
    const token = tokenFor(app, 'admin')
    for (const badType of ['users', 'tokens', 'audit_log', 'platform_users']) {
      const res = await app.inject({
        method: 'POST', url: `/settings/import/${badType}`,
        headers: { authorization: `Bearer ${token}` },
        payload: { headers: ['x'], rows: [['y']] },
      })
      expect(res.statusCode).toBe(400)
      expect(JSON.parse(res.body).error).toContain('Type d\'import invalide')
    }
  })
})

describe('GET/PUT /settings/email — SMTP tenant (option C)', () => {
  it('GET refuse un non-admin (403)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/settings/email',
      headers: { authorization: `Bearer ${tokenFor(app, 'hr_manager')}` },
    })
    expect(res.statusCode).toBe(403)
  })

  it('GET renvoie la config SMTP sans le mot de passe (hasPassword masqué)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{
      sender_email: 'rh@sotra.ci', sender_name: 'RH SOTRA',
      smtp_host: 'smtp.sotra.ci', smtp_port: 587, smtp_secure: false,
      smtp_user: 'rh@sotra.ci', smtp_pass_enc: 'iv:tag:cipher',
    }] })
    const res = await app.inject({
      method: 'GET', url: '/settings/email',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as { data: Record<string, unknown> }
    expect(body.data.smtpHost).toBe('smtp.sotra.ci')
    expect(body.data.hasPassword).toBe(true)
    expect(body.data.smtpConfigured).toBe(true)
    // le secret chiffré ne doit JAMAIS sortir
    expect(JSON.stringify(body.data)).not.toContain('cipher')
    expect(JSON.stringify(body.data)).not.toContain('smtp_pass_enc')
  })

  it('PUT refuse un non-admin (403)', async () => {
    const res = await app.inject({
      method: 'PUT', url: '/settings/email',
      headers: { authorization: `Bearer ${tokenFor(app, 'hr_officer')}` },
      payload: { smtpHost: 'smtp.x.ci' },
    })
    expect(res.statusCode).toBe(403)
  })

  it('PUT enregistre host/port/user/secure (sans mot de passe → pas de chiffrement requis)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] }) // UPDATE platform.tenants
      .mockResolvedValueOnce({ rows: [] }) // INSERT audit_log
    const res = await app.inject({
      method: 'PUT', url: '/settings/email',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      // IP publique littérale : hôte SMTP valide sans dépendre du DNS réseau.
      payload: { smtpHost: '8.8.8.8', smtpPort: 587, smtpUser: 'rh@sotra.ci', smtpSecure: false },
    })
    expect(res.statusCode).toBe(200)
    const upd = queryMock.mock.calls.find((c) => /UPDATE platform\.tenants SET/.test(String(c[0])))
    expect(upd).toBeDefined()
    expect(String(upd?.[0])).toContain('smtp_host')
  })

  it('PUT refuse un port hors bornes (400)', async () => {
    const res = await app.inject({
      method: 'PUT', url: '/settings/email',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { smtpPort: 99999 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('PUT refuse un smtpHost interne (SSRF, 169.254.169.254) — 422, rien enregistré', async () => {
    vi.mocked(assertSafeOutboundHost).mockRejectedValueOnce(new SsrfBlockedError('Adresse IP privée/interne interdite'))
    const res = await app.inject({
      method: 'PUT', url: '/settings/email',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { smtpHost: '169.254.169.254' },
    })
    expect(res.statusCode).toBe(422)
    // aucun message d'erreur brut (résolveur/DNS) ne doit fuiter
    expect(JSON.stringify(res.body)).not.toContain('DNS')
    const upd = queryMock.mock.calls.find((c) => /UPDATE platform\.tenants SET/.test(String(c[0])))
    expect(upd).toBeUndefined()
  })

  it('PUT refuse un smtpHost interne (SSRF, 10.0.0.1) — 422, rien enregistré', async () => {
    vi.mocked(assertSafeOutboundHost).mockRejectedValueOnce(new SsrfBlockedError('Adresse IP privée/interne interdite'))
    const res = await app.inject({
      method: 'PUT', url: '/settings/email',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { smtpHost: '10.0.0.1' },
    })
    expect(res.statusCode).toBe(422)
    const upd = queryMock.mock.calls.find((c) => /UPDATE platform\.tenants SET/.test(String(c[0])))
    expect(upd).toBeUndefined()
  })

  it('PUT accepte toujours un smtpHost public normal (200)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] }) // UPDATE platform.tenants
      .mockResolvedValueOnce({ rows: [] }) // INSERT audit_log
    const res = await app.inject({
      method: 'PUT', url: '/settings/email',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { smtpHost: 'smtp.gmail.com' },
    })
    expect(res.statusCode).toBe(200)
    expect(vi.mocked(assertSafeOutboundHost)).toHaveBeenCalledWith('smtp.gmail.com')
  })
})

describe('POST /settings/users — Zod + allowlist rôles (OWASP A01 + A03, SET-004)', () => {
  it('refuse l\'injection role=super_admin à la création (400, anti-escalade)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/settings/users',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { email: 'x@sotra.ci', first_name: 'A', last_name: 'B', role: 'super_admin' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un body sans email (400)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/settings/users',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { first_name: 'A', last_name: 'B', role: 'hr_officer' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('crée un utilisateur tenant valide (201) avec rôle autorisé', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'u-new', email: 'x@sotra.ci', first_name: 'A', last_name: 'B', role: 'hr_officer', is_active: true, created_at: '2026-01-01' }] }) // INSERT users
    const res = await app.inject({
      method: 'POST', url: '/settings/users',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { email: 'x@sotra.ci', first_name: 'A', last_name: 'B', role: 'hr_officer' },
    })
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body).tempPassword).toBeTruthy()
  })

  it('SMTP qui ne répond pas → 201 quand même (borné) avec emailSent=false', async () => {
    // Reproduit le bug terrain : l'envoi de l'email de bienvenue restait suspendu
    // sur un SMTP injoignable → la réponse HTTP dépassait le timeout du proxy →
    // l'admin ne voyait AUCUNE confirmation alors que le compte était créé.
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'u-slow', email: 'slow@sotra.ci', first_name: 'S', last_name: 'L', role: 'employee', is_active: true, created_at: '2026-01-01' }] }) // INSERT users
      .mockResolvedValueOnce({ rows: [{ name: 'SOTRA', primary_color: '#E85D04', sender_email: null, sender_name: null, smtp_host: 'smtp.mort.ci', smtp_port: 587, smtp_secure: false, smtp_user: 'x', smtp_pass_enc: null }] }) // config mail tenant
    vi.mocked(sendEmployeeWelcomeEmail).mockImplementationOnce(() => new Promise(() => { /* ne résout jamais */ }))
    const started = Date.now()
    const res = await app.inject({
      method: 'POST', url: '/settings/users',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { email: 'slow@sotra.ci', first_name: 'S', last_name: 'L', role: 'employee' },
    })
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    expect(body.tempPassword).toBeTruthy() // filet : le mdp est dans la réponse
    expect(body.emailSent).toBe(false)     // et l'UI peut le signaler
    expect(Date.now() - started).toBeLessThan(4000) // borné (50 ms en test, 8 s en prod)
  })

  it('email déjà utilisé (23505) → 409 avec message métier clair, pas de 500', async () => {
    queryMock.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), {
      code: '23505', constraint: 'users_email_key', detail: 'Key (email)=(x@sotra.ci) already exists.',
    }))
    const res = await app.inject({
      method: 'POST', url: '/settings/users',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { email: 'x@sotra.ci', first_name: 'A', last_name: 'B', role: 'employee' },
    })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).error).toContain('existe déjà')
  })
})

describe('POST /settings/email/test — email de test de la config SMTP', () => {
  const TENANT_MAIL_ROW = {
    name: 'SOTRA', primary_color: '#E85D04',
    sender_email: 'rh@sotra.ci', sender_name: 'RH SOTRA',
    smtp_host: 'smtp.sotra.ci', smtp_port: 465, smtp_secure: true,
    smtp_user: 'rh@sotra.ci', smtp_pass_enc: null,
  }

  it('refuse un non-admin (403)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/settings/email/test',
      headers: { authorization: `Bearer ${tokenFor(app, 'hr_manager')}` },
      payload: {},
    })
    expect(res.statusCode).toBe(403)
  })

  it('refuse un champ inconnu (400, Zod strict — OWASP A03)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/settings/email/test',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { to: 'x@sotra.ci', injected: true },
    })
    expect(res.statusCode).toBe(400)
  })

  it('envoie via le SMTP TENANT au compte de l\'admin connecté + audite (200)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [TENANT_MAIL_ROW] }) // SELECT platform.tenants (config mail)
      .mockResolvedValueOnce({ rows: [] })                // INSERT audit_log
    const res = await app.inject({
      method: 'POST', url: '/settings/email/test',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: {},
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.success).toBe(true)
    expect(body.viaTenantSmtp).toBe(true)
    expect(body.to).toBe('admin@sotra.ci') // email du JWT (destinataire par défaut)
    expect(vi.mocked(sendTestEmail)).toHaveBeenCalledWith(expect.objectContaining({
      to: 'admin@sotra.ci',
      from: 'RH SOTRA <rh@sotra.ci>',
      smtp: expect.objectContaining({ host: 'smtp.sotra.ci', port: 465, secure: true }),
    }))
    const auditCall = queryMock.mock.calls.find((c) => String(c[0]).includes('audit_log'))
    expect(auditCall?.[1]?.[1]).toBe('settings.email_test_sent')
  })

  it('signale le repli plateforme quand aucun SMTP tenant (viaTenantSmtp=false)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ ...TENANT_MAIL_ROW, smtp_host: null, smtp_user: null }] })
      .mockResolvedValueOnce({ rows: [] }) // audit
    const res = await app.inject({
      method: 'POST', url: '/settings/email/test',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: { to: 'dest@sotra.ci' },
    })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.viaTenantSmtp).toBe(false)
    expect(body.to).toBe('dest@sotra.ci')
    expect(vi.mocked(sendTestEmail)).toHaveBeenCalledWith(expect.objectContaining({ to: 'dest@sotra.ci', smtp: null }))
  })

  it('SMTP en échec → 502 maîtrisé, message générique (jamais l\'erreur brute — OWASP A10)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [TENANT_MAIL_ROW] })
    vi.mocked(sendTestEmail).mockRejectedValueOnce(new Error('Invalid login: 535 auth failed at smtp.internal.corp'))
    const res = await app.inject({
      method: 'POST', url: '/settings/email/test',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: {},
    })
    expect(res.statusCode).toBe(502)
    const body = JSON.parse(res.body)
    expect(body.error).not.toContain('Invalid login')
    expect(body.error).not.toContain('smtp.internal.corp')
    expect(body.viaTenantSmtp).toBe(true)
  })

  it('bloque un hôte SMTP interne (SSRF, défense en profondeur) — pas d\'erreur brute exposée', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ ...TENANT_MAIL_ROW, smtp_host: '169.254.169.254' }] })
    vi.mocked(assertSafeOutboundHost).mockRejectedValueOnce(new SsrfBlockedError('Adresse IP privée/interne interdite'))
    const callsBefore = vi.mocked(sendTestEmail).mock.calls.length
    const res = await app.inject({
      method: 'POST', url: '/settings/email/test',
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
      payload: {},
    })
    expect(res.statusCode).not.toBe(200)
    expect(vi.mocked(sendTestEmail).mock.calls.length).toBe(callsBefore) // pas de nouvel envoi
    const body = JSON.parse(res.body)
    expect(JSON.stringify(body)).not.toContain('DNS')
    expect(JSON.stringify(body)).not.toContain('169.254.169.254')
  })
})

describe('POST /settings/variable-elements — RBAC admin/hr_manager + Zod bornée (OWASP A04)', () => {
  const validPayload = {
    employee_id: UUID_A,
    rule_code:   'PRIME_RENDEMENT',
    month:       '2026-01',
    amount:      50000,
  }

  it('refuse un hr_officer (403 — pas de main sur la paie)', async () => {
    const token = tokenFor(app, 'hr_officer')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: validPayload,
    })
    expect(res.statusCode).toBe(403)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('refuse un amount non-numérique (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validPayload, amount: 'beaucoup' as unknown as number },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un amount hors bornes (>100M FCFA) — 400', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validPayload, amount: 999_999_999 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un amount négatif hors bornes (< -100M FCFA) — 400', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validPayload, amount: -999_999_999 },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un champ inconnu (.strict) — 400', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validPayload, isAdmin: true },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un rule_code hors format (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validPayload, rule_code: 'prime en minuscule !' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuse un month hors format YYYY-MM (400)', async () => {
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...validPayload, month: '01-2026' },
    })
    expect(res.statusCode).toBe(400)
  })

  it('admin — payload valide crée l\'élément variable (201)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'p1' }] }) // pay_periods lookup
      .mockResolvedValueOnce({ rows: [{ id: 've1', ...validPayload }] }) // INSERT
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: validPayload,
    })
    expect(res.statusCode).toBe(201)
  })

  it('hr_manager — payload valide crée l\'élément variable (201)', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'p1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 've2', ...validPayload }] })
    const token = tokenFor(app, 'hr_manager')
    const res = await app.inject({
      method: 'POST', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
      payload: validPayload,
    })
    expect(res.statusCode).toBe(201)
  })
})

describe('GET /settings/variable-elements — RBAC admin/hr_manager (OWASP A04)', () => {
  it('refuse un hr_officer (403)', async () => {
    const token = tokenFor(app, 'hr_officer')
    const res = await app.inject({
      method: 'GET', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(403)
  })

  it('admin peut consulter (200)', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    const token = tokenFor(app, 'admin')
    const res = await app.inject({
      method: 'GET', url: '/settings/variable-elements',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
  })
})

describe('POST /settings/users/:id/reset-mfa — admin only (OWASP A07 + A01, déblocage MFA obligatoire)', () => {
  const targetId = '33333333-3333-3333-3333-333333333333'

  it('refuse un hr_manager (403)', async () => {
    const res = await app.inject({
      method: 'POST', url: `/settings/users/${targetId}/reset-mfa`,
      headers: { authorization: `Bearer ${tokenFor(app, 'hr_manager')}` },
    })
    expect(res.statusCode).toBe(403)
  })

  it('refuse un employee (403)', async () => {
    const res = await app.inject({
      method: 'POST', url: `/settings/users/${targetId}/reset-mfa`,
      headers: { authorization: `Bearer ${tokenFor(app, 'employee')}` },
    })
    expect(res.statusCode).toBe(403)
  })

  it('404 si utilisateur introuvable', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }) // SELECT user vide
    const res = await app.inject({
      method: 'POST', url: `/settings/users/${targetId}/reset-mfa`,
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
    })
    expect(res.statusCode).toBe(404)
  })

  it('admin réinitialise le MFA (200) — UPDATE désactive mfa_enabled/mfa_secret + purge backup codes + révoque la session', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: targetId }] })  // SELECT user (existe)
      .mockResolvedValueOnce({ rows: [] })                  // UPDATE users mfa_enabled/mfa_secret
      .mockResolvedValueOnce({ rows: [] })                  // DELETE mfa_backup_codes
      .mockResolvedValueOnce({ rows: [] })                  // audit_log

    const res = await app.inject({
      method: 'POST', url: `/settings/users/${targetId}/reset-mfa`,
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
    })

    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.data).toEqual({ id: targetId, mfaReset: true })

    // Vérifie le texte SQL + les paramètres de l'UPDATE de désactivation MFA.
    const updateCall = queryMock.mock.calls.find((call) =>
      /UPDATE .*\.users SET mfa_enabled = false, mfa_secret = NULL/.test(String(call[0])))
    expect(updateCall).toBeTruthy()
    expect(updateCall![1]).toEqual([targetId])

    // La session déjà authentifiée (MFA validé) doit être révoquée.
    expect(setTokenEpochMock).toHaveBeenCalledWith(targetId)
  })

  it('500 si la DB échoue', async () => {
    queryMock.mockRejectedValueOnce(new Error('db down'))
    const res = await app.inject({
      method: 'POST', url: `/settings/users/${targetId}/reset-mfa`,
      headers: { authorization: `Bearer ${tokenFor(app, 'admin')}` },
    })
    expect(res.statusCode).toBe(500)
  })
})
