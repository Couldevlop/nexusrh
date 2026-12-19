/**
 * DISA — Déclaration Individuelle des Salaires Annuels (CNPS Côte d'Ivoire).
 *
 * Formulaire de référence : CNPS « DISA » EN-GIC-11 v04 (cnps.ci, 2021). Les
 * colonnes, dans l'ordre du formulaire :
 *   n° d'ordre · nom · prénoms · n° CNPS · année de naissance · date d'embauche
 *   · date de départ · type de salarié (H/J/M) · nombre d'heures, de jours ou de
 *   mois travaillés (congé annuel compris) · salaires bruts annuels non plafonnés
 *   · salaires annuels soumis AM/PF/AT · salaires annuels soumis retraite ·
 *   branches au titre desquelles l'entreprise cotise (1=PF 2=AT 3=AV 4=AM) ·
 *   observations.
 * Le formulaire ne porte AUCUNE cotisation et AUCUN ITS : l'impôt sur salaire
 * relève de l'état 301 (DGI), pas de la DISA. Dépôt : au plus tard le 31 mars
 * de l'année N+1, sur support électronique non protégé (fiche CNPS
 * « Recouvrement », éd. 2021).
 *
 * Choix d'interprétation (à confirmer par la CNPS, voir le rapport d'audit) :
 *  - Type de salarié : « M » (mensuel) pour tous. Aucune donnée salarié ne
 *    distingue aujourd'hui horaires et journaliers.
 *  - Durée travaillée : exprimée en MOIS (unité du type M) = nombre de mois
 *    distincts portant un bulletin de période clôturée ET compris dans la
 *    période d'emploi (embauche → départ). Un bulletin est émis chaque mois de
 *    contrat, congé annuel compris ; un bulletin de solde émis après le mois de
 *    départ n'ajoute pas de mois travaillé.
 *  - Assiettes plafonnées : le plafond CNPS est annuel, fractionné à chaque paie
 *    puis régularisé. Les colonnes « salaires soumis » portent la SOMME des
 *    assiettes mensuelles plafonnées du moteur de paie (champ `base` des lignes
 *    2000 = retraite et 3100 = AM/PF/AT) — aucun prorata inventé. Plafonds lus
 *    du pack (CIV : 75 000 AM/PF/AT, 3 375 000 retraite depuis le 01/01/2023).
 *  - Brut non plafonné = `gross_salary` du bulletin : avantages en nature
 *    compris, hors remboursements de frais (ligne 6000, hors brut) et hors
 *    CMU. La part EXONÉRÉE de la prime de transport est incluse dans le brut
 *    mais exclue des colonnes soumises (le moteur n'en met que l'excédent
 *    dans l'assiette) — interprétation retenue, à revoir ici seulement. Les
 *    indemnités maternité / AT versées par l'employeur (lignes 1700 / 1900)
 *    font aussi partie de `gross_salary`, donc du brut déclaré.
 *  - Bulletins importés (sans lignes 2000/3100) : assiette recalculée mois par
 *    mois = min(brut, plafond du pack législatif) ; plafond ≤ 0 = pas de
 *    plafond (même règle que le moteur). Le nombre de bulletins recalculés est
 *    porté en observation.
 *  - Branches cotisées (1 = PF, 2 = AT/MP, 3 = AV retraite, 4 = AM maternité ;
 *    un assimilé qui ne cotise qu'à l'AT porte « 2 ») : déduites des lignes de
 *    cotisation non nulles du bulletin (3100 → 1, 3300 → 2, 2000/3000 → 3,
 *    3200 → 4) ; pour un bulletin recalculé, des taux du pack (et du taux AT de
 *    l'employeur).
 *
 * Module PUR (aucun accès base hors `DISA_SLIPS_SQL`, simple texte de requête)
 * pour que le contenu déclaratif soit testable sans base.
 */
import ExcelJS from 'exceljs'
import type { LegislationPack } from './legislation-packs.js'
import { encodeField, sanitizeCsvField } from '../modules/sage/sage.service.js'

/** Marqueur de format porté par chaque ligne stockée dans `disa_records.data`. */
export const DISA_FORMAT = 'EN-GIC-11-v04'

/**
 * Séparateur entre codes de branches (« 1-2-3-4 »). Le formulaire EN-GIC-11 ne
 * le documente pas : choix centralisé ici, à ajuster dès que le gabarit
 * d'import e-CNPS sera connu.
 */
export const DISA_BRANCH_SEPARATOR = '-'

