/**
 * Badgeuse par QR code — tests de bout en bout des routes (borne, mode A,
 * mode B, bornes et badges RH) sur une base factice EN MÉMOIRE : chaque
 * requête SQL est interprétée par `fakeQuery`, de sorte que les assertions
 * portent sur l'effet (pointage écrit ou non, pour qui, dans quel sens) et
 * non sur l'ordre des requêtes.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

interface Employee {
  id: string; email: string; first_name: string; last_name: string; employee_number: string
  is_active: boolean; deleted_at: string | null; legal_entity_id: string | null; schema: string
}
interface Kiosk {
  id: string; schema: string; name: string; legal_entity_id: string | null; mode_phone: boolean; mode_badge: boolean
  token_hash: string; qr_secret_enc: string; revoked_at: string | null
  geo_lat?: number | null; geo_lng?: number | null; geo_radius_m?: number | null
  presence_check?: boolean; photo_enabled?: boolean
  code_fail_count?: number; code_fail_window_start?: Date | null; code_locked_until?: Date | null
  last_punch_at?: Date | null; last_seen_at?: Date | null
}
interface Outage { id: string; schema: string; kiosk_id: string; started_at: Date; ended_at: Date }
interface Rejection { schema: string; kiosk_id: string; dedup_key: string; employee_id: string; punched_at: Date; outage_id: string | null }
interface PresenceCode {
  id: string; schema: string; kiosk_id: string; employee_id: string; code_hash: string; direction: string
  context: string; device_hash: string | null; created_at: Date; expires_at: Date; consumed_at: Date | null
  result_status: string | null; result_direction: string | null; result_at: Date | null; punch_id: string | null
}
interface Badge { id: string; schema: string; employee_id: string; token_hash: string; revoked_at: string | null }
interface Punch { id: string; schema: string; employee_id: string; punched_at: Date; direction: string; source: string; raw: string; device_id: string; dedup_key?: string }
interface Photo { schema: string; punch_id: string; employee_id: string; kiosk_id: string; photo: Buffer; created_at: Date }
interface Warning { schema: string; employee_id: string; tier: string; snapshot: string }
interface Device { schema: string; employee_id: string; device_hash: string; is_reference: boolean }

const db = vi.hoisted(() => ({
  tenants: [] as Array<{ id: string; slug: string; schema_name: string; status: string; name: string }>,
  employees: [] as Employee[],
  kiosks: [] as Kiosk[],
  badges: [] as Badge[],
  punches: [] as Punch[],
  devices: [] as Device[],
  warnings: [] as Warning[],
  codes: [] as PresenceCode[],
  configId: null as string | null,
  photos: [] as Photo[],
  outages: [] as Outage[],
  rejections: [] as Rejection[],
  maxShiftHours: null as number | null,
  seq: 0,
}))

const { queryMock, auditMock, modulesMock, billingMock, recomputeMock, scopeMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  auditMock: vi.fn(),
  modulesMock: vi.fn(),
  billingMock: vi.fn(),
  recomputeMock: vi.fn(),
  scopeMock: vi.fn(),
}))

const advisoryLocks = new Map<string, Promise<void>>()

vi.mock('pg', () => ({
  Pool: vi.fn(function () {
    return {
      query: queryMock,
      end: vi.fn(),
      // Client de transaction : pg_advisory_xact_lock est un VRAI verrou
      // (file d'attente par clé), libéré au COMMIT / ROLLBACK / release —
      // les tests de concurrence en dépendent.
      connect: vi.fn(async () => {
        let held: (() => void) | null = null
        const free = () => { const h = held; held = null; h?.() }
        return {
          query: async (sql: string, params?: unknown[]) => {
            if (sql.includes('pg_advisory_xact_lock')) {
              const key = String(params?.[0])
              const prev = advisoryLocks.get(key) ?? Promise.resolve()
              let unlock: () => void = () => undefined
              const mine = new Promise<void>((r) => { unlock = r })
              advisoryLocks.set(key, prev.then(() => mine))
              await prev
              held = unlock
            }
            if (/^(COMMIT|ROLLBACK)/.test(sql)) {
              const r = await queryMock(sql, params)
              free()
              return r
            }
            return queryMock(sql, params)
          },
          release: free,
        }
      }),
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
    appUrl: 'https://app.nexusrh.test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test', poolMin: 1, poolMax: 2 },
    redis: { url: 'redis://localhost:6380' },
  },
}))
vi.mock('../../utils/schema-migrations.js', () => ({ ensureTenantSchema: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../utils/audit-log.js', () => ({ auditTenant: auditMock }))
vi.mock('../../services/tenant-modules.service.js', () => ({ getModulesForSchema: modulesMock }))
vi.mock('../../services/billing-lock.service.js', () => ({ getTenantBillingLock: billingMock }))
vi.mock('./attendance.routes.js', () => ({ recomputeAttendanceDays: recomputeMock }))
vi.mock('@nexusrhci/shared/crypto', () => ({
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => s.slice(4),
}))
const { selfMock } = vi.hoisted(() => ({ selfMock: vi.fn((): string | null => null) }))
vi.mock('../../services/habilitation.service.js', async (orig) => ({
  ...(await orig<typeof import('../../services/habilitation.service.js')>()),
  // Seul le chargement est simulé : la règle « pas sur soi-même » est la vraie.
  loadHabContext: async () => selfMock() === null ? null : { selfEmployeeId: selfMock() },
}))
vi.mock('../../utils/hr-scope.js', () => ({
  requestHrScope: scopeMock,
  employeeInHrScope: async (schema: string, id: string, scope: string) =>
    db.employees.some((e) => e.schema === schema && e.id === id && inScope(e.legal_entity_id, scope)),
  legalEntityInHrScope: async (_schema: string, le: string | null, scope: string) => inScope(le, scope),
}))

/** Interprète le fragment de périmètre factice `<alias>.legal_entity_id = '<id>'`. */
function inScope(le: string | null, scope: string): boolean {
  const m = /legal_entity_id = '([0-9a-f-]+)'/.exec(scope)
  return !m || le === m[1]
}

/** Fragment de périmètre des bornes : `(k.legal_entity_id IS NOT NULL AND k.legal_entity_id = '<id>')`. */
function kioskInScope(k: Kiosk, sql: string): boolean {
  if (!sql.includes('k.legal_entity_id IS NOT NULL')) return true
  return !!k.legal_entity_id && inScope(k.legal_entity_id, sql)
}

function schemaOf(sql: string): string { return /"(tenant_[a-z_]+)"/.exec(sql)?.[1] ?? '' }
function nextId(): string { db.seq += 1; return `00000000-0000-4000-8000-${String(db.seq).padStart(12, '0')}` }

