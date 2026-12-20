/**
 * Mobilités — application de l'approbation à la fiche salarié
 * (poste, service, responsable) : calcul pur + transaction.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Pool } from 'pg'

const { cycleMock, managerChangeMock } = vi.hoisted(() => ({ cycleMock: vi.fn(), managerChangeMock: vi.fn() }))
vi.mock('../../services/manager-scope.service.js', () => ({ wouldCreateManagerCycle: cycleMock }))
vi.mock('../../services/employee-hierarchy.guard.js', () => ({ checkManagerChange: managerChangeMock }))

import { planMobility, approveMobility } from './mobility-apply.js'

const EMP = 'e1'
const cur = { jobTitle: 'Agent de quai', departmentId: 'dExploit', managerId: 'mChefDepot' }
const heads: Record<string, string | null> = { dMaint: 'mChefAtelier', dExploit: 'mChefDepot', dVide: null, dSoi: EMP }
const headOf = (id: string) => heads[id] ?? null

describe('planMobility — calcul pur', () => {
  it('poste seul (fiche sans service) : intitulé change, service et responsable gardés', () => {
    expect(planMobility(EMP, cur, { jobTitle: 'Chef de quai', departmentId: null, profileDepartmentId: null, managerId: null }, headOf))
      .toEqual({ jobTitle: 'Chef de quai', departmentId: 'dExploit', managerId: 'mChefDepot' })
  })
  it('service de la fiche de poste : rattaché au responsable du nouveau service', () => {
    expect(planMobility(EMP, cur, { jobTitle: 'Mécanicien', departmentId: null, profileDepartmentId: 'dMaint', managerId: null }, headOf))
      .toEqual({ jobTitle: 'Mécanicien', departmentId: 'dMaint', managerId: 'mChefAtelier' })
  })
  it('service choisi sur la demande prime sur celui de la fiche de poste', () => {
    expect(planMobility(EMP, cur, { jobTitle: 'X', departmentId: 'dMaint', profileDepartmentId: 'dExploit', managerId: null }, headOf).departmentId)
      .toBe('dMaint')
  })
  it('responsable choisi sur la demande prime sur le responsable du service', () => {
    expect(planMobility(EMP, cur, { jobTitle: 'X', departmentId: 'dMaint', profileDepartmentId: null, managerId: 'mAutre' }, headOf).managerId)
      .toBe('mAutre')
  })
  it('nouveau service sans responsable : responsable actuel conservé', () => {
    expect(planMobility(EMP, cur, { jobTitle: 'X', departmentId: 'dVide', profileDepartmentId: null, managerId: null }, headOf).managerId)
      .toBe('mChefDepot')
  })
  it('le salarié devient lui-même responsable du service : jamais son propre responsable', () => {
    expect(planMobility(EMP, cur, { jobTitle: 'Chef', departmentId: 'dSoi', profileDepartmentId: null, managerId: null }, headOf).managerId)
      .toBe('mChefDepot')
  })
})

/** Faux pool : lectures par motif SQL, transaction sur un client enregistré. */
function fakePool(opts: { row?: Record<string, unknown> | null; depts?: Array<{ id: string; manager_id: string | null }>; updated?: number }) {
  const clientCalls: string[] = []
  const client = {
    query: vi.fn<(sql: string, params?: unknown[]) => Promise<{ rowCount: number; rows: unknown[] }>>(async (sql) => {
      clientCalls.push(sql)
      if (/UPDATE .*mobility_requests/.test(sql)) return { rowCount: opts.updated ?? 1, rows: opts.updated === 0 ? [] : [{ id: 'm1' }] }
      return { rowCount: 1, rows: [] }
    }),
    release: vi.fn(),
  }
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (/FROM .*mobility_requests/.test(sql)) return { rows: opts.row ? [opts.row] : [] }
      if (/FROM .*departments/.test(sql)) return { rows: opts.depts ?? [] }
      return { rows: [] }
    }),
    connect: vi.fn(async () => client),
  }
  return { pool: pool as unknown as Pool, client, clientCalls, connect: pool.connect }
}

const baseRow = {
  employee_id: EMP, status: 'in_review', target_department_id: null, target_manager_id: null,
  jp_title: 'Mécanicien', jp_department_id: 'dMaint',
  job_title: 'Agent de quai', department_id: 'dExploit', manager_id: 'mChefDepot', user_id: null,
}

beforeEach(() => {
  cycleMock.mockReset().mockResolvedValue(false)
  managerChangeMock.mockReset().mockResolvedValue({ ok: true })
})