/** Une ligne par bulletin (requête `DISA_SLIPS_SQL`). */
export interface DisaSlipInput {
  employee_id:    string
  first_name:     string | null
  last_name:      string | null
  cnps_number:    string | null
  /** AAAA-MM-JJ (TO_CHAR côté SQL : jamais un Date JS, décalé d'un fuseau) */
  birth_date:     string | null
  hire_date:      string | null
  exit_date:      string | null
  period_id:      string | null
  /** Statut de la période de paie du bulletin (`closed` = définitive) */
  period_status:  string | null
  month:          string
  gross_salary:   string | number | null
  total_cnps_sal?: string | number | null
  its?:           string | number | null
  lines:          unknown
}

export interface DisaRow {
  format:                  typeof DISA_FORMAT
  employee_id:             string
  numero_ordre:            number
  nom:                     string
  prenoms:                 string
  cnps_number:             string
  annee_naissance:         string
  date_embauche:           string
  date_depart:             string
  type_salarie:            'H' | 'J' | 'M'
  duree_travaillee:        number
  salaire_brut_annuel:     number
  salaire_soumis_am_pf_at: number
  salaire_soumis_retraite: number
  codes_branches:          string
  observations:            string
}

export interface DisaTotals {
  effectif:                number
  salaire_brut_annuel:     number
  salaire_soumis_am_pf_at: number
  salaire_soumis_retraite: number
  /** Informatifs (colonnes historiques de disa_records) — HORS fichier DISA */
  cotisations_salariales:  number
  its:                     number
}

/** Salarié signalé par un contrôle préalable (avertissement non bloquant). */
export interface DisaEmployeeRef {
  employee_id: string
  nom: string
  prenoms: string
}

/**
 * Contrôles préalables (P1-4) sur les salariés déclarés : le formulaire exige
 * leur n° CNPS et leur année de naissance. Non bloquants : la DISA est produite
 * et les manques figurent aussi dans la colonne « Observations ».
 */
export interface DisaChecks {
  missingCnps:      DisaEmployeeRef[]
  missingBirthDate: DisaEmployeeRef[]
}

export interface DisaAggregate {
  rows:   DisaRow[]
  totals: DisaTotals
  /** Bulletins de périodes non clôturées, écartés de la DISA */
  unclosed: { periods: number; months: string[] }
  checks: DisaChecks
}

/**
 * Bulletins de l'année (un par ligne), avec le statut de leur période. Le
 * filtrage « période clôturée » est fait par `aggregateDisa` : il compte au
 * passage les périodes écartées. `$1` = mois AAAA-MM de l'exercice ; `$2`
 * (optionnel) = filiale.
 */
export function DISA_SLIPS_SQL(schema: string, withEntityFilter: boolean): string {
  return `SELECT e.id AS employee_id, e.first_name, e.last_name,
                 COALESCE(e.cnps_number, '') AS cnps_number,
                 TO_CHAR(e.birth_date, 'YYYY-MM-DD') AS birth_date,
                 TO_CHAR(e.hire_date,  'YYYY-MM-DD') AS hire_date,
                 TO_CHAR(e.exit_date,  'YYYY-MM-DD') AS exit_date,
                 ps.period_id::text AS period_id, pp.status AS period_status, ps.month,
                 COALESCE(ps.gross_salary, 0)::text   AS gross_salary,
                 COALESCE(ps.total_cnps_sal, 0)::text AS total_cnps_sal,
                 COALESCE(ps.its, 0)::text            AS its,
                 ps.lines
            FROM "${schema}".pay_slips ps
            JOIN "${schema}".employees e ON e.id = ps.employee_id
            LEFT JOIN "${schema}".pay_periods pp ON pp.id = ps.period_id
           WHERE ps.month = ANY($1::text[])${withEntityFilter ? ' AND ps.legal_entity_id = $2' : ''}
           ORDER BY e.last_name, e.first_name, e.id, ps.month`
}

const toInt = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseInt(v, 10) : 0
  return Number.isFinite(n) ? Math.round(n) : 0
}

interface SlipLine { code: string; base: number; amount: number }

function parseLines(raw: unknown): SlipLine[] {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) } catch { return [] }
  }
  if (!Array.isArray(value)) return []
  const out: SlipLine[] = []
  for (const l of value) {
    if (l === null || typeof l !== 'object') continue
    const o = l as { code?: unknown; base?: unknown; amount?: unknown }
    const code = typeof o.code === 'string' ? o.code : typeof o.code === 'number' ? String(o.code) : null
    if (code === null) continue
    const base = typeof o.base === 'number' ? o.base : Number.NaN
    const amount = typeof o.amount === 'number' ? o.amount : 0
    out.push({ code, base, amount })
  }
  return out
}

