/**
 * Rendu PDF d'un bulletin de paie CI via pdf-lib (déjà dépendance du projet —
 * cf. services/rns-pdf.ts et modules/org-chart/org-chart-pdf.ts). Généré « from
 * scratch » (pas de template) : mise en page A4 portrait, mentions légales CI.
 *
 * pdf-lib a un repère bas-gauche → on inverse l'axe Y (toY = H - yTop).
 * La police standard Helvetica n'encode que WinAnsi : on neutralise tout
 * caractère hors plage (pdfSafe) pour éviter une exception d'encodage.
 */
import { PDFDocument, StandardFonts, rgb, type PDFPage, type PDFFont } from 'pdf-lib'
import { shortCaisseLabel, shortImpotLabel } from '../../services/payslip-labels.service.js'
import {
  withMandatoryBlocks, withMandatoryColumns, type PayslipBlock, type PayslipColumn,
  type PAYSLIP_CUMULS_LAYOUTS, type PAYSLIP_HEADER_STYLES, type PAYSLIP_LOGO_POSITIONS,
  type PAYSLIP_TABLE_STYLES, type PAYSLIP_TEXT_SIZES,
} from './payslip-template.service.js'

export interface PayslipPdfLine {
  code?:  string | null
  label:  string
  type:   'earning' | 'deduction' | 'employee_contribution' | 'employer_contribution' | 'reimbursement' | (string & {})
  base?:  number | null
  amount: number
  // Affichage seul, posés par le moteur ; absents des bulletins plus anciens.
  rate?:     number | null
  quantity?: { value: number; unit: string } | null
  // Ligne d'impôt : situation familiale retenue lors du calcul.
  family?:   { maritalStatus: string; children: number; parts?: number | null } | null
}

export interface PayslipPdfData {
  tenantName:   string
  employer?:    {
    cnpsNumber?: string | null; address?: string | null; city?: string | null
    // Mentions légales employeur : RCCM + N° de compte contribuable (DGI)
    rccm?: string | null; dgiNumber?: string | null
  }
  employee:     {
    firstName: string; lastName: string; jobTitle?: string | null
    cnpsNumber?: string | null; nni?: string | null; matricule?: string | null
    // Mentions obligatoires : date d'embauche (→ ancienneté) + catégorie / classification
    hireDate?: string | null; category?: string | null
    department?: string | null
  }
  // Temps de travail de la période (jours / heures) — mention obligatoire
  worked?:          { days: number; hours: number } | null
  // Congés payés : droits acquis / pris / restants (jours)
  leaveBalance?:    { year: number; acquired: number; taken: number; remaining: number } | null
  // Aperçu RH (constructeur de modèle) : avertissements visibles sur les
  // mentions obligatoires manquantes. JAMAIS sur l'exemplaire salarié.
  hrPreview?:       boolean
  month:        string   // YYYY-MM
  lines:        PayslipPdfLine[]
  grossSalary:  number
  totalCnpsSal: number
  its:          number
  totalDeductions: number
  netPayable:   number
  employerCost: number
  currency:     string
  paymentMethod?:    string | null
  paymentReference?: string | null
  generatedAt?:      string | null
  // Libellés locaux (multi-pays) : caisse sociale + impôt. Défaut CNPS / ITS (CI).
  caisseLabel?:      string | null   // ex: 'CNPS', 'IPRES + CSS', 'CNSS'
  impotLabel?:       string | null   // ex: 'ITS', 'IR — Impôt sur le Revenu', 'IRPP'
  // Pays du bulletin (ISO-3 + nom français) : mention légale par défaut du pied
  // de page. Absent = Côte d'Ivoire.
  country?:          string | null
  countryLabel?:     string | null
  // PAY-025 — cumuls annuels (YTD) : somme des bulletins de l'année jusqu'au mois courant
  annualCumuls?:     { grossSalary: number; totalCnpsSal: number; its: number; netPayable: number } | null
  // Cumul annuel par code de rubrique. Absent = inconnu : colonne vide.
  lineCumuls?:       ReadonlyMap<string, number> | null
  // Bulletin personnalisable à la convenance du tenant (logo, colonnes, sections, couleur)
  template?:         PayslipTemplateConfig | null
}

/**
 * Personnalisation du bulletin par tenant. Tout est optionnel : des valeurs par
 * défaut sont appliquées (rétro-compatibilité = rendu historique inchangé).
 */
export interface PayslipTemplateConfig {
  // Couleur d'accent (bandeau d'en-tête + libellés). Hex « #RRGGBB ».
  accentColor?: string | null
  // Logo raster (PNG/JPG) embarqué dans l'en-tête. Le SVG n'est pas supporté par pdf-lib.
  logo?:        { bytes: Uint8Array; mime: string } | null
  // Colonnes du tableau des rubriques (Gain/Retenue toujours affichées).
  showBaseColumn?:   boolean   // colonne « Base » (défaut true)
  showCodeColumn?:   boolean   // préfixe code rubrique dans le libellé (défaut true)
  // Sections optionnelles
  showEmployerCost?: boolean   // ligne « Coût total employeur » (défaut true)
  showAnnualCumuls?: boolean   // bloc cumuls annuels YTD (défaut true)
  // Mention légale de pied de page personnalisée (sinon mention par défaut du pays)
  footerText?:  string | null
  // Constructeur par blocs : ordre + activation. `text` porte le contenu d'un bloc
  // freeText. Si absent, ordre par défaut (identité→tableau→récap→net→…).
  blocks?:      PayslipBlock[]
  // Colonnes choisies, dans l'ordre. Absent = tableau historique (showBase/showCode).
  columns?:      PayslipColumn[] | null
  tableStyle?:   typeof PAYSLIP_TABLE_STYLES[number]
  headerStyle?:  typeof PAYSLIP_HEADER_STYLES[number]
  logoPosition?: typeof PAYSLIP_LOGO_POSITIONS[number]
  textSize?:     typeof PAYSLIP_TEXT_SIZES[number]      // tableau, totaux et mentions
  cumulsLayout?: typeof PAYSLIP_CUMULS_LAYOUTS[number]
  // Intitulé affiché par code de rubrique ; le code et les montants ne changent pas.
  lineLabels?:   ReadonlyMap<string, string>
  showEmployeeDetails?: boolean   // service et situation familiale (défaut false)
  showSubtotals?:       boolean   // total brut et total des retenues dans le tableau (défaut false)
}

