/**
 * Lecture seule pour impayé — statut de verrouillage (cache 30 s) et liste
 * blanche des POST de lecture.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Pool } from 'pg'
import { readdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import {
  BILLING_READONLY_POST_ALLOWLIST,
  getTenantBillingLock,
  invalidateBillingLockCache,
  isReadonlyAllowedPost,
} from './billing-lock.service.js'

const query = vi.fn()
const pool = { query } as unknown as Pool

beforeEach(() => {
  invalidateBillingLockCache()
  query.mockReset()
})

describe('getTenantBillingLock', () => {
  it('abonnement verrouillé → locked + message nommant la facture impayée la plus ancienne', async () => {
    query.mockResolvedValueOnce({ rows: [{ state: 'locked', invoice_number: 'NX-2027-0004' }] })
    const st = await getTenantBillingLock(pool, 'tenant_sotra')
    expect(st).toEqual({
      locked: true,
      invoiceNumber: 'NX-2027-0004',
      message: 'Compte en lecture seule : la facture NX-2027-0004 est impayée. Contactez votre administrateur.',
    })
    expect(query.mock.calls[0]?.[1]).toEqual(['tenant_sotra'])
  })

  it('facturation désactivée → jamais verrouillé : le filtre billing_enabled est dans la requête', async () => {
    query.mockResolvedValueOnce({ rows: [] })
    expect((await getTenantBillingLock(pool, 'tenant_off')).locked).toBe(false)
    const sql = String(query.mock.calls[0]?.[0]).replace(/\s+/g, ' ')
    expect(sql).toMatch(/WHERE t\.schema_name = \$1 AND s\.billing_enabled( = true)?\b/)
  })

  it('abonnement actif → non verrouillé', async () => {
    query.mockResolvedValueOnce({ rows: [{ state: 'active', invoice_number: 'NX-2027-0004' }] })
    expect(await getTenantBillingLock(pool, 'tenant_a')).toEqual({ locked: false, message: null, invoiceNumber: null })
  })

  it('aucune ligne (tenant sans abonnement) → non verrouillé', async () => {
    query.mockResolvedValueOnce({ rows: [] })
    expect((await getTenantBillingLock(pool, 'tenant_b')).locked).toBe(false)
  })

  it('met le statut en cache par schéma ; invalidateBillingLockCache le vide', async () => {
    query.mockResolvedValue({ rows: [{ state: 'locked', invoice_number: 'NX-2027-0001' }] })
    await getTenantBillingLock(pool, 'tenant_c')
    await getTenantBillingLock(pool, 'tenant_c')
    expect(query).toHaveBeenCalledTimes(1)
    await getTenantBillingLock(pool, 'tenant_d')
    expect(query).toHaveBeenCalledTimes(2)
    invalidateBillingLockCache()
    await getTenantBillingLock(pool, 'tenant_c')
    expect(query).toHaveBeenCalledTimes(3)
  })

  it('le cache expire après 30 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2027-03-01T09:00:00Z'))
      query.mockResolvedValue({ rows: [{ state: 'locked', invoice_number: 'NX-2027-0001' }] })
      await getTenantBillingLock(pool, 'tenant_e')
      vi.setSystemTime(new Date('2027-03-01T09:00:29Z'))
      await getTenantBillingLock(pool, 'tenant_e')
      expect(query).toHaveBeenCalledTimes(1)
      vi.setSystemTime(new Date('2027-03-01T09:00:31Z'))
      await getTenantBillingLock(pool, 'tenant_e')
      expect(query).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('erreur de lecture → non verrouillé (fail-open) et rien n’est mis en cache', async () => {
    query.mockRejectedValueOnce(new Error('db down'))
    expect((await getTenantBillingLock(pool, 'tenant_f')).locked).toBe(false)
    query.mockResolvedValueOnce({ rows: [{ state: 'locked', invoice_number: 'NX-2027-0002' }] })
    expect((await getTenantBillingLock(pool, 'tenant_f')).locked).toBe(true)
  })
})

describe('BILLING_READONLY_POST_ALLOWLIST', () => {
  it('laisse passer les POST de lecture listés (avec ou sans query string)', () => {
    expect(isReadonlyAllowedPost('/ai/chat')).toBe(true)
    expect(isReadonlyAllowedPost('/payroll/simulate?x=1')).toBe(true)
    for (const e of BILLING_READONLY_POST_ALLOWLIST) expect(isReadonlyAllowedPost(e)).toBe(true)
  })

  it('chaque entrée correspond à une route POST réellement déclarée', () => {
    const modules = join(dirname(fileURLToPath(import.meta.url)), '..', 'modules')
    for (const entry of BILLING_READONLY_POST_ALLOWLIST) {
      const [, folder, ...rest] = entry.split('/')
      const sub = `/${rest.join('/')}`
      const files = readdirSync(join(modules, folder ?? '')).filter(f => f.endsWith('.routes.ts'))
      const found = files.some(f => readFileSync(join(modules, folder ?? '', f), 'utf8').includes(`fastify.post('${sub}'`))
      expect(found, entry).toBe(true)
    }
  })

  it('API entrante par clé (/integrations/v1/*, sans JWT) : uniquement des GET — le hook ne laisse donc passer aucune écriture', () => {
    // Le hook 402 laisse passer les requêtes sans JWT (la route répond 401). Les
    // routes /integrations/v1/* s'authentifient par clé API, sans JWT : si l'une
    // d'elles acceptait une écriture, un tenant verrouillé pourrait écrire par là.
    // Ce test fige l'invariant : toute nouvelle route v1 non-GET le casse.
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'modules', 'integrations', 'integrations.routes.ts'), 'utf8')
    const v1 = [...src.matchAll(/fastify\.(get|post|put|patch|delete)(?:<[^>]*>)?\(\s*'(\/v1[^']*)'/g)].map(m => `${m[1]} ${m[2]}`)
    expect(v1.length).toBeGreaterThan(0)
    expect(v1.filter(r => !r.startsWith('get '))).toEqual([])
  })

  it('autorise la génération des déclarations légales (DISA, e-CNPS), export « en POST » de la spec', () => {
    expect(isReadonlyAllowedPost('/cnps/disa/generate')).toBe(true)
    expect(isReadonlyAllowedPost('/cnps/declarations/generate')).toBe(true)
    expect(isReadonlyAllowedPost('/cnps/declarations/generate?month=2027-01')).toBe(true)
  })

  it('refuse les écritures, y compris celles qui commencent comme une entrée', () => {
    expect(isReadonlyAllowedPost('/employees')).toBe(false)
    expect(isReadonlyAllowedPost('/cnps/declarations/3f0c9a1e-0000-4000-8000-000000000000/submit')).toBe(false)
    expect(isReadonlyAllowedPost('/bank-transfer/send')).toBe(false)
    expect(isReadonlyAllowedPost('/bank-transfer/templates')).toBe(false)
    expect(isReadonlyAllowedPost('/ai/chatbot')).toBe(false)
    expect(isReadonlyAllowedPost('/payroll/periods/2027-01/close')).toBe(false)
  })
})