/** Plafond ≤ 0 = pas de plafond (BEN, MLI… — même règle que le moteur). */
const ceiling = (p: number): number => (p > 0 ? p : Infinity)

/** AAAA-MM-JJ → JJ/MM/AAAA ('' si absente ou illisible). */
export function frDate(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '')
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ''
}

interface EmployeeAcc {
  employee_id: string
  first_name: string
  last_name: string
  cnps_number: string
  birth_date: string | null
  hire_date: string | null
  exit_date: string | null
  months: Set<string>
  brut: number
  amPfAt: number
  retraite: number
  recalculated: number
  branches: Set<string>
  cnpsSal: number
  its: number
}

/**
 * Agrège les bulletins d'un exercice en lignes DISA EN-GIC-11.
 * Seuls les bulletins des périodes CLÔTURÉES comptent : une période ouverte
 * n'est pas définitive et ne doit pas être déclarée.
 */
export function aggregateDisa(
  slips: readonly DisaSlipInput[], pack: LegislationPack, atRate: number, year: number,
): DisaAggregate {
  const yearPrefix = `${year}-`
  const unclosedPeriods = new Set<string>()
  const unclosedMonths = new Set<string>()
  const byEmployee = new Map<string, EmployeeAcc>()

  for (const s of slips) {
    if (!s.month.startsWith(yearPrefix)) continue
    if (s.period_status !== 'closed') {
      unclosedPeriods.add(s.period_id ?? `sans-periode:${s.month}`)
      unclosedMonths.add(s.month)
      continue
    }
    let acc = byEmployee.get(s.employee_id)
    if (!acc) {
      acc = {
        employee_id: s.employee_id,
        first_name: s.first_name ?? '', last_name: s.last_name ?? '',
        cnps_number: (s.cnps_number ?? '').trim(),
        birth_date: s.birth_date, hire_date: s.hire_date, exit_date: s.exit_date,
        months: new Set(), brut: 0, amPfAt: 0, retraite: 0, recalculated: 0,
        branches: new Set(), cnpsSal: 0, its: 0,
      }
      byEmployee.set(s.employee_id, acc)
    }
    const gross = toInt(s.gross_salary)
    const grossForBase = Math.max(0, gross)
    const lines = parseLines(s.lines)
    const find = (code: string) => lines.find((l) => l.code === code)
    const l2000 = find('2000')
    const l3100 = find('3100')
    const hasRetraite = l2000 !== undefined && Number.isFinite(l2000.base)
    const hasAmPfAt = l3100 !== undefined && Number.isFinite(l3100.base)

    const retraite = hasRetraite ? Math.round(l2000.base) : Math.min(grossForBase, ceiling(pack.plafondCnpsRetraite))
    const amPfAt = hasAmPfAt ? Math.round(l3100.base) : Math.min(grossForBase, ceiling(pack.plafondCnpsAtPf))

    if (!hasRetraite || !hasAmPfAt) acc.recalculated += 1

    // Branches cotisées : lignes non nulles du bulletin, sinon taux du pack.
    if (hasAmPfAt) {
      if ((find('3100')?.amount ?? 0) > 0) acc.branches.add('1')
      if ((find('3300')?.amount ?? 0) > 0) acc.branches.add('2')
      if ((find('3200')?.amount ?? 0) > 0) acc.branches.add('4')
    } else if (amPfAt > 0) {
      if (pack.tauxCotisationPfPatronal > 0) acc.branches.add('1')
      if (atRate > 0) acc.branches.add('2')
      if (pack.tauxCotisationMaternitePatronal > 0) acc.branches.add('4')
    }
    if (hasRetraite) {
      if ((l2000.amount ?? 0) > 0 || (find('3000')?.amount ?? 0) > 0) acc.branches.add('3')
    } else if (retraite > 0 && (pack.tauxCotisationRetraiteSalarie > 0 || pack.tauxCotisationRetraitePatronal > 0)) {
      acc.branches.add('3')
    }

    acc.brut += gross
    acc.amPfAt += amPfAt
    acc.retraite += retraite
    acc.cnpsSal += toInt(s.total_cnps_sal)
    acc.its += toInt(s.its)
    acc.months.add(s.month)
  }

  const yearEnd = `${year}-12-31`
  const sorted = [...byEmployee.values()].sort((a, b) =>
    a.last_name.localeCompare(b.last_name, 'fr', { sensitivity: 'base' })
    || a.first_name.localeCompare(b.first_name, 'fr', { sensitivity: 'base' })
    || a.employee_id.localeCompare(b.employee_id))

  const rows: DisaRow[] = sorted.map((a, i) => {
    const startMonth = a.hire_date ? a.hire_date.slice(0, 7) : '0000-00'
    const endMonth = a.exit_date ? a.exit_date.slice(0, 7) : '9999-99'
    const inWindow = [...a.months].filter((m) => m >= startMonth && m <= endMonth).length
    const observations: string[] = []
    if (!a.cnps_number) observations.push('N° CNPS salarié manquant')
    if (!a.birth_date) observations.push('Date de naissance manquante')
    if (inWindow === 0 && a.months.size > 0) {
      observations.push('Durée = mois de paie (dates d\'embauche/départ incohérentes)')
    }
    if (a.recalculated > 0) {
      observations.push(`Assiettes recalculées sur ${a.recalculated} bulletin(s) importé(s)`)
    }
    // Départ après la clôture de l'exercice : salarié présent au 31/12 → vide.
    const departDansExercice = a.exit_date !== null && a.exit_date <= yearEnd
    return {
      format: DISA_FORMAT,
      employee_id: a.employee_id,
      numero_ordre: i + 1,
      nom: a.last_name.toUpperCase(),
      prenoms: a.first_name,
      cnps_number: a.cnps_number,
      annee_naissance: a.birth_date ? a.birth_date.slice(0, 4) : '',
      date_embauche: frDate(a.hire_date),
      date_depart: departDansExercice ? frDate(a.exit_date) : '',
      type_salarie: 'M',
      duree_travaillee: inWindow > 0 ? inWindow : a.months.size,
      salaire_brut_annuel: a.brut,
      salaire_soumis_am_pf_at: a.amPfAt,
      salaire_soumis_retraite: a.retraite,
      codes_branches: [...a.branches].sort().join(DISA_BRANCH_SEPARATOR),
      // « / » plutôt que « ; » : pas de guillemets dans le CSV à séparateur « ; ».
      observations: observations.join(' / '),
    }
  })

  const totals: DisaTotals = {
    effectif: rows.length,
    salaire_brut_annuel: rows.reduce((s, r) => s + r.salaire_brut_annuel, 0),
    salaire_soumis_am_pf_at: rows.reduce((s, r) => s + r.salaire_soumis_am_pf_at, 0),
    salaire_soumis_retraite: rows.reduce((s, r) => s + r.salaire_soumis_retraite, 0),
    cotisations_salariales: sorted.reduce((s, a) => s + a.cnpsSal, 0),
    its: sorted.reduce((s, a) => s + a.its, 0),
  }
  const ref = (r: DisaRow): DisaEmployeeRef => ({ employee_id: r.employee_id, nom: r.nom, prenoms: r.prenoms })
  const checks: DisaChecks = {
    missingCnps: rows.filter((r) => !r.cnps_number).map(ref),
    missingBirthDate: rows.filter((r) => !r.annee_naissance).map(ref),
  }
  return { rows, totals, unclosed: { periods: unclosedPeriods.size, months: [...unclosedMonths].sort() }, checks }
}

