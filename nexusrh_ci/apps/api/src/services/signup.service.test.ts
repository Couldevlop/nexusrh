import { describe, it, expect, vi } from 'vitest'
import {
  checkSignupPassword, emailAlreadyRegistered, hashSignupToken, isSignupOpen, newSignupToken,
  normalizePartnerCode, schemaTakenForSlug, signupDisplayStatus, slugFromCompany, slugWithSuffix,
} from './signup.service.js'

describe('slugFromCompany', () => {
  it('retire accents et ponctuation, borne à 30 caractères', () => {
    expect(slugFromCompany('Société Ivoirienne de Transport — Abidjan & Bouaké SARL'))
      .toBe('societe-ivoirienne-de-transpor')
    expect(slugFromCompany('  Côte d’Or  ')).toBe('cote-d-or')
  })
  it('raison sociale sans lettre exploitable → « entreprise »', () => {
    expect(slugFromCompany('***')).toBe('entreprise')
  })
  it('suffixe : forme slug-xxxx, schéma toujours valide', () => {
    expect(slugWithSuffix('acme')).toMatch(/^acme-[0-9a-f]{4}$/)
  })
})

describe('checkSignupPassword', () => {
  it('refuse trop court, trop simple ; accepte 3 familles sur 12 caractères', () => {
    expect(checkSignupPassword('Ab1!')).toBe('too_short')
    expect(checkSignupPassword('abcdefghijklmn')).toBe('too_simple')
    expect(checkSignupPassword('abcdefghij12')).toBe('too_simple')
    expect(checkSignupPassword('Abcdefghij12')).toBeNull()
    expect(checkSignupPassword('A1!' + 'a'.repeat(200))).toBe('too_long')
  })
})

describe('jeton de vérification', () => {
  it('jeton aléatoire, seule l’empreinte (64 hex) est stockée', () => {
    const a = newSignupToken(), b = newSignupToken()
    expect(a.raw).not.toBe(b.raw)
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hashSignupToken(a.raw)).toBe(a.hash)
    expect(a.hash).not.toContain(a.raw)
  })
})

describe('normalizePartnerCode', () => {
  it('canonise en majuscules, refuse les formes invalides', () => {
    expect(normalizePartnerCode(' cab-expert01 ')).toBe('CAB-EXPERT01')
    expect(normalizePartnerCode('ab')).toBeNull()
    expect(normalizePartnerCode('code avec espace')).toBeNull()
    expect(normalizePartnerCode('')).toBeNull()
    expect(normalizePartnerCode(undefined)).toBeNull()
  })
})

describe('signupDisplayStatus', () => {
  const now = new Date('2026-12-18T12:00:00Z')
  it('pending non expiré = e-mail à vérifier ; expiré = abandonnée', () => {
    expect(signupDisplayStatus('pending', '2026-12-19T00:00:00Z', now)).toBe('email_pending')
    expect(signupDisplayStatus('pending', '2026-12-18T11:00:00Z', now)).toBe('abandoned')
    expect(signupDisplayStatus('created', '2026-12-18T11:00:00Z', now)).toBe('created')
    expect(signupDisplayStatus('rejected', '2026-12-19T00:00:00Z', now)).toBe('rejected')
  })
})

describe('isSignupOpen', () => {
  it('ouvert par défaut (ligne absente ou NULL), fermé si false, erreur relancée', async () => {
    expect(await isSignupOpen({ query: vi.fn().mockResolvedValue({ rows: [] }) } as never)).toBe(true)
    expect(await isSignupOpen({ query: vi.fn().mockResolvedValue({ rows: [{ allow_new_tenants: null }] }) } as never)).toBe(true)
    expect(await isSignupOpen({ query: vi.fn().mockResolvedValue({ rows: [{ allow_new_tenants: false }] }) } as never)).toBe(false)
    await expect(isSignupOpen({ query: vi.fn().mockRejectedValue(new Error('down')) } as never)).rejects.toThrow('down')
  })
})

describe('emailAlreadyRegistered', () => {
  it('trouve l’adresse dans un tenant (comparaison insensible à la casse) et ignore les schémas invalides', async () => {
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('platform.platform_users')) return { rows: [] }
      if (sql.includes('FROM platform.tenants')) return { rows: [{ schema_name: 'tenant_a' }, { schema_name: 'x"; DROP' }, { schema_name: 'tenant_b' }] }
      if (sql.includes('"tenant_a"')) return { rows: [] }
      if (sql.includes('"tenant_b"')) return { rows: params?.[0] === 'awa@acme.ci' ? [{ '?column?': 1 }] : [] }
      throw new Error(`inattendu: ${sql}`)
    })
    expect(await emailAlreadyRegistered({ query } as never, 'Awa@ACME.ci')).toBe(true)
    expect(query.mock.calls.some(c => String(c[0]).includes('DROP'))).toBe(false)
  })
  it('adresse inconnue → false ; un schéma en erreur est ignoré', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('platform.platform_users')) return { rows: [] }
      if (sql.includes('FROM platform.tenants')) return { rows: [{ schema_name: 'tenant_a' }] }
      throw new Error('relation absente')
    })
    expect(await emailAlreadyRegistered({ query } as never, 'new@acme.ci')).toBe(false)
  })
  it('compte plateforme ou cabinet existant → true sans parcourir les tenants', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
    expect(await emailAlreadyRegistered({ query } as never, 'owner@cabinet.ci')).toBe(true)
    expect(query).toHaveBeenCalledTimes(1)
  })
})

describe('schemaTakenForSlug', () => {
  it('interroge le registre ET les schémas existants avec le nom dérivé (tirets → soulignés)', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ x: 1 }] }).mockResolvedValueOnce({ rows: [] })
    expect(await schemaTakenForSlug({ query } as never, 'ma-boite')).toBe(true)
    expect(String(query.mock.calls[0]![0])).toContain('information_schema.schemata')
    expect(query.mock.calls[0]![1]).toEqual(['tenant_ma_boite', 'ma-boite'])
    expect(await schemaTakenForSlug({ query } as never, 'libre')).toBe(false)
  })
})
