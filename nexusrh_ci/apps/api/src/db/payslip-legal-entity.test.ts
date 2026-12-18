/**
 * Filiale des bulletins — reprise des bulletins sans filiale d'un tenant à
 * filiales (migration paresseuse) et garde-fous applicatifs purs.
 *
 * Constat d'origine (SOTRA, Abidjan siège + Bouaké) : DISA et déclarations
 * CNPS d'une filiale filtrent `ps.legal_entity_id = <filiale>` et sortaient à
 * 0 salarié, les bulletins ayant été écrits sans filiale.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }))
vi.mock('./pool.js', () => ({ pool: { query: queryMock } }))

import {
  employeesWithoutLegalEntity, importRowWithoutLegalEntityError, payslipLegalEntityBackfillSql,
  payslipWithoutLegalEntityError, PAYSLIP_LEGAL_ENTITY_WRITE_ERROR,
} from './payslip-legal-entity.js'
import { ensureTenantSchema } from '../utils/schema-migrations.js'

const S = 'tenant_sotra'
const sql = payslipLegalEntityBackfillSql(S).replace(/\s+/g, ' ')

describe('Reprise des bulletins sans filiale — contrat SQL', () => {
  it('UPDATE seul, jamais de suppression ni de DDL', () => {
    expect(sql.trim()).toMatch(/^UPDATE "tenant_sotra"\.pay_slips ps SET legal_entity_id = src\.legal_entity_id/)
    expect(sql).not.toMatch(/\bDELETE\b|\bTRUNCATE\b|\bDROP\b|\bINSERT\b|\bALTER\b/i)
  })

  it("n'écrase jamais une filiale déjà renseignée (idempotent)", () => {
    expect(sql).toContain('WHERE ps2.legal_entity_id IS NULL')
    expect(sql).toContain('AND ps.legal_entity_id IS NULL')
  })

  it("source = filiale de l'employé, à défaut celle de la période", () => {
    expect(sql).toContain('COALESCE(e.legal_entity_id, pp.legal_entity_id) AS legal_entity_id')
    expect(sql).toContain(`LEFT JOIN "${S}".pay_periods pp ON pp.id = ps2.period_id`)
  })

  it('source ambiguë (employé et période sur deux filiales différentes) → bulletin laissé tel quel', () => {
    expect(sql).toContain('(e.legal_entity_id IS NULL OR pp.legal_entity_id IS NULL OR e.legal_entity_id = pp.legal_entity_id)')
  })

  it('aucune source → rien (pas de devinette), et seule une filiale existante est attribuée', () => {
    expect(sql).toContain('AND src.legal_entity_id IS NOT NULL')
    expect(sql).toContain(`EXISTS (SELECT 1 FROM "${S}".legal_entities le WHERE le.id = src.legal_entity_id)`)
  })

  it('bornée aux tenants à filiales (un tenant mono-entité garde ses bulletins sans filiale)', () => {
    expect(sql).toContain(`WHERE t.schema_name = '${S}' AND t.has_subsidiaries = true`)
  })

  it('ne modifie pas les périodes (la DISA lit le statut de ps.period_id, pas sa filiale)', () => {
    expect(sql).not.toMatch(/UPDATE "tenant_sotra"\.pay_periods/)
    expect(sql).not.toMatch(/SET [^=]*period_id\s*=/)
  })

  it('refuse un nom de schéma invalide (OWASP A03)', () => {
    expect(() => payslipLegalEntityBackfillSql(`tenant_x'; DROP SCHEMA y; --`)).toThrow()
    expect(() => payslipLegalEntityBackfillSql('bad name')).toThrow()
  })
})

describe('Reprise — câblage dans la migration paresseuse', () => {
  beforeEach(() => { queryMock.mockReset().mockResolvedValue({ rows: [] }) })

  it("ensureTenantSchema exécute la reprise APRÈS l'ajout des colonnes legal_entity_id", async () => {
    await ensureTenantSchema('tenant_filiale_wiring')
    const sqls = queryMock.mock.calls.map((c) => String(c[0]))
    const colIdx = sqls.findIndex((x) => /"tenant_filiale_wiring"\.pay_slips\s+ADD COLUMN IF NOT EXISTS legal_entity_id/.test(x))
    const ppColIdx = sqls.findIndex((x) => /"tenant_filiale_wiring"\.pay_periods\s+ADD COLUMN IF NOT EXISTS legal_entity_id/.test(x))
    const bfIdx = sqls.findIndex((x) => x === payslipLegalEntityBackfillSql('tenant_filiale_wiring'))
    expect(colIdx).toBeGreaterThanOrEqual(0)
    expect(ppColIdx).toBeGreaterThanOrEqual(0)
    expect(bfIdx).toBeGreaterThan(colIdx)
    expect(bfIdx).toBeGreaterThan(ppColIdx)
  })

  it("un échec de la reprise n'interrompt pas la migration (statement isolé)", async () => {
    queryMock.mockImplementation(async (q: unknown) => {
      if (String(q) === payslipLegalEntityBackfillSql('tenant_filiale_echec')) throw new Error('boom')
      return { rows: [] }
    })
    await expect(ensureTenantSchema('tenant_filiale_echec')).resolves.toBeUndefined()
  })
})

describe('Garde-fous — bulletin jamais sans filiale dans un tenant à filiales', () => {
  const emps = [
    { id: 'e1', first_name: 'Awa', last_name: 'Koné', legal_entity_id: 'le-abj' },
    { id: 'e2', first_name: 'Yao', last_name: 'Kouassi', legal_entity_id: null },
    { id: 'e3', first_name: null, last_name: null, legal_entity_id: null },
  ]

  it('tenant mono-entité : aucun salarié signalé (NULL y est la norme)', () => {
    expect(employeesWithoutLegalEntity(false, emps)).toEqual([])
  })

  it('tenant à filiales : liste exactement les salariés sans filiale', () => {
    expect(employeesWithoutLegalEntity(true, emps).map((e) => e.id)).toEqual(['e2', 'e3'])
  })

  it('message : explique la règle, nomme les salariés à rattacher et quoi faire', () => {
    const msg = payslipWithoutLegalEntityError(employeesWithoutLegalEntity(true, emps))
    expect(msg).toContain('Ce tenant gère des filiales')
    expect(msg).toContain('2 salarié(s)')
    expect(msg).toContain('Yao Kouassi')
    expect(msg).toContain('e3') // sans nom → identifiant
    expect(msg).toContain('Rattachez-les à leur filiale')
  })

  it('message borné : 20 noms au plus, le reste compté', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `x${i}`, first_name: 'S', last_name: `${i}`, legal_entity_id: null }))
    const msg = payslipWithoutLegalEntityError(many)
    expect(msg).toContain('25 salarié(s)')
    expect(msg).toContain('et 5 autre(s)')
    expect(msg).not.toContain('S 24')
  })

  it("message d'import : ligne, email et action", () => {
    const msg = importRowWithoutLegalEntityError(7, 'a@b.ci')
    expect(msg).toContain('Ligne 7 (a@b.ci)')
    expect(msg).toContain("n'est rattaché à aucune filiale")
  })

  it("message d'écriture refusée : aucun bulletin n'est écrit sans filiale", () => {
    expect(PAYSLIP_LEGAL_ENTITY_WRITE_ERROR).toContain("aucun bulletin n'est écrit sans filiale")
  })
})