/** Vrai si toutes les lignes stockées ont été produites au format EN-GIC-11. */
export function isDisaFormat(data: unknown): data is DisaRow[] {
  return Array.isArray(data) && data.every((r) =>
    r !== null && typeof r === 'object' && (r as { format?: unknown }).format === DISA_FORMAT)
}

interface DisaColumn {
  key: keyof DisaRow
  csv: string
  label: string
  kind: 'text' | 'int'
}

/** Colonnes dans l'ordre du formulaire EN-GIC-11 v04. */
export const DISA_COLUMNS: readonly DisaColumn[] = [
  { key: 'numero_ordre',            csv: 'N_ORDRE',                 label: "N° d'ordre",                                     kind: 'int' },
  { key: 'nom',                     csv: 'NOM',                     label: 'Nom',                                            kind: 'text' },
  { key: 'prenoms',                 csv: 'PRENOMS',                 label: 'Prénoms',                                        kind: 'text' },
  { key: 'cnps_number',             csv: 'N_CNPS',                  label: 'N° CNPS',                                        kind: 'text' },
  { key: 'annee_naissance',         csv: 'ANNEE_NAISSANCE',         label: 'Année de naissance',                             kind: 'text' },
  { key: 'date_embauche',           csv: 'DATE_EMBAUCHE',           label: "Date d'embauche",                                kind: 'text' },
  { key: 'date_depart',             csv: 'DATE_DEPART',             label: 'Date de départ',                                 kind: 'text' },
  { key: 'type_salarie',            csv: 'TYPE_SALARIE',            label: 'Type de salarié (H/J/M)',                        kind: 'text' },
  { key: 'duree_travaillee',        csv: 'DUREE_TRAVAILLEE',        label: "Nombre d'heures, de jours ou de mois travaillés (y compris congé annuel)", kind: 'int' },
  { key: 'salaire_brut_annuel',     csv: 'SALAIRE_BRUT_ANNUEL',     label: 'Salaires bruts annuels non plafonnés',           kind: 'int' },
  { key: 'salaire_soumis_am_pf_at', csv: 'SALAIRE_SOUMIS_AM_PF_AT', label: 'Salaires annuels soumis AM/PF/AT',               kind: 'int' },
  { key: 'salaire_soumis_retraite', csv: 'SALAIRE_SOUMIS_RETRAITE', label: 'Salaires annuels soumis retraite',               kind: 'int' },
  { key: 'codes_branches',          csv: 'BRANCHES_COTISEES',       label: 'Cotise au titre de (1=PF 2=AT 3=AV 4=AM)',       kind: 'text' },
  { key: 'observations',            csv: 'OBSERVATIONS',            label: 'Observations',                                   kind: 'text' },
]

