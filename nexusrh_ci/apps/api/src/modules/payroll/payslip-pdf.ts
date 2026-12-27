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
import { withMandatoryBlocks, type PayslipBlock } from './payslip-template.service.js'

export interface PayslipPdfLine {
  code?:  string | null
  label:  string
  type:   'earning' | 'deduction' | 'employee_contribution' | 'employer_contribution' | 'reimbursement' | (string & {})
  base?:  number | null
  amount: number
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
}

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

function formatMoney(n: number, currency: string): string {
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(Math.round(n))
  const grouped = abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
  return `${sign}${grouped} ${currency}`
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
  page.drawRectangle({ x: 0, y: H - 70, width: W, height: 70, color: NAVY })
  page.drawRectangle({ x: 0, y: H - 70, width: 6, height: 70, color: accent })
  // Logo tenant (raster) à gauche, sinon le nom occupe la place.
  let nameX = ML
  if (logoImg) {
    const lh = 42
    const lw = Math.min(120, (logoImg.width / logoImg.height) * lh)
    page.drawImage(logoImg, { x: ML, y: H - 14 - lh, width: lw, height: lh })
    nameX = ML + lw + 12
  }
  text(data.tenantName || 'Employeur', nameX, 30, 16, { bold: true, color: WHITE })
  text('Bulletin de paie', nameX, 50, 10, { color: rgb(0xc7 / 255, 0xd2 / 255, 0xdd / 255) })
  textRight(formatMonthFr(data.month), W - MR, 34, 13, { bold: true, color: WHITE })
  textRight('Période', W - MR, 50, 9, { color: rgb(0xc7 / 255, 0xd2 / 255, 0xdd / 255) })

  // Colonnes du tableau des rubriques (constantes, indépendantes de y).
  const cLabel = ML + 6
  const cBase = ML + contentW * 0.55
  const cGain = ML + contentW * 0.78
  const cRet = W - MR - 6
  const rowH = 16
  const isDeduction = (t: string) => t === 'deduction' || t === 'employee_contribution'

  // ── Blocs (chaque fonction dessine à partir de `y` et renvoie le nouveau y) ──
  // Bloc identité : employeur + salarié
  // Mentions obligatoires (Code du travail CI) : elles vivent dans ce bloc
  // légal, toujours rendu même si la config tenant l'omet (cf. plus bas).
  function drawIdentity(start: number): number {
    const y0 = fit(start, 140)
    const colW = contentW / 2
    const boxH = 110
    const lineH = 12
    page.drawRectangle({ x: ML, y: toY(y0 + boxH), width: colW - 6, height: boxH, color: LIGHT })
    page.drawRectangle({ x: ML + colW + 6, y: toY(y0 + boxH), width: colW - 6, height: boxH, color: LIGHT })
    text('EMPLOYEUR', ML + 10, y0 + 16, 8, { bold: true, color: accent })
    text(data.tenantName || '-', ML + 10, y0 + 32, 9, { bold: true })
    const er: string[] = []
    const addr = [data.employer?.address, data.employer?.city].filter(Boolean).join(' · ')
    if (addr) er.push(addr)
    if (data.employer?.cnpsNumber) er.push(`N° ${caisseShort} employeur : ${data.employer.cnpsNumber}`)
    if (data.employer?.rccm) er.push(`RCCM : ${data.employer.rccm}`)
    if (data.employer?.dgiNumber) er.push(`N° compte contribuable (DGI) : ${data.employer.dgiNumber}`)
    er.slice(0, 6).forEach((l, i) => text(l, ML + 10, y0 + 46 + i * lineH, 8, { color: SLATE }))

    const x2 = ML + colW + 16
    text('SALARIÉ', x2, y0 + 16, 8, { bold: true, color: accent })
    text(empName || '-', x2, y0 + 32, 9, { bold: true })
    const ee: string[] = []
    if (data.employee.jobTitle) ee.push(data.employee.jobTitle)
    if (data.employee.category) ee.push(`Catégorie : ${data.employee.category}`)
    if (data.employee.cnpsNumber) ee.push(`N° ${caisseShort} : ${data.employee.cnpsNumber}`)
    if (data.employee.nni) ee.push(`NNI : ${data.employee.nni}`)
    if (data.employee.hireDate) {
      const anc = seniorityAt(data.employee.hireDate, data.month)
      ee.push(`Embauche : ${formatDateFr(data.employee.hireDate)}${anc ? ` · ancienneté ${anc}` : ''}`)
    }
    ee.slice(0, 6).forEach((l, i) => text(l, x2, y0 + 46 + i * lineH, 8, { color: SLATE }))

    let yy = y0 + boxH + 6
    const period: string[] = []
    if (data.worked) {
      period.push(`Temps de travail de la période : ${formatDays(data.worked.days)} jours · ${formatDays(data.worked.hours)} heures`)
    }
    if (data.leaveBalance) {
      const lb = data.leaveBalance
      period.push(`Congés payés ${lb.year} : acquis ${formatDays(lb.acquired)} j · pris ${formatDays(lb.taken)} j · restant ${formatDays(lb.remaining)} j`)
    }
    for (const l of period) { text(l, ML + 6, yy + 10, 8, { color: SLATE }); yy += 12 }
    return yy + 14
  }
  // Bloc tableau des rubriques
  function drawTableHead(yy: number): number {
    page.drawRectangle({ x: ML, y: toY(yy + rowH), width: contentW, height: rowH, color: NAVY })
    text('Rubrique', cLabel, yy + 11.5, 8.5, { bold: true, color: WHITE })
    if (showBase) textRight('Base', cBase, yy + 11.5, 8.5, { bold: true, color: WHITE })
    textRight('Gain', cGain, yy + 11.5, 8.5, { bold: true, color: WHITE })
    textRight('Retenue', cRet, yy + 11.5, 8.5, { bold: true, color: WHITE })
    return yy + rowH
  }
  const drawTableEnd = (yy: number) =>
    page.drawLine({ start: { x: ML, y: toY(yy) }, end: { x: W - MR, y: toY(yy) }, thickness: 0.6, color: LINE })
  function drawTable(y0: number): number {
    // Jamais un en-tête seul en bas de page.
    let yy = drawTableHead(fit(y0, rowH * 2))
    let zebra = false
    for (const l of data.lines) {
      if (l.type === 'employer_contribution') continue // patronales : récap en pied
      if (yy + rowH > bottom) {
        drawTableEnd(yy)
        yy = drawTableHead(newPage())
      }
      if (zebra) page.drawRectangle({ x: ML, y: toY(yy + rowH), width: contentW, height: rowH, color: rgb(0xfa / 255, 0xfb / 255, 0xfc / 255) })
      zebra = !zebra
      const labelTxt = showCode && l.code ? `${l.code}  ${l.label}` : l.label
      text(labelTxt.length > 52 ? labelTxt.slice(0, 51) + '…' : labelTxt, cLabel, yy + 11, 8, { color: SLATE })
      if (showBase && l.base != null && l.base > 0) textRight(formatMoney(l.base, data.currency), cBase, yy + 11, 8, { color: SLATE })
      if (isDeduction(l.type)) textRight(formatMoney(Math.abs(l.amount), data.currency), cRet, yy + 11, 8, { color: rgb(0x91 / 255, 0x20 / 255, 0x18 / 255) })
      else textRight(formatMoney(l.amount, data.currency), cGain, yy + 11, 8, { color: NAVY })
      yy += rowH
    }
    drawTableEnd(yy)
    return yy + 14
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
      text(label, cLabel, yy + 11, 9, { color: SLATE })
      textRight(formatMoney(val, data.currency), cRet, yy + 11, 9, { color: val < 0 ? rgb(0x91 / 255, 0x20 / 255, 0x18 / 255) : NAVY })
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
    const y0 = fit(start, 12)
    text(`Coût total employeur : ${formatMoney(data.employerCost, data.currency)}`, cLabel, y0 + 10, 8.5, { color: SLATE })
    return y0 + 16
  }
  function drawPayment(start: number): number {
    if (!data.paymentMethod) return start
    const y0 = fit(start, 12)
    const ref = data.paymentReference ? ` · réf. ${data.paymentReference}` : ''
    text(`Mode de paiement : ${paymentMethodLabel(data.paymentMethod)}${ref}`, cLabel, y0 + 10, 8.5, { color: SLATE })
    return y0 + 16
  }
  // Bloc cumuls annuels (YTD) — PAY-025
  function drawCumuls(y0: number): number {
    if (!data.annualCumuls) return y0
    let yy = fit(y0, 4 + 16 + 4 * 14) + 4
    const cum = data.annualCumuls
    page.drawRectangle({ x: ML, y: toY(yy + 16), width: contentW, height: 16, color: LIGHT })
    text(`Cumuls annuels ${data.month.slice(0, 4)} (à fin ${formatMonthFr(data.month)})`, cLabel, yy + 11.5, 8, { bold: true, color: NAVY })
    yy += 16
    const cumLines: Array<[string, number]> = [
      ['Cumul salaire brut', cum.grossSalary],
      [`Cumul cotisations salariales (${caisseShort})`, cum.totalCnpsSal],
      [`Cumul ${impotShort}`, cum.its],
      ['Cumul net payé', cum.netPayable],
    ]
    for (const [label, val] of cumLines) {
      text(label, cLabel, yy + 10.5, 8, { color: SLATE })
      textRight(formatMoney(val, data.currency), cRet, yy + 10.5, 8, { color: NAVY })
      yy += 14
    }
    return yy + 6
  }
  // Bloc texte libre (mention personnalisée, multi-lignes auto)
  function drawFreeText(content: string, y0: number): number {
    const clean = (content ?? '').trim()
    if (!clean) return y0
    let yy = y0
    const put = (line: string) => {
      yy = fit(yy, 12)
      text(line, cLabel, yy + 10, 8, { color: SLATE })
      yy += 12
    }
    for (const para of clean.split('\n')) {
      const words = para.split(/\s+/)
      let line = ''
      for (const w of words) {
        if ((line + ' ' + w).trim().length > 95) { put(line); line = w }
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
