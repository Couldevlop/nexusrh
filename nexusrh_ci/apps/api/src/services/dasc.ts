/**
 * DASC — Déclaration Annuelle des Salaires et des Cotisations (formulaire
 * CNPS EN-GRC-10 v05), pièce jointe à la DISA (P1-1). RÉCAPITULATIF
 * PRÉPARATOIRE : NexusRH n'a pas le gabarit officiel remplissable ; il en
 * reprend la structure pour que le RH reporte les montants sur le formulaire
 * signé et cacheté.
 *
 * Structure du formulaire :
 *  - bloc « régimes » (assurance maternité, prestations familiales, accidents
 *    du travail, retraite) : taux, total des salaires soumis, cotisations
 *    annuelles → TOTAL III ;
 *  - bloc « périodes » (une ligne par mois ou trimestre déclaré) : cotisations
 *    déclarées → TOTAL I, paiements effectués → TOTAL II ;
 *  - TOTAL IV = III − I (complément dû sur l'année), TOTAL V = I − II (reste
 *    à payer sur les périodes), SOLDE = IV + V.
 *
 * NexusRH ne suit pas les paiements à la CNPS : TOTAL II, V et le SOLDE sont
 * laissés « à compléter » (null en JSON, formules dans le classeur). Les
 * cotisations dues (III) sont lues des lignes de bulletin (3100 PF, 3200 AM,
 * 3300 AT, 2000 + 3000 retraite), pas recalculées par taux × assiette : c'est
 * ce que les bulletins ont réellement retenu. FCFA entiers.
 */
import ExcelJS from 'exceljs'
import type { DisaAggregate } from './disa-export.js'
import type { LegislationPack } from './legislation-packs.js'
import { parseMonthTotals, type ReconDeclaration } from './cnps-reconciliation.js'

export const DASC_FORMAT = 'EN-GRC-10-v05-preparatoire'

export type DascRegimeCode = 'AM' | 'PF' | 'AT' | 'RETRAITE'

export interface DascRegime {
  code: DascRegimeCode
  label: string
  /** Taux global (patronal + salarial pour la retraite), en fraction. */
  taux: number
  salairesSoumis: number
  cotisations: number
}

export interface DascPeriod {
  declarationId: string
  /** « 2025-01 » (mensuelle) ou « T1 2025 » (trimestrielle). */
  label: string
  months: string[]
  status: string | null
  cotisationsDeclarees: number
}

export interface Dasc {
  format: typeof DASC_FORMAT
  year: number
  effectif: number
  regimes: DascRegime[]
  periods: DascPeriod[]
  totals: {
    /** I — cotisations déclarées sur les périodes */
    declarees: number
    /** II — paiements effectués : non suivis par NexusRH */
    paiements: null
    /** III — cotisations annuelles dues (lignes de bulletin) */
    dues: number
    /** IV = III − I */
    complement: number
    /** V = I − II : à compléter */
    resteAPayer: null
    /** IV + V : à compléter */
    solde: null
  }
  /** Mois déclarés à la fois en mensuel et en trimestriel (comptés une fois). */
  overlapMonths: string[]
  /**
   * Chevauchement impossible à défaire : trimestrielle ancienne (sans cumuls
   * mensuels) en partie couverte par une mensuelle. Ses mois communs sont
   * comptés DEUX fois dans TOTAL I — à corriger à la main.
   */
  unresolvedOverlapMonths: string[]
  /** Mois de l'exercice sans aucune déclaration périodique. */
  undeclaredMonths: string[]
}

const toInt = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseInt(v, 10) : 0
  return Number.isFinite(n) ? Math.round(n) : 0
}

function monthsOf(d: ReconDeclaration): string[] {
  if (d.period_type === 'monthly' && d.period_month) return [d.period_month]
  let v: unknown = d.months
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { return [] }
  }
  return Array.isArray(v) ? v.filter((m): m is string => typeof m === 'string').sort() : []
}

/** Taux arrondi à 4 décimales : 0,063 + 0,077 = 0,14 sans bruit flottant. */
const rate = (x: number) => Math.round(x * 10_000) / 10_000

/**
 * DASC d'un exercice à partir de l'agrégat DISA (assiettes + cotisations des
 * bulletins des périodes clôturées) et des déclarations périodiques de
 * l'année. Une déclaration trimestrielle entièrement couverte par des
 * mensuelles est écartée ; un chevauchement partiel est signalé, jamais
 * additionné deux fois (la mensuelle prime).
 */
