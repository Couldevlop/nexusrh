import { describe, it, expect, vi } from 'vitest'
import { loadLineCumuls, loadPayslipDepartment, loadPayslipMentions } from './payslip-mentions.service.js'

type Db = Parameters<typeof loadPayslipMentions>[0]

function dbWith(handler: (sql: string, params: unknown[]) => unknown[] | Error) {
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const r = handler(sql, params)
    if (r instanceof Error) throw r
    return { rows: r }
  })
  return Object.assign({ query } as unknown as Db, { query })
}

describe('loadPayslipMentions — mentions obligatoires du bulletin', () => {
  it('assemble embauche, catégorie, temps de travail, congés et RCCM/DGI', async () => {
    const db = dbWith((sql) => {
      if (sql.includes('FROM "tenant_sotra".employees')) return [{ hire_date: '2019-03-15', professional_category: '5ème catégorie', job_level: 'cadre', weekly_hours: '40.0' }]
      if (sql.includes('FROM "tenant_sotra".absences')) return [{ d: '2' }]
      if (sql.includes('absence_balances')) return [{ acquired: '22.0', taken: '5.0', remaining: '17.0' }]
      if (sql.includes('platform.tenants')) return [{ rccm: 'CI-ABJ-2010-B-0045', dgi_number: '1234567A' }]
      return []
    })
    const m = await loadPayslipMentions(db, 'tenant_sotra', 'emp-1', '2026-10')
    expect(m.employee).toEqual({ hireDate: '2019-03-15', category: '5ème catégorie' })
    expect(m.worked).toEqual({ days: 28, hours: 161.78 })
    expect(m.leaveBalance).toEqual({ year: 2026, acquired: 22, taken: 5, remaining: 17 })
    expect(m.employer).toEqual({ rccm: 'CI-ABJ-2010-B-0045', dgiNumber: '1234567A' })
    // Absences : bornées à la période, approuvées, non rémunérées.
    const absCall = db.query.mock.calls.find(c => String(c[0]).includes('.absences'))!
    expect(absCall[1]).toEqual(['emp-1', '2026-10-01', '2026-10-31'])
    expect(String(absCall[0])).toContain(`a.status = 'approved'`)
  })

  it('ne fait jamais échouer le bulletin : replis sur erreur DB', async () => {
    const db = dbWith(() => new Error('relation does not exist'))
    const m = await loadPayslipMentions(db, 'tenant_sotra', 'emp-1', '2026-02')
    expect(m.employee).toEqual({ hireDate: null, category: null })
    expect(m.worked).toEqual({ days: 30, hours: 173.33 })
    expect(m.leaveBalance).toBeNull()
    expect(m.employer).toEqual({ rccm: null, dgiNumber: null })
  })

  it('catégorie : repli sur le niveau de poste ; schéma non sûr refusé', async () => {
    const db = dbWith((sql) => sql.includes('employees') ? [{ hire_date: null, professional_category: null, job_level: 'agent_maitrise', weekly_hours: null }] : [])
    const m = await loadPayslipMentions(db, 'tenant_sotra', 'emp-1', '2026-10')
    expect(m.employee.category).toBe('Agent de maîtrise')
    await expect(loadPayslipMentions(db, 'x"; DROP', 'emp-1', '2026-10')).rejects.toThrow()
  })

  it('niveau de poste inconnu ou catégorie saisie librement : imprimés tels quels', async () => {
    const category = async (professional_category: string | null, job_level: string | null) =>
      (await loadPayslipMentions(
        dbWith((sql) => sql.includes('employees') ? [{ hire_date: null, professional_category, job_level, weekly_hours: null }] : []),
        'tenant_sotra', 'emp-1', '2026-10')).employee.category
    expect(await category(null, 'niveau maison')).toBe('niveau maison')
    expect(await category('cadre', 'ouvrier')).toBe('cadre')
    expect(await category(null, null)).toBeNull()
  })
})

describe('loadPayslipMentions — catégorie de la grille', () => {
  it('imprime le libellé de la catégorie stockée sous sa clé', async () => {
    const db = dbWith((sql) => {
      if (sql.includes('FROM "tenant_sotra".employees')) return [{ hire_date: '2019-03-15', professional_category: 'com_5', job_level: null, weekly_hours: '40.0' }]
      if (sql.includes('professional_categories')) return [{ professional_categories: [{ key: 'com_5', label: '5e catégorie', minimum: 118_737, countryCode: null }] }]
      return []
    })
    const m = await loadPayslipMentions(db, 'tenant_sotra', 'emp-1', '2026-10')
    expect(m.employee.category).toBe('5e catégorie')
  })
})

describe('loadLineCumuls et loadPayslipDepartment', () => {
  const cumuls = (rows: unknown[] | Error) => loadLineCumuls(dbWith(() => rows), 'tenant_sotra', 'emp-1', '2026-10', 'closed')
  it('additionne par code, y compris montants en texte, lignes en texte JSON et rubrique répétée', async () => {
    const m = await cumuls([
      { lines: [{ code: '1000', amount: 100 }, { code: '2000', amount: '6' }, { code: 'P', amount: 1 }, { code: 'P', amount: 2 }, { label: 'sans code', amount: 9 }] },
      { lines: JSON.stringify([{ code: '1000', amount: 50 }]) },
    ])
    expect([...m!]).toEqual([['1000', 150], ['2000', 6], ['P', 3]])
  })
  it('un bulletin sans détail, illisible ou une base en échec : pas de cumul plutôt qu’un cumul faux', async () => {
    const ok = { lines: [{ code: '1000', amount: 100 }] }
    for (const bad of [[ok, { lines: [] }], [ok, { lines: null }], [ok, { lines: '{' }], new Error('panne')]) {
      expect(await cumuls(bad)).toBeNull()
    }
  })
  it('service : nom du département, sinon null', async () => {
    const dep = (rows: unknown[] | Error) => loadPayslipDepartment(dbWith(() => rows), 'tenant_sotra', 'emp-1')
    expect(await dep([{ name: ' Comptabilité ' }])).toBe('Comptabilité')
    expect(await dep([])).toBeNull()
    expect(await dep(new Error('panne'))).toBeNull()
  })
})
