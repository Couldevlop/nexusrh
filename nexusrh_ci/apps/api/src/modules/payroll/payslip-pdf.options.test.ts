/**
 * Bulletin PDF — réglages de présentation : colonnes, styles, taille du texte,
 * intitulés, congés séparés, signature. Aucun réglage ne doit faire se chevaucher
 * deux textes, sortir de la feuille, ni changer un montant.
 */
import { describe, it, expect } from 'vitest'
import { inflateSync } from 'node:zlib'
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, StandardFonts } from 'pdf-lib'
import { renderPayslipPdf, type PayslipPdfData, type PayslipPdfLine, type PayslipTemplateConfig } from './payslip-pdf.js'
import { PAYSLIP_COLUMNS, toPayslipTemplate, withMandatoryColumns } from './payslip-template.service.js'
import { payslipLineCatalog } from './payslip-line-catalog.js'
import { calculatePayrollCI } from '../../services/payroll-engine-ci.js'
import { LEGISLATION_PACKS } from '../../services/legislation-packs.js'

interface Box { text: string; x: number; y: number; right: number; size: number }

/** Polices mesurées une seule fois. */
const fonts = PDFDocument.create().then(async (d) => ({
  regular: await d.embedFont(StandardFonts.Helvetica), bold: await d.embedFont(StandardFonts.HelveticaBold),
}))

/** Textes de chaque page avec leur largeur réelle ; + contenu brut (tracés). */
async function read(bytes: Uint8Array): Promise<Array<{ boxes: Box[]; raw: string }>> {
  const f = await fonts
  const doc = await PDFDocument.load(bytes)
  return doc.getPages().map((p) => {
    const contents = p.node.Contents()
    const items = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : []
    const raw = items.map((it) => {
      const s = it instanceof PDFRef ? doc.context.lookup(it) : it
      return s instanceof PDFRawStream ? inflateSync(Buffer.from(s.contents)).toString('latin1') : ''
    }).join('\n')
    const boxes: Box[] = []
    for (const m of raw.matchAll(/\/Helvetica(-Bold)?-\d+ ([\d.]+) Tf[\s\S]*?1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm\s+<([0-9A-Fa-f]*)>\s*Tj/g)) {
      const text = Buffer.from(m[5]!, 'hex').toString('latin1')
      const size = Number(m[2]), x = Number(m[3])
      boxes.push({ text, x, y: Number(m[4]), size, right: x + (m[1] ? f.bold : f.regular).widthOfTextAtSize(text, size) })
    }
    return { boxes, raw }
  })
}

const LINES: PayslipPdfLine[] = [
  { code: '1000', label: 'Salaire de base', type: 'earning', base: 4000000, amount: 4000000 },
  { code: '1010', label: 'Retenue absences injustifiées (2 j)', type: 'earning', base: 4000000, amount: -307692, quantity: { value: 2, unit: 'day' } },
  { code: 'PRIME_EXC1', label: 'Prime exceptionnelle de fin de projet international', type: 'earning', base: 3692308, amount: 1250000 },
  { code: '2000', label: 'CNPS Retraite salarié (6.3%)', type: 'employee_contribution', base: 3375000, amount: 212625, rate: 0.063 },
  { code: '2100', label: 'ITS', type: 'employee_contribution', base: 4942308, amount: 1011846 },
  { code: '3000', label: 'CNPS Retraite patronal (7.7%)', type: 'employer_contribution', base: 3375000, amount: 259875, rate: 0.077 },
  { code: '3200', label: 'CNPS Assurance maternité (0.75%)', type: 'employer_contribution', base: 75000, amount: 562, rate: 0.0075 },
  { code: '3400', label: 'CMU — part employeur', type: 'employer_contribution', base: 0, amount: 500 },
]
const linesOf = (n: number): PayslipPdfLine[] => Array.from({ length: n }, (_, i) => LINES[i % LINES.length]!)

const base: PayslipPdfData = {
  tenantName: 'ENTREPRISE TEST',
  employer: { cnpsNumber: 'CI-0123456', city: 'Abidjan' },
  employee: { firstName: 'Prénom', lastName: 'Fictif', hireDate: '2019-03-15' },
  month: '2026-10', lines: LINES,
  grossSalary: 4942308, totalCnpsSal: 212625, its: 1011846, totalDeductions: 1224471,
  netPayable: 3717837, employerCost: 5203245, currency: 'XOF',
  paymentMethod: 'bank_transfer', generatedAt: '2026-10-31T12:00:00Z',
  worked: { days: 28, hours: 161.78 },
  leaveBalance: { year: 2026, acquired: 22, taken: 5, remaining: 17 },
  annualCumuls: { grossSalary: 49423080, totalCnpsSal: 2126250, its: 10118460, netPayable: 37178370 },
}
const render = async (template: PayslipTemplateConfig, over: Partial<PayslipPdfData> = {}) =>
  read(await renderPayslipPdf({ ...base, ...over, template }))
