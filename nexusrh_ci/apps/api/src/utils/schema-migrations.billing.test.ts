import { describe, it, expect, vi } from 'vitest'

const { queryMock } = vi.hoisted(() => ({
  queryMock: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
}))
vi.mock('../db/pool.js', () => ({ pool: { query: queryMock, connect: vi.fn() } }))

import { ensurePlatformSchema } from './schema-migrations.js'

describe('ensurePlatformSchema — facturation', () => {
  it('crée les tables de facturation et amorce les abonnements à false', async () => {
    await ensurePlatformSchema()
    const sqls = queryMock.mock.calls.map(c => String(c[0]).replace(/\s+/g, ' '))
    const has = (s: string): boolean => sqls.some(q => q.includes(s))
    expect(has('CREATE TABLE IF NOT EXISTS platform.subscriptions')).toBe(true)
    expect(has('CREATE TABLE IF NOT EXISTS platform.invoices')).toBe(true)
    expect(has('CREATE TABLE IF NOT EXISTS platform.invoice_payments')).toBe(true)
    expect(has('CREATE TABLE IF NOT EXISTS platform.invoice_counters')).toBe(true)
    expect(has('CREATE TABLE IF NOT EXISTS platform.enterprise_tiers')).toBe(true)
    expect(has('CREATE TABLE IF NOT EXISTS platform.billing_notices')).toBe(true)
    expect(has('CREATE TABLE IF NOT EXISTS platform.billing_alerts')).toBe(true)
    expect(has("price_unit IN ('per_year')")).toBe(true)
    expect(has('DROP CONSTRAINT IF EXISTS plan_offers_price_unit_check')).toBe(true)
    expect(sqls.some(q => q.includes('INSERT INTO platform.subscriptions')
      && q.includes('SELECT id, false FROM platform.tenants') && q.includes('ON CONFLICT'))).toBe(true)
    expect(has('billing_quarterly_surcharge_pct')).toBe(true)
    expect(has('billing_legal_name')).toBe(false)
    expect(has('billing_legal_address')).toBe(false)
  })
})