async function fakeQuery(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount?: number }> {
  const s = schemaOf(sql)
  const p = params
  if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || sql.includes('pg_advisory_xact_lock')) return { rows: [] }
  if (sql.includes('FROM platform.tenants WHERE slug')) return { rows: db.tenants.filter((t) => t.slug === p[0]) }
  if (sql.includes('SELECT slug FROM platform.tenants')) return { rows: db.tenants.filter((t) => t.id === p[0]) }
  if (sql.includes('primary_color, logo_url FROM platform.tenants')) return { rows: [{ primary_color: '#E85D04', logo_url: null }] }
  if (sql.includes('SELECT COALESCE(')) {
    const e = db.employees.find((x) => x.schema === s && x.email === p[0])
    return { rows: [{ id: e?.id ?? null }] }
  }
  if (sql.includes('.employees') && sql.includes('WHERE id = $1 AND is_active = true')) {
    return { rows: db.employees.filter((e) => e.schema === s && e.id === p[0] && e.is_active && !e.deleted_at) }
  }
  if (sql.includes('.employees e') && sql.includes('= ANY($1::uuid[])')) {
    const ids = p[0] as string[]
    return { rows: db.employees.filter((e) => e.schema === s && ids.includes(e.id) && e.is_active && !e.deleted_at && inScope(e.legal_entity_id, sql)) }
  }
  if (sql.includes('LEFT JOIN') && sql.includes('attendance_badges')) {
    return {
      rows: db.employees.filter((e) => e.schema === s && inScope(e.legal_entity_id, sql)).map((e) => {
        const b = db.badges.find((x) => x.employee_id === e.id && !x.revoked_at)
        return { employee_id: e.id, first_name: e.first_name, last_name: e.last_name, badge_id: b?.id ?? null }
      }),
    }
  }
  if (sql.includes('.legal_entities WHERE id')) {
    return { rows: [LE_ABJ_ID, LE_BKE_ID].includes(p[0] as string) ? [{ '?column?': 1 }] : [] }
  }
  // ── pannes de borne, signal de vie
  if (sql.includes('attendance_kiosk_outages')) {
    if (sql.includes('SELECT started_at')) {
      const o = db.outages.filter((x) => x.schema === s && x.kiosk_id === p[0] && x.ended_at >= (p[1] as Date))
        .sort((a, b) => b.ended_at.getTime() - a.ended_at.getTime())[0]
      return { rows: o ? [{ started_at: o.started_at }] : [] }
    }
    if (sql.includes('INSERT INTO')) {
      db.outages.push({ id: nextId(), schema: s, kiosk_id: p[0] as string, started_at: p[1] as Date, ended_at: p[2] as Date })
      return { rows: [] }
    }
    return { rows: db.outages.filter((o) => o.schema === s && o.kiosk_id === p[0] && o.started_at <= (p[1] as Date) && o.ended_at >= (p[2] as Date)).map((o) => ({ id: o.id })) }
  }
  if (sql.includes('WITH old AS') && sql.includes('attendance_kiosks')) {
    // Lecture de l'ancienne valeur + mise à jour, atomiques (verrou de ligne en base).
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0])
    if (!k) return { rows: [] }
    const prev = k.last_seen_at ?? null
    const next = p[1] as Date
    k.last_seen_at = prev && prev > next ? prev : next
    return { rows: [{ prev }] }
  }

  // ── rejets RH des pointages hors ligne
  if (sql.includes('attendance_offline_rejections')) {
    if (sql.includes('INSERT INTO')) {
      if (!db.rejections.some((r) => r.schema === s && r.kiosk_id === p[0] && r.dedup_key === p[1])) {
        db.rejections.push({ schema: s, kiosk_id: p[0] as string, dedup_key: p[1] as string, employee_id: p[2] as string, punched_at: p[3] as Date, outage_id: (p[6] as string | null) ?? null })
      }
      return { rows: [] }
    }
    return {
      rows: db.rejections.filter((r) => r.schema === s && r.kiosk_id === p[0] && r.employee_id === p[1]
        && ((r.punched_at >= (p[2] as Date) && r.punched_at <= (p[3] as Date)) || r.outage_id === p[4])).map(() => ({ '?column?': 1 })),
    }
  }
  if (sql.includes('count(*)::text AS n') && sql.includes('attendance_punches')) {
    const n = db.punches.filter((x) => x.schema === s && x.employee_id === p[0] && JSON.parse(x.raw).review === 'pending'
      && x.punched_at >= (p[1] as Date) && x.punched_at < (p[2] as Date)).length
    return { rows: [{ n: String(n) }] }
  }
  if (sql.includes('attendance_punches') && sql.includes("(p.raw->>'review') = 'pending'")) {
    const rows = db.punches.filter((x) => {
      const e = db.employees.find((y) => y.id === x.employee_id)
      return x.schema === s && JSON.parse(x.raw).review === 'pending' && !!e && inScope(e.legal_entity_id, sql)
        && (!sql.includes('p.id = $1') || x.id === p[0])
    })
    return { rows: rows.map((x) => ({ ...x, kiosk_id: x.device_id, outage_id: (JSON.parse(x.raw) as { outageId?: string }).outageId ?? null })) }
  }
  if (sql.includes('attendance_punches') && sql.includes('SET raw = raw ||')) {
    const x = db.punches.find((y) => y.schema === s && y.id === p[0] && JSON.parse(y.raw).review === 'pending')
    if (x) x.raw = JSON.stringify({ ...JSON.parse(x.raw), review: 'validated', reviewedBy: p[1] })
    return { rows: x ? [{ id: x.id }] : [] }
  }
  if (sql.startsWith('DELETE FROM') && sql.includes('attendance_punches')) {
    const gone = db.punches.filter((y) => y.schema === s && y.id === p[0] && JSON.parse(y.raw).review === 'pending')
    db.punches = db.punches.filter((y) => !gone.includes(y))
    return { rows: gone.map((y) => ({ id: y.id })) }
  }
  // ── photos de contrôle
  if (sql.includes('attendance_punch_photos')) {
    if (sql.includes('INSERT INTO')) {
      if (!db.photos.some((x) => x.schema === s && x.punch_id === p[0])) {
        db.photos.push({ schema: s, punch_id: p[0] as string, employee_id: p[1] as string, kiosk_id: p[2] as string, photo: p[3] as Buffer, created_at: new Date() })
      }
      return { rows: [] }
    }
    if (sql.startsWith('DELETE')) {
      if (sql.includes('punch_id = $1')) { db.photos = db.photos.filter((x) => !(x.schema === s && x.punch_id === p[0])); return { rows: [] } }
      const limit = Date.now() - (p[0] as number) * 86_400_000
      db.photos = db.photos.filter((x) => !(x.schema === s && x.created_at.getTime() < limit))
      return { rows: [] }
    }
    const limit = Date.now() - (p[1] as number) * 86_400_000
    return {
      rows: db.photos.filter((x) => {
        const e = db.employees.find((y) => y.id === x.employee_id)
        return x.schema === s && x.punch_id === p[0] && x.created_at.getTime() > limit && !!e && inScope(e.legal_entity_id, sql)
      }).map((x) => ({ photo: x.photo, employee_id: x.employee_id })),
    }
  }
  // ── codes de présence
  if (sql.includes('attendance_presence_codes')) {
    if (sql.startsWith('DELETE')) { db.codes = db.codes.filter((c) => !(c.schema === s && c.created_at < (p[0] as Date))); return { rows: [] } }
    if (sql.includes('INSERT INTO')) {
      const [kiosk, emp, hash, dir, ctx, dev, now, exp] = p as [string, string, string, string, string, string | null, Date, Date]
      if (db.codes.some((c) => c.schema === s && c.kiosk_id === kiosk && c.code_hash === hash && !c.consumed_at && c.expires_at > now)) return { rows: [] }
      const id = nextId()
      db.codes.push({ id, schema: s, kiosk_id: kiosk, employee_id: emp, code_hash: hash, direction: dir, context: ctx, device_hash: dev,
        created_at: now, expires_at: exp, consumed_at: null, result_status: null, result_direction: null, result_at: null, punch_id: null })
      return { rows: [{ id }] }
    }
    if (sql.includes('SET expires_at = $2')) {
      for (const c of db.codes) if (c.schema === s && c.employee_id === p[0] && !c.consumed_at && c.expires_at > (p[1] as Date)) c.expires_at = p[1] as Date
      return { rows: [] }
    }
    if (sql.includes('SET consumed_at = $3')) {
      const c = db.codes.find((x) => x.schema === s && x.kiosk_id === p[0] && x.code_hash === p[1] && !x.consumed_at && x.expires_at > (p[2] as Date))
      if (!c) return { rows: [] }
      c.consumed_at = p[2] as Date
      return { rows: [{ id: c.id, employee_id: c.employee_id, direction: c.direction, context: c.context, device_hash: c.device_hash }] }
    }
    if (sql.includes('SET result_status')) {
      const c = db.codes.find((x) => x.schema === s && x.id === p[0])
      if (c) Object.assign(c, { result_status: p[1], result_direction: p[2], result_at: p[3], punch_id: p[4] })
      return { rows: [] }
    }
    if (sql.includes('SELECT expires_at')) {
      return { rows: db.codes.filter((c) => c.schema === s && c.id === p[0] && c.employee_id === p[1]) }
    }
    return { rows: [] }
  }
  if (sql.includes('.employees WHERE id = $1 LIMIT 1') && sql.includes('first_name, last_name, is_active')) {
    return { rows: db.employees.filter((e) => e.schema === s && e.id === p[0]) }
  }
  // ── bornes : options, limitation des codes faux, supervision
  if (sql.includes('attendance_kiosks') && sql.includes('SET presence_check')) {
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0])
    if (k) {
      if (p[1] !== null && p[1] !== undefined) k.presence_check = p[1] as boolean
      if (p[2] !== null && p[2] !== undefined) k.photo_enabled = p[2] as boolean
    }
    return { rows: [], rowCount: k ? 1 : 0 }
  }
  if (sql.includes('SELECT code_locked_until')) {
    return { rows: db.kiosks.filter((x) => x.schema === s && x.id === p[0]).map((k) => ({ code_locked_until: k.code_locked_until ?? null })) }
  }
  if (sql.includes('SET code_fail_count = CASE')) {
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0])
    if (!k) return { rows: [] }
    const fresh = !k.code_fail_window_start || k.code_fail_window_start < (p[1] as Date)
    k.code_fail_count = fresh ? 1 : (k.code_fail_count ?? 0) + 1
    if (fresh) k.code_fail_window_start = p[2] as Date
    return { rows: [{ code_fail_count: k.code_fail_count }] }
  }
  if (sql.includes('SET code_locked_until')) {
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0])
    if (k) Object.assign(k, { code_locked_until: p[1], code_fail_count: 0, code_fail_window_start: null })
    return { rows: [] }
  }
  if (sql.includes('SET code_fail_count = 0')) {
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0])
    if (k) Object.assign(k, { code_fail_count: 0, code_fail_window_start: null })
    return { rows: [] }
  }
  if (sql.includes('SET last_punch_at')) {
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0])
    if (k) k.last_punch_at = p[1] as Date
    return { rows: [] }
  }
  // ── bornes
  if (sql.includes('INSERT INTO') && sql.includes('attendance_kiosks')) {
    db.kiosks.push({
      id: p[0] as string, schema: s, name: p[1] as string, legal_entity_id: (p[2] as string | null) ?? null,
      mode_phone: p[3] as boolean, mode_badge: p[4] as boolean, token_hash: p[5] as string,
      qr_secret_enc: p[6] as string, revoked_at: null,
      geo_lat: (p[8] as number | null) ?? null, geo_lng: (p[9] as number | null) ?? null, geo_radius_m: (p[10] as number | null) ?? null,
    })
    return { rows: [], rowCount: 1 }
  }
  if (sql.includes('attendance_kiosks') && sql.includes('SET geo_lat')) {
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0])
    if (k) { k.geo_lat = p[1] as number | null; k.geo_lng = p[2] as number | null; k.geo_radius_m = p[3] as number | null }
    return { rows: [], rowCount: k ? 1 : 0 }
  }
  if (sql.includes('attendance_kiosks') && sql.includes('SET revoked_at = now()')) {
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0] && !x.revoked_at && kioskInScope(x, sql))
    if (!k) return { rows: [], rowCount: 0 }
    k.revoked_at = new Date().toISOString()
    return { rows: [{ id: k.id }], rowCount: 1 }
  }
  if (sql.includes('attendance_kiosks') && sql.includes('SET token_hash')) {
    const k = db.kiosks.find((x) => x.schema === s && x.id === p[0] && !x.revoked_at)
    if (!k) return { rows: [], rowCount: 0 }
    k.token_hash = p[1] as string; k.qr_secret_enc = p[2] as string
    return { rows: [{ id: k.id }], rowCount: 1 }
  }
  if (sql.includes('FROM') && sql.includes('attendance_kiosks') && sql.includes('= $1')) {
    return { rows: db.kiosks.filter((k) => k.schema === s && k.id === p[0] && !(sql.includes('revoked_at IS NULL') && k.revoked_at) && kioskInScope(k, sql)) }
  }
  if (sql.includes('FROM') && sql.includes('attendance_kiosks')) return { rows: db.kiosks.filter((k) => k.schema === s && kioskInScope(k, sql)) }
  // ── badges
  if (sql.includes('UPDATE') && sql.includes('attendance_badges') && sql.includes('revoked_at = now()')) {
    const list = db.badges.filter((b) => b.schema === s && b.employee_id === p[0] && !b.revoked_at)
    for (const b of list) b.revoked_at = new Date().toISOString()
    return { rows: list.map((b) => ({ id: b.id })), rowCount: list.length }
  }
  if (sql.includes('INSERT INTO') && sql.includes('attendance_badges')) {
    db.badges.push({ id: nextId(), schema: s, employee_id: p[0] as string, token_hash: p[1] as string, revoked_at: null })
    return { rows: [], rowCount: 1 }
  }
  if (sql.includes('attendance_badges') && sql.includes('last_used_at = now()')) return { rows: [] }
  if (sql.includes('FROM') && sql.includes('attendance_badges b') && sql.includes('token_hash = $1')) {
    const b = db.badges.find((x) => x.schema === s && x.token_hash === p[0])
    const e = b && db.employees.find((x) => x.id === b.employee_id)
    return { rows: b && e ? [{ ...e, id: b.id, employee_id: b.employee_id, revoked_at: b.revoked_at }] : [] }
  }
  // ── appareils
  if (sql.includes('DELETE FROM') && sql.includes('attendance_qr_devices')) {
    const before = db.devices.length
    db.devices = db.devices.filter((d) => !(d.schema === s && d.employee_id === p[0]))
    return { rows: [], rowCount: before - db.devices.length }
  }
  if (sql.includes('FROM') && sql.includes('attendance_qr_devices')) {
    return { rows: db.devices.filter((d) => d.schema === s && d.employee_id === p[0]) }
  }
  if (sql.includes('INSERT INTO') && sql.includes('attendance_qr_devices')) {
    if (!db.devices.some((d) => d.schema === s && d.employee_id === p[0] && d.device_hash === p[1])) {
      db.devices.push({ schema: s, employee_id: p[0] as string, device_hash: p[1] as string, is_reference: sql.includes('true)') })
    }
    return { rows: [] }
  }
  // ── pointages
  if (sql.includes('INSERT INTO') && sql.includes('attendance_punches')) {
    const id = nextId()
    db.punches.push({
      id, schema: s, employee_id: p[0] as string, device_id: p[1] as string, punched_at: p[2] as Date,
      direction: p[3] as string, source: p[4] as string, raw: p[5] as string, dedup_key: p[6] as string,
    })
    return { rows: [{ id }], rowCount: 1 }
  }
  if (sql.includes('attendance_punches') && sql.includes('dedup_key = $2')) {
    const hit = db.punches.find((x) => x.schema === s && x.device_id === p[0] && x.dedup_key === p[1])
    return { rows: hit ? [{ punched_at: hit.punched_at, direction: hit.direction }] : [] }
  }
  // Correction du sens : mêmes gardes qu'en base (salarié, sources automatiques seulement).
  if (sql.startsWith('UPDATE') && sql.includes('attendance_punches') && sql.includes('SET direction = $2')) {
    const x = db.punches.find((y) => y.schema === s && y.id === p[0] && y.employee_id === p[4] && (p[5] as string[]).includes(y.source))
    if (x) {
      const raw = JSON.parse(x.raw) as { directionFixedBy?: string[] }
      x.direction = p[1] as string
      x.raw = JSON.stringify({ ...raw, directionFixedFrom: p[2], directionFixedBy: [...(raw.directionFixedBy ?? []), p[3]] })
    }
    return { rows: [] }
  }
  if (sql.includes('attendance_punches') && sql.includes('punched_at > $2 AND punched_at <= $3')) {
    return {
      rows: db.punches.filter((x) => x.schema === s && x.employee_id === p[0] && x.punched_at > (p[1] as Date) && x.punched_at <= (p[2] as Date))
        .sort((a, b) => a.punched_at.getTime() - b.punched_at.getTime()),
    }
  }
  if (sql.includes('FROM') && sql.includes('attendance_punches')) {
    const [emp, upTo] = p as [string, Date]
    const last = db.punches.filter((x) => x.schema === s && x.employee_id === emp && x.punched_at <= upTo)
      .sort((a, b) => b.punched_at.getTime() - a.punched_at.getTime())[0]
    return { rows: last ? [{ punched_at: last.punched_at, direction: last.direction }] : [] }
  }
  if (sql.includes('attendance_config') && sql.includes('SELECT id')) return { rows: db.configId ? [{ id: db.configId }] : [] }
  if (sql.includes('attendance_config') && sql.includes('SET qr_max_shift_hours')) { db.maxShiftHours = p[0] as number; return { rows: [] } }
  if (sql.includes('INSERT INTO') && sql.includes('attendance_config')) { db.maxShiftHours = p[0] as number; db.configId = 'cfg-1'; return { rows: [] } }
  if (sql.includes('qr_max_shift_hours')) return { rows: [{ qr_max_shift_hours: db.maxShiftHours }] }
  if (sql.includes('INSERT INTO') && sql.includes('attendance_warnings')) {
    const [emp, tier, , , snapshot, entryAt] = p as [string, string, string, string, string, string]
    const exists = db.warnings.some((w) => w.schema === s && w.employee_id === emp && w.tier === tier
      && (JSON.parse(w.snapshot) as { entryAt: string }).entryAt === entryAt)
    if (!exists) db.warnings.push({ schema: s, employee_id: emp, tier, snapshot })
    return { rows: [], rowCount: exists ? 0 : 1 }
  }
  return { rows: [] }
}