const texts = (pages: Array<{ boxes: Box[] }>) => pages.flatMap((p) => p.boxes.map((b) => b.text))
/** Textes de la ligne contenant `label` (premier trouvé), de gauche à droite. */
function row(pages: Array<{ boxes: Box[] }>, label: string): string[] {
  for (const p of pages) {
    const ref = p.boxes.find((b) => b.text === label)
    if (ref) return p.boxes.filter((b) => Math.abs(b.y - ref.y) < 0.5).sort((a, b) => a.x - b.x).map((b) => b.text)
  }
  return []
}

const EXTRA_BLOCKS = [{ id: 'identity' }, { id: 'leave' }, { id: 'table' }, { id: 'recap' }, { id: 'net' },
  { id: 'employerCost' }, { id: 'payment' }, { id: 'cumuls' }, { id: 'signature' }]

/** Défauts de mise en page : hors marges, sur le pied de page, ou deux textes qui se touchent. */
function layoutDefects(boxes: Box[]): string[] {
  const out: string[] = []
  for (const [i, a] of boxes.entries()) {
    if (a.x < 35 || a.right > 595.28 - 35) out.push(`hors marges : ${a.text}`)
    if (a.y < 56 && !/^(Bulletin établi|Document généré|Page \d)/.test(a.text)) out.push(`sur le pied de page : ${a.text}`)
    for (const b of boxes.slice(i + 1)) {
      const sameBand = Math.abs(a.y - b.y) < Math.min(a.size, b.size) * 0.7
      if (sameBand && a.right > b.x && b.right > a.x) out.push(`« ${a.text} » / « ${b.text} »`)
    }
  }
  return out
}

describe('valeurs par défaut', () => {
  it('les envoyer explicitement ne change rien au dessin', async () => {
    const strip = (r: Array<{ raw: string }>) => r.map((p) => p.raw.replace(/\/Helvetica(-Bold)?-\d+/g, '/F$1'))
    const explicit = toPayslipTemplate({
      columns: null, tableStyle: 'standard', headerStyle: 'solid', logoPosition: 'left', textSize: 'normal',
      cumulsLayout: 'rows', lineLabels: {}, showBaseColumn: true, showCodeColumn: true,
    }, null)
    expect(strip(await render(explicit))).toEqual(strip(await render({})))
  })
})

describe('mise en page', () => {
  for (const textSize of ['small', 'normal', 'large'] as const) {
    for (const tableStyle of ['standard', 'striped', 'grid', 'plain'] as const) {
      it(`texte ${textSize}, tableau ${tableStyle} : ni chevauchement ni débordement`, async () => {
        for (const columns of [null, [...PAYSLIP_COLUMNS]]) {
          for (const n of [8, 25, 60]) {
            const pages = await render({
              columns, textSize, tableStyle, headerStyle: 'light', cumulsLayout: 'columns', blocks: EXTRA_BLOCKS,
              showEmployeeDetails: n > 8, showSubtotals: n > 8,
            }, {
              lines: linesOf(n), lineCumuls: new Map(LINES.map((l) => [l.code!, 48000000])),
              grossSalary: linesOf(n).filter((l) => l.type === 'earning').reduce((s, l) => s + l.amount, 0),
              totalDeductions: linesOf(n).filter((l) => l.type === 'employee_contribution').reduce((s, l) => s + l.amount, 0),
            })
            for (const { boxes } of pages) expect(layoutDefects(boxes)).toEqual([])
            const all = texts(pages)
            for (const once of ['NET À PAYER', 'Signature du salarié', 'Cumul net payé']) {
              expect(all.filter((t) => t === once), once).toHaveLength(1)
            }
          }
        }
      })
    }
  }
})