export function buildDasc(
  year: number, disa: Pick<DisaAggregate, 'totals' | 'contributions'>, pack: LegislationPack, atRate: number,
  declarations: readonly ReconDeclaration[],
): Dasc {
  const amPfAt = disa.totals.salaire_soumis_am_pf_at
  const c = disa.contributions
  const regimes: DascRegime[] = [
    { code: 'AM', label: 'Assurance maternité', taux: rate(pack.tauxCotisationMaternitePatronal), salairesSoumis: amPfAt, cotisations: c.am },
    { code: 'PF', label: 'Prestations familiales', taux: rate(pack.tauxCotisationPfPatronal), salairesSoumis: amPfAt, cotisations: c.pf },
    { code: 'AT', label: 'Accidents du travail', taux: rate(atRate), salairesSoumis: amPfAt, cotisations: c.at },
    {
      code: 'RETRAITE', label: 'Régime général de retraite',
      taux: rate(pack.tauxCotisationRetraiteSalarie + pack.tauxCotisationRetraitePatronal),
      salairesSoumis: disa.totals.salaire_soumis_retraite, cotisations: c.retraiteSal + c.retraitePat,
    },
  ]
  const dues = regimes.reduce((s, r) => s + r.cotisations, 0)

  const monthlyMonths = new Set(
    declarations.filter((d) => d.period_type === 'monthly' && d.period_month).map((d) => d.period_month as string),
  )
  const overlap = new Set<string>()
  const unresolved = new Set<string>()
  const periods: DascPeriod[] = []
  for (const d of declarations) {
    const allMonths = monthsOf(d)
    const isMonthly = d.period_type === 'monthly' && Boolean(d.period_month)
    let months = allMonths
    let cotisations = toInt(d.total_cotisations)
    if (!isMonthly) {
      const covered = allMonths.filter((m) => monthlyMonths.has(m))
      covered.forEach((m) => overlap.add(m))
      if (allMonths.length > 0 && covered.length === allMonths.length) continue
      if (covered.length > 0) {
        // Retire les mois déjà déclarés en mensuel, si les cumuls le permettent.
        const totals = parseMonthTotals(d.monthly_totals)
        if (totals) {
          const coveredSet = new Set(covered)
          cotisations -= totals.filter((t) => coveredSet.has(t.month)).reduce((s, t) => s + t.cotisations, 0)
          months = allMonths.filter((m) => !coveredSet.has(m))
        } else {
          covered.forEach((m) => unresolved.add(m))
        }
      }
    }
    const q = allMonths[0] ? Math.ceil(parseInt(allMonths[0].slice(5, 7), 10) / 3) : 0
    periods.push({
      declarationId: d.id,
      label: isMonthly ? (d.period_month as string) : `T${q} ${year}`,
      months, status: d.status,
      cotisationsDeclarees: cotisations,
    })
  }
  periods.sort((a, b) => (a.months[0] ?? '').localeCompare(b.months[0] ?? '') || a.label.localeCompare(b.label))
  const declared = new Set(periods.flatMap((p) => p.months))
  const undeclaredMonths = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`)
    .filter((m) => !declared.has(m))
  const declarees = periods.reduce((s, p) => s + p.cotisationsDeclarees, 0)

  return {
    format: DASC_FORMAT, year,
    effectif: disa.totals.effectif,
    regimes, periods,
    totals: { declarees, paiements: null, dues, complement: dues - declarees, resteAPayer: null, solde: null },
    overlapMonths: [...overlap].sort(),
    unresolvedOverlapMonths: [...unresolved].sort(),
    undeclaredMonths,
  }
}

export interface DascEmployer {
  name: string
  cnpsNumber: string
  generatedAt?: Date
}

/**
 * Classeur DASC lisible : une feuille, les deux blocs du formulaire, les
 * totaux en formules (TOTAL II, V et SOLDE se calculent dès que le RH saisit
 * ses paiements dans la colonne prévue). Résultats en cache renseignés pour
 * un affichage correct sans recalcul.
 */
export async function buildDascXlsx(dasc: Dasc, employer: DascEmployer): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'NexusRH'
  const ws = wb.addWorksheet('DASC')
  ws.columns = [{ width: 34 }, { width: 14 }, { width: 22 }, { width: 22 }]
  const money = '#,##0'
  const bold = { bold: true }

  ws.addRow(['DASC — Déclaration annuelle des salaires et des cotisations (formulaire CNPS EN-GRC-10 v05)']).font = { bold: true, size: 13 }
  ws.addRow(['RÉCAPITULATIF PRÉPARATOIRE — à reporter sur le formulaire officiel signé et cacheté']).font = { italic: true }
  ws.addRow([])
  ws.addRow(['Employeur', employer.name])
  ws.addRow(['N° CNPS employeur', employer.cnpsNumber])
  ws.addRow(['Exercice', dasc.year])
  ws.addRow(['Effectif déclaré (DISA)', dasc.effectif])
  ws.addRow(['Généré le', (employer.generatedAt ?? new Date()).toISOString().slice(0, 10)])
  ws.addRow([])

  // Bloc « périodes »
  ws.addRow(['Période', 'Statut', 'Cotisations déclarées', 'Paiements effectués (à compléter)']).font = bold
  const firstPeriod = ws.rowCount + 1
  for (const p of dasc.periods) {
    const r = ws.addRow([p.label, p.status ?? '', p.cotisationsDeclarees, null])
    r.getCell(3).numFmt = money
    r.getCell(4).numFmt = money
  }
  const lastPeriod = ws.rowCount
  const hasPeriods = lastPeriod >= firstPeriod
  const sumOf = (col: string) => (hasPeriods ? `SUM(${col}${firstPeriod}:${col}${lastPeriod})` : '0')
  const rowI = ws.addRow(['TOTAL I — cotisations déclarées', '', { formula: sumOf('C'), result: dasc.totals.declarees }, null])
  rowI.font = bold
  const rowII = ws.addRow(['TOTAL II — paiements effectués', '', null, { formula: sumOf('D'), result: 0 }])
  rowII.font = bold
  const rowV = ws.addRow(['TOTAL V = I − II (reste à payer)', '', { formula: `C${rowI.number}-D${rowII.number}`, result: dasc.totals.declarees }, null])
  rowV.font = bold
  for (const r of [rowI, rowII, rowV]) { r.getCell(3).numFmt = money; r.getCell(4).numFmt = money }
  ws.addRow([])

  // Bloc « régimes »
  ws.addRow(['Régime', 'Taux', 'Total salaires soumis', 'Cotisations annuelles']).font = bold
  const firstRegime = ws.rowCount + 1
  for (const g of dasc.regimes) {
    const r = ws.addRow([g.label, g.taux, g.salairesSoumis, g.cotisations])
    r.getCell(2).numFmt = '0.00%'
    r.getCell(3).numFmt = money
    r.getCell(4).numFmt = money
  }
  const lastRegime = ws.rowCount
  const rowIII = ws.addRow(['TOTAL III — cotisations annuelles dues', '', null,
    { formula: `SUM(D${firstRegime}:D${lastRegime})`, result: dasc.totals.dues }])
  rowIII.font = bold
  const rowIV = ws.addRow(['TOTAL IV = III − I', '', null,
    { formula: `D${rowIII.number}-C${rowI.number}`, result: dasc.totals.complement }])
  rowIV.font = bold
  const rowSolde = ws.addRow(['SOLDE = IV + V', '', null,
    { formula: `D${rowIV.number}+C${rowV.number}`, result: dasc.totals.complement + dasc.totals.declarees }])
  rowSolde.font = bold
  for (const r of [rowIII, rowIV, rowSolde]) r.getCell(4).numFmt = money
  ws.addRow([])

  const notes: string[] = [
    'Cotisations annuelles : montants retenus sur les bulletins des périodes clôturées (lignes CNPS), pas un recalcul taux × assiette.',
    'Paiements effectués : non suivis par NexusRH — saisir les versements de chaque période ; TOTAL II, V et le SOLDE se mettent à jour.',
  ]
  if (dasc.overlapMonths.length > 0) {
    notes.push(`Mois déclarés en mensuel ET en trimestriel (comptés une fois, la mensuelle prime) : ${dasc.overlapMonths.join(', ')}.`)
  }
  if (dasc.unresolvedOverlapMonths.length > 0) {
    notes.push(`ATTENTION — mois comptés deux fois dans TOTAL I (trimestrielle ancienne recouverte par une mensuelle) : ${dasc.unresolvedOverlapMonths.join(', ')}. À corriger avant report.`)
  }
  if (dasc.undeclaredMonths.length > 0) {
    notes.push(`Mois sans déclaration périodique : ${dasc.undeclaredMonths.join(', ')}.`)
  }
  for (const n of notes) ws.addRow([n]).font = { italic: true }

  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf)
}
