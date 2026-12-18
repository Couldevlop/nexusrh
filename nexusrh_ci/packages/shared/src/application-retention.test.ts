import { describe, it, expect } from 'vitest'
import {
  clampApplicationRetentionMonths,
  deleteApplicationsCascade,
  expiredApplicationsSql,
  DEFAULT_APPLICATION_RETENTION_MONTHS,
  type SqlExecutor,
} from './application-retention.js'

function recorder(present: Record<string, boolean>, deleted = 2): { db: SqlExecutor; calls: Array<{ sql: string; params?: unknown[] }> } {
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  const db: SqlExecutor = {
    query: (sql, params) => {
      calls.push({ sql, params })
      if (sql.includes('to_regclass')) return Promise.resolve({ rows: [present] })
      if (sql.includes('DELETE FROM "tenant_x".applications')) return Promise.resolve({ rows: [], rowCount: deleted })
      return Promise.resolve({ rows: [], rowCount: 0 })
    },
  }
  return { db, calls }
}

describe('conservation des candidatures — durée', () => {
  it('défaut 24 mois si non renseignée', () => {
    expect(DEFAULT_APPLICATION_RETENTION_MONTHS).toBe(24)
    expect(clampApplicationRetentionMonths(null)).toBe(24)
    expect(clampApplicationRetentionMonths(undefined)).toBe(24)
    expect(clampApplicationRetentionMonths('abc')).toBe(24)
  })
  it('bornée entre 1 et 120 mois, entière', () => {
    expect(clampApplicationRetentionMonths(0)).toBe(1)
    expect(clampApplicationRetentionMonths(500)).toBe(120)
    expect(clampApplicationRetentionMonths('12.9')).toBe(12)
  })
})

describe('conservation des candidatures — sélection des candidatures échues', () => {
  it('ne purge jamais une candidature embauchée ; vise les rejets et les offres clôturées', () => {
    const sql = expiredApplicationsSql('tenant_x')
    expect(sql).toContain(`<> 'hired'`)
    expect(sql).toContain(`a.stage = 'rejected'`)
    expect(sql).toContain(`j.status = 'closed'`)
    // Orphelines (offre supprimée avant la clé étrangère) : effacées par la purge.
    expect(sql).toContain('a.job_id IS NOT NULL AND j.id IS NULL')
    // Date de rejet = dernière transition vers « rejected » de l'historique.
    expect(sql).toMatch(/application_stage_history[\s\S]*to_stage = 'rejected'/)
    // Durée et lot paramétrés, jamais interpolés.
    expect(sql).toContain(`$1 * interval '1 month'`)
    expect(sql).toContain('LIMIT $2')
  })
  it('refuse un nom de schéma dangereux', () => {
    expect(() => expiredApplicationsSql('x"; DROP SCHEMA y; --')).toThrow()
  })
})

describe('conservation des candidatures — effacement en cascade', () => {
  it('efface CV, propositions de contrat, décisions, historique et détache les liens', async () => {
    const { db, calls } = recorder({
      contract_proposals: true, recruitment_decisions: true, onboarding_journeys: true,
      sourced_profiles: true, application_stage_history: true,
    })
    const n = await deleteApplicationsCascade(db, 'tenant_x', ['a1', 'a2'])
    expect(n).toBe(2)
    const sqls = calls.map((c) => c.sql)
    expect(sqls.some((s) => s.includes('DELETE FROM "tenant_x".contract_proposals'))).toBe(true)
    expect(sqls.some((s) => s.includes('DELETE FROM "tenant_x".recruitment_decisions'))).toBe(true)
    expect(sqls.some((s) => s.includes('UPDATE "tenant_x".onboarding_journeys SET application_id = NULL'))).toBe(true)
    expect(sqls.some((s) => s.includes('UPDATE "tenant_x".sourced_profiles SET transferred_to_application_id = NULL'))).toBe(true)
    expect(sqls.some((s) => s.includes('DELETE FROM "tenant_x".application_stage_history'))).toBe(true)
    // La candidature elle-même en DERNIER (cv_blob compris : la ligne disparaît).
    expect(sqls[sqls.length - 1]).toContain('DELETE FROM "tenant_x".applications')
    expect(calls[calls.length - 1]?.params).toEqual([['a1', 'a2']])
  })
  it('ignore les tables absentes (tenant jamais migré pour un module)', async () => {
    const { db, calls } = recorder({ contract_proposals: false, recruitment_decisions: false, onboarding_journeys: false, sourced_profiles: false, application_stage_history: false })
    await deleteApplicationsCascade(db, 'tenant_x', ['a1'])
    expect(calls.map((c) => c.sql).filter((s) => !s.includes('to_regclass'))).toEqual([
      'DELETE FROM "tenant_x".applications WHERE id = ANY($1::uuid[])',
    ])
  })
  it('aucune requête pour une liste vide', async () => {
    const { db, calls } = recorder({})
    expect(await deleteApplicationsCascade(db, 'tenant_x', [])).toBe(0)
    expect(calls).toEqual([])
  })
})