describe('colonnes', () => {
  it('suit l’ordre choisi et place chaque valeur dans sa colonne', async () => {
    const pages = await render({ columns: ['label', 'rate', 'base', 'quantity', 'gain', 'deduction', 'employer'] })
    expect(row(pages, 'Nombre')).toEqual(
      ['Rubrique (montants en XOF)', 'Taux', 'Base', 'Nombre', 'Gain', 'Retenue', 'Part patronale'])
    // Salaire de base : même nombre de jours que la mention légale.
    expect(row(pages, 'Salaire de base')).toEqual(['Salaire de base', '4 000 000', '28 j', '4 000 000'])
    expect(row(pages, 'CNPS Retraite salarié (6.3%)').slice(1)).toEqual(['6,3 %', '3 375 000', '212 625'])
    expect(row(pages, 'CNPS Assurance maternité (0.75%)').slice(1)).toEqual(['0,75 %', '75 000', '562'])
  })

  it('les lignes patronales n’apparaissent qu’avec leur colonne', async () => {
    expect(texts(await render({ columns: ['label', 'gain', 'deduction'] })).join()).not.toContain('patronal (')
    expect(texts(await render({ columns: ['label', 'gain', 'deduction', 'employer'] })).join()).toContain('patronal (')
  })

  it('ancien bulletin sans taux enregistré : colonne vide, rien n’est deviné', async () => {
    const lines = LINES.map(({ code, label, type, base: b, amount }) => ({ code, label, type, base: b, amount }))
    const pages = await render({ columns: [...PAYSLIP_COLUMNS] }, { lines })
    expect(texts(pages).filter((t) => /^\d+(,\d+)? %$/.test(t))).toEqual([])
  })

  it('libellé, gain et retenue sont toujours présents, sans doublon', () => {
    expect(withMandatoryColumns(['code', 'code', 'base'])).toEqual(['code', 'label', 'base', 'gain', 'deduction'])
    expect(withMandatoryColumns(['deduction', 'label'])).toEqual(['gain', 'deduction', 'label'])
  })

  it('net, brut et cotisations identiques quels que soient les réglages', async () => {
    const amounts = async (t: PayslipTemplateConfig) => {
      const all = await render(t)
      return ['NET À PAYER', 'Salaire brut', 'Total cotisations salariales (CNPS)', 'Total des retenues'].map((l) => row(all, l))
    }
    const ref = await amounts({})
    expect(ref[0]).toEqual(['NET À PAYER', '3 717 837 XOF'])
    expect(ref[1]).toEqual(['Salaire brut', '4 942 308 XOF'])
    for (const t of [{ columns: [...PAYSLIP_COLUMNS] }, { textSize: 'large' as const }, { lineLabels: new Map([['1000', 'Appointements']]) }]) {
      expect(await amounts(t)).toEqual(ref)
    }
  })
})

describe('intitulés', () => {
  const lineLabels = new Map([['1000', 'Appointements'], ['1010', 'Absences'], ['2000', 'Retraite'], ['constructor', 'x']])
  it('remplace l’intitulé et garde la précision chiffrée quand aucune colonne ne la porte', async () => {
    const all = texts(await render({ lineLabels }))
    expect(all).toEqual(expect.arrayContaining(['1000  Appointements', '1010  Absences (2 j)', '2000  Retraite (6.3%)']))
    const cols = texts(await render({ lineLabels, columns: [...PAYSLIP_COLUMNS] }))
    expect(cols).toEqual(expect.arrayContaining(['Appointements', 'Absences', 'Retraite', '2 j', '6,3 %']))
  })
})

