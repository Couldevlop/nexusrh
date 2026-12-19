/**
 * Migrations des déclarations CNPS — garde-fous structurels. La preuve
 * d'exécution (deux passages sur un PostgreSQL 16 réel, lignes sales comprises)
 * est faite hors suite, ces tests verrouillent les propriétés qui la rendent
 * sûre : idempotence, absence de DROP/DELETE, garde du type jsonb.
 */
import { describe, it, expect } from 'vitest'
import {
  cnpsDeclarationStatements, cnpsMonthlyTotalsStatements, cnpsNniPurgeStatements, disaLifecycleStatements,
} from './cnps-declarations.js'

describe('cnpsNniPurgeStatements (P1-5)', () => {
  const [decl, disa] = cnpsNniPurgeStatements('tenant_x')

  it('purge les deux tables, schéma entre guillemets', () => {
    expect(decl).toContain('UPDATE "tenant_x".cnps_declarations SET data =')
    expect(disa).toContain('UPDATE "tenant_x".disa_records SET data =')
  })

  it('ne réécrit que les lignes qui portent encore la clé nni (second passage = 0 ligne)', () => {
    for (const sql of [decl, disa]) {
      expect(sql).toMatch(/WHERE EXISTS \(/)
      expect(sql).toContain("y.elem ? 'nni'")
    }
  })

  it('garde jsonb_array_elements par un CASE (objet, scalaire, NULL ne font pas échouer)', () => {
    for (const sql of [decl ?? '', disa ?? '']) {
      const calls = sql.match(/jsonb_array_elements\(/g) ?? []
      expect(calls.length).toBe(2)
      expect(sql).toContain("CASE WHEN jsonb_typeof(data) = 'array' THEN data ELSE '[]'::jsonb END")
      expect(sql).toContain("CASE WHEN jsonb_typeof(data) = 'array' THEN (")
      expect(sql).toContain('ORDER BY x.ord')
      expect(sql).toContain("'[]'::jsonb)")
    }
  })
})

describe('disaLifecycleStatements (P1-3)', () => {
  it('colonnes de dépôt ajoutées sans valeur par défaut (aucune DISA ne devient déposée)', () => {
    const sql = disaLifecycleStatements('tenant_x')
    expect(sql).toEqual([
      'ALTER TABLE "tenant_x".disa_records ADD COLUMN IF NOT EXISTS filed_at timestamptz',
      'ALTER TABLE "tenant_x".disa_records ADD COLUMN IF NOT EXISTS filed_by uuid',
    ])
  })
})

describe('cnpsMonthlyTotalsStatements (P1-2)', () => {
  it('colonne jsonb nullable sur les deux tables (NULL = déclaration antérieure)', () => {
    expect(cnpsMonthlyTotalsStatements('tenant_x')).toEqual([
      'ALTER TABLE "tenant_x".cnps_declarations ADD COLUMN IF NOT EXISTS monthly_totals jsonb',
      'ALTER TABLE "tenant_x".disa_records ADD COLUMN IF NOT EXISTS monthly_totals jsonb',
    ])
  })
})

describe('cnpsDeclarationStatements', () => {
  it('aucune instruction destructive', () => {
    for (const sql of cnpsDeclarationStatements('tenant_x')) {
      expect(sql).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b|\bDELETE\s+FROM\b|\bTRUNCATE\b/i)
    }
  })
})