const TEXT_SCALE = { small: 0.9, normal: 1, large: 1.15 } as const

const COLUMN_HEADERS: Record<PayslipColumn, string> = {
  code: 'Code', label: 'Rubrique', quantity: 'Nombre', base: 'Base', rate: 'Taux',
  gain: 'Gain', deduction: 'Retenue', employer: 'Part patronale', employerRate: 'Taux patronal', cumul: 'Cumul annuel',
}

const isDeduction = (t: string) => t === 'deduction' || t === 'employee_contribution'

function hexToRgb(hex: string | null | undefined, fallback: ReturnType<typeof rgb>): ReturnType<typeof rgb> {
  if (!hex) return fallback
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return fallback
  const n = parseInt(m[1]!, 16)
  return rgb(((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255)
}

const NAVY = rgb(0x0f / 255, 0x2a / 255, 0x44 / 255)
const ACCENT = rgb(0xe8 / 255, 0x5d / 255, 0x04 / 255)
const SLATE = rgb(0x47 / 255, 0x55 / 255, 0x69 / 255)
const LINE = rgb(0xcb / 255, 0xd5 / 255, 0xe1 / 255)
const LIGHT = rgb(0xf2 / 255, 0xf4 / 255, 0xf7 / 255)
const WHITE = rgb(1, 1, 1)
const GREEN = rgb(0x05 / 255, 0x60 / 255, 0x3a / 255)

const MONTHS_FR = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin',
  'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre',
]

function pdfSafe(s: string): string {
  // Map les caractères typographiques courants hors WinAnsi vers leur équivalent
  // ASCII (tirets, guillemets, points de suspension) avant le filtrage.
  const mapped = (s ?? '')
    .replace(/[—–]/g, '-').replace(/[''‚]/g, "'").replace(/[""„]/g, '"').replace(/…/g, '...')
  let out = ''
  for (const ch of mapped) out += ch.charCodeAt(0) <= 0xff ? ch : '?'
  return out
}

function formatMonthFr(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month)
  if (!m) return month
  const idx = parseInt(m[2]!, 10) - 1
  return `${MONTHS_FR[idx] ?? m[2]} ${m[1]}`
}

/** Libellé lisible du mode de paiement (les bulletins stockent un code brut). */
export function paymentMethodLabel(raw: string | null | undefined): string {
  if (!raw) return ''
  const LABELS: Record<string, string> = {
    mobile_money: 'Mobile Money', bank_transfer: 'Virement bancaire', virement: 'Virement bancaire',
    wave: 'Wave', mtn: 'MTN MoMo', mtn_momo: 'MTN MoMo', momo: 'MTN MoMo',
    orange: 'Orange Money', orange_money: 'Orange Money', cofina: 'COFINA',
    cash: 'Espèces', especes: 'Espèces', cheque: 'Chèque',
  }
  return LABELS[raw.trim().toLowerCase()] ?? raw
}

/** JJ/MM/AAAA depuis une date ISO (AAAA-MM-JJ…), sans glissement de fuseau. */
function formatDateFr(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso
}

/** Ancienneté à la fin de la période de paie : « X an(s) Y mois ». */
function seniorityAt(hireDate: string, month: string): string | null {
  const h = /^(\d{4})-(\d{2})-(\d{2})/.exec(hireDate)
  const p = /^(\d{4})-(\d{2})$/.exec(month)
  if (!h || !p) return null
  const [hy, hm, hd] = [Number(h[1]), Number(h[2]), Number(h[3])]
  const [py, pm] = [Number(p[1]), Number(p[2])]
  const lastDay = new Date(Date.UTC(py, pm, 0)).getUTCDate()
  let months = (py - hy) * 12 + (pm - hm) - (lastDay < hd ? 1 : 0)
  if (months < 0) months = 0
  const y = Math.floor(months / 12)
  const mo = months % 12
  return `${y} an${y > 1 ? 's' : ''} ${mo} mois`
}

/** Jours / heures avec une décimale, séparateur français, espaces ASCII (WinAnsi). */
function formatDays(n: number): string {
  return (Math.round(n * 10) / 10).toFixed(1).replace('.', ',')
}

function formatAmount(n: number): string {
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(Math.round(n))
  return `${sign}${abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}`
}

function formatMoney(n: number, currency: string): string {
  return `${formatAmount(n)} ${currency}`
}

function formatNumber(n: number): string {
  return String(Math.round(n * 100) / 100).replace('.', ',')
}

/** 0.063 → « 6,3 % », 0.0075 → « 0,75 % ». */
function formatRate(rate: number): string {
  return `${String(Math.round(rate * 1e5) / 1e3).replace('.', ',')} %`
}

const UNIT_LABELS: Record<string, string> = { day: 'j', minute: 'min' }

const MARITAL_LABELS: Record<string, string> = {
  single: 'Célibataire', married: 'Marié(e)', divorced: 'Divorcé(e)', widowed: 'Veuf / veuve', cohabiting: 'Concubinage',
}

/** « Marié(e) · 2 enfants · 3 parts », telle que retenue pour l'impôt du bulletin ; null si non enregistrée. */
function familyText(lines: readonly PayslipPdfLine[]): string | null {
  const f = lines.find((l) => l.family)?.family
  if (!f) return null
  const out = [MARITAL_LABELS[f.maritalStatus] ?? f.maritalStatus]
  if (f.children > 0) out.push(`${f.children} enfant${f.children > 1 ? 's' : ''}`)
  if (f.parts != null) out.push(`${formatNumber(f.parts)} part${f.parts >= 2 ? 's' : ''}`)
  return out.join(' · ')
}