describe('détails du salarié, totaux, deux parts et cumul', () => {
  const FAMILY = { maritalStatus: 'married', children: 2, parts: 3 }
  const withFamily = LINES.map((l) => (l.code === '2100' ? { ...l, family: FAMILY } : l))

  it('service et situation familiale : seulement si demandés, aucune mention perdue ni coupée', async () => {
    const employee = { ...base.employee, jobTitle: 'Responsable '.repeat(8).trim(), category: 'Cadre supérieur', cnpsNumber: '123', nni: 'CI1',
      department: 'Direction générale adjointe chargée des opérations et de la logistique internationale' }
    const off = texts(await render({}, { lines: withFamily, employee })).join('|')
    expect(off).not.toMatch(/Service :|Situation :/)
    const pages = await render({ showEmployeeDetails: true }, { lines: withFamily, employee })
    const on = texts(pages).join('|')
    for (const m of ['Service : ', 'Situation : Marié(e) · 2 enfants · 3 parts', 'NNI : CI1', 'Embauche : 15/03/2019', 'Catégorie : Cadre supérieur']) expect(on).toContain(m)
    for (const { boxes } of pages) expect(layoutDefects(boxes)).toEqual([])
    // Ancien bulletin : situation non enregistrée, donc non affichée.
    expect(texts(await render({ showEmployeeDetails: true })).join('|')).not.toContain('Situation :')
  })

  it('totaux : sous leurs lignes, frais remboursés après ; jamais un total différent des lignes', async () => {
    const lines: PayslipPdfLine[] = [...LINES, { code: '6000', label: 'Remboursement de frais', type: 'reimbursement', amount: 5000 }]
    const t: PayslipTemplateConfig = { columns: ['label', 'gain', 'deduction', 'employer'], showSubtotals: true }
    const pages = await render(t, { lines })
    expect(row(pages, 'Total brut')).toEqual(['Total brut', '4 942 308'])
    expect(row(pages, 'Total des retenues')).toEqual(['Total des retenues', '1 224 471', '260 937'])
    const order = texts(pages)
    expect(order.indexOf('Remboursement de frais')).toBeGreaterThan(order.indexOf('Total des retenues'))
    const wrong = await render(t, { lines, grossSalary: 1, totalDeductions: 1 })
    expect(texts(wrong)).not.toContain('Total brut')
    // Reste celui du récapitulatif, avec la devise.
    expect(row(wrong, 'Total des retenues')).toEqual(['Total des retenues', '-1 XOF'])
  })

  const TWO: PayslipTemplateConfig = { columns: ['label', 'base', 'rate', 'gain', 'deduction', 'employerRate', 'employer'] }
  it('réunit les deux parts d’une cotisation ; la part patronale seule garde sa ligne', async () => {
    const pages = await render(TWO)
    expect(row(pages, 'CNPS Retraite')).toEqual(['CNPS Retraite', '3 375 000', '6,3 %', '212 625', '7,7 %', '259 875'])
    expect(row(pages, 'CNPS Assurance maternité (0.75%)')).toEqual(['CNPS Assurance maternité (0.75%)', '75 000', '0,75 %', '562'])
    expect(texts(pages).join()).not.toContain('Retraite patronal')
    // Sans colonne « Taux », celui du salarié reste dans le libellé ; un intitulé choisi est respecté.
    const noRate: PayslipTemplateConfig = { columns: ['label', 'gain', 'deduction', 'employerRate', 'employer'] }
    expect(texts(await render(noRate))).toContain('CNPS Retraite (6.3%)')
    expect(texts(await render({ ...TWO, lineLabels: new Map([['2000', 'Vieillesse']]) }))).toContain('Vieillesse')
  })
  it('assiettes différentes ou ancien bulletin sans taux : deux lignes, aucun taux perdu', async () => {
    for (const lines of [
      LINES.map((l) => (l.code === '3000' ? { ...l, base: 1 } : l)),
      LINES.map(({ rate: _r, ...l }) => l),
    ]) {
      const all = texts(await render(TWO, { lines }))
      expect(all).toEqual(expect.arrayContaining(['CNPS Retraite salarié (6.3%)', 'CNPS Retraite patronal (7.7%)']))
    }
  })

  it('cumul annuel : par code, une seule fois, vide s’il est inconnu', async () => {
    const t: PayslipTemplateConfig = { columns: ['label', 'gain', 'deduction', 'cumul'] }
    const lineCumuls = new Map([['1000', 40000000], ['2000', 2126250]])
    const lines = [LINES[0]!, { ...LINES[0]!, label: 'Rappel' }, LINES[3]!, LINES[4]!]
    const pages = await render(t, { lines, lineCumuls })
    expect(row(pages, 'Salaire de base')).toEqual(['Salaire de base', '4 000 000', '40 000 000'])
    expect(row(pages, 'Rappel')).toEqual(['Rappel', '4 000 000'])
    expect(row(pages, 'CNPS Retraite salarié (6.3%)').slice(1)).toEqual(['212 625', '2 126 250'])
    expect(row(pages, 'ITS').slice(1)).toEqual(['1 011 846'])
    expect(row(await render(t, { lines }), 'Salaire de base')).toEqual(['Salaire de base', '4 000 000'])
  })
})

describe('congés et signature', () => {
  const mention = (p: Array<{ boxes: Box[] }>) => texts(p).filter((t) => t.startsWith('Congés payés'))
  it('la mention des congés reste dans le bloc identité tant que le bloc séparé n’est pas affiché', async () => {
    for (const blocks of [undefined, [{ id: 'leave', enabled: false }]]) {
      expect(mention(await render({ blocks }))).toEqual(['Congés payés 2026 : acquis 22,0 j · pris 5,0 j · restant 17,0 j'])
    }
    const separate = await render({ blocks: EXTRA_BLOCKS })
    expect(mention(separate)).toEqual(['Congés payés 2026 (jours)'])
    expect(texts(separate)).toEqual(expect.arrayContaining(['22,0', '5,0', '17,0']))
  })
  it('pas de zone de signature par défaut', async () => {
    expect(texts(await render({})).some((t) => t.startsWith('Signature'))).toBe(false)
  })
})