/**
 * CSV « données seules » : une ligne d'en-tête puis une ligne par salarié.
 * Ni préambule, ni ligne de total (fichier importable). Séparateur `;`, CRLF,
 * champs neutralisés contre l'injection de formule (OWASP A03).
 */
export function buildDisaCsv(rows: readonly DisaRow[]): string {
  const header = DISA_COLUMNS.map((c) => c.csv).join(';')
  const lines = rows.map((r) => DISA_COLUMNS.map((c) => encodeField(r[c.key], ';')).join(';'))
  return [header, ...lines].join('\r\n')
}

export interface DisaEmployer {
  name: string
  cnpsNumber: string
  year: number
  generatedAt?: Date
}

/**
 * Classeur Excel non protégé : feuille « DISA » = en-tête unique + données
 * (importable), feuille « Récapitulatif » = employeur, exercice, effectif et
 * totaux des trois colonnes de salaires (pied de page du formulaire).
 */
export async function buildDisaXlsx(rows: readonly DisaRow[], employer: DisaEmployer): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'NexusRH'
  const ws = wb.addWorksheet('DISA')
  ws.columns = DISA_COLUMNS.map((c) => ({
    header: c.label, key: c.key,
    width: Math.min(Math.max(c.label.length + 2, 12), 40),
    style: c.kind === 'int' ? { numFmt: '0' } : { numFmt: '@' },
  }))
  ws.getRow(1).font = { bold: true }
  for (const r of rows) {
    ws.addRow(DISA_COLUMNS.map((c) => (c.kind === 'int' ? Number(r[c.key]) : sanitizeCsvField(r[c.key]))))
  }

  const totals = {
    brut: rows.reduce((s, r) => s + r.salaire_brut_annuel, 0),
    amPfAt: rows.reduce((s, r) => s + r.salaire_soumis_am_pf_at, 0),
    retraite: rows.reduce((s, r) => s + r.salaire_soumis_retraite, 0),
  }
  const recap = wb.addWorksheet('Récapitulatif')
  recap.columns = [{ width: 48 }, { width: 28 }]
  const recapRows: Array<[string, string | number]> = [
    ['Déclaration', 'DISA — formulaire CNPS EN-GIC-11 v04'],
    ['Raison sociale', sanitizeCsvField(employer.name)],
    ['N° CNPS employeur', sanitizeCsvField(employer.cnpsNumber)],
    ['Exercice', employer.year],
    ['Effectif total', rows.length],
    ['Total salaires bruts annuels non plafonnés', totals.brut],
    ['Total salaires annuels soumis AM/PF/AT', totals.amPfAt],
    ['Total salaires annuels soumis retraite', totals.retraite],
    ['Échéance de dépôt', `31/03/${employer.year + 1}`],
    ['Pièce à joindre', 'DASC signée et cachetée (non produite par NexusRH)'],
    ['Date de génération', frDate((employer.generatedAt ?? new Date()).toISOString())],
  ]
  for (const [k, v] of recapRows) {
    const row = recap.addRow([k, v])
    row.getCell(1).font = { bold: true }
    if (typeof v === 'number') row.getCell(2).numFmt = '0'
  }

  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf as ArrayBuffer)
}
