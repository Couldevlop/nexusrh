import { describe, it, expect, vi } from 'vitest'
import { isActivePartnerCode, normalizePartnerCode } from './partner-codes.service.js'

describe('normalizePartnerCode', () => {
  it('canonise en majuscules, refuse les formes invalides', () => {
    expect(normalizePartnerCode(' cab-expert01 ')).toBe('CAB-EXPERT01')
    expect(normalizePartnerCode('ab')).toBeNull()
    expect(normalizePartnerCode('code avec espace')).toBeNull()
    expect(normalizePartnerCode('')).toBeNull()
    expect(normalizePartnerCode(undefined)).toBeNull()
  })
})

describe('isActivePartnerCode', () => {
  type Db = Parameters<typeof isActivePartnerCode>[0]
  it('vrai seulement si une ligne active répond ; requête paramétrée', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ '?column?': 1 }] }).mockResolvedValueOnce({ rows: [] })
    const pool = { query } as unknown as Db
    expect(await isActivePartnerCode(pool, 'id-1')).toBe(true)
    expect(await isActivePartnerCode(pool, 'id-2')).toBe(false)
    expect(String(query.mock.calls[0]![0])).toContain('is_active = true')
    expect(query.mock.calls[1]![1]).toEqual(['id-2'])
  })
  it('erreur de lecture relancée (échec fermé)', async () => {
    const pool = { query: vi.fn().mockRejectedValue(new Error('down')) } as unknown as Db
    await expect(isActivePartnerCode(pool, 'id')).rejects.toThrow('down')
  })
})
