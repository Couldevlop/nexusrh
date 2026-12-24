import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: vi.fn().mockResolvedValue({ rows: [] }), end: vi.fn() } }) }))
vi.mock('../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined), isTokenBlacklisted: vi.fn().mockResolvedValue(false),
}))
vi.mock('../config.js', () => ({
  config: { env: 'test', jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' }, database: { url: 'postgresql://test' } },
}))

import authPlugin, { AUTH_COOKIE_NAME } from '../plugins/auth.js'
import { rateLimitKey } from './rate-limit-key.js'

let app: FastifyInstance
let token: string

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  app.get('/*', async (req) => ({ key: rateLimitKey(app, req) }))
  app.post('/*', async (req) => ({ key: rateLimitKey(app, req) }))
  await app.ready()
  token = app.jwt.sign({ sub: 'u-1', tenantId: 't1', schemaName: 'tenant_x', role: 'employee', email: 'a@x.ci', firstName: 'A', lastName: 'B', employeeId: null })
})
afterAll(async () => { await app.close() })

const key = async (url: string, headers: Record<string, string> = {}, method: 'GET' | 'POST' = 'GET'): Promise<string> =>
  (await app.inject({ method, url, headers })).json<{ key: string }>().key

describe('rateLimitKey', () => {
  it('compte par compte une fois connecté, en-tête ou cookie', async () => {
    expect(await key('/employees', { authorization: `Bearer ${token}` })).toBe('sub:u-1')
    expect(await key('/employees', { cookie: `${AUTH_COOKIE_NAME}=${token}` })).toBe('sub:u-1')
    expect(await key('/auth/me', { authorization: `Bearer ${token}` })).toBe('sub:u-1')
  })
  it('jeton absent ou forgé → adresse', async () => {
    expect(await key('/employees')).toBe('127.0.0.1')
    const [h, , s] = token.split('.')
    const forged = `${h}.${Buffer.from(JSON.stringify({ sub: 'victime' })).toString('base64url')}.${s}`
    expect(await key('/employees', { authorization: `Bearer ${forged}` })).toBe('127.0.0.1')
  })
  it('connexion, mot de passe et pages publiques restent comptés par adresse', async () => {
    const h = { authorization: `Bearer ${token}` }
    expect(await key('/auth/login', h, 'POST')).toBe('127.0.0.1')
    expect(await key('/auth/change-password', h, 'POST')).toBe('127.0.0.1')
    expect(await key('/public/jobs/x', h)).toBe('127.0.0.1')
  })
})