describe('toPayslipTemplate', () => {
  it('ignore les valeurs inconnues d’une config stockée', () => {
    const t = toPayslipTemplate({
      columns: ['gain', 'pirate', 3], tableStyle: 'x', textSize: 12, headerStyle: 'light',
      lineLabels: { 1000: '  Appointements ', 2000: '  ', 3000: 5 },
    }, null)
    expect(t.columns).toEqual(['label', 'gain', 'deduction'])
    expect([t.tableStyle, t.textSize, t.headerStyle]).toEqual([undefined, undefined, 'light'])
    expect([...t.lineLabels!]).toEqual([['1000', 'Appointements']])
    expect(toPayslipTemplate({ columns: ['pirate'] }, null).columns).toBeNull()
  })
})

describe('données du moteur', () => {
  it('tout taux affiché redonne exactement le montant, dans tous les pays', () => {
    const packs = Object.values(LEGISLATION_PACKS)
    expect(packs.length).toBeGreaterThanOrEqual(16)
    for (const legislationPack of packs) {
      for (const baseSalary of [75000, 333333, 4000000]) {
        const { lines } = calculatePayrollCI({
          baseSalary, workedDays: 22, workingDaysMonth: 22, atRate: 0.035, maritalStatus: 'single', childrenCount: 0,
          variableElements: {}, legislationPack,
        })
        const rated = lines.filter((l) => l.rate !== undefined)
        expect(rated.length).toBeGreaterThanOrEqual(4)
        for (const l of rated) expect(l.amount, `${legislationPack.code} ${l.code}`).toBe(Math.floor(l.base * l.rate!))
      }
    }
  })

  it('les totaux du tableau sont ceux du moteur, et la situation retenue est posée sur la ligne d’impôt', () => {
    for (const legislationPack of Object.values(LEGISLATION_PACKS)) {
      const r = calculatePayrollCI({
        baseSalary: 450000, workedDays: 20, workingDaysMonth: 22, atRate: 0.02, maritalStatus: 'married', childrenCount: 2,
        variableElements: { PRIME_TRANSPORT: 30000, PRIME_RENDEMENT: 50000, AVANTAGE_NATURE: 20000, HEURES_SUPP_NORM: 15000, AVANCE: 10000 },
        absence: { type: 'maladie_sans_at', absenceDays: 2 },
        attendanceDeductions: { absenceDays: 1, absenceAmount: 15000, lateMinutes: 30, latenessAmount: 2000, suspendAttendanceBonus: false },
        expenseReimbursement: 12000, legislationPack,
      })
      const total = (...types: string[]) => r.lines.filter((l) => types.includes(l.type)).reduce((s, l) => s + l.amount, 0)
      expect(total('earning'), legislationPack.code).toBe(r.grossSalary)
      expect(total('deduction', 'employee_contribution'), legislationPack.code).toBe(r.totalDeductions)
      const family = r.lines.filter((l) => l.family)
      expect(family.map((l) => l.code)).toEqual(['2100'])
      expect(family[0]!.family).toMatchObject({ maritalStatus: 'married', children: 2 })
      expect(family[0]!.family!.parts).toBe(r.partsFiscales)
    }
  })

  it('catalogue des rubriques : codes uniques, intitulés sans valeur fictive, rubriques du client incluses', () => {
    const c = payslipLineCatalog(null, [{ code: 'PRIME_X', label: 'Prime maison' }, { code: '1000', label: 'doublon' }])
    const codes = c.map((l) => l.code)
    expect(new Set(codes).size).toBe(codes.length)
    expect(codes).toEqual(expect.arrayContaining(['1000', '1010', '1100', '1700', '1800', '1900', '1630', '2000', '3300', '6000', 'PRIME_X']))
    expect(c.find((l) => l.code === '1000')?.label).toBe('Salaire de base')
    expect(c.find((l) => l.code === '2000')?.label).toBe('CNPS Retraite salarié')
    expect(c.filter((l) => /\(\d+ (j|min)\)/.test(l.label))).toEqual([])
  })
})