/** Cotisation salariale → part patronale de la même cotisation (codes du moteur). */
const EMPLOYER_SHARE: Record<string, string> = { '2000': '3000', '2200': '3400', '4000': '4100' }
const PERCENT = /\s*\([\d.,]+\s*%\)\s*$/

interface TableRow { line: PayslipPdfLine; employer?: PayslipPdfLine }

/**
 * Une ligne de tableau par rubrique. `twoSided` réunit les parts salariale et
 * patronale d'une même cotisation, seulement si l'assiette est la même et si
 * aucun taux inscrit dans le seul libellé patronal (anciens bulletins) n'est perdu.
 */
function tableRows(lines: readonly PayslipPdfLine[], twoSided: boolean): TableRow[] {
  if (!twoSided) return lines.map((line) => ({ line }))
  const merged = new Set<PayslipPdfLine>()
  const rows = lines.map((line): TableRow => {
    const code = line.type === 'employee_contribution' && line.code ? EMPLOYER_SHARE[line.code] : undefined
    const employer = code && lines.find((l) => l.code === code && l.type === 'employer_contribution' && !merged.has(l)
      && (l.base ?? 0) === (line.base ?? 0) && (l.rate != null || !PERCENT.test(l.label)))
    if (!employer) return { line }
    merged.add(employer)
    return { line, employer }
  })
  return rows.filter((r) => !merged.has(r.line))
}

/** Contenu d'une cellule du tableau à colonnes choisies ('' = vide). */
function cellText(col: PayslipColumn, { line: l, employer: other }: TableRow, workedDays: number | null, twoSided: boolean): string {
  const employer = l.type === 'employer_contribution'
  const share = employer ? l : other
  switch (col) {
    case 'code': return l.code ?? ''
    case 'label': case 'cumul': return ''   // calculés par le tableau
    case 'quantity':
      if (l.quantity) return `${formatNumber(l.quantity.value)} ${UNIT_LABELS[l.quantity.unit] ?? ''}`.trim()
      // Salaire de base : même nombre de jours que la mention « Temps de travail ».
      return l.code === '1000' && workedDays != null ? `${formatNumber(workedDays)} j` : ''
    case 'base': return l.base != null && l.base > 0 ? formatAmount(l.base) : ''
    case 'employerRate': return share?.rate != null && share.rate > 0 ? formatRate(share.rate) : ''
    case 'rate': return !(twoSided && employer) && l.rate != null && l.rate > 0 ? formatRate(l.rate) : ''
    case 'gain': return !employer && !isDeduction(l.type) ? formatAmount(l.amount) : ''
    case 'deduction': return !employer && isDeduction(l.type) ? formatAmount(Math.abs(l.amount)) : ''
    case 'employer': return share ? formatAmount(share.amount) : ''
  }
}

/**
 * Intitulé affiché. Un intitulé renommé garde la précision chiffrée d'origine
 * (« (2 j) », « (6.3%) ») si aucune colonne affichée ne la porte.
 */
function lineLabel(l: PayslipPdfLine, labels: ReadonlyMap<string, string> | undefined, columns: readonly PayslipColumn[]): string {
  const custom = l.code ? labels?.get(l.code) : undefined
  if (!custom) return l.label
  const detail = /\([^()]*\d[^()]*\)\s*$/.exec(l.label)?.[0].trim()
  const shown = (l.quantity && columns.includes('quantity')) || (l.rate && columns.includes('rate'))
  return detail && !shown ? `${custom} ${detail}` : custom
}

/** Libellé d'une cotisation à deux parts : « CNPS Retraite salarié (6.3%) » → « CNPS Retraite ». */
function twoSidedLabel(l: PayslipPdfLine, labels: ReadonlyMap<string, string> | undefined, columns: readonly PayslipColumn[]): string {
  const label = lineLabel(l, labels, columns)
  if (label !== l.label) return label
  const name = label.replace(/\s+(?:—\s*part\s+)?salarié(?=\s|$)/, '')
  return l.rate && columns.includes('rate') ? name.replace(PERCENT, '') : name
}

/**
 * Mention légale par défaut. Hors Côte d'Ivoire : phrase neutre construite avec
 * les libellés du pack, sans citer un texte de loi que le pack ne porte pas.
 */
function defaultFooter(data: PayslipPdfData, caisseShort: string): string {
  const legal = !data.country || data.country === 'CIV'
    ? 'Bulletin établi conformément au Code du travail ivoirien et à la réglementation CNPS. '
    : `Bulletin établi conformément à la réglementation du travail et de sécurité sociale (${caisseShort})`
      + ` en vigueur${data.countryLabel ? ` : ${data.countryLabel}` : ''}. `
  return `${legal}À conserver sans limitation de durée.`
}

/** Découpe un texte (déjà passé par pdfSafe) en lignes tenant dans `maxW`. */
function wrapText(s: string, font: PDFFont, size: number, maxW: number): string[] {
  const fits = (t: string) => font.widthOfTextAtSize(t, size) <= maxW
  const lines: string[] = []
  let line = ''
  for (let word of s.trim().split(/\s+/)) {
    if (line && fits(`${line} ${word}`)) { line = `${line} ${word}`; continue }
    if (line) lines.push(line)
    // Mot plus large que la feuille : coupé.
    while (word.length > 1 && !fits(word)) {
      let n = word.length - 1
      while (n > 1 && !fits(word.slice(0, n))) n--
      lines.push(word.slice(0, n))
      word = word.slice(n)
    }
    line = word
  }
  if (line) lines.push(line)
  return lines
}