import authPlugin from '../../plugins/auth.js'
import { attendanceQrRoutes } from './attendance-qr.routes.js'
import { attendanceKioskRoutes } from './attendance-kiosk.routes.js'
import { generateBadgeCode, generateKioskToken, sha256Hex, signRotatingToken, QR_WINDOW_MS } from './attendance-qr.tokens.js'

const SOTRA = 'tenant_sotra'
const OTHER = 'tenant_woyaa'
const LE_ABJ = 'aaaaaaaa-0000-4000-8000-000000000001'
const LE_BKE = 'aaaaaaaa-0000-4000-8000-000000000002'
const LE_ABJ_ID = LE_ABJ
const LE_BKE_ID = LE_BKE
const EMP_AWA = '11111111-1111-4111-8111-111111111111'
const EMP_KOFFI = '22222222-2222-4222-8222-222222222222'
const EMP_OLD = '33333333-3333-4333-8333-333333333333'
const EMP_OTHER = '44444444-4444-4444-8444-444444444444'
const KIOSK_SOTRA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const KIOSK_BKE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const KIOSK_OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const SECRET = 'secret-hmac-borne-sotra-0123456789abcdef'
const DEVICE_1 = 'd'.repeat(32)
const DEVICE_2 = 'e'.repeat(32)

let app: FastifyInstance
let kioskToken = ''
let kioskTokenOther = ''