describe('approveMobility — transaction', () => {
  it('applique poste + service + responsable, historise, une seule transaction', async () => {
    const { pool, client, clientCalls } = fakePool({ row: baseRow, depts: [{ id: 'dMaint', manager_id: 'mChefAtelier' }] })
    const r = await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true')
    expect(r).toMatchObject({ ok: true, plan: { jobTitle: 'Mécanicien', departmentId: 'dMaint', managerId: 'mChefAtelier' } })
    expect(clientCalls[0]).toBe('BEGIN')
    expect(clientCalls.some((s) => /INSERT INTO .*hr_events/.test(s))).toBe(true)
    expect(clientCalls.at(-1)).toBe('COMMIT')
    const empUpdate = client.query.mock.calls.find((c) => /UPDATE .*employees/.test(String(c[0])))
    expect(empUpdate?.[1]).toEqual([EMP, 'Mécanicien', 'dMaint', 'mChefAtelier'])
    expect(client.release).toHaveBeenCalled()
  })

  it('boucle hiérarchique : refus 422, rien n’est écrit', async () => {
    cycleMock.mockResolvedValue(true)
    const { pool, connect } = fakePool({ row: baseRow, depts: [{ id: 'dMaint', manager_id: 'mChefAtelier' }] })
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true')).toMatchObject({ ok: false, status: 422, code: 'MANAGER_CYCLE' })
    expect(connect).not.toHaveBeenCalled()
  })

  it('responsable inactif (contrôle de la fiche) : refus, rien n’est écrit', async () => {
    managerChangeMock.mockResolvedValue({ ok: false, status: 400, code: 'MANAGER_INVALID', error: 'inactif' })
    const { pool, connect } = fakePool({ row: baseRow, depts: [{ id: 'dMaint', manager_id: 'mChefAtelier' }] })
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true')).toMatchObject({ ok: false, code: 'MANAGER_INVALID' })
    expect(connect).not.toHaveBeenCalled()
  })

  it('responsable inchangé : aucun contrôle de hiérarchie inutile', async () => {
    const { pool } = fakePool({ row: { ...baseRow, jp_department_id: null } })
    expect((await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true')).ok).toBe(true)
    expect(cycleMock).not.toHaveBeenCalled()
    expect(managerChangeMock).not.toHaveBeenCalled()
  })

  it('service choisi introuvable : 400', async () => {
    const { pool } = fakePool({ row: { ...baseRow, target_department_id: 'dInconnu' }, depts: [] })
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true')).toMatchObject({ ok: false, status: 400, code: 'DEPARTMENT_INVALID' })
  })

  it('fiche de poste supprimée : 409', async () => {
    const { pool } = fakePool({ row: { ...baseRow, jp_title: null } })
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true')).toMatchObject({ ok: false, status: 409 })
  })

  it('déjà décidée entre-temps (double clic) : 409 et ROLLBACK, fiche intacte', async () => {
    const { pool, clientCalls } = fakePool({ row: baseRow, depts: [{ id: 'dMaint', manager_id: 'mChefAtelier' }], updated: 0 })
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true')).toMatchObject({ ok: false, status: 409, code: 'ALREADY_DECIDED' })
    expect(clientCalls).toContain('ROLLBACK')
    expect(clientCalls.some((s) => /UPDATE .*employees/.test(s))).toBe(false)
  })

  it('auto-approbation (compte rattaché à la fiche) : refus 403, rien n’est écrit', async () => {
    const { pool, connect } = fakePool({ row: { ...baseRow, user_id: 'drh' }, depts: [{ id: 'dMaint', manager_id: 'mChefAtelier' }] })
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true')).toMatchObject({ ok: false, status: 403, code: 'SELF_APPROVAL' })
    expect(connect).not.toHaveBeenCalled()
  })

  it('auto-approbation (fiche du jeton) : refus 403', async () => {
    const { pool } = fakePool({ row: baseRow, depts: [{ id: 'dMaint', manager_id: 'mChefAtelier' }] })
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true', EMP)).toMatchObject({ ok: false, status: 403, code: 'SELF_APPROVAL' })
  })

  it('responsable déduit du service hors périmètre de l’approbateur : 404, rien n’est écrit', async () => {
    const { pool, connect } = fakePool({ row: baseRow, depts: [{ id: 'dMaint', manager_id: 'mChefAtelier' }] })
    const inScope = vi.fn(async (id: string) => id !== 'mChefAtelier')
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'true', null, inScope))
      .toMatchObject({ ok: false, status: 404, code: 'MANAGER_OUT_OF_SCOPE' })
    expect(inScope).toHaveBeenCalledWith('mChefAtelier')
    expect(connect).not.toHaveBeenCalled()
  })

  it('passerelle hors périmètre : 404', async () => {
    const { pool } = fakePool({ row: null })
    expect(await approveMobility(pool, 'tenant_sotra', 'm1', 'drh', 'false')).toMatchObject({ ok: false, status: 404 })
  })
})
