/**
 * DISA (formulaire CNPS EN-GIC-11 v04) — test de CONTENU, non-régression
 * bloquante. Les bulletins sont produits par le VRAI moteur de paie CI (lignes
 * 2000 / 3100 / 3200 / 3300 et leur champ `base`), sauf les bulletins
 * « importés » (sans lignes) qui exercent le repli de calcul des assiettes.
 *
 * Plafonds CNPS depuis le 01/01/2023 (pack CIV-2024, décret n° 2022-986) :
 * AM/PF/AT 75 000 F/mois, retraite 3 375 000 F/mois. Les colonnes « salaires
 * soumis » portent la SOMME des assiettes mensuelles plafonnées.
 * Tous les littéraux sont calculés à la main (détail en commentaire).
 */
import { describe, it, expect } from 'vitest'
import ExcelJS from 'exceljs'
import { calculatePayrollCI, type PayrollContext } from './payroll-engine-ci.js'
import { CIV_2024 } from './legislation-packs.js'
import {
  aggregateDisa, buildDisaCsv, buildDisaXlsx, isDisaFormat, DISA_COLUMNS, collectDisa, DISA_SLIPS_PAGE_SQL, employmentPeriod,
  type DisaSlipInput, type DisaRow,
} from './disa-export.js'

const YEAR = 2025
const AT_RATE = 0.02

const engine = (overrides: Partial<PayrollContext>) => calculatePayrollCI({
  baseSalary: 0, workedDays: 26, workingDaysMonth: 26, atRate: AT_RATE,
  maritalStatus: 'single', childrenCount: 0, variableElements: {},
  legislationPack: CIV_2024, ...overrides,
})

interface Emp {
  id: string; first: string; last: string; cnps: string
  birth: string | null; hire: string | null; exit: string | null
}

function slip(e: Emp, month: string, opts: {
  gross: number; lines: unknown; status?: string; periodId?: string; its?: number; cnpsSal?: number
}): DisaSlipInput {
  return {
    employee_id: e.id, first_name: e.first, last_name: e.last, cnps_number: e.cnps,
    birth_date: e.birth, hire_date: e.hire, exit_date: e.exit,
    period_id: opts.periodId ?? `p-${month}`, period_status: opts.status ?? 'closed', month,
    gross_salary: String(opts.gross), total_cnps_sal: String(opts.cnpsSal ?? 0), its: String(opts.its ?? 0),
    lines: opts.lines,
  }
}

function engineSlip(e: Emp, month: string, ctx: Partial<PayrollContext>, status?: string): DisaSlipInput {
  const r = engine(ctx)
  return slip(e, month, { gross: r.grossSalary, lines: r.lines, status, its: r.its, cnpsSal: r.totalCnpsSal })
}

const m = (n: number) => `${YEAR}-${String(n).padStart(2, '0')}`
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

const A: Emp = { id: 'a', first: 'Awa', last: 'Bamba', cnps: 'CI-0001', birth: '1985-03-12', hire: '2019-02-01', exit: null }
const B: Emp = { id: 'b', first: 'Ibrahim', last: 'Coulibaly', cnps: 'CI-0002', birth: '1978-11-30', hire: '2015-09-01', exit: null }
const C: Emp = { id: 'c', first: 'Fatou', last: 'Diallo', cnps: 'CI-0003', birth: '1999-07-04', hire: '2025-06-15', exit: null }
const D: Emp = { id: 'd', first: 'Jean', last: 'Kouassi', cnps: 'CI-0004', birth: '1990-01-20', hire: '2018-04-01', exit: '2025-09-30' }
const E: Emp = { id: 'e', first: 'Mariam', last: 'Ouattara', cnps: '', birth: null, hire: '2010-01-01', exit: null }
const F: Emp = { id: 'f', first: 'Paul', last: 'Touré', cnps: 'CI-0006', birth: '1995-02-02', hire: '2020-01-01', exit: '2026-02-28' }
const G: Emp = { id: 'g', first: 'Koffi', last: 'Yao', cnps: 'CI-0007', birth: '1992-12-12', hire: '2021-01-01', exit: null }