function tokenFor(role: string, email: string, schemaName = SOTRA, extra: Record<string, unknown> = {}): string {
  return app.jwt.sign({
    sub: `u-${email}`, tenantId: schemaName === SOTRA ? 't-sotra' : 't-woyaa', schemaName, role,
    email, firstName: 'T', lastName: 'U', employeeId: null, ...extra,
  })
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` })

function seed(): void {
  db.seq = 0
  db.tenants = [
    { id: 't-sotra', slug: 'sotra', schema_name: SOTRA, status: 'active', name: 'SOTRA' },
    { id: 't-woyaa', slug: 'woyaa', schema_name: OTHER, status: 'active', name: 'Woyaa' },
  ]
  const emp = (id: string, email: string, first: string, last: string, le: string | null, schema = SOTRA, extra: Partial<Employee> = {}): Employee => ({
    id, email, first_name: first, last_name: last, employee_number: `M-${id.slice(0, 4)}`, is_active: true,
    deleted_at: null, legal_entity_id: le, schema, ...extra,
  })
  db.employees = [
    emp(EMP_AWA, 'awa@sotra.ci', 'Awa', 'Koné', LE_ABJ),
    emp(EMP_KOFFI, 'koffi@sotra.ci', 'Koffi', 'Yao', LE_BKE),
    emp(EMP_OLD, 'parti@sotra.ci', 'Ancien', 'Salarié', LE_ABJ, SOTRA, { is_active: false }),
    emp(EMP_OTHER, 'awa@woyaa.ci', 'Awa', 'Autre', null, OTHER),
  ]
  const k1 = generateKioskToken('sotra', KIOSK_SOTRA)
  const k3 = generateKioskToken('woyaa', KIOSK_OTHER)
  kioskToken = k1.token
  kioskTokenOther = k3.token
  db.kiosks = [
    { id: KIOSK_SOTRA, schema: SOTRA, name: 'Entrée siège', legal_entity_id: null, mode_phone: true, mode_badge: true, token_hash: k1.hash, qr_secret_enc: `enc:${SECRET}`, revoked_at: null, presence_check: false },
    { id: KIOSK_BKE, schema: SOTRA, name: 'Entrée Bouaké', legal_entity_id: LE_BKE, mode_phone: true, mode_badge: true, token_hash: generateKioskToken('sotra', KIOSK_BKE).hash, qr_secret_enc: `enc:${SECRET}`, revoked_at: null, presence_check: false },
    { id: KIOSK_OTHER, schema: OTHER, name: 'Entrée Woyaa', legal_entity_id: null, mode_phone: true, mode_badge: true, token_hash: k3.hash, qr_secret_enc: `enc:${SECRET}`, revoked_at: null, presence_check: false },
  ]
  db.badges = []
  db.punches = []
  db.devices = []
  db.warnings = []
  db.codes = []
  db.configId = null
  db.photos = []
  db.outages = []
  db.rejections = []
  db.maxShiftHours = null
}

beforeAll(async () => {
  queryMock.mockImplementation(fakeQuery)
  app = Fastify()
  await app.register(authPlugin)
  await app.register(attendanceQrRoutes, { prefix: '/attendance' })
  await app.register(attendanceKioskRoutes, { prefix: '/public/attendance-kiosk' })
  await app.ready()
})
afterAll(async () => { await app.close() })
beforeEach(() => {
  seed()
  queryMock.mockImplementation(fakeQuery)
  auditMock.mockReset()
  modulesMock.mockReset().mockResolvedValue({ attendance: true })
  billingMock.mockReset().mockResolvedValue({ locked: false, invoiceNumber: null, message: null })
  recomputeMock.mockReset().mockResolvedValue(1)
  scopeMock.mockReset().mockResolvedValue('TRUE')
  selfMock.mockReset().mockReturnValue(null)
})

/** Contenu (URL) du QR que la borne affiche maintenant. */
function currentQr(kioskId = KIOSK_SOTRA, nowMs = Date.now()): { k: string; t: string } {
  return { k: kioskId, t: signRotatingToken(SECRET, kioskId, nowMs).token }
}

function phonePunch(token: string, body: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/attendance/qr/punch', headers: bearer(token), payload: body })
}

/** Aucun jeton (borne, badge, QR) ne doit jamais apparaître dans la piste d'audit. */
function expectNoSecretInAudit(...secrets: string[]): void {
  const dump = JSON.stringify(auditMock.mock.calls)
  for (const s of secrets) expect(dump).not.toContain(s)
}

// ═══════════════════════════════════════════════════════════════════════════
describe('Borne — authentification par jeton d’appairage', () => {
  it('sans jeton / jeton inconnu → 401 générique', async () => {
    const a = await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session' })
    expect(a.statusCode).toBe(401)
    const b = await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': 'nxq_sotra.x.y' } })
    expect(b.statusCode).toBe(401)
  })

  it('jeton valide → nom de la borne et modes', async () => {
    const res = await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': kioskToken } })
    expect(res.statusCode).toBe(200)
    expect(res.json().data.kiosk).toMatchObject({ id: KIOSK_SOTRA, name: 'Entrée siège', modePhone: true, modeBadge: true })
  })

  it('borne révoquée → même 401 que inconnue (aucun oracle)', async () => {
    db.kiosks[0]!.revoked_at = new Date().toISOString()
    const revoked = await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': kioskToken } })
    const forged = generateKioskToken('sotra', KIOSK_SOTRA).token
    db.kiosks[0]!.revoked_at = null
    const unknown = await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': forged } })
    expect(revoked.statusCode).toBe(401)
    expect(revoked.json()).toEqual(unknown.json())
  })

  it('jeton forgé avec le slug d’un autre tenant → 401 identique, et module/statut non révélés', async () => {
    db.tenants[0]!.status = 'suspended'
    modulesMock.mockResolvedValue({ attendance: false })
    const forged = generateKioskToken('sotra', KIOSK_SOTRA).token
    const res = await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': forged } })
    expect(res.statusCode).toBe(401)
    expect(res.json().code).toBe('kiosk_unknown')
  })

  it('module attendance désactivé → 403 moduleDisabled', async () => {
    modulesMock.mockResolvedValue({ attendance: false })
    const res = await app.inject({ method: 'GET', url: '/public/attendance-kiosk/qr', headers: { 'x-kiosk-token': kioskToken } })
    expect(res.statusCode).toBe(403)
    expect(res.json().moduleDisabled).toBe(true)
  })

  it('refus plancher : inconnu et révoqué prennent au moins 250 ms', async () => {
    const t0 = Date.now()
    await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': 'nxq_absent.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.' + 'a'.repeat(43) } })
    expect(Date.now() - t0).toBeGreaterThanOrEqual(240)
  })

  it('QR du mode A : SVG non mis en cache, URL limitée à k et t', async () => {
    const res = await app.inject({ method: 'GET', url: '/public/attendance-kiosk/qr', headers: { 'x-kiosk-token': kioskToken } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const { svg, refreshInMs } = res.json().data as { svg: string; refreshInMs: number }
    expect(svg).toContain('<svg')
    expect(refreshInMs).toBeGreaterThan(0)
    expect(refreshInMs).toBeLessThanOrEqual(QR_WINDOW_MS)
    expect(svg).not.toContain('sotra')
    expect(svg).not.toContain('SOTRA')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Mode A — QR affiché, scanné par le salarié', () => {
  it('pointe pour le salarié du JETON DE SESSION : entrée puis doublon à moins de 2 min', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), { ...currentQr(), d: DEVICE_1 })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({ status: 'punched', direction: 'in', kioskName: 'Entrée siège', unusualDevice: false })
    expect(db.punches).toHaveLength(1)
    expect(db.punches[0]).toMatchObject({ employee_id: EMP_AWA, source: 'qr_phone', device_id: KIOSK_SOTRA, direction: 'in' })
    expect(JSON.parse(db.punches[0]!.raw)).toMatchObject({ kioskId: KIOSK_SOTRA, deviceStatus: 'registered' })
    expect(recomputeMock).toHaveBeenCalledWith(SOTRA, [EMP_AWA], [expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)])

    const again = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), { ...currentQr(), d: DEVICE_1 })
    expect(again.json().data.status).toBe('duplicate')
    expect(db.punches).toHaveLength(1)
  })

  it('alternance : sortie après une entrée de plus de 2 minutes', async () => {
    db.punches.push({ id: 'p0', schema: SOTRA, employee_id: EMP_AWA, punched_at: new Date(Date.now() - 3_600_000), direction: 'in', source: 'qr_phone', raw: '{}', device_id: KIOSK_SOTRA })
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), currentQr())
    expect(res.json().data.direction).toBe('out')
  })

  it('un identifiant de salarié glissé dans le corps est refusé (aucun pointage pour un tiers)', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), { ...currentQr(), employeeId: EMP_KOFFI })
    expect(res.statusCode).toBe(403)
    expect(db.punches).toHaveLength(0)
  })

  it('QR expiré → 410 « rescannez »', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), currentQr(KIOSK_SOTRA, Date.now() - 3 * QR_WINDOW_MS))
    expect(res.statusCode).toBe(410)
    expect(res.json().code).toBe('qr_expired')
    expect(db.punches).toHaveLength(0)
  })

  it('jeton d’une autre borne → QR invalide', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), { k: KIOSK_SOTRA, t: currentQr(KIOSK_BKE).t })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('qr_invalid')
  })

  const NEUTRAL = { error: 'Connectez-vous avec votre compte NexusRH.', code: 'not_allowed' }

  it('sans session → 401, rien n’est pointé', async () => {
    const res = await app.inject({ method: 'POST', url: '/attendance/qr/punch', payload: currentQr() })
    expect(res.statusCode).toBe(401)
    expect(db.punches).toHaveLength(0)
  })

  it.each([
    ['compte sans fiche employé', () => tokenFor('hr_manager', 'rh-sans-fiche@sotra.ci')],
    ['fiche inactive / archivée', () => tokenFor('employee', 'parti@sotra.ci')],
    ['salarié d’un AUTRE tenant (borne inconnue chez lui)', () => tokenFor('employee', 'awa@woyaa.ci', OTHER)],
    ['compte cabinet (session déléguée)', () => tokenFor('admin', 'awa@sotra.ci', SOTRA, { actorType: 'agency', agencyId: 'ag-1' })],
    ['super_admin', () => tokenFor('super_admin', 'superadmin@nexusrh-ci.com', 'platform')],
  ])('refus neutre : %s — ni borne, ni tenant, ni salarié révélés', async (_label, tok) => {
    const res = await phonePunch(tok(), currentQr())
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual(NEUTRAL)
    expect(res.body).not.toMatch(/Entrée|SOTRA|sotra|Awa|Koné/)
    expect(db.punches).toHaveLength(0)
  })

  it('borne rattachée à un autre site → « Cette borne n’est pas celle de votre site »', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), currentQr(KIOSK_BKE))
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('wrong_site')
    expect(db.punches).toHaveLength(0)
    const ok = await phonePunch(tokenFor('employee', 'koffi@sotra.ci'), currentQr(KIOSK_BKE))
    expect(ok.json().data.status).toBe('punched')
  })

  it('appareil inhabituel : accepté mais marqué ; la RH peut réinitialiser', async () => {
    await phonePunch(tokenFor('employee', 'awa@sotra.ci'), { ...currentQr(), d: DEVICE_1 })
    db.punches[0]!.punched_at = new Date(Date.now() - 3_600_000)
    const other = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), { ...currentQr(), d: DEVICE_2 })
    expect(other.statusCode).toBe(200)
    expect(other.json().data.unusualDevice).toBe(true)
    expect(JSON.parse(db.punches[1]!.raw).deviceStatus).toBe('unusual')
    // L'identifiant d'appareil n'est stocké qu'haché.
    expect(JSON.stringify(db.devices)).not.toContain(DEVICE_1)

    const reset = await app.inject({ method: 'POST', url: `/attendance/badges/${EMP_AWA}/reset-device`, headers: bearer(tokenFor('admin', 'admin@sotra.ci')) })
    expect(reset.statusCode).toBe(200)
    expect(db.devices).toHaveLength(0)
  })

  it('refus audité sans le jeton du QR', async () => {
    const qr = currentQr(KIOSK_SOTRA, Date.now() - 3 * QR_WINDOW_MS)
    await phonePunch(tokenFor('employee', 'awa@sotra.ci'), qr)
    expect(auditMock).toHaveBeenCalledWith(SOTRA, expect.objectContaining({ action: 'attendance.qr.scan_refused' }))
    expectNoSecretInAudit(qr.t, SECRET)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Mode B — badge personnel lu par la borne', () => {
  async function issue(ids: string[], token = tokenFor('admin', 'admin@sotra.ci')) {
    return app.inject({ method: 'POST', url: '/attendance/badges/issue', headers: bearer(token), payload: { employeeIds: ids } })
  }
  function scan(code: string, token = kioskToken) {
    return app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': token }, payload: { code } })
  }
  /** Émet un badge avec un code CONNU (le code réel n'existe que dans le SVG). */
  function plantBadge(employeeId: string, schema = SOTRA): string {
    const code = generateBadgeCode()
    db.badges.push({ id: `b-${employeeId}`, schema, employee_id: employeeId, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }

  it('émission : QR SVG, code jamais stocké en clair ni renvoyé hors SVG', async () => {
    const res = await issue([EMP_AWA])
    expect(res.statusCode).toBe(201)
    const badge = res.json().data.badges[0]
    expect(badge).toMatchObject({ employeeId: EMP_AWA, firstName: 'Awa' })
    expect(badge.qrSvg).toContain('<svg')
    expect(Object.keys(badge)).not.toContain('code')
    expect(db.badges[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('badge valide → entrée, prénom + initiale seulement', async () => {
    const code = plantBadge(EMP_AWA)
    const res = await scan(code)
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({ status: 'punched', direction: 'in', displayName: 'Awa K.' })
    expect(res.body).not.toContain('Koné')
    expect(res.body).not.toContain('M-1111')
    expect(db.punches[0]).toMatchObject({ employee_id: EMP_AWA, source: 'qr_badge', device_id: KIOSK_SOTRA })
    expect(JSON.parse(db.punches[0]!.raw).deviceStatus).toBeUndefined()
  })

  it('douchette : code en minuscules suivi d’un retour chariot accepté', async () => {
    const code = plantBadge(EMP_AWA)
    const res = await scan(`${code.toLowerCase()}\r\n`)
    expect(res.json().data.status).toBe('punched')
  })

  it('inconnu, révoqué, autre tenant et texte quelconque → réponse identique', async () => {
    const revokedCode = plantBadge(EMP_AWA)
    db.badges[0]!.revoked_at = new Date().toISOString()
    const otherTenantCode = plantBadge(EMP_OTHER, OTHER)
    const bodies = await Promise.all([
      scan(generateBadgeCode()), scan(revokedCode), scan(otherTenantCode), scan('https://exemple.ci/x'),
    ])
    for (const r of bodies) {
      expect(r.statusCode).toBe(404)
      expect(r.json()).toEqual({ error: 'Badge inconnu ou révoqué.', code: 'badge_unknown' })
    }
    expect(db.punches).toHaveLength(0)
    expectNoSecretInAudit(revokedCode, otherTenantCode)
  })

  it('réémission : l’ancien badge devient invalide', async () => {
    const oldCode = plantBadge(EMP_AWA)
    const res = await issue([EMP_AWA])
    expect(res.json().data.reissued).toBe(1)
    expect((await scan(oldCode)).statusCode).toBe(404)
    expect(db.badges.filter((b) => b.employee_id === EMP_AWA && !b.revoked_at)).toHaveLength(1)
  })

  it('révocation RH : le badge cesse de fonctionner', async () => {
    const code = plantBadge(EMP_AWA)
    const rev = await app.inject({ method: 'POST', url: `/attendance/badges/${EMP_AWA}/revoke`, headers: bearer(tokenFor('hr_officer', 'rh@sotra.ci')) })
    expect(rev.statusCode).toBe(200)
    expect((await scan(code)).statusCode).toBe(404)
  })

  it('borne rattachée à un autre site → wrong_site', async () => {
    const code = plantBadge(EMP_AWA)
    const bke = generateKioskToken('sotra', KIOSK_BKE)
    db.kiosks[1]!.token_hash = bke.hash
    const res = await scan(code, bke.token)
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('wrong_site')
  })

  it('badge SOTRA présenté à la borne d’un autre tenant → badge inconnu', async () => {
    const code = plantBadge(EMP_AWA)
    const res = await scan(code, kioskTokenOther)
    expect(res.statusCode).toBe(404)
    expect(db.punches).toHaveLength(0)
  })

  it('borne révoquée ou mode B désactivé : aucun pointage', async () => {
    const code = plantBadge(EMP_AWA)
    db.kiosks[0]!.mode_badge = false
    expect((await scan(code)).statusCode).toBe(409)
    db.kiosks[0]!.mode_badge = true
    db.kiosks[0]!.revoked_at = new Date().toISOString()
    expect((await scan(code)).statusCode).toBe(401)
    expect(db.punches).toHaveLength(0)
  })

  it('tenant en lecture seule pour impayé → 402', async () => {
    billingMock.mockResolvedValue({ locked: true, invoiceNumber: 'NX-2026-0001', message: 'Lecture seule' })
    const res = await scan(plantBadge(EMP_AWA))
    expect(res.statusCode).toBe(402)
    expect(db.punches).toHaveLength(0)
  })

  it('périmètre RH : salarié hors périmètre → 404, rien n’est émis', async () => {
    scopeMock.mockResolvedValue(`e.legal_entity_id = '${LE_ABJ}'`)
    const tok = tokenFor('hr_manager', 'rh@sotra.ci')
    const res = await issue([EMP_AWA, EMP_KOFFI], tok)
    expect(res.statusCode).toBe(404)
    expect(db.badges).toHaveLength(0)
    const rev = await app.inject({ method: 'POST', url: `/attendance/badges/${EMP_KOFFI}/revoke`, headers: bearer(tok) })
    expect(rev.statusCode).toBe(404)
    const list = await app.inject({ method: 'GET', url: '/attendance/badges', headers: bearer(tok) })
    expect((list.json().data as Array<{ employee_id: string }>).map((r) => r.employee_id)).toEqual([EMP_AWA, EMP_OLD])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Gestion des bornes (RH)', () => {
  it('employee et manager → 403', async () => {
    for (const role of ['employee', 'manager', 'readonly']) {
      const res = await app.inject({ method: 'GET', url: '/attendance/kiosks', headers: bearer(tokenFor(role, `${role}@sotra.ci`)) })
      expect(res.statusCode).toBe(403)
    }
  })

  it('création : lien d’appairage (fragment) affiché une fois, jeton haché en base, non audité', async () => {
    const res = await app.inject({
      method: 'POST', url: '/attendance/kiosks', headers: bearer(tokenFor('hr_officer', 'rh@sotra.ci')),
      payload: { name: 'Hall B', modePhone: true, modeBadge: false },
    })
    expect(res.statusCode).toBe(201)
    const { pairingUrl, id } = res.json().data as { pairingUrl: string; id: string }
    expect(pairingUrl).toMatch(/^https:\/\/app\.nexusrh\.test\/borne#pair=nxq_sotra\./)
    const token = decodeURIComponent(pairingUrl.split('#pair=')[1] ?? '')
    const stored = db.kiosks.find((k) => k.id === id)
    expect(stored?.token_hash).toBe(sha256Hex(token))
    expect(stored?.qr_secret_enc.startsWith('enc:')).toBe(true)
    expectNoSecretInAudit(token)
    // La borne fonctionne avec ce jeton, puis plus après révocation.
    expect((await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': token } })).statusCode).toBe(200)
    await app.inject({ method: 'POST', url: `/attendance/kiosks/${id}/revoke`, headers: bearer(tokenFor('admin', 'admin@sotra.ci')) })
    expect((await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': token } })).statusCode).toBe(401)
  })

  it('au moins un mode requis', async () => {
    const res = await app.inject({
      method: 'POST', url: '/attendance/kiosks', headers: bearer(tokenFor('admin', 'admin@sotra.ci')),
      payload: { name: 'X', modePhone: false, modeBadge: false },
    })
    expect(res.statusCode).toBe(400)
  })

  it('renouvellement : l’ancien jeton cesse de fonctionner', async () => {
    const res = await app.inject({ method: 'POST', url: `/attendance/kiosks/${KIOSK_SOTRA}/rotate`, headers: bearer(tokenFor('admin', 'admin@sotra.ci')) })
    expect(res.statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': kioskToken } })).statusCode).toBe(401)
    const fresh = decodeURIComponent((res.json().data.pairingUrl as string).split('#pair=')[1] ?? '')
    expect((await app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': fresh } })).statusCode).toBe(200)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Périmètre RH restreint (habilitations par filiale)', () => {
  const restricted = () => tokenFor('hr_manager', 'raf.bouake@sotra.ci')
  beforeEach(() => {
    scopeMock.mockImplementation(async (_req: unknown, alias: string) => `${alias}.legal_entity_id = '${LE_BKE}'`)
  })

  it('refuse une borne sans filiale (valable pour tout le tenant) → 403 explicite', async () => {
    const res = await app.inject({
      method: 'POST', url: '/attendance/kiosks', headers: bearer(restricted()),
      payload: { name: 'Hall', modePhone: true, modeBadge: true },
    })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ code: 'legal_entity_required', error: 'Votre périmètre impose de rattacher la borne à une filiale.' })
    expect(db.kiosks).toHaveLength(3)
  })

  it('refuse une filiale hors périmètre → 404 ; accepte la sienne', async () => {
    const out = await app.inject({
      method: 'POST', url: '/attendance/kiosks', headers: bearer(restricted()),
      payload: { name: 'Hall', legalEntityId: LE_ABJ, modePhone: true, modeBadge: true },
    })
    expect(out.statusCode).toBe(404)
    const ok = await app.inject({
      method: 'POST', url: '/attendance/kiosks', headers: bearer(restricted()),
      payload: { name: 'Hall Bouaké 2', legalEntityId: LE_BKE, modePhone: true, modeBadge: true },
    })
    expect(ok.statusCode).toBe(201)
  })

  it('liste : seules les bornes de sa filiale (ni la borne sans filiale, ni celles d’ailleurs)', async () => {
    const res = await app.inject({ method: 'GET', url: '/attendance/kiosks', headers: bearer(restricted()) })
    expect((res.json().data as Array<{ id: string }>).map((k) => k.id)).toEqual([KIOSK_BKE])
  })

  it.each(['revoke', 'rotate'])('%s d’une borne sans filiale → 404, rien ne change', async (action) => {
    const before = { ...db.kiosks[0]! }
    const res = await app.inject({ method: 'POST', url: `/attendance/kiosks/${KIOSK_SOTRA}/${action}`, headers: bearer(restricted()) })
    expect(res.statusCode).toBe(404)
    expect(db.kiosks[0]).toEqual(before)
  })

  it('modification d’une borne hors périmètre → 404 ; la filiale ne peut pas être retirée (PATCH strict)', async () => {
    const out = await app.inject({ method: 'PATCH', url: `/attendance/kiosks/${KIOSK_SOTRA}`, headers: bearer(restricted()), payload: { name: 'X' } })
    expect(out.statusCode).toBe(404)
    const toNull = await app.inject({ method: 'PATCH', url: `/attendance/kiosks/${KIOSK_BKE}`, headers: bearer(restricted()), payload: { legalEntityId: null } })
    expect(toNull.statusCode).toBe(400)
    expect(db.kiosks[1]!.legal_entity_id).toBe(LE_BKE)
  })

  it('badges : émission, révocation et réinitialisation hors périmètre → 404', async () => {
    const issue = await app.inject({ method: 'POST', url: '/attendance/badges/issue', headers: bearer(restricted()), payload: { employeeIds: [EMP_AWA] } })
    expect(issue.statusCode).toBe(404)
    for (const action of ['revoke', 'reset-device']) {
      const res = await app.inject({ method: 'POST', url: `/attendance/badges/${EMP_AWA}/${action}`, headers: bearer(restricted()) })
      expect(res.statusCode).toBe(404)
    }
    const mine = await app.inject({ method: 'POST', url: '/attendance/badges/issue', headers: bearer(restricted()), payload: { employeeIds: [EMP_KOFFI] } })
    expect(mine.statusCode).toBe(201)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Mode A — preuve de présence (géorepérage facultatif de la borne)', () => {
  // Siège SOTRA (Abidjan, Plateau) — rayon 150 m.
  const SITE = { lat: 5.3200, lng: -4.0200 }
  beforeEach(() => { Object.assign(db.kiosks[0]!, { geo_lat: SITE.lat, geo_lng: SITE.lng, geo_radius_m: 150 }) })

  it('position absente : 403 « Vous devez être sur place », rien n’est pointé', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), { ...currentQr(), d: DEVICE_1 })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ code: 'geo_required', error: 'Vous devez être sur place pour pointer.' })
    expect(db.punches).toHaveLength(0)
  })

  it('hors du rayon (≈ 1 km) : 403 geo_out_of_range, refus audité avec la distance seule', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), {
      ...currentQr(), d: DEVICE_1, geo: { lat: SITE.lat + 0.009, lng: SITE.lng, accuracy: 20 },
    })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('geo_out_of_range')
    expect(db.punches).toHaveLength(0)
    const dump = JSON.stringify(auditMock.mock.calls)
    expect(dump).toContain('geo_too_far')
    expect(dump).not.toContain(String(SITE.lat + 0.009))
  })

  it('précision trop faible (accuracy > 2 × rayon) : refusée même au centre', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), {
      ...currentQr(), d: DEVICE_1, geo: { lat: SITE.lat, lng: SITE.lng, accuracy: 301 },
    })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('geo_out_of_range')
  })

  it('sur place : pointé, position arrondie à 4 décimales + distance dans raw, rien de plus', async () => {
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), {
      ...currentQr(), d: DEVICE_1, geo: { lat: 5.320_412_34, lng: -4.020_377_7, accuracy: 18.6 },
    })
    expect(res.statusCode).toBe(200)
    const raw = JSON.parse(db.punches[0]!.raw) as { geo: Record<string, number> }
    expect(raw.geo).toEqual({ lat: 5.3204, lng: -4.0204, accuracyM: 19, distanceM: expect.any(Number) })
    expect(raw.geo.distanceM).toBeLessThanOrEqual(150)
    expect(db.punches[0]!.raw).not.toContain('5.32041234')
  })

  it('borne sans géorepérage : position ni demandée ni stockée (comportement inchangé)', async () => {
    Object.assign(db.kiosks[0]!, { geo_lat: null, geo_lng: null, geo_radius_m: null })
    const res = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), {
      ...currentQr(), d: DEVICE_1, geo: { lat: 48.85, lng: 2.35, accuracy: 10 },
    })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(db.punches[0]!.raw).geo).toBeUndefined()
  })

  it('RH : création avec géorepérage (rayon par défaut 150 m), modification puis désactivation', async () => {
    const admin = bearer(tokenFor('admin', 'admin@sotra.ci'))
    const created = await app.inject({
      method: 'POST', url: '/attendance/kiosks', headers: admin,
      payload: { name: 'Dépôt', modePhone: true, modeBadge: false, geofence: { lat: 5.3, lng: -4.0 } },
    })
    expect(created.statusCode).toBe(201)
    const k = db.kiosks.find((x) => x.name === 'Dépôt')!
    expect(k).toMatchObject({ geo_lat: 5.3, geo_lng: -4.0, geo_radius_m: 150 })
    const upd = await app.inject({ method: 'PATCH', url: `/attendance/kiosks/${k.id}`, headers: admin, payload: { geofence: { lat: 5.31, lng: -4.01, radiusM: 300 } } })
    expect(upd.statusCode).toBe(200)
    expect(k).toMatchObject({ geo_lat: 5.31, geo_lng: -4.01, geo_radius_m: 300 })
    const off = await app.inject({ method: 'PATCH', url: `/attendance/kiosks/${k.id}`, headers: admin, payload: { geofence: null } })
    expect(off.statusCode).toBe(200)
    expect(k).toMatchObject({ geo_lat: null, geo_lng: null, geo_radius_m: null })
    const bad = await app.inject({ method: 'PATCH', url: `/attendance/kiosks/${k.id}`, headers: admin, payload: { geofence: { lat: 95, lng: 0 } } })
    expect(bad.statusCode).toBe(400)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Fiabilité — idempotence, poste de nuit, sortie manquante', () => {
  const H = 3_600_000
  const SCAN_ID = '0f0e0d0c-0b0a-4908-8706-050403020100'
  async function issueAwaBadge(): Promise<string> {
    const code = generateBadgeCode()
    db.badges.push({ id: 'b-awa', schema: SOTRA, employee_id: EMP_AWA, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }
  function scanWith(payload: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })
  }

  it('rejeu du même scanId (file hors ligne, double envoi) : un seul pointage, même sens', async () => {
    const code = await issueAwaBadge()
    db.punches.push({ id: 'p0', schema: SOTRA, employee_id: EMP_AWA, punched_at: new Date(Date.now() - 2 * H), direction: 'in', source: 'qr_badge', raw: '{}', device_id: KIOSK_SOTRA })
    const first = await scanWith({ code, scanId: SCAN_ID })
    expect(first.json().data).toMatchObject({ status: 'punched', direction: 'out' })
    // Rejeu bien au-delà des 2 minutes de l'anti-doublon : toujours le même pointage.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 10 * 60_000)
    try {
      const replay = await scanWith({ code, scanId: SCAN_ID })
      expect(replay.json().data).toMatchObject({ status: 'duplicate', direction: 'out' })
    } finally { vi.useRealTimers() }
    expect(db.punches.filter((x) => x.employee_id === EMP_AWA)).toHaveLength(2)
  })

  it('scanId malformé : refusé comme un badge inconnu (aucune écriture)', async () => {
    const code = await issueAwaBadge()
    const res = await scanWith({ code, scanId: 'pas-un-uuid' })
    expect(res.statusCode).toBe(404)
    expect(db.punches).toHaveLength(0)
  })

  it('poste de nuit : entrée la veille à 22 h, le scan de 6 h est une SORTIE', async () => {
    const code = await issueAwaBadge()
    db.punches.push({ id: 'p0', schema: SOTRA, employee_id: EMP_AWA, punched_at: new Date(Date.now() - 8 * H), direction: 'in', source: 'qr_badge', raw: '{}', device_id: KIOSK_SOTRA })
    const res = await scanWith({ code })
    expect(res.json().data).toMatchObject({ status: 'punched', direction: 'out' })
    expect(db.warnings).toHaveLength(0)
  })

  it('entrée restée ouverte plus de 16 h : nouvelle ENTRÉE + alerte « sortie manquante » unique', async () => {
    const code = await issueAwaBadge()
    const entry = new Date(Date.now() - 17 * H)
    db.punches.push({ id: 'p0', schema: SOTRA, employee_id: EMP_AWA, punched_at: entry, direction: 'in', source: 'qr_badge', raw: '{}', device_id: KIOSK_SOTRA })
    const res = await scanWith({ code })
    expect(res.json().data).toMatchObject({ status: 'punched', direction: 'in' })
    expect(db.warnings).toHaveLength(1)
    expect(db.warnings[0]).toMatchObject({ employee_id: EMP_AWA, tier: 'sortie_manquante' })
    expect(JSON.parse(db.warnings[0]!.snapshot)).toMatchObject({ entryAt: entry.toISOString(), maxShiftHours: 16 })
    expect(JSON.parse(db.punches[1]!.raw).missingOutSince).toBe(entry.toISOString())
  })

  it('seuil du tenant (8 h) : une entrée de 9 h est déjà une sortie manquante', async () => {
    db.maxShiftHours = 8
    const code = await issueAwaBadge()
    db.punches.push({ id: 'p0', schema: SOTRA, employee_id: EMP_AWA, punched_at: new Date(Date.now() - 9 * H), direction: 'in', source: 'qr_badge', raw: '{}', device_id: KIOSK_SOTRA })
    const res = await scanWith({ code })
    expect(res.json().data.direction).toBe('in')
    expect(db.warnings).toHaveLength(1)
  })

  it('mode A : double appui sur « Confirmer » (même s) → un seul pointage', async () => {
    const S = '1a2b3c4d-0000-4000-8000-000000000abc'
    const tk = tokenFor('employee', 'awa@sotra.ci')
    const a = await phonePunch(tk, { ...currentQr(), d: DEVICE_1, s: S })
    const b = await phonePunch(tk, { ...currentQr(), d: DEVICE_1, s: S })
    expect(a.json().data.status).toBe('punched')
    expect(b.json().data.status).toBe('duplicate')
    expect(db.punches).toHaveLength(1)
  })
})


// ═══════════════════════════════════════════════════════════════════════════
describe('Mode A — preuve de présence validée PAR LA BORNE (défaut)', () => {
  beforeEach(() => { db.kiosks[0]!.presence_check = true; db.kiosks[1]!.presence_check = true })
  const awa = () => tokenFor('employee', 'awa@sotra.ci')
  function present(code: string, token = kioskToken) {
    return app.inject({ method: 'POST', url: '/public/attendance-kiosk/presence', headers: { 'x-kiosk-token': token }, payload: { code } })
  }
  function poll(id: string, token = awa()) {
    return app.inject({ method: 'GET', url: `/attendance/qr/challenge/${id}`, headers: bearer(token) })
  }
  async function issue(): Promise<{ challengeId: string; code: string }> {
    const res = await phonePunch(awa(), { ...currentQr(), d: DEVICE_1 })
    expect(res.statusCode).toBe(200)
    return res.json().data as { challengeId: string; code: string }
  }

  it('une borne créée a la validation activée par défaut', async () => {
    const res = await app.inject({
      method: 'POST', url: '/attendance/kiosks', headers: bearer(tokenFor('admin', 'admin@sotra.ci')),
      payload: { name: 'Hall', modePhone: true, modeBadge: true },
    })
    expect(res.json().data).toMatchObject({ presenceCheck: true, photoEnabled: false })
    expect(db.kiosks.find((k) => k.name === 'Hall')).toMatchObject({ presence_check: true, photo_enabled: false })
  })

  it('le téléphone reçoit un code (6 chiffres + QR) et AUCUN pointage n’est écrit', async () => {
    const res = await phonePunch(awa(), { ...currentQr(), d: DEVICE_1 })
    const d = res.json().data as { status: string; code: string; codeQrSvg: string; direction: string; expiresAt: string }
    expect(d).toMatchObject({ status: 'pending', direction: 'in' })
    expect(d.code).toMatch(/^\d{6}$/)
    expect(d.codeQrSvg).toContain('<svg')
    expect(new Date(d.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(60_000)
    expect(db.punches).toHaveLength(0)
    // Code haché en base, jamais en clair ; ni le code ni son empreinte dans l'audit.
    expect(db.codes[0]!.code_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(db.codes[0]!.code_hash).not.toBe(d.code)
    const dump = JSON.stringify(auditMock.mock.calls)
    expect(dump).not.toContain(`"${d.code}"`)
    expect(dump).not.toContain(db.codes[0]!.code_hash)
  })

  it('la borne valide le code (pavé ou QR « NXP… ») : pointage créé, le téléphone le voit', async () => {
    const { challengeId, code } = await issue()
    expect((await poll(challengeId)).json().data.status).toBe('pending')
    const ok = await present(`NXP${code}`)
    expect(ok.statusCode).toBe(200)
    expect(ok.json().data).toMatchObject({ status: 'punched', direction: 'in', displayName: 'Awa K.' })
    expect(db.punches).toHaveLength(1)
    expect(db.punches[0]).toMatchObject({ employee_id: EMP_AWA, source: 'qr_phone', device_id: KIOSK_SOTRA })
    expect(JSON.parse(db.punches[0]!.raw)).toMatchObject({ presence: 'kiosk', challengeId, deviceStatus: 'registered' })
    expect((await poll(challengeId)).json().data).toMatchObject({ status: 'punched', direction: 'in' })
  })

  it('usage unique : le même code présenté deux fois → refusé la seconde fois', async () => {
    const { code } = await issue()
    expect((await present(code)).statusCode).toBe(200)
    const again = await present(code)
    expect(again.statusCode).toBe(404)
    expect(again.json().code).toBe('presence_code_invalid')
    expect(db.punches).toHaveLength(1)
  })

  it('code valable pour UNE borne : présenté sur une autre borne → refusé', async () => {
    const kb = generateKioskToken('sotra', KIOSK_BKE)
    db.kiosks[1]!.token_hash = kb.hash
    const { code } = await issue()
    const res = await present(code, kb.token)
    expect(res.statusCode).toBe(404)
    expect(db.punches).toHaveLength(0)
  })

  it('code expiré (60 s) : refusé, et le téléphone voit « expiré »', async () => {
    const { challengeId, code } = await issue()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    try {
      expect((await present(code)).statusCode).toBe(404)
      expect((await poll(challengeId)).json().data.status).toBe('expired')
    } finally { vi.useRealTimers() }
    expect(db.punches).toHaveLength(0)
  })

  it('tentatives limitées par borne : 5 codes faux → pause de 30 s, même pour un code juste', async () => {
    const { code } = await issue()
    const wrong = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < 4; i++) expect((await present(wrong)).statusCode).toBe(404)
    const fifth = await present(wrong)
    expect(fifth.statusCode).toBe(429)
    expect(fifth.json()).toMatchObject({ code: 'too_many_attempts' })
    expect((await present(code)).statusCode).toBe(429)
    expect(db.punches).toHaveLength(0)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 31_000)
    try {
      expect((await present(code)).statusCode).toBe(200)
    } finally { vi.useRealTimers() }
  })

  it('un seul code actif par salarié : le nouveau annule l’ancien', async () => {
    const first = await issue()
    const second = await issue()
    expect((await present(first.code)).statusCode).toBe(404)
    expect((await present(second.code)).statusCode).toBe(200)
  })

  it('le code d’un collègue ne s’interroge pas (404)', async () => {
    const { challengeId } = await issue()
    expect((await poll(challengeId, tokenFor('employee', 'koffi@sotra.ci'))).statusCode).toBe(404)
  })

  it('salarié désactivé entre l’émission et la validation : refusé, rien n’est pointé', async () => {
    const { code } = await issue()
    db.employees[0]!.is_active = false
    expect((await present(code)).statusCode).toBe(404)
    expect(db.punches).toHaveLength(0)
  })

  it('sens changé entre-temps (pointage ailleurs) : code périmé, rien n’est écrit', async () => {
    const { code } = await issue()
    db.punches.push({ id: 'p-x', schema: SOTRA, employee_id: EMP_AWA, punched_at: new Date(Date.now() - 3 * 60_000), direction: 'in', source: 'qr_badge', raw: '{}', device_id: KIOSK_BKE })
    const res = await present(code)
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('presence_stale')
    expect(db.punches).toHaveLength(1)
  })

  it('validation désactivée sur la borne : /presence refusé (409), le mode A pointe directement', async () => {
    db.kiosks[0]!.presence_check = false
    expect((await present('123456')).statusCode).toBe(409)
    const res = await phonePunch(awa(), { ...currentQr(), d: DEVICE_1 })
    expect(res.json().data.status).toBe('punched')
  })

  it('signal de vie : heure du serveur et réglages courants de la borne', async () => {
    const res = await app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': kioskToken } })
    expect(res.statusCode).toBe(200)
    const d = res.json().data as { serverTime: string; kiosk: Record<string, unknown> }
    expect(Math.abs(Date.parse(d.serverTime) - Date.now())).toBeLessThan(5_000)
    expect(d.kiosk).toMatchObject({ presenceCheck: true, photoEnabled: false })
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Coupure réseau — scans rejoués (mode B)', () => {
  const H = 3_600_000
  const heartbeat = (token = kioskToken) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': token } })
  /** Borne vue en ligne il y a `hours` heures, puis silencieuse : le retour (signal de vie) consigne la panne. */
  async function outage(hours: number): Promise<void> {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - hours * H)
    expect((await heartbeat()).statusCode).toBe(200)
  }
  beforeEach(async () => { await outage(5) })
  async function badge(): Promise<string> {
    const code = generateBadgeCode()
    db.badges.push({ id: 'b-awa', schema: SOTRA, employee_id: EMP_AWA, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }
  const scanWith = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })

  it('scan lu 3 h plus tôt : pointé À SON HEURE, marqué « hors ligne »', async () => {
    const code = await badge()
    const at = new Date(Date.now() - 3 * H)
    const res = await scanWith({ code, scanId: '5c1f0000-0000-4000-8000-000000000001', scannedAt: at.toISOString() })
    expect(res.statusCode).toBe(200)
    expect(db.punches[0]!.punched_at.getTime()).toBe(at.getTime())
    expect(JSON.parse(db.punches[0]!.raw)).toMatchObject({ offline: true })
  })

  it('plus de 24 h de retard : refusé (422), rien n’est écrit, refus audité', async () => {
    const code = await badge()
    const res = await scanWith({ code, scanId: '5c1f0000-0000-4000-8000-0000000000bb', scannedAt: new Date(Date.now() - 25 * H).toISOString() })
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe('offline_too_old')
    expect(db.punches).toHaveLength(0)
    expect(JSON.stringify(auditMock.mock.calls)).toContain('offline_too_old')
  })

  it('heure de lecture dans le futur (horloge déréglée) : refusée', async () => {
    const code = await badge()
    expect((await scanWith({ code, scannedAt: new Date(Date.now() + 10 * 60_000).toISOString() })).statusCode).toBe(422)
    expect(db.punches).toHaveLength(0)
  })

  it('file rejouée deux fois (même scanId) : un seul pointage', async () => {
    const code = await badge()
    const body = { code, scanId: '5c1f0000-0000-4000-8000-000000000002', scannedAt: new Date(Date.now() - H).toISOString() }
    await scanWith(body)
    const again = await scanWith(body)
    expect(again.json().data.status).toBe('duplicate')
    expect(db.punches).toHaveLength(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Photo de contrôle (option de la borne, désactivée par défaut)', () => {
  // JPEG minimal : signature SOI + marqueur, puis données.
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]).toString('base64')
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64')
  async function badge(): Promise<string> {
    const code = generateBadgeCode()
    db.badges.push({ id: 'b-awa', schema: SOTRA, employee_id: EMP_AWA, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }
  const scanWith = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })
  const viewPhoto = (punchId: string, token: string) =>
    app.inject({ method: 'GET', url: `/attendance/punches/${punchId}/photo`, headers: bearer(token) })

  it('option désactivée : aucune photo stockée, même si la borne en envoie une', async () => {
    const code = await badge()
    await scanWith({ code, photo: JPEG })
    expect(db.photos).toHaveLength(0)
    expect(JSON.parse(db.punches[0]!.raw).photo).toBeUndefined()
  })

  it('option active : photo stockée, visible par la RH (image/jpeg, nosniff, no-store), consultation auditée', async () => {
    db.kiosks[0]!.photo_enabled = true
    const code = await badge()
    await scanWith({ code, photo: JPEG })
    expect(JSON.parse(db.punches[0]!.raw).photo).toBe('taken')
    expect(db.photos).toHaveLength(1)
    const res = await viewPhoto(db.punches[0]!.id, tokenFor('hr_manager', 'rh@sotra.ci'))
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/jpeg')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(String(res.headers['cache-control'])).toContain('no-store')
    expect(res.rawPayload.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
    expect(JSON.stringify(auditMock.mock.calls)).toContain('attendance.punch.photo_viewed')
  })

  it('caméra indisponible ou fichier non JPEG : pointage accepté, marqué « sans photo »', async () => {
    db.kiosks[0]!.photo_enabled = true
    const code = await badge()
    await scanWith({ code })
    expect(JSON.parse(db.punches[0]!.raw).photo).toBe('missing')
    db.punches = []
    await scanWith({ code, photo: PNG, scanId: '5c1f0000-0000-4000-8000-0000000000aa' })
    expect(db.photos).toHaveLength(0)
  })

  it('RH hors périmètre, salarié, ou photo de plus de 30 jours : 404', async () => {
    db.kiosks[0]!.photo_enabled = true
    const code = await badge()
    await scanWith({ code, photo: JPEG })
    const punchId = db.punches[0]!.id
    scopeMock.mockImplementation(async (_r: unknown, alias: string) => `${alias}.legal_entity_id = '${LE_BKE}'`)
    expect((await viewPhoto(punchId, tokenFor('hr_manager', 'raf.bouake@sotra.ci'))).statusCode).toBe(404)
    scopeMock.mockImplementation(async () => 'TRUE')
    expect((await viewPhoto(punchId, tokenFor('employee', 'awa@sotra.ci'))).statusCode).toBe(403)
    db.photos[0]!.created_at = new Date(Date.now() - 31 * 86_400_000)
    expect((await viewPhoto(punchId, tokenFor('hr_manager', 'rh@sotra.ci'))).statusCode).toBe(404)
  })

  it('mode A validé par la borne : la photo accompagne la validation', async () => {
    Object.assign(db.kiosks[0]!, { presence_check: true, photo_enabled: true })
    const issued = await phonePunch(tokenFor('employee', 'awa@sotra.ci'), { ...currentQr(), d: DEVICE_1 })
    const { code } = issued.json().data as { code: string }
    const res = await app.inject({ method: 'POST', url: '/public/attendance-kiosk/presence', headers: { 'x-kiosk-token': kioskToken }, payload: { code, photo: JPEG } })
    expect(res.statusCode).toBe(200)
    expect(db.photos).toHaveLength(1)
    expect(JSON.parse(db.punches[0]!.raw).photo).toBe('taken')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Hors ligne — antidatage impossible, contrôle RH, paie', () => {
  const H = 3_600_000
  const heartbeat = () =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': kioskToken } })
  async function badge(): Promise<string> {
    const code = generateBadgeCode()
    db.badges.push({ id: 'b-awa', schema: SOTRA, employee_id: EMP_AWA, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }
  const scanWith = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })
  const sid = (n: number) => `5c1f0000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const hr = () => tokenFor('hr_manager', 'rh@sotra.ci')

  it('heure hors de la panne constatée (avant le dernier signal) : refusée', async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 1 * H)
    await heartbeat()
    const code = await badge()
    expect((await scanWith({ code, scanId: sid(2), scannedAt: new Date(Date.now() - 3 * H).toISOString() })).statusCode).toBe(422)
    // Dans la panne, avec la marge de 2 min : accepté.
    expect((await scanWith({ code, scanId: sid(3), scannedAt: new Date(Date.now() - H - 60_000).toISOString() })).statusCode).toBe(200)
  })

  it('scanId obligatoire sur un rejeu hors ligne', async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 2 * H)
    await heartbeat()
    const code = await badge()
    const res = await scanWith({ code, scannedAt: new Date(Date.now() - H).toISOString() })
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe('offline_scan_id_required')
  })

  async function replayed(): Promise<string> {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 4 * H)
    await heartbeat()
    const code = await badge()
    const res = await scanWith({ code, scanId: sid(9), scannedAt: new Date(Date.now() - 2 * H).toISOString() })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(db.punches[0]!.raw)).toMatchObject({ offline: true, review: 'pending' })
    return code
  }

  it('la RH voit les pointages hors ligne à valider (dans son périmètre seulement)', async () => {
    await replayed()
    const list = await app.inject({ method: 'GET', url: '/attendance/qr/offline-punches', headers: bearer(hr()) })
    expect(list.json().data).toHaveLength(1)
    scopeMock.mockImplementation(async (_r: unknown, alias: string) => `${alias}.legal_entity_id = '${LE_BKE}'`)
    const other = await app.inject({ method: 'GET', url: '/attendance/qr/offline-punches', headers: bearer(hr()) })
    expect(other.json().data).toHaveLength(0)
    expect((await app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${db.punches[0]!.id}/validate`, headers: bearer(hr()) })).statusCode).toBe(404)
  })

  it('validation RH : marqué validé, journée recalculée, audité', async () => {
    await replayed()
    const id = db.punches[0]!.id
    recomputeMock.mockClear()
    const res = await app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${id}/validate`, headers: bearer(hr()) })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(db.punches[0]!.raw).review).toBe('validated')
    expect(recomputeMock).toHaveBeenCalledWith(SOTRA, [EMP_AWA], [expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)])
    expect(JSON.stringify(auditMock.mock.calls)).toContain('attendance.offline_punch.validated')
    // Plus dans la liste à valider ; une seconde validation → 404.
    expect((await app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${id}/validate`, headers: bearer(hr()) })).statusCode).toBe(404)
  })

  it('rejet RH : pointage retiré, journée recalculée, rejeu du même scan refusé', async () => {
    const code = await replayed()
    const id = db.punches[0]!.id
    recomputeMock.mockClear()
    const res = await app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${id}/reject`, headers: bearer(hr()) })
    expect(res.statusCode).toBe(200)
    expect(db.punches).toHaveLength(0)
    expect(recomputeMock).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(auditMock.mock.calls)).toContain('attendance.offline_punch.rejected')
    const again = await scanWith({ code, scanId: sid(9), scannedAt: new Date(Date.now() - 2 * H).toISOString() })
    expect(again.statusCode).toBe(422)
    expect(again.json().code).toBe('offline_rejected')
    expect(db.punches).toHaveLength(0)
  })

  it('nul ne valide ni ne rejette son PROPRE pointage hors ligne', async () => {
    await replayed()
    const id = db.punches[0]!.id
    selfMock.mockReturnValue(EMP_AWA)
    for (const action of ['validate', 'reject']) {
      const res = await app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${id}/${action}`, headers: bearer(tokenFor('admin', 'admin@sotra.ci')) })
      expect(res.statusCode).toBe(403)
      // Compte RH sans affectation : l'identité vient du jeton.
      selfMock.mockReturnValue(null)
      const own = await app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${id}/${action}`, headers: bearer(tokenFor('hr_manager', 'rh@sotra.ci', SOTRA, { employeeId: EMP_AWA })) })
      expect(own.statusCode).toBe(403)
      selfMock.mockReturnValue(EMP_AWA)
    }
    expect(db.punches).toHaveLength(1)
    expect(JSON.parse(db.punches[0]!.raw).review).toBe('pending')
  })

  it('validation et rejet réservés à admin / hr_manager', async () => {
    await replayed()
    const id = db.punches[0]!.id
    for (const role of ['hr_officer', 'manager', 'employee']) {
      const res = await app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${id}/reject`, headers: bearer(tokenFor(role, `${role}@sotra.ci`)) })
      expect(res.statusCode).toBe(403)
    }
    expect(db.punches).toHaveLength(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Hors ligne — refus fondés sur des faits serveur, plafond', () => {
  const H = 3_600_000
  const heartbeat = () =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': kioskToken } })
  const scanWith = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })
  const sid = (n: number) => `5c1f0000-0000-4000-8000-${String(900 + n).padStart(12, '0')}`
  const hr = () => tokenFor('hr_manager', 'rh@sotra.ci')
  function badgeFor(employeeId: string, id: string): string {
    const code = generateBadgeCode()
    db.badges.push({ id, schema: SOTRA, employee_id: employeeId, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

  beforeEach(async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 6 * H)
    await heartbeat()
  })

  async function replayAndReject(code: string): Promise<void> {
    const res = await scanWith({ code, scanId: sid(1), scannedAt: ago(3 * H) })
    expect(res.statusCode).toBe(200)
    const id = db.punches[0]!.id
    expect((await app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${id}/reject`, headers: bearer(hr()) })).statusCode).toBe(200)
    expect(db.punches).toHaveLength(0)
  }

  it('rejeu après rejet avec un NOUVEAU scanId : refusé, retiré de la file', async () => {
    const code = badgeFor(EMP_AWA, 'b-awa')
    await replayAndReject(code)
    const res = await scanWith({ code, scanId: sid(2), scannedAt: ago(3 * H) })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ code: 'offline_rejected', dropFromQueue: true })
    expect(db.punches).toHaveLength(0)
    const refused = auditMock.mock.calls.find((c) => JSON.stringify(c).includes('offline_rejected'))
    expect(JSON.stringify(refused)).toContain(EMP_AWA)
    expect(JSON.stringify(refused)).not.toContain(code)
  })

  it('heure légèrement décalée (+ 7 min), ou autre heure de la même panne : refusé', async () => {
    const code = badgeFor(EMP_AWA, 'b-awa')
    await replayAndReject(code)
    expect((await scanWith({ code, scanId: sid(3), scannedAt: ago(3 * H - 7 * 60_000) })).json().code).toBe('offline_rejected')
    // Même fenêtre de panne, deux heures plus tard : tous ses rejeux de cette panne sont refusés.
    expect((await scanWith({ code, scanId: sid(4), scannedAt: ago(1 * H) })).json().code).toBe('offline_rejected')
    expect(db.punches).toHaveLength(0)
  })

  it('autre salarié sur la même borne et la même panne : accepté', async () => {
    const awa = badgeFor(EMP_AWA, 'b-awa')
    await replayAndReject(awa)
    db.employees[1]!.legal_entity_id = LE_ABJ
    const koffi = badgeFor(EMP_KOFFI, 'b-koffi')
    const res = await scanWith({ code: koffi, scanId: sid(5), scannedAt: ago(3 * H) })
    expect(res.statusCode).toBe(200)
    expect(db.punches).toHaveLength(1)
    expect(db.punches[0]!.employee_id).toBe(EMP_KOFFI)
  })

  it('plafond : au plus 4 pointages hors ligne en attente par salarié et par jour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // Midi UTC : les 5 scans (toutes les 20 min, dans la panne) tombent le même jour.
    const noon = new Date(Date.UTC(2026, 11, 15, 12, 0, 0)).getTime()
    vi.setSystemTime(noon)
    try {
      db.kiosks[0]!.last_seen_at = new Date(noon - 5 * H)
      await heartbeat()
      const code = badgeFor(EMP_AWA, 'b-awa')
      for (let i = 0; i < 4; i++) {
        const res = await scanWith({ code, scanId: sid(10 + i), scannedAt: new Date(noon - 4 * H + i * 20 * 60_000).toISOString() })
        expect(res.statusCode).toBe(200)
      }
      const fifth = await scanWith({ code, scanId: sid(20), scannedAt: new Date(noon - 4 * H + 80 * 60_000).toISOString() })
      expect(fifth.statusCode).toBe(422)
      expect(fifth.json()).toMatchObject({ code: 'offline_cap', dropFromQueue: true })
      expect(db.punches).toHaveLength(4)
      expect(JSON.stringify(auditMock.mock.calls)).toContain('offline_cap')
    } finally { vi.useRealTimers() }
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Concurrence — verrou par salarié', () => {
  const H = 3_600_000
  const scanWith = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })
  function badge(): string {
    const code = generateBadgeCode()
    db.badges.push({ id: 'b-awa', schema: SOTRA, employee_id: EMP_AWA, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }

  it('rejeux parallèles : le plafond de 4 en attente n’est jamais dépassé', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const noon = new Date(Date.UTC(2026, 11, 15, 12, 0, 0)).getTime()
    vi.setSystemTime(noon)
    try {
      db.kiosks[0]!.last_seen_at = new Date(noon - 5 * H)
      await app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': kioskToken } })
      const code = badge()
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => scanWith({
        code, scanId: `5c1f0000-0000-4000-8000-${String(700 + i).padStart(12, '0')}`,
        scannedAt: new Date(noon - 4 * H + i * 20 * 60_000).toISOString(),
      })))
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(4)
      expect(results.filter((r) => r.json().code === 'offline_cap')).toHaveLength(4)
      expect(db.punches).toHaveLength(4)
    } finally { vi.useRealTimers() }
  })

  it('le verrou est pris AVANT le comptage, dans la même transaction', async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 5 * H)
    await app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': kioskToken } })
    const code = badge()
    queryMock.mockClear()
    await scanWith({ code, scanId: '5c1f0000-0000-4000-8000-000000000777', scannedAt: new Date(Date.now() - H).toISOString() })
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    const begin = sqls.findIndex((q) => q.startsWith('BEGIN'))
    const lock = sqls.findIndex((q) => q.includes('pg_advisory_xact_lock'))
    const rej = sqls.findIndex((q) => q.includes('attendance_offline_rejections'))
    const count = sqls.findIndex((q) => q.includes('count(*)::text AS n'))
    const insert = sqls.findIndex((q) => q.includes('INSERT INTO') && q.includes('attendance_punches'))
    const commit = sqls.findIndex((q) => q.startsWith('COMMIT'))
    expect(begin).toBeGreaterThanOrEqual(0)
    expect(begin < lock && lock < rej && rej < count && count < insert && insert < commit).toBe(true)
  })

  it('deux scans simultanés d’un salarié sans pointage : une seule entrée, l’autre en doublon', async () => {
    const code = badge()
    const [a, b] = await Promise.all([scanWith({ code }), scanWith({ code })])
    const statuses = [a.json().data.status, b.json().data.status].sort()
    expect(statuses).toEqual(['duplicate', 'punched'])
    expect(db.punches.filter((x) => x.direction === 'in')).toHaveLength(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Réglage du seuil « sortie manquante »', () => {
  const put = (role: string, maxShiftHours: unknown) => app.inject({
    method: 'PUT', url: '/attendance/qr/settings', headers: bearer(tokenFor(role, `${role}@sotra.ci`)), payload: { maxShiftHours },
  })
  it('lecture : 16 h par défaut', async () => {
    const res = await app.inject({ method: 'GET', url: '/attendance/qr/settings', headers: bearer(tokenFor('hr_officer', 'o@sotra.ci')) })
    expect(res.json().data).toEqual({ maxShiftHours: 16 })
  })
  it('admin / hr_manager le règlent (4 à 24 h), audité ; hors bornes refusé ; hr_officer refusé', async () => {
    expect((await put('hr_manager', 12)).statusCode).toBe(200)
    expect(db.maxShiftHours).toBe(12)
    expect(JSON.stringify(auditMock.mock.calls)).toContain('attendance.qr.settings_updated')
    expect((await put('admin', 2)).statusCode).toBe(400)
    expect((await put('admin', 30)).statusCode).toBe(400)
    expect((await put('hr_officer', 10)).statusCode).toBe(403)
    expect(db.maxShiftHours).toBe(12)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Hors ligne — coupure brève, panne consignée une seule fois, photo trop lourde', () => {
  const scanWith = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })
  const heartbeat = () =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': kioskToken } })
  function badge(): string {
    const code = generateBadgeCode()
    db.badges.push({ id: 'b-awa', schema: SOTRA, employee_id: EMP_AWA, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }

  it('deux requêtes simultanées après un silence : une seule panne consignée', async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 3_600_000)
    await Promise.all([heartbeat(), heartbeat(), app.inject({ method: 'GET', url: '/public/attendance-kiosk/session', headers: { 'x-kiosk-token': kioskToken } })])
    expect(db.outages).toHaveLength(1)
  })

  it('photo trop lourde : le pointage passe, marqué « sans photo »', async () => {
    db.kiosks[0]!.photo_enabled = true
    const code = badge()
    const res = await scanWith({ code, photo: 'A'.repeat(300_000) })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(db.punches[0]!.raw).photo).toBe('missing')
    expect(db.photos).toHaveLength(0)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Hors ligne — seule une panne constatée par le serveur permet l’heure de lecture', () => {
  const scanWith = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })
  const heartbeat = () =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': kioskToken } })
  function badge(): string {
    const code = generateBadgeCode()
    db.badges.push({ id: 'b-awa', schema: SOTRA, employee_id: EMP_AWA, token_hash: sha256Hex(code), revoked_at: null })
    return code
  }
  const sid = (n: number) => `5c1f0000-0000-4000-8000-${String(n).padStart(12, '0')}`

  it('borne en ligne sans interruption, scannedAt 3 min plus tôt : pointé à l’heure du SERVEUR', async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 30_000)
    await heartbeat()
    const code = badge()
    const before = Date.now()
    const res = await scanWith({ code, scanId: sid(301), scannedAt: new Date(Date.now() - 3 * 60_000).toISOString() })
    expect(res.statusCode).toBe(200)
    expect(db.punches[0]!.punched_at.getTime()).toBeGreaterThanOrEqual(before)
    const raw = JSON.parse(db.punches[0]!.raw) as Record<string, unknown>
    expect(raw).toMatchObject({ timeUnverified: true })
    expect(raw.offline).toBeUndefined()
    expect(raw.review).toBeUndefined()
    expect(db.outages).toHaveLength(0)
    expect(JSON.stringify(auditMock.mock.calls)).toContain('attendance.kiosk.offline_time_unverified')
  })

  it('borne jamais vue en ligne : aucune panne, heure du serveur', async () => {
    db.kiosks[0]!.last_seen_at = null
    const code = badge()
    const before = Date.now()
    await scanWith({ code, scanId: sid(302), scannedAt: new Date(Date.now() - 10 * 60_000).toISOString() })
    expect(db.punches[0]!.punched_at.getTime()).toBeGreaterThanOrEqual(before)
    expect(db.outages).toHaveLength(0)
  })

  it('silence de 3 min puis rejeu d’un scan lu dans ce silence : accepté à son heure, à valider', async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 3 * 60_000)
    await heartbeat()
    expect(db.outages).toHaveLength(1)
    const code = badge()
    const at = new Date(Date.now() - 2 * 60_000)
    const res = await scanWith({ code, scanId: sid(303), scannedAt: at.toISOString() })
    expect(res.statusCode).toBe(200)
    expect(db.punches[0]!.punched_at.getTime()).toBe(at.getTime())
    expect(JSON.parse(db.punches[0]!.raw)).toMatchObject({ offline: true, review: 'pending' })
  })

  it('silence de 90 s (moins de 2 signaux de vie) : pas de panne consignée', async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 90_000)
    await heartbeat()
    expect(db.outages).toHaveLength(0)
  })

  it('scannedAt antérieur au dernier contact précédant la panne : refusé', async () => {
    db.kiosks[0]!.last_seen_at = new Date(Date.now() - 3 * 60_000)
    await heartbeat()
    const code = badge()
    const res = await scanWith({ code, scanId: sid(304), scannedAt: new Date(Date.now() - 20 * 60_000).toISOString() })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ code: 'offline_before_last_contact', dropFromQueue: true })
    expect(db.punches).toHaveLength(0)
  })

  it('scannedAt dans le futur : refusé', async () => {
    const code = badge()
    const res = await scanWith({ code, scanId: sid(305), scannedAt: new Date(Date.now() + 10 * 60_000).toISOString() })
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe('offline_in_future')
    expect(db.punches).toHaveLength(0)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Hors ligne — sens des pointages rétabli après un rejeu dans le passé', () => {
  const H = 3_600_000
  const NOW = Date.UTC(2026, 11, 15, 18, 0, 0)
  const at = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 15, h, m, 0))
  const sid = (n: number) => `5c1f0000-0000-4000-8000-${String(1000 + n).padStart(12, '0')}`
  const scanWith = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/public/attendance-kiosk/scan', headers: { 'x-kiosk-token': kioskToken }, payload })
  const reject = (id: string) =>
    app.inject({ method: 'POST', url: `/attendance/qr/offline-punches/${id}/reject`, headers: bearer(tokenFor('hr_manager', 'rh@sotra.ci')) })
  const put = (when: Date, direction: string, source = 'qr_badge') => {
    db.punches.push({ id: nextId(), schema: SOTRA, employee_id: EMP_AWA, device_id: KIOSK_BKE, punched_at: when, direction, source, raw: '{}' })
  }
  const chain = () => [...db.punches].filter((x) => x.employee_id === EMP_AWA)
    .sort((a, b) => a.punched_at.getTime() - b.punched_at.getTime()).map((x) => x.direction)
  const pendingId = () => db.punches.find((x) => (JSON.parse(x.raw) as { review?: string }).review === 'pending')!.id
  let code = ''

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    code = generateBadgeCode()
    db.badges.push({ id: 'b-awa', schema: SOTRA, employee_id: EMP_AWA, token_hash: sha256Hex(code), revoked_at: null })
    db.kiosks[0]!.last_seen_at = new Date(NOW - 14 * H)
    await app.inject({ method: 'POST', url: '/public/attendance-kiosk/heartbeat', headers: { 'x-kiosk-token': kioskToken } })
  })
  afterEach(() => { vi.useRealTimers() })

  it('rejeu entre une entrée et une sortie : les suivants reprennent l’alternance, audité sans donnée personnelle', async () => {
    put(at(8), 'in'); put(at(13), 'out'); put(at(17), 'in')
    expect((await scanWith({ code, scanId: sid(1), scannedAt: at(12).toISOString() })).statusCode).toBe(200)
    expect(chain()).toEqual(['in', 'out', 'in', 'out'])
    const fixed = auditMock.mock.calls.filter((c) => JSON.stringify(c).includes('attendance.qr.directions_fixed'))
    expect(fixed).toHaveLength(1)
    expect(JSON.stringify(fixed)).toContain('"count":2')
    expect(JSON.stringify(fixed)).not.toContain(EMP_AWA)
  })

  it('le téléphone (code de présence compris) est corrigé comme le badge', async () => {
    put(at(8), 'in'); put(at(13), 'out', 'qr_phone')
    await scanWith({ code, scanId: sid(2), scannedAt: at(12).toISOString() })
    expect(chain()).toEqual(['in', 'out', 'in'])
  })

  it('rejeux concurrents dans le désordre : la séquence finale alterne toujours', async () => {
    const res = await Promise.all([15, 9, 13, 11].map((h, i) =>
      scanWith({ code, scanId: sid(10 + i), scannedAt: at(h).toISOString() })))
    expect(res.map((r) => r.statusCode)).toEqual([200, 200, 200, 200])
    expect(chain()).toEqual(['in', 'out', 'in', 'out'])
  })

  it.each(['manual', 'device'])('point d’ancrage « %s » : jamais modifié, ni ce qui le suit', async (source) => {
    put(at(8), 'in'); put(at(13), 'out', source); put(at(14), 'in')
    await scanWith({ code, scanId: sid(20), scannedAt: at(12).toISOString() })
    expect(chain()).toEqual(['in', 'out', 'out', 'in'])
    expect(JSON.stringify(auditMock.mock.calls)).not.toContain('directions_fixed')
  })

  it('rejet RH : les pointages réels inversés par le rejeu retrouvent leur sens', async () => {
    put(at(8), 'in'); put(at(13), 'out'); put(at(17), 'in')
    await scanWith({ code, scanId: sid(30), scannedAt: at(12).toISOString() })
    expect(chain()).toEqual(['in', 'out', 'in', 'out'])
    const id = pendingId()
    expect((await reject(id)).statusCode).toBe(200)
    expect(chain()).toEqual(['in', 'out', 'in'])
    // Second clic, ou autre RH : plus rien à rejeter.
    expect((await reject(id)).statusCode).toBe(404)
  })

  it('rejet du tout premier pointage : le suivant redevient une entrée', async () => {
    put(at(8), 'in')
    await scanWith({ code, scanId: sid(31), scannedAt: at(7).toISOString() })
    expect(chain()).toEqual(['in', 'out'])
    await reject(pendingId())
    expect(chain()).toEqual(['in'])
  })

  it('poste de nuit : les DEUX journées touchées sont recalculées', async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 16, 7, 0, 0))
    db.outages = [{ id: nextId(), schema: SOTRA, kiosk_id: KIOSK_SOTRA, started_at: at(20), ended_at: at(23, 59) }]
    db.kiosks[0]!.last_seen_at = new Date()
    put(at(20), 'in'); put(new Date(Date.UTC(2026, 11, 16, 6, 0, 0)), 'out')
    recomputeMock.mockClear()
    await scanWith({ code, scanId: sid(40), scannedAt: at(23).toISOString() })
    expect(chain()).toEqual(['in', 'out', 'in'])
    expect(recomputeMock).toHaveBeenCalledWith(SOTRA, [EMP_AWA], ['2026-12-15', '2026-12-16'])
  })

  it('seuil du tenant à 4 h : la chaîne est corrigée au-delà de 4 h après le rejeu', async () => {
    db.maxShiftHours = 4
    put(at(8), 'in'); put(at(11), 'out'); put(at(14), 'in'); put(at(17), 'out')
    await scanWith({ code, scanId: sid(41), scannedAt: at(10).toISOString() })
    expect(chain()).toEqual(['in', 'out', 'in', 'out', 'in'])
  })

  it('même passage déjà enregistré juste après (moins de 2 min) : doublon, rien n’est écrit', async () => {
    put(at(12, 1), 'in')
    const res = await scanWith({ code, scanId: sid(42), scannedAt: at(12).toISOString() })
    expect(res.json().data.status).toBe('duplicate')
    expect(chain()).toEqual(['in'])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Limitation de débit — valeurs non vérifiées', () => {
  let limited: ReturnType<typeof Fastify>
  beforeAll(async () => {
    limited = Fastify()
    await limited.register(import('@fastify/rate-limit'), { global: true, max: 200, timeWindow: '1 minute', keyGenerator: (req: { ip: string }) => req.ip })
    await limited.register(authPlugin)
    await limited.register(attendanceQrRoutes, { prefix: '/attendance' })
    await limited.register(attendanceKioskRoutes, { prefix: '/public/attendance-kiosk' })
    await limited.ready()
  })
  afterAll(async () => { await limited.close() })

  it('changer d’identifiant de borne à chaque appel ne contourne pas le plafond par IP', async () => {
    const hit = (n: number, ip: string) => limited.inject({
      method: 'GET', url: '/public/attendance-kiosk/session', remoteAddress: ip,
      headers: { 'x-kiosk-token': generateKioskToken('sotra', `5c1f0000-0000-4000-8000-${String(n).padStart(12, '0')}`).token },
    })
    const codes: number[] = []
    for (let lot = 0; lot < 6; lot++) {
      const res = await Promise.all(Array.from({ length: 100 }, (_, n) => hit(lot * 100 + n, '10.9.9.1')))
      codes.push(...res.map((r) => r.statusCode))
    }
    expect(codes).not.toContain(429)
    expect((await hit(601, '10.9.9.1')).statusCode).toBe(429)
    expect((await hit(1, '10.9.9.2')).statusCode).not.toBe(429)
  })

  it('un jeton forgé ne choisit ni n’épuise le quota d’un compte', async () => {
    const forge = (sub: string) => ['{"alg":"HS256","typ":"JWT"}', JSON.stringify({ sub })]
      .map((x) => Buffer.from(x).toString('base64url')).join('.') + '.c2lnbmF0dXJl'
    const punch = (sub: string) => limited.inject({
      method: 'POST', url: '/attendance/qr/punch', remoteAddress: '10.9.9.3', headers: bearer(forge(sub)), payload: {},
    })
    const codes: number[] = []
    for (let n = 0; n < 21; n++) codes.push((await punch(`compte-${n}`)).statusCode)
    expect(codes[0]).toBe(401)
    expect(codes[20]).toBe(429)
  })
})
