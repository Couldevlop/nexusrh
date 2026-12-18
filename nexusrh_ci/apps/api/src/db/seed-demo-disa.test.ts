/**
 * DISA de démonstration : passe par le service de la route (format EN-GIC-11,
 * périodes clôturées seules). Une DISA seedée doit être exportable telle
 * quelle, sans colonnes à 0 ni champs d'un autre format.
 */
import { describe, it, expect, vi } from 'vitest'
import type { Pool } from 'pg'
import { seedDisaFromPayslips } from './seed-demo-data.js'
import { isDisaFormat } from '../services/disa-export.js'

describe('seedDisaFromPayslips', () => {
  it('insère des lignes au format EN-GIC-11 calculées par le service DISA', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ default_country_code: 'CIV', at_rate: '0.02' }] })
      .mockResolvedValueOnce({ rows: [
        { employee_id: 'e1', first_name: 'Awa', last_name: 'Koné', cnps_number: 'CI-1',
          birth_date: '1990-01-01', hire_date: '2020-01-01', exit_date: null,
          period_id: 'p1', period_status: 'closed', month: '2025-01',
          gross_salary: '200000', total_cnps_sal: '12600', its: '20000', lines: [] },
        { employee_id: 'e1', first_name: 'Awa', last_name: 'Koné', cnps_number: 'CI-1',
          birth_date: '1990-01-01', hire_date: '2020-01-01', exit_date: null,
          period_id: 'p2', period_status: 'open', month: '2025-02',
          gross_salary: '200000', total_cnps_sal: '12600', its: '20000', lines: [] },
      ] })
      .mockResolvedValueOnce({ rows: [] })
    await seedDisaFromPayslips({ query } as unknown as Pool, 'tenant_demo', 2025)

    const insert = query.mock.calls[2] as [string, unknown[]]
    expect(insert[0]).toContain('INSERT INTO "tenant_demo".disa_records')
    const params = insert[1]
    expect(params.slice(0, 5)).toEqual([2025, 1, 200000, 12600, 20000])
    const data: unknown = JSON.parse(String(params[5]))
    expect(isDisaFormat(data)).toBe(true)
    expect((data as Array<{ salaire_soumis_am_pf_at: number }>)[0]?.salaire_soumis_am_pf_at).toBe(75000)
  })
})