function buildSlips(): DisaSlipInput[] {
  const slips: DisaSlipInput[] = []
  // A — 2 000 000 / mois : sous le plafond retraite, au-dessus du plafond AM/PF/AT.
  for (const i of range(1, 12)) slips.push(engineSlip(A, m(i), { baseSalary: 2_000_000 }))
  // B — 4 000 000 / mois : au-dessus des deux plafonds.
  for (const i of range(1, 12)) slips.push(engineSlip(B, m(i), { baseSalary: 4_000_000 }))
  // C — entrée le 15/06 : juin prorata 13/26 (150 000), puis 300 000 de juillet à décembre.
  slips.push(engineSlip(C, m(6), { baseSalary: 300_000, workedDays: 13 }))
  for (const i of range(7, 12)) slips.push(engineSlip(C, m(i), { baseSalary: 300_000 }))
  // D — sortie le 30/09 : 250 000 de janvier à septembre, puis bulletin de solde
  // IMPORTÉ en octobre (sans lignes) de 400 000, hors période d'emploi.
  for (const i of range(1, 9)) slips.push(engineSlip(D, m(i), { baseSalary: 250_000 }))
  slips.push(slip(D, m(10), { gross: 400_000, lines: [] }))
  // E — historique importé sans lignes (lines NULL), 100 000 / mois, sans n° CNPS ni naissance.
  for (const i of range(1, 12)) slips.push(slip(E, m(i), { gross: 100_000, lines: null }))
  // F — décembre seul : 100 000 + prime de transport 40 000 (exonérée 30 000 à Abidjan) ;
  // départ en février de l'année suivante → « date de départ » vide pour cet exercice.
  slips.push(engineSlip(F, m(12), { baseSalary: 100_000, variableElements: { PRIME_TRANSPORT: 40_000 }, transportZone: 'abidjan' }))
  // G — seulement des bulletins de périodes NON clôturées → hors DISA.
  slips.push(engineSlip(G, m(11), { baseSalary: 500_000 }, 'open'))
  slips.push(engineSlip(G, m(12), { baseSalary: 500_000 }, 'validated_central'))
  // Bulletin d'un autre exercice : ignoré.
  slips.push(engineSlip(A, '2024-12', { baseSalary: 2_000_000 }))
  return slips
}

const result = aggregateDisa(buildSlips(), CIV_2024, AT_RATE, YEAR)
const row = (nom: string): DisaRow => {
  const r = result.rows.find((x) => x.nom === nom)
  if (!r) throw new Error(`ligne ${nom} absente`)
  return r
}

describe('DISA — pack CIV utilisé (plafonds 2023)', () => {
  it('plafonds lus du pack', () => {
    expect(CIV_2024.plafondCnpsAtPf).toBe(75_000)
    expect(CIV_2024.plafondCnpsRetraite).toBe(3_375_000)
  })
})

