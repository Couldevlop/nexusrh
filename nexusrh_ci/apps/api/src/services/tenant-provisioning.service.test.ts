/**
 * Parité du refactor : createTenantWithSchema doit reproduire EXACTEMENT le
 * pipeline de l'ancien handler POST /platform/tenants (INSERT tenant + provision
 * + seeds CI + admin), plus le support de l'expéditeur cabinet (From/Reply-To).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../config.js', () => ({
  config: { appUrl: 'http://localhost:3001', smtp: { from: 'NexusRH <noreply@nexusrh-ci.com>' } },
}))

const provisionMock = vi.fn().mockResolvedValue(undefined)
const seedRulesMock = vi.fn().mockResolvedValue(undefined)
const seedAbsMock = vi.fn().mockResolvedValue(undefined)
vi.mock('../db/provisioning.js', () => ({
  provisionTenantSchema: (...a: unknown[]) => provisionMock(...a),
  seedPayrollRulesCI: (...a: unknown[]) => seedRulesMock(...a),
  seedAbsenceTypesCI: (...a: unknown[]) => seedAbsMock(...a),
}))

const habMock = vi.fn().mockResolvedValue(undefined)
vi.mock('../db/habilitations-bootstrap.js', () => ({ provisionHabilitationStructure: (...a: unknown[]) => habMock(...a) }))

const sendWelcomeMock = vi.fn().mockResolvedValue(undefined)
vi.mock('./email.js', () => ({ sendWelcomeTenantEmail: (...a: unknown[]) => sendWelcomeMock(...a) }))

const seedDemoMock = vi.fn().mockResolvedValue(undefined)
vi.mock('../db/seed-demo.js', () => ({ seedDemoTenant: (...a: unknown[]) => seedDemoMock(...a) }))

import { createTenantWithSchema, TenantSlugConflictError, PLAN_DEFAULTS, AT_RATE_BY_SECTOR } from './tenant-provisioning.service.js'

function makePool(slugExists: boolean) {
  const query = vi.fn()
  // 1er appel : vérif unicité slug
  query.mockResolvedValueOnce({ rows: slugExists ? [{ id: 'dup' }] : [] })
  // 2e appel : INSERT tenant RETURNING id
  query.mockResolvedValueOnce({ rows: [{ id: 'tenant-uuid-1' }] })
  // 3e appel : INSERT admin user
  query.mockResolvedValueOnce({ rows: [] })
  return { query } as never
}

const baseInput = {
  name: 'ACME CI', slug: 'acme', planType: 'business' as const, sector: 'btp',
  adminEmail: 'admin@acme.ci', adminFirstName: 'Awa', adminLastName: 'Koné',
}

beforeEach(() => {
  provisionMock.mockClear(); seedRulesMock.mockClear(); seedAbsMock.mockClear()
  sendWelcomeMock.mockClear(); seedDemoMock.mockClear()
})

describe('createTenantWithSchema', () => {
  it('rejette un slug déjà pris (TenantSlugConflictError)', async () => {
    const pool = makePool(true)
    await expect(createTenantWithSchema(pool, baseInput)).rejects.toBeInstanceOf(TenantSlugConflictError)
  })

  it('happy path : INSERT tenant + provision + seeds CI + admin + retour', async () => {
    const pool = makePool(false)
    const res = await createTenantWithSchema(pool, baseInput, { logger: { warn: vi.fn() } })

    expect(res).toMatchObject({
      id: 'tenant-uuid-1', slug: 'acme', schemaName: 'tenant_acme',
      name: 'ACME CI', planType: 'business', adminEmail: 'admin@acme.ci',
    })
    expect(res.tempPassword).toMatch(/^CI_.+!$/)

    // provision + seeds appelés sur le bon schéma, AT rate BTP = 0.030
    expect(provisionMock).toHaveBeenCalledWith('tenant_acme')
    expect(seedRulesMock).toHaveBeenCalledWith('tenant_acme', AT_RATE_BY_SECTOR['btp'])
    expect(seedAbsMock).toHaveBeenCalledWith('tenant_acme')
    // Habilitations : structure créée + marqueur posé pour le nouveau tenant (aucune reprise).
    expect(habMock).toHaveBeenCalledWith('tenant_acme', expect.anything())

    // INSERT tenant : limites du plan business
    const insertCall = (pool as unknown as { query: ReturnType<typeof vi.fn> }).query.mock.calls[1]!
    const params = insertCall[1] as unknown[]
    expect(params).toContain('tenant_acme')
    expect(params).toContain(PLAN_DEFAULTS['business']!.maxUsers)
    expect(params).toContain(PLAN_DEFAULTS['business']!.maxEmployees)
    // Nouveau tenant : contrôle par la grille d'habilitations actif d'emblée.
    // La valeur posée correspond à la position de la colonne habilitations_enforced.
    const insertSql = String(insertCall[0])
    const cols = /\(([^)]*)\)\s*VALUES/.exec(insertSql)![1]!.split(',').map(c => c.trim())
    const vals = /VALUES\s*\(([\s\S]*)\)\s*RETURNING/.exec(insertSql)![1]!.split(/,(?![^(]*\))/).map(v => v.trim())
    expect(vals).toHaveLength(cols.length)
    expect(vals[cols.indexOf('habilitations_enforced')]).toBe('true')
  })

  it('expéditeur cabinet : from + replyTo passés à l\'email', async () => {
    const pool = makePool(false)
    await createTenantWithSchema(pool, baseInput, {
      sender: { email: 'recrut@cabinet.ci', name: 'Cabinet RH' },
      logoUrl: 'http://api/public/brand/xyz',
    })
    expect(sendWelcomeMock).toHaveBeenCalledTimes(1)
    const arg = sendWelcomeMock.mock.calls[0]![0] as Record<string, unknown>
    expect(arg.from).toBe('Cabinet RH <recrut@cabinet.ci>')
    expect(arg.replyTo).toBe('recrut@cabinet.ci')
    expect(arg.logoUrl).toBe('http://api/public/brand/xyz')
  })

  it('sans expéditeur cabinet : from/replyTo null (défaut OpenLab)', async () => {
    const pool = makePool(false)
    await createTenantWithSchema(pool, baseInput)
    const arg = sendWelcomeMock.mock.calls[0]![0] as Record<string, unknown>
    expect(arg.from).toBeNull()
    expect(arg.replyTo).toBeNull()
  })
})

describe('createTenantWithSchema — slug avec tiret et échec de provisionnement', () => {
  function routedPool(opts: { schemaExists?: boolean } = {}) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM platform.tenants WHERE slug')) return { rows: [] }
      if (sql.includes('INSERT INTO platform.tenants')) return { rows: [{ id: 'tenant-uuid-2' }] }
      if (sql.includes('information_schema.schemata')) return { rows: opts.schemaExists ? [{ '?column?': 1 }] : [] }
      return { rows: [] }
    })
    return { pool: { query } as never, query }
  }

  it('slug « test-solde » → schéma tenant_test_solde (le tiret est refusé dans un nom de schéma)', async () => {
    const { pool } = routedPool()
    const res = await createTenantWithSchema(pool, { ...baseInput, slug: 'test-solde' })
    expect(res.slug).toBe('test-solde')
    expect(res.schemaName).toBe('tenant_test_solde')
    expect(provisionMock).toHaveBeenCalledWith('tenant_test_solde')
  })

  it('échec du provisionnement : tenant retiré du registre et schéma créé supprimé, erreur relancée', async () => {
    const { pool, query } = routedPool()
    provisionMock.mockRejectedValueOnce(new Error('boom'))
    await expect(createTenantWithSchema(pool, baseInput)).rejects.toThrow('boom')
    const sqls = query.mock.calls.map(c => String(c[0]))
    expect(sqls.some(s => s.includes('DROP SCHEMA IF EXISTS "tenant_acme" CASCADE'))).toBe(true)
    expect(query.mock.calls.some(c => String(c[0]).includes('DELETE FROM platform.tenants')
      && (c[1] as unknown[])[0] === 'tenant-uuid-2')).toBe(true)
    expect(sendWelcomeMock).not.toHaveBeenCalled()
  })

  it('échec avec un schéma qui existait déjà : le schéma n\'est jamais supprimé', async () => {
    const { pool, query } = routedPool({ schemaExists: true })
    seedAbsMock.mockRejectedValueOnce(new Error('seed KO'))
    await expect(createTenantWithSchema(pool, baseInput)).rejects.toThrow('seed KO')
    expect(query.mock.calls.some(c => String(c[0]).includes('DROP SCHEMA'))).toBe(false)
    expect(query.mock.calls.some(c => String(c[0]).includes('DELETE FROM platform.tenants'))).toBe(true)
  })
})

describe('createTenantWithSchema — fiche employé « à compléter » de l\'admin', () => {
  function routedPool(failOnEmployee = false) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM platform.tenants WHERE slug')) return { rows: [] }
      if (sql.includes('INSERT INTO platform.tenants')) return { rows: [{ id: 'tenant-uuid-3' }] }
      if (failOnEmployee && sql.includes('INSERT INTO "tenant_acme".employees')) throw new Error('employees KO')
      return { rows: [] }
    })
    return { pool: { query } as never, query }
  }
  const norm = (s: string) => s.replace(/\s+/g, ' ')

  it('crée la fiche (salaire 0, poste Administrateur RH) et la lie au compte admin, après l\'INSERT users', async () => {
    const { pool, query } = routedPool()
    await createTenantWithSchema(pool, baseInput)
    const sqls = query.mock.calls.map(c => norm(String(c[0])))
    const userIdx = sqls.findIndex(s => s.includes('INSERT INTO "tenant_acme".users'))
    const linkIdx = sqls.findIndex(s => s.includes('UPDATE "tenant_acme".users u SET employee_id = e.id'))
    const createIdx = sqls.findIndex(s => s.includes('INSERT INTO "tenant_acme".employees'))
    expect(userIdx).toBeGreaterThanOrEqual(0)
    expect(linkIdx).toBeGreaterThan(userIdx)
    expect(createIdx).toBeGreaterThan(linkIdx)
    expect(sqls[createIdx]).toContain("'Administrateur RH', CURRENT_DATE, 0, true")
    expect(sqls[createIdx]).toContain('SET employee_id = ins.id')
    // Scopé à l'admin créé (email), schéma du tenant — jamais en dur.
    expect(query.mock.calls[createIdx]![1]).toEqual(['admin@acme.ci'])
  })

  it('échec des habilitations (structure + marqueur) : création annulée (schéma supprimé, tenant retiré), erreur relancée', async () => {
    const { pool, query } = routedPool()
    habMock.mockRejectedValueOnce(new Error('hab KO'))
    await expect(createTenantWithSchema(pool, baseInput)).rejects.toThrow('hab KO')
    const sqls = query.mock.calls.map(c => String(c[0]))
    expect(sqls.some(s => s.includes('DROP SCHEMA IF EXISTS "tenant_acme" CASCADE'))).toBe(true)
    expect(sqls.some(s => s.includes('DELETE FROM platform.tenants'))).toBe(true)
    expect(sendWelcomeMock).not.toHaveBeenCalled()
  })

  it('échec de création de la fiche : tenant annulé (atomicité), erreur relancée', async () => {
    const { pool, query } = routedPool(true)
    await expect(createTenantWithSchema(pool, baseInput)).rejects.toThrow('employees KO')
    expect(query.mock.calls.some(c => String(c[0]).includes('DELETE FROM platform.tenants'))).toBe(true)
    expect(sendWelcomeMock).not.toHaveBeenCalled()
  })
})

describe('createTenantWithSchema — abonnement de facturation', () => {
  function routedPool() {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM platform.tenants WHERE slug')) return { rows: [] }
      if (sql.includes('INSERT INTO platform.tenants')) return { rows: [{ id: 'tenant-uuid-4' }] }
      return { rows: [] }
    })
    return { pool: { query } as never, query }
  }
  const subCall = (query: ReturnType<typeof vi.fn>) =>
    query.mock.calls.find(c => String(c[0]).includes('INSERT INTO platform.subscriptions'))

  it('création super_admin : abonnement avec billing_enabled = true', async () => {
    const { pool, query } = routedPool()
    await createTenantWithSchema(pool, baseInput)
    const call = subCall(query)
    expect(call).toBeDefined()
    expect(call![1]).toEqual(['tenant-uuid-4', true, 'business'])
  })

  it('création par un cabinet : abonnement avec billing_enabled = false', async () => {
    const { pool, query } = routedPool()
    await createTenantWithSchema(pool, baseInput, { billingEnabled: false })
    expect(subCall(query)![1]).toEqual(['tenant-uuid-4', false, 'business'])
  })
})

describe('createTenantWithSchema — mot de passe choisi (inscription en ligne)', () => {
  function routedPool() {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM platform.tenants WHERE slug')) return { rows: [] }
      if (sql.includes('INSERT INTO platform.tenants')) return { rows: [{ id: 'tenant-uuid-5' }] }
      return { rows: [] }
    })
    return { pool: { query } as never, query }
  }

  it('utilise l\'empreinte fournie, ne génère aucun mot de passe temporaire et n\'envoie pas l\'email de bienvenue', async () => {
    const { pool, query } = routedPool()
    const res = await createTenantWithSchema(pool, { ...baseInput, planType: 'trial' }, {
      adminPasswordHash: '$2a$12$empreinte-fournie', sendWelcomeEmail: false,
    })
    expect(res.tempPassword).toBeNull()
    const userInsert = query.mock.calls.find(c => String(c[0]).includes('.users'))
    expect(userInsert![1]).toContain('$2a$12$empreinte-fournie')
    expect(sendWelcomeMock).not.toHaveBeenCalled()
    // Essai : abonnement facturable en attente, comme une création super_admin.
    const sub = query.mock.calls.find(c => String(c[0]).includes('INSERT INTO platform.subscriptions'))
    expect(sub![1]).toEqual(['tenant-uuid-5', true, 'trial'])
    // Fin d'essai à J+30.
    const ins = query.mock.calls.find(c => String(c[0]).includes('INSERT INTO platform.tenants'))
    const trialEnd = (ins![1] as unknown[]).find(v => v instanceof Date) as Date
    const days = Math.round((trialEnd.getTime() - Date.now()) / 86_400_000)
    expect(days).toBe(30)
  })

  it('sans option : comportement historique (mot de passe temporaire + email de bienvenue)', async () => {
    const { pool } = routedPool()
    const res = await createTenantWithSchema(pool, baseInput)
    expect(res.tempPassword).toMatch(/^CI_.+!$/)
    expect(sendWelcomeMock).toHaveBeenCalledTimes(1)
  })
})
