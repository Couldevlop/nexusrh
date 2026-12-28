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
            }, { lines: linesOf(n) })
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