describe('DISA — montants exacts de chaque colonne', () => {
  it('2 000 000 / mois : AM/PF/AT plafonné, retraite non plafonnée', () => {
    expect(row('BAMBA')).toEqual({
      format: 'EN-GIC-11-v04', employee_id: 'a', numero_ordre: 1,
      nom: 'BAMBA', prenoms: 'Awa', cnps_number: 'CI-0001', annee_naissance: '1985',
      date_embauche: '01/02/2019', date_depart: '', type_salarie: 'M', duree_travaillee: 12,
      salaire_brut_annuel: 24_000_000,      // 12 × 2 000 000
      salaire_soumis_am_pf_at: 900_000,     // 12 × 75 000
      salaire_soumis_retraite: 24_000_000,  // 12 × 2 000 000 (< 3 375 000)
      codes_branches: '1-2-3-4', observations: '',
    })
  })

  it('4 000 000 / mois : les deux plafonds', () => {
    const b = row('COULIBALY')
    expect(b.salaire_brut_annuel).toBe(48_000_000)      // 12 × 4 000 000
    expect(b.salaire_soumis_am_pf_at).toBe(900_000)     // 12 × 75 000
    expect(b.salaire_soumis_retraite).toBe(40_500_000)  // 12 × 3 375 000
    expect(b.duree_travaillee).toBe(12)
    expect(b.numero_ordre).toBe(2)
  })

  it('entrée en cours d\'année', () => {
    const c = row('DIALLO')
    expect(c.date_embauche).toBe('15/06/2025')
    expect(c.date_depart).toBe('')
    expect(c.duree_travaillee).toBe(7)                  // juin → décembre
    expect(c.salaire_brut_annuel).toBe(1_950_000)       // 150 000 + 6 × 300 000
    expect(c.salaire_soumis_am_pf_at).toBe(525_000)     // 7 × 75 000
    expect(c.salaire_soumis_retraite).toBe(1_950_000)
  })

  it('sortie en cours d\'année + bulletin de solde importé après le départ', () => {
    const d = row('KOUASSI')
    expect(d.date_depart).toBe('30/09/2025')
    expect(d.duree_travaillee).toBe(9)                  // octobre hors période d'emploi
    expect(d.salaire_brut_annuel).toBe(2_650_000)       // 9 × 250 000 + 400 000
    expect(d.salaire_soumis_am_pf_at).toBe(750_000)     // 10 × 75 000 (repli : min(400 000, 75 000))
    expect(d.salaire_soumis_retraite).toBe(2_650_000)   // 2 250 000 + min(400 000, 3 375 000)
    expect(d.observations).toContain('Assiettes recalculées sur 1 bulletin(s) importé(s)')
  })

  it('bulletins importés sans lignes : repli min(brut, plafond du pack)', () => {
    const e = row('OUATTARA')
    expect(e.salaire_brut_annuel).toBe(1_200_000)       // 12 × 100 000
    expect(e.salaire_soumis_am_pf_at).toBe(900_000)     // 12 × min(100 000, 75 000)
    expect(e.salaire_soumis_retraite).toBe(1_200_000)   // 12 × min(100 000, 3 375 000)
    expect(e.codes_branches).toBe('1-2-3-4')            // taux du pack + taux AT employeur
    expect(e.cnps_number).toBe('')
    expect(e.annee_naissance).toBe('')
    expect(e.observations).toBe(
      'N° CNPS salarié manquant / Date de naissance manquante / Assiettes recalculées sur 12 bulletin(s) importé(s)',
    )
  })

  it('prime de transport : part exonérée dans le brut, hors colonnes soumises', () => {
    const f = row('TOURÉ')
    expect(f.salaire_brut_annuel).toBe(140_000)         // 100 000 + 40 000
    expect(f.salaire_soumis_retraite).toBe(110_000)     // 100 000 + excédent 10 000
    expect(f.salaire_soumis_am_pf_at).toBe(75_000)      // min(110 000, 75 000)
    expect(f.date_depart).toBe('')                      // départ en 2026 : présent au 31/12/2025
    expect(f.duree_travaillee).toBe(1)
  })

  it('totaux et effectif', () => {
    expect(result.totals.effectif).toBe(6)
    // 24 000 000 + 48 000 000 + 1 950 000 + 2 650 000 + 1 200 000 + 140 000
    expect(result.totals.salaire_brut_annuel).toBe(77_940_000)
    // 900 000 + 900 000 + 525 000 + 750 000 + 900 000 + 75 000
    expect(result.totals.salaire_soumis_am_pf_at).toBe(4_050_000)
    // 24 000 000 + 40 500 000 + 1 950 000 + 2 650 000 + 1 200 000 + 110 000
    expect(result.totals.salaire_soumis_retraite).toBe(70_410_000)
  })
})

describe('DISA — périodes non clôturées', () => {
  it('bulletins de périodes non clôturées écartés et comptés', () => {
    expect(result.rows.map((r) => r.nom)).not.toContain('YAO')
    expect(result.unclosed).toEqual({ periods: 2, months: ['2025-11', '2025-12'] })
  })

  it('un mois ouvert d\'un salarié ne compte ni en durée ni en montants', () => {
    const r = aggregateDisa([
      engineSlip(A, m(1), { baseSalary: 2_000_000 }),
      engineSlip(A, m(2), { baseSalary: 2_000_000 }, 'open'),
    ], CIV_2024, AT_RATE, YEAR)
    expect(r.rows[0]?.duree_travaillee).toBe(1)
    expect(r.rows[0]?.salaire_brut_annuel).toBe(2_000_000)
    expect(r.unclosed.periods).toBe(1)
  })
})

describe('DISA — lecture par pages (P1-7 : plus de plafond d\'effectif)', () => {
  // Double de la base : trie (salarié, bulletin) et applique le curseur keyset
  // exactement comme la requête, pour prouver que la pagination ne perd ni ne
  // double aucun bulletin, même quand un salarié est coupé entre deux pages.
  const all = buildSlips().map((s, i) => ({ ...s, slip_id: `s${String(i).padStart(4, '0')}` }))
  const sorted = [...all].sort((a, b) =>
    a.employee_id.localeCompare(b.employee_id) || a.slip_id.localeCompare(b.slip_id))
  const pager = (calls: unknown[][]) => async (_sql: string, params: unknown[]) => {
    calls.push(params)
    const [, curEmp, curSlip, limit] = params as [string[], string | null, string | null, number]
    const after = sorted.filter((r) => curEmp === null
      || r.employee_id > curEmp || (r.employee_id === curEmp && r.slip_id > (curSlip ?? '')))
    return { rows: after.slice(0, limit) }
  }

  it.each([1, 3, 7, 1000])('taille de page %i : résultat identique à l\'agrégation en un lot', async (size) => {
    const calls: unknown[][] = []
    const paged = await collectDisa(pager(calls), 'tenant_x', { months: range(1, 12).map(m) },
      CIV_2024, AT_RATE, YEAR, size)
    expect(paged).toEqual(result)
    expect(calls.length).toBe(Math.floor(sorted.length / size) + 1)
  })

  it('requête de page : tri stable, curseur keyset et filiale en $2', () => {
    const sql = DISA_SLIPS_PAGE_SQL('tenant_x', true, 'e.is_active')
    expect(sql).toContain('ps.legal_entity_id = $2')
    expect(sql).toContain('AND e.is_active')
    expect(sql).toContain('($3::uuid IS NULL OR (ps.employee_id, ps.id) > ($3::uuid, $4::uuid))')
    expect(sql).toContain('ORDER BY ps.employee_id, ps.id')
    expect(sql).toContain('LIMIT $5')
  })
})

