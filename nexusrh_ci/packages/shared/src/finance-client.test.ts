import { describe, it, expect, vi } from 'vitest'
import { FinanceClient, FinanceServiceError, financeClientFromEnv, financeInternalToken } from './finance-client.js'

const KEY = `${'00'.repeat(31)}01`
const client = (res: () => Promise<Response>) => {
  const fetcher = vi.fn(res)
  return { fetcher, c: new FinanceClient('http://finance:4091/', KEY, fetcher as unknown as typeof fetch) }
}

describe('client du service finance', () => {
  it('reste inerte sans adresse, et refuse une adresse sans clé', () => {
    expect(financeClientFromEnv({})).toBeNull()
    expect(() => financeClientFromEnv({ FINANCE_SERVICE_URL: 'http://finance:4091' })).toThrow(FinanceServiceError)
    expect(financeClientFromEnv({ FINANCE_SERVICE_URL: 'http://finance:4091', ENCRYPTION_KEY: KEY })).toBeInstanceOf(FinanceClient)
  })

  it('envoie le jeton dérivé, jamais la clé', async () => {
    const { c, fetcher } = client(async () => Response.json({ required: false, status: 'NOT_REQUIRED' }))
    await c.documentState('abc')
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://finance:4091/internal/v1/fne/documents/abc')
    expect((init.headers as Record<string, string>)['X-Internal-Token']).toBe(financeInternalToken(KEY))
    expect(JSON.stringify(init)).not.toContain(KEY)
    // Même valeur que AesGcmCipherTest (Java) : les deux côtés dérivent le même jeton.
    expect(financeInternalToken(KEY)).toBe('2d73c34bc5f46096900557ac5125b628fc024879ea8862f2d533111ad27a1805')
  })

  it('garde le code d’un refus métier et masque toute panne', async () => {
    const code = async (r: () => Promise<Response>) => client(r).c.json('GET', '/x').then(() => null, (e: FinanceServiceError) => [e.status, e.code])
    expect(await code(async () => Response.json({ code: 'KEY_INVALID' }, { status: 400 }))).toEqual([400, 'KEY_INVALID'])
    expect(await code(async () => Response.json({ code: 'X' }, { status: 401 }))).toEqual([503, 'UNAVAILABLE'])
    expect(await code(async () => new Response('boum', { status: 500 }))).toEqual([503, 'UNAVAILABLE'])
    expect(await code(async () => new Response('pas du json'))).toEqual([503, 'UNAVAILABLE'])
    expect(await code(async () => { throw new Error('ECONNREFUSED') })).toEqual([503, 'UNAVAILABLE'])
  })
})