export async function renderPayslipPdf(data: PayslipPdfData): Promise<Uint8Array> {
  const W = 595.28, H = 841.89 // A4 portrait
  const doc = await PDFDocument.create()
  // Page courante : les fonctions de dessin écrivent dessus, `newPage` en change.
  let page: PDFPage = doc.addPage([W, H])
  const font: PDFFont = await doc.embedFont(StandardFonts.Helvetica)
  const fontBold: PDFFont = await doc.embedFont(StandardFonts.HelveticaBold)

  const ML = 36, MR = 36
  const contentW = W - ML - MR
  const toY = (yTop: number) => H - yTop

  // Personnalisation tenant (valeurs par défaut = rendu historique).
  const cfg = data.template ?? {}
  const accent = hexToRgb(cfg.accentColor, ACCENT)
  const showBase = cfg.showBaseColumn !== false
  const showCode = cfg.showCodeColumn !== false
  const ts = TEXT_SCALE[cfg.textSize ?? 'normal']
  const tableStyle = cfg.tableStyle ?? 'standard'
  const lightHeader = cfg.headerStyle === 'light'
  // Libellés locaux (multi-pays) ; version courte pour les champs compacts.
  const caisse = data.caisseLabel || 'CNPS'
  const caisseShort = shortCaisseLabel(caisse)
  const impotLbl = data.impotLabel || 'ITS'
  const impotShort = shortImpotLabel(impotLbl)
  let logoImg: Awaited<ReturnType<typeof doc.embedPng>> | null = null
  if (cfg.logo?.bytes?.length) {
    try {
      logoImg = /jpe?g/i.test(cfg.logo.mime)
        ? await doc.embedJpg(cfg.logo.bytes)
        : await doc.embedPng(cfg.logo.bytes)
    } catch { logoImg = null } // logo illisible/SVG → repli sur le nom
  }

  const text = (s: string, x: number, yTop: number, size: number, opts?: { bold?: boolean; color?: ReturnType<typeof rgb> }) => {
    page.drawText(pdfSafe(s), { x, y: toY(yTop), size, font: opts?.bold ? fontBold : font, color: opts?.color ?? NAVY })
  }
  const textRight = (s: string, xRight: number, yTop: number, size: number, opts?: { bold?: boolean; color?: ReturnType<typeof rgb> }) => {
    const f = opts?.bold ? fontBold : font
    const w = f.widthOfTextAtSize(pdfSafe(s), size)
    page.drawText(pdfSafe(s), { x: xRight - w, y: toY(yTop), size, font: f, color: opts?.color ?? NAVY })
  }

  // ── Pied de page et saut de page ──────────────────────────────────────────
  const empName = `${data.employee.firstName ?? ''} ${data.employee.lastName ?? ''}`.trim()
  const footY = 40
  const footLineH = 9
  const footLines = wrapText(pdfSafe(cfg.footerText?.trim() || defaultFooter(data, caisseShort)), font, 7, contentW)
  const footRuleY = footY + 16 + (footLines.length - 1) * footLineH
  // Limite basse du contenu (repère haut-gauche), juste au-dessus du filet.
  const bottom = H - footRuleY - 4

  /** Page de suite : rappelle l'employeur, le salarié et le mois. Renvoie le y de départ. */
  function newPage(): number {
    page = doc.addPage([W, H])
    const right = `Bulletin de paie (suite) · ${formatMonthFr(data.month)}`
    const leftW = contentW - fontBold.widthOfTextAtSize(pdfSafe(right), 9) - 12
    text(wrapText(pdfSafe(data.tenantName || 'Employeur'), fontBold, 9, leftW)[0] ?? '', ML, 30, 9, { bold: true })
    textRight(right, W - MR, 30, 9, { bold: true })
    text(empName || '-', ML, 43, 9, { color: SLATE })
    page.drawLine({ start: { x: ML, y: toY(51) }, end: { x: W - MR, y: toY(51) }, thickness: 0.6, color: accent })
    return 64
  }
  /** Passe à la page suivante si un élément de hauteur `h` ne tient plus. */
  const fit = (y0: number, h: number): number => (y0 + h > bottom ? newPage() : y0)

  // ── En-tête ───────────────────────────────────────────────────────────────
  if (lightHeader) {
    page.drawRectangle({ x: ML, y: H - 70, width: contentW, height: 2, color: accent })
  } else {
    page.drawRectangle({ x: 0, y: H - 70, width: W, height: 70, color: NAVY })
    page.drawRectangle({ x: 0, y: H - 70, width: 6, height: 70, color: accent })
  }
  const headColor = lightHeader ? NAVY : WHITE
  const headSubColor = lightHeader ? SLATE : rgb(0xc7 / 255, 0xd2 / 255, 0xdd / 255)
  // Logo tenant (raster) à gauche, sinon le nom occupe la place.
  let nameX = ML
  let periodRight = W - MR
  if (logoImg) {
    const lh = 42
    const lw = Math.min(120, (logoImg.width / logoImg.height) * lh)
    const right = cfg.logoPosition === 'right'
    page.drawImage(logoImg, { x: right ? W - MR - lw : ML, y: H - 14 - lh, width: lw, height: lh })
    if (right) periodRight -= lw + 12
    else nameX = ML + lw + 12
  }
  text(data.tenantName || 'Employeur', nameX, 30, 16, { bold: true, color: headColor })
  text('Bulletin de paie', nameX, 50, 10, { color: headSubColor })
  textRight(formatMonthFr(data.month), periodRight, 34, 13, { bold: true, color: headColor })
  textRight('Période', periodRight, 50, 9, { color: headSubColor })

  // Colonnes du tableau des rubriques (constantes, indépendantes de y).
  const cLabel = ML + 6
  const cBase = ML + contentW * 0.55
  const cGain = ML + contentW * 0.78
  const cRet = W - MR - 6
  const rowH = 16 * ts

  // ── Blocs (chaque fonction dessine à partir de `y` et renvoie le nouveau y) ──
  function employerLines(): string[] {
    const er: string[] = []
    const addr = [data.employer?.address, data.employer?.city].filter(Boolean).join(' · ')
    if (addr) er.push(addr)
    if (data.employer?.cnpsNumber) er.push(`N° ${caisseShort} employeur : ${data.employer.cnpsNumber}`)
    if (data.employer?.rccm) er.push(`RCCM : ${data.employer.rccm}`)
    if (data.employer?.dgiNumber) er.push(`N° compte contribuable (DGI) : ${data.employer.dgiNumber}`)
    return er
  }
  function employeeLines(): string[] {
    const ee: string[] = []
    if (data.employee.jobTitle) ee.push(data.employee.jobTitle)
    if (cfg.showEmployeeDetails && data.employee.department) ee.push(`Service : ${data.employee.department}`)
    if (data.employee.category) ee.push(`Catégorie : ${data.employee.category}`)
    if (data.employee.cnpsNumber) ee.push(`N° ${caisseShort} : ${data.employee.cnpsNumber}`)
    if (data.employee.nni) ee.push(`NNI : ${data.employee.nni}`)
    if (data.employee.hireDate) {
      const anc = seniorityAt(data.employee.hireDate, data.month)
      ee.push(`Embauche : ${formatDateFr(data.employee.hireDate)}${anc ? ` · ancienneté ${anc}` : ''}`)
    }
    const family = cfg.showEmployeeDetails ? familyText(data.lines) : null
    if (family) ee.push(`Situation : ${family}`)
    return ee
  }
  // Bloc identité : employeur + salarié
  // Mentions obligatoires (Code du travail CI) : elles vivent dans ce bloc
  // légal, toujours rendu même si la config tenant l'omet (cf. plus bas).
  function drawIdentity(start: number): number {
    const colW = contentW / 2
    const lineH = 12
    // Avec les détails du salarié, le cadre grandit : aucune mention n'est coupée.
    const fitBox = (ls: string[]) => (cfg.showEmployeeDetails
      ? ls.flatMap((l) => wrapText(pdfSafe(l), font, 8, colW - 26)) : ls.slice(0, 6))
    const er = fitBox(employerLines())
    const ee = fitBox(employeeLines())
    const boxH = Math.max(110, 44 + Math.max(er.length, ee.length) * lineH)
    const y0 = fit(start, boxH + 30)
    page.drawRectangle({ x: ML, y: toY(y0 + boxH), width: colW - 6, height: boxH, color: LIGHT })
    page.drawRectangle({ x: ML + colW + 6, y: toY(y0 + boxH), width: colW - 6, height: boxH, color: LIGHT })
    text('EMPLOYEUR', ML + 10, y0 + 16, 8, { bold: true, color: accent })
    text(data.tenantName || '-', ML + 10, y0 + 32, 9, { bold: true })
    er.forEach((l, i) => text(l, ML + 10, y0 + 46 + i * lineH, 8, { color: SLATE }))

    const x2 = ML + colW + 16
    text('SALARIÉ', x2, y0 + 16, 8, { bold: true, color: accent })
    text(empName || '-', x2, y0 + 32, 9, { bold: true })
    ee.forEach((l, i) => text(l, x2, y0 + 46 + i * lineH, 8, { color: SLATE }))

    let yy = y0 + boxH + 6
    const period: string[] = []
    if (data.worked) {
      period.push(`Temps de travail de la période : ${formatDays(data.worked.days)} jours · ${formatDays(data.worked.hours)} heures`)
    }
    // Le bloc « Congés » séparé remplace cette mention ; elle ne disparaît jamais.
    if (data.leaveBalance && !blocks.some((b) => b.id === 'leave')) {
      const lb = data.leaveBalance
      period.push(`Congés payés ${lb.year} : acquis ${formatDays(lb.acquired)} j · pris ${formatDays(lb.taken)} j · restant ${formatDays(lb.remaining)} j`)
    }
    for (const l of period) { text(l, ML + 6, yy + 10, 8, { color: SLATE }); yy += 12 }
    return yy + 14
  }
  // Bloc tableau des rubriques
  const RED = rgb(0x91 / 255, 0x20 / 255, 0x18 / 255)
  const widthOf = (s: string, size: number, bold = false) => (bold ? fontBold : font).widthOfTextAtSize(pdfSafe(s), size)
  const drawTableEnd = (yy: number) =>
    page.drawLine({ start: { x: ML, y: toY(yy) }, end: { x: W - MR, y: toY(yy) }, thickness: 0.6, color: LINE })
  function drawHeadBand(yy: number, h: number) {
    page.drawRectangle({ x: ML, y: toY(yy + h), width: contentW, height: h, color: lightHeader ? LIGHT : NAVY })
  }
  function drawRowBand(yy: number, h: number, odd: boolean) {
    if (!odd || tableStyle === 'plain' || tableStyle === 'grid') return
    page.drawRectangle({
      x: ML, y: toY(yy + h), width: contentW, height: h,
      color: tableStyle === 'striped' ? rgb(0xe8 / 255, 0xed / 255, 0xf3 / 255) : rgb(0xfa / 255, 0xfb / 255, 0xfc / 255),
    })
  }

  // Tableau historique : quatre colonnes fixes, devise répétée dans chaque cellule.
  function drawClassicHead(yy: number): number {
    drawHeadBand(yy, rowH)
    const o = { bold: true, color: headColor }
    text('Rubrique', cLabel, yy + 11.5 * ts, 8.5 * ts, o)
    if (showBase) textRight('Base', cBase, yy + 11.5 * ts, 8.5 * ts, o)
    textRight('Gain', cGain, yy + 11.5 * ts, 8.5 * ts, o)
    textRight('Retenue', cRet, yy + 11.5 * ts, 8.5 * ts, o)
    return yy + rowH
  }
  function drawClassicTable(y0: number): number {
    // Jamais un en-tête seul en bas de page.
    let yy = drawClassicHead(fit(y0, rowH * 2))
    let odd = false
    const size = 8 * ts, off = 11 * ts
    for (const l of data.lines) {
      if (l.type === 'employer_contribution') continue // patronales : récap en pied
      if (yy + rowH > bottom) {
        drawTableEnd(yy)
        yy = drawClassicHead(newPage())
      }
      drawRowBand(yy, rowH, odd)
      odd = !odd
      const label = lineLabel(l, cfg.lineLabels, [])
      const labelTxt = showCode && l.code ? `${l.code}  ${label}` : label
      text(labelTxt.length > 52 ? labelTxt.slice(0, 51) + '…' : labelTxt, cLabel, yy + off, size, { color: SLATE })
      if (showBase && l.base != null && l.base > 0) textRight(formatMoney(l.base, data.currency), cBase, yy + off, size, { color: SLATE })
      if (isDeduction(l.type)) textRight(formatMoney(Math.abs(l.amount), data.currency), cRet, yy + off, size, { color: RED })
      else textRight(formatMoney(l.amount, data.currency), cGain, yy + off, size, { color: NAVY })
      yy += rowH
    }
    drawTableEnd(yy)
    return yy + 14
  }

  // Tableau à colonnes choisies : largeurs mesurées sur le contenu, libellé sur le reste.
  function drawColumnsTable(y0: number, columns: PayslipColumn[]): number {
    const PAD = 4
    const twoSided = columns.includes('employerRate')
    const seen = new Set<string>()
    // Cumul par code : une seule fois si la rubrique occupe plusieurs lignes.
    const cumulText = (l: PayslipPdfLine): string => {
      const total = l.code && !seen.has(l.code) ? data.lineCumuls?.get(l.code) : undefined
      if (l.code) seen.add(l.code)
      return total === undefined ? '' : formatAmount(isDeduction(l.type) ? Math.abs(total) : total)
    }
    const toCells = (row: TableRow): string[] => columns.map((c) => {
      if (c === 'label') return (row.employer ? twoSidedLabel : lineLabel)(row.line, cfg.lineLabels, columns)
      return c === 'cumul' ? cumulText(row.line) : cellText(c, row, data.worked?.days ?? null, twoSided)
    })
    const rows = tableRows(data.lines.filter((l) => l.type !== 'employer_contribution' || columns.includes('employer')), twoSided)
    const body: Array<{ cells: string[]; total?: boolean }> = []
    if (cfg.showSubtotals) {
      const isGain = (l: PayslipPdfLine) => !isDeduction(l.type) && l.type !== 'employer_contribution' && l.type !== 'reimbursement'
      const sum = (ls: PayslipPdfLine[]) => ls.reduce((s, l) => s + Math.abs(l.amount), 0)
      const subtotal = (label: string, amounts: Partial<Record<PayslipColumn, number>>) => body.push({
        total: true, cells: columns.map((c) => (c === 'label' ? label : amounts[c] === undefined ? '' : formatAmount(amounts[c]))),
      })
      const gains = rows.filter((r) => isGain(r.line))
      const withheld = rows.filter((r) => !isGain(r.line) && r.line.type !== 'reimbursement')
      const employerShares = data.lines.filter((l) => l.type === 'employer_contribution')
      // Un total qui ne serait pas celui des lignes au-dessus (ancien bulletin importé) n'est pas imprimé.
      body.push(...gains.map((r) => ({ cells: toCells(r) })))
      if (gains.length && gains.reduce((s, r) => s + r.line.amount, 0) === data.grossSalary) {
        subtotal('Total brut', { gain: data.grossSalary })
      }
      body.push(...withheld.map((r) => ({ cells: toCells(r) })))
      if (withheld.length && sum(data.lines.filter((l) => isDeduction(l.type))) === data.totalDeductions) {
        subtotal('Total des retenues', { deduction: data.totalDeductions, ...(employerShares.length ? { employer: sum(employerShares) } : {}) })
      }
      // Frais remboursés : hors brut, donc sous les totaux.
      body.push(...rows.filter((r) => r.line.type === 'reimbursement').map((r) => ({ cells: toCells(r) })))
    } else {
      body.push(...rows.map((r) => ({ cells: toCells(r) })))
    }
    const li = columns.indexOf('label')
    // Trop de colonnes pour la feuille : on réduit le texte plutôt que de déborder.
    let size = 8 * ts
    let widths: number[] = []
    for (;;) {
      widths = columns.map((c, i) => (c === 'label' ? 0
        : Math.max(widthOf(COLUMN_HEADERS[c], size, true), ...body.map((r) => widthOf(r.cells[i]!, size, r.total))) + 2 * PAD))
      widths[li] = contentW - widths.reduce((s, w) => s + w, 0)
      if (widths[li] >= 130 || size <= 5.5) break
      size -= 0.5
    }
    const lefts = widths.map((_, i) => ML + widths.slice(0, i).reduce((s, w) => s + w, 0))
    const lineH = size * 1.25
    const pad = (rowH - size) / 2
    const put = (s: string, i: number, yTop: number, o: { bold?: boolean; color: ReturnType<typeof rgb> }) => {
      if (columns[i] === 'label' || columns[i] === 'code') text(s, lefts[i]! + PAD, yTop, size, o)
      else textRight(s, lefts[i]! + widths[i]! - PAD, yTop, size, o)
    }
    const base = pad + size * 0.8
    const gridLines = (yy: number, h: number) => {
      if (tableStyle !== 'grid') return
      for (const x of [...lefts, W - MR]) {
        page.drawLine({ start: { x, y: toY(yy) }, end: { x, y: toY(yy + h) }, thickness: 0.5, color: LINE })
      }
      drawTableEnd(yy + h)
    }
    const withUnit = `Rubrique (montants en ${data.currency})`
    const labelHead = widthOf(withUnit, size, true) + 2 * PAD <= widths[li]! ? withUnit : COLUMN_HEADERS.label
    const head = (yy: number): number => {
      drawHeadBand(yy, rowH)
      columns.forEach((c, i) => put(c === 'label' ? labelHead : COLUMN_HEADERS[c], i, yy + base, { bold: true, color: headColor }))
      gridLines(yy, rowH)
      return yy + rowH
    }
    let yy = head(fit(y0, rowH * 2 + lineH))
    body.forEach(({ cells: r, total: bold = false }, n) => {
      const labelLines = wrapText(pdfSafe(r[li]!), bold ? fontBold : font, size, widths[li]! - 2 * PAD)
      const h = rowH + Math.max(0, labelLines.length - 1) * lineH
      if (yy + h > bottom) {
        drawTableEnd(yy)
        yy = head(newPage())
      }
      if (bold) page.drawRectangle({ x: ML, y: toY(yy + h), width: contentW, height: h, color: LIGHT })
      else drawRowBand(yy, h, n % 2 === 1)
      columns.forEach((c, i) => {
        if (c === 'label') labelLines.forEach((s, k) => put(s, i, yy + base + k * lineH, { bold, color: bold ? NAVY : SLATE }))
        else if (r[i]) put(r[i]!, i, yy + base, { bold, color: c === 'deduction' ? RED : c === 'gain' ? NAVY : SLATE })
      })
      gridLines(yy, h)
      yy += h
    })
    drawTableEnd(yy)
    return yy + 14
  }
  function drawTable(y0: number): number {
    if (cfg.columns?.length) return drawColumnsTable(y0, withMandatoryColumns(cfg.columns))
    // Texte agrandi, quadrillage ou sous-totaux : le tableau historique à positions fixes ne convient plus.
    if (ts > 1 || tableStyle === 'grid' || cfg.showSubtotals) {
      return drawColumnsTable(y0, [...(showCode ? ['code'] as const : []), 'label', ...(showBase ? ['base'] as const : []), 'gain', 'deduction'])
    }
    return drawClassicTable(y0)
  }
  // Bloc récapitulatif. `keepWith` : hauteur du bloc suivant à garder sur la même page.
  function drawRecap(y0: number, keepWith: number): number {
    const recap: Array<[string, number]> = [
      ['Salaire brut', data.grossSalary],
      [`Total cotisations salariales (${caisseShort})`, -data.totalCnpsSal],
      [`${impotLbl}`, -data.its],
      ['Total des retenues', -data.totalDeductions],
    ]
    // Notes de frais : hors brut, ajoutées au net à payer
    const reimbursed = data.lines.filter((l) => l.type === 'reimbursement').reduce((t, l) => t + l.amount, 0)
    if (reimbursed > 0) recap.push(['Remboursement de frais (hors brut)', reimbursed])
    let yy = fit(y0, recap.length * rowH + keepWith)
    for (const [label, val] of recap) {
      text(label, cLabel, yy + 11 * ts, 9 * ts, { color: SLATE })
      textRight(formatMoney(val, data.currency), cRet, yy + 11 * ts, 9 * ts, { color: val < 0 ? RED : NAVY })
      yy += rowH
    }
    return yy + 6
  }
  // Bloc net à payer
  const netH = 28
  function drawNet(start: number): number {
    const y0 = fit(start, netH)
    page.drawRectangle({ x: ML, y: toY(y0 + netH), width: contentW, height: netH, color: rgb(0xd1 / 255, 0xfa / 255, 0xdf / 255) })
    text('NET À PAYER', cLabel, y0 + 18.5, 11, { bold: true, color: GREEN })
    textRight(formatMoney(data.netPayable, data.currency), cRet, y0 + 18.5, 13, { bold: true, color: GREEN })
    return y0 + netH + 14
  }
  function drawEmployerCost(start: number): number {
    const y0 = fit(start, 12 * ts)
    text(`Coût total employeur : ${formatMoney(data.employerCost, data.currency)}`, cLabel, y0 + 10 * ts, 8.5 * ts, { color: SLATE })
    return y0 + 16 * ts
  }
  function drawPayment(start: number): number {
    if (!data.paymentMethod) return start
    const y0 = fit(start, 12 * ts)
    const ref = data.paymentReference ? ` · réf. ${data.paymentReference}` : ''
    text(`Mode de paiement : ${paymentMethodLabel(data.paymentMethod)}${ref}`, cLabel, y0 + 10 * ts, 8.5 * ts, { color: SLATE })
    return y0 + 16 * ts
  }
  /** Bandeau titré suivi de cases côte à côte (cumuls en colonnes, congés). */
  function drawCells(y0: number, title: string, items: Array<[string, string]>): number {
    const headH = 16 * ts, labelH = 9 * ts
    const cellW = contentW / items.length
    const labels = items.map(([l]) => wrapText(pdfSafe(l), font, 7 * ts, cellW - 12))
    const bodyH = Math.max(...labels.map((l) => l.length)) * labelH + 18 * ts
    const yy = fit(y0, 4 + headH + bodyH) + 4
    page.drawRectangle({ x: ML, y: toY(yy + headH), width: contentW, height: headH, color: LIGHT })
    text(title, cLabel, yy + 11.5 * ts, 8 * ts, { bold: true, color: NAVY })
    items.forEach(([, value], i) => {
      const x = ML + i * cellW + 6
      labels[i]!.forEach((l, k) => text(l, x, yy + headH + 10 * ts + k * labelH, 7 * ts, { color: SLATE }))
      text(value, x, yy + headH + bodyH - 5 * ts, 9 * ts, { bold: true, color: NAVY })
    })
    drawTableEnd(yy + headH + bodyH)
    return yy + headH + bodyH + 10
  }
  // Congés dans un bloc séparé (sinon : mention du bloc identité)
  function drawLeave(y0: number): number {
    const lb = data.leaveBalance
    if (!lb) return y0
    return drawCells(y0, `Congés payés ${lb.year} (jours)`, [
      ['Acquis', formatDays(lb.acquired)], ['Pris', formatDays(lb.taken)], ['Restant', formatDays(lb.remaining)],
    ])
  }
  function drawSignature(start: number): number {
    const h = 58, gap = 12
    const y0 = fit(start, h + 4) + 4
    const w = (contentW - gap) / 2
    for (const [i, label] of ["Signature et cachet de l'employeur", 'Signature du salarié'].entries()) {
      const x = ML + i * (w + gap)
      page.drawRectangle({ x, y: toY(y0 + h), width: w, height: h, borderColor: LINE, borderWidth: 0.6 })
      text(label, x + 6, y0 + 11, 8, { color: SLATE })
    }
    return y0 + h + 10
  }
  // Bloc cumuls annuels (YTD) — PAY-025
  function drawCumuls(y0: number): number {
    if (!data.annualCumuls) return y0
    const cum = data.annualCumuls
    const title = `Cumuls annuels ${data.month.slice(0, 4)} (à fin ${formatMonthFr(data.month)})`
    const cumLines: Array<[string, number]> = [
      ['Cumul salaire brut', cum.grossSalary],
      [`Cumul cotisations salariales (${caisseShort})`, cum.totalCnpsSal],
      [`Cumul ${impotShort}`, cum.its],
      ['Cumul net payé', cum.netPayable],
    ]
    if (cfg.cumulsLayout === 'columns') {
      return drawCells(y0, title, cumLines.map(([label, val]) => [label, formatMoney(val, data.currency)]))
    }
    const headH = 16 * ts, lineH = 14 * ts
    let yy = fit(y0, 4 + headH + 4 * lineH) + 4
    page.drawRectangle({ x: ML, y: toY(yy + headH), width: contentW, height: headH, color: LIGHT })
    text(title, cLabel, yy + 11.5 * ts, 8 * ts, { bold: true, color: NAVY })
    yy += headH
    for (const [label, val] of cumLines) {
      text(label, cLabel, yy + 10.5 * ts, 8 * ts, { color: SLATE })
      textRight(formatMoney(val, data.currency), cRet, yy + 10.5 * ts, 8 * ts, { color: NAVY })
      yy += lineH
    }
    return yy + 6
  }
  // Bloc texte libre (mention personnalisée, multi-lignes auto)
  function drawFreeText(content: string, y0: number): number {
    const clean = (content ?? '').trim()
    if (!clean) return y0
    let yy = y0
    const put = (line: string) => {
      yy = fit(yy, 12 * ts)
      text(line, cLabel, yy + 10 * ts, 8 * ts, { color: SLATE })
      yy += 12 * ts
    }
    for (const para of clean.split('\n')) {
      const words = para.split(/\s+/)
      let line = ''
      for (const w of words) {
        if ((line + ' ' + w).trim().length > Math.floor(95 / Math.max(1, ts))) { put(line); line = w }
        else line = line ? `${line} ${w}` : w
      }
      if (line) put(line)
    }
    return yy + 6
  }

  // Ordre des blocs : config tenant si fournie, sinon ordre par défaut. Les blocs
  // légaux obligatoires (identité, tableau, récap, net) restent présents même si
  // omis ou désactivés dans la config. `text` sur un bloc freeText = mention personnalisée.
  const DEFAULT_BLOCKS: PayslipBlock[] = [
    { id: 'identity', enabled: true },
    { id: 'table', enabled: true },
    { id: 'recap', enabled: true },
    { id: 'net', enabled: true },
    { id: 'employerCost', enabled: cfg.showEmployerCost !== false },
    { id: 'payment', enabled: true },
    { id: 'cumuls', enabled: cfg.showAnnualCumuls !== false },
  ]
  const blocks = withMandatoryBlocks(Array.isArray(cfg.blocks) && cfg.blocks.length ? cfg.blocks : DEFAULT_BLOCKS)
    .filter((b) => b.enabled !== false)

  let y = 96
  // Aperçu RH : mentions obligatoires manquantes signalées en rouge, au-dessus
  // du bulletin. Jamais imprimé sur l'exemplaire remis au salarié.
  if (data.hrPreview && !data.employer?.cnpsNumber) {
    page.drawRectangle({ x: ML, y: toY(y + 18), width: contentW, height: 18, color: rgb(0xfe / 255, 0xe2 / 255, 0xe2 / 255) })
    text(`ATTENTION (aperçu RH) : N° ${caisseShort} employeur non renseigné — mention obligatoire du bulletin (Paramètres > Général).`,
      ML + 6, y + 12.5, 7.5, { bold: true, color: rgb(0x91 / 255, 0x20 / 255, 0x18 / 255) })
    y += 26
  }
  for (const [i, blk] of blocks.entries()) {
    switch (blk.id) {
      case 'identity':     y = drawIdentity(y); break
      case 'table':        y = drawTable(y); break
      case 'recap':        y = drawRecap(y, blocks[i + 1]?.id === 'net' ? 6 + netH : 0); break
      case 'net':          y = drawNet(y); break
      case 'employerCost': y = drawEmployerCost(y); break
      case 'payment':      y = drawPayment(y); break
      case 'cumuls':       y = drawCumuls(y); break
      case 'leave':        y = drawLeave(y); break
      case 'signature':    y = drawSignature(y); break
      case 'freeText':     y = drawFreeText(blk.text ?? '', y); break
      default: break
    }
  }

  // ── Pied de page (mentions légales) ─ origine pdf-lib = bas-gauche : y bas ────
  const gen = data.generatedAt ? new Date(data.generatedAt).toLocaleDateString('fr-FR') : ''
  const pages = doc.getPages()
  for (const [i, p] of pages.entries()) {
    p.drawLine({ start: { x: ML, y: footRuleY }, end: { x: W - MR, y: footRuleY }, thickness: 0.5, color: LINE })
    footLines.forEach((l, k) =>
      p.drawText(l, { x: ML, y: footY + (footLines.length - 1 - k) * footLineH, size: 7, font, color: SLATE }))
    p.drawText(pdfSafe(`Document généré le ${gen} — NexusRH · OpenLab Consulting`),
      { x: ML, y: footY - 11, size: 7, font, color: SLATE })
    if (pages.length > 1) {
      const num = `Page ${i + 1}/${pages.length}`
      p.drawText(num, { x: W - MR - font.widthOfTextAtSize(num, 7), y: footY - 11, size: 7, font, color: SLATE })
    }
  }

  return doc.save()
}