describe('employmentPeriod — période d\'emploi dans l\'exercice (RNS)', () => {
  it.each([
    [null, null, '01/01/2025', '31/12/2025'],
    ['2019-02-01', null, '01/01/2025', '31/12/2025'],
    ['2025-06-15', null, '15/06/2025', '31/12/2025'],
    ['2018-04-01', '2025-09-30', '01/01/2025', '30/09/2025'],
    ['2025-03-01', '2025-03-31', '01/03/2025', '31/03/2025'],
    ['2026-01-05', null, '', ''],
    ['2010-01-01', '2024-12-31', '', ''],
  ])('embauche %s, départ %s → du %s au %s', (hire, exit, from, to) => {
    expect(employmentPeriod(2025, hire, exit)).toEqual({ from, to })
  })
})

describe('DISA — CSV importable', () => {
  const csv = buildDisaCsv(result.rows)
  const lines = csv.split('\r\n')

  it('en-tête unique dans l\'ordre EN-GIC-11, une ligne par salarié, ni préambule ni TOTAL', () => {
    expect(lines[0]).toBe(
      'N_ORDRE;NOM;PRENOMS;N_CNPS;ANNEE_NAISSANCE;DATE_EMBAUCHE;DATE_DEPART;TYPE_SALARIE;DUREE_TRAVAILLEE;'
      + 'SALAIRE_BRUT_ANNUEL;SALAIRE_SOUMIS_AM_PF_AT;SALAIRE_SOUMIS_RETRAITE;BRANCHES_COTISEES;OBSERVATIONS',
    )
    expect(lines).toHaveLength(1 + result.rows.length)
    expect(csv).not.toMatch(/TOTAL|DÉCLARATION|Employeur|\bITS\b|COTIS_|NNI|POSTE/)
  })

  it('ligne au contenu exact', () => {
    expect(lines[2]).toBe('2;COULIBALY;Ibrahim;CI-0002;1978;01/09/2015;;M;12;48000000;900000;40500000;1-2-3-4;')
  })

  it('isDisaFormat refuse une DISA de l\'ancien format', () => {
    expect(isDisaFormat(result.rows)).toBe(true)
    expect(isDisaFormat([{ employee_id: 'x', total_sal: '1' }])).toBe(false)
  })
})

describe('DISA — classeur Excel', () => {
  it('feuille DISA (en-tête + données) et récapitulatif', async () => {
    const buf = await buildDisaXlsx(result.rows, { name: 'SOTRA', cnpsNumber: 'CI-EMP-1', year: YEAR })
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as ArrayBuffer)
    const ws = wb.getWorksheet('DISA')!
    expect(ws.rowCount).toBe(1 + result.rows.length)
    expect(ws.getRow(1).getCell(1).value).toBe("N° d'ordre")
    expect(ws.getRow(1).getCell(DISA_COLUMNS.length).value).toBe('Observations')
    const b = ws.getRow(3)
    expect(b.getCell(2).value).toBe('COULIBALY')
    expect(b.getCell(4).value).toBe('CI-0002')
    expect(b.getCell(11).value).toBe(900_000)
    expect(b.getCell(12).value).toBe(40_500_000)

    const recap = wb.getWorksheet('Récapitulatif')!
    const values = new Map<string, unknown>()
    recap.eachRow((r) => { values.set(r.getCell(1).text, r.getCell(2).value) })
    expect(values.get('Effectif total')).toBe(6)
    expect(values.get('Total salaires annuels soumis retraite')).toBe(70_410_000)
    expect(values.get('Échéance de dépôt')).toBe('31/03/2026')
  })
})
