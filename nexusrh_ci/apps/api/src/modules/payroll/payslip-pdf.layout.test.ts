/**
 * Bulletin PDF — mise en page : saut de page, blocs obligatoires, pied de page
 * par pays. On contrôle les POSITIONS et pas seulement la présence du texte :
 * un texte dessiné hors de la feuille reste « présent » dans le fichier.
 */
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { PDFArray, PDFDocument, PDFRawStream, PDFRef } from 'pdf-lib'
import { renderPayslipPdf, type PayslipPdfData, type PayslipPdfLine } from './payslip-pdf.js'

interface Placed { text: string; x: number; y: number }

/** Flux de contenu décompressé de chaque page, dans l'ordre. */
async function pageStreams(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes)
  return doc.getPages().map((p) => {
    const contents = p.node.Contents()
    const items = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : []
    return items.map((it) => {
      const s = it instanceof PDFRef ? doc.context.lookup(it) : it
      if (!(s instanceof PDFRawStream)) return ''
      return inflateSync(Buffer.from(s.contents)).toString('latin1')
    }).join('\n')
  })
}

/** Textes posés sur chaque page avec leur position (origine en bas à gauche). */
async function placedTexts(bytes: Uint8Array): Promise<Placed[][]> {
  return (await pageStreams(bytes)).map((s) => {
    const out: Placed[] = []
    for (const m of s.matchAll(/1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm\s+<([0-9A-Fa-f]*)>\s*Tj/g)) {
      out.push({ x: Number(m[1]), y: Number(m[2]), text: Buffer.from(m[3]!, 'hex').toString('latin1') })
    }
    return out
  })
}

const FOOT_LINE_Y = 56

function linesOf(n: number): PayslipPdfLine[] {
  return Array.from({ length: n }, (_, i) => ({
    code: String(1000 + i), label: `Rubrique ${i + 1}`,
    type: i % 3 === 2 ? 'employee_contribution' : 'earning', base: 100000 + i, amount: 1000 + i,
  }))
}

const base: PayslipPdfData = {
  tenantName: 'ENTREPRISE TEST',
  employer: { cnpsNumber: 'CI-0123456', city: 'Abidjan', rccm: 'CI-ABJ-2010-B-0045', dgiNumber: '1234567A' },
  employee: {
    firstName: 'Prénom', lastName: 'Fictif', jobTitle: 'Comptable',
    cnpsNumber: 'CI-7654321', hireDate: '2019-03-15', category: '5ème catégorie',
  },
  month: '2026-10',
  lines: linesOf(5),
  grossSalary: 300000, totalCnpsSal: 18900, its: 5000, totalDeductions: 23900,
  netPayable: 276100, employerCost: 340000, currency: 'XOF',
  paymentMethod: 'bank_transfer', paymentReference: 'REF-1', generatedAt: '2026-10-31T12:00:00Z',
  worked: { days: 28, hours: 161.78 },
  leaveBalance: { year: 2026, acquired: 22, taken: 5, remaining: 17 },
  annualCumuls: { grossSalary: 3000000, totalCnpsSal: 189000, its: 50000, netPayable: 2761000 },
}

/** Empreinte du dessin, noms de polices (suffixe aléatoire de pdf-lib) neutralisés. */
async function drawingHash(data: PayslipPdfData): Promise<string> {
  const pages = await pageStreams(await renderPayslipPdf(data))
  const s = pages.join('\n=== page ===\n').replace(/\/Helvetica(-Bold)?-\d+/g, '/F$1')
  return createHash('sha256').update(s).digest('hex').slice(0, 16)
}

describe('Bulletin PDF — rendu inchangé tant qu’il tient sur une page', () => {
  // Empreintes relevées sur le générateur AVANT l'ajout du saut de page.
  it('modèle par défaut, 5 rubriques', async () => {
    expect(await drawingHash(base)).toBe('e2b78f9f8bcef96d')
  })
  it('modèle par défaut, 17 rubriques', async () => {
    expect(await drawingHash({ ...base, lines: linesOf(17) })).toBe('b5e988f84211c7c9')
  })
  it('modèle personnalisé (couleur, colonnes, ordre, texte libre, pied de page)', async () => {
    expect(await drawingHash({
      ...base,
      template: {
        accentColor: '#1D4ED8', showBaseColumn: false, showCodeColumn: false, footerText: 'Mention maison.',
        blocks: [
          { id: 'identity' }, { id: 'freeText', text: 'Message de la direction.' }, { id: 'table' },
          { id: 'net' }, { id: 'recap' }, { id: 'cumuls', enabled: false }, { id: 'payment' },
        ],
      },
    })).toBe('783c6aca158145f6')
  })
})

describe('Bulletin PDF — saut de page', () => {
  for (const n of [5, 17, 18, 19, 20, 21, 22, 24, 25, 60, 150]) {
    it(`${n} rubriques : rien sur le pied de page ni hors de la feuille`, async () => {
      const pages = await placedTexts(await renderPayslipPdf({ ...base, lines: linesOf(n) }))
      for (const [i, texts] of pages.entries()) {
        const footer = texts.filter((t) => t.y < FOOT_LINE_Y)
        expect(footer.every((t) => /^(Bulletin établi|Document généré|Page \d+\/\d+)/.test(t.text)),
          `page ${i + 1} : ${footer.map((t) => t.text).join(' | ')}`).toBe(true)
        expect(footer.some((t) => t.text.startsWith('Bulletin établi'))).toBe(true)
        // Chaque page portant des rubriques répète l'en-tête du tableau.
        const rows = texts.filter((t) => /Rubrique \d+$/.test(t.text))
        if (rows.length) expect(texts.filter((t) => t.text === 'Rubrique')).toHaveLength(1)
        // Une page de suite dit à qui et à quel mois elle appartient.
        if (i > 0) {
          const head = texts.filter((t) => t.y > 780).map((t) => t.text).join(' ')
          expect(head).toContain('ENTREPRISE TEST')
          expect(head).toContain('Prénom Fictif')
          expect(head).toContain('octobre 2026')
        }
        const num = texts.filter((t) => /^Page \d+\/\d+$/.test(t.text)).map((t) => t.text)
        expect(num).toEqual(pages.length > 1 ? [`Page ${i + 1}/${pages.length}`] : [])
      }
      const all = pages.flat().map((t) => t.text)
      expect(all.filter((t) => t === 'NET À PAYER')).toHaveLength(1)
      expect(all.filter((t) => t.startsWith('Mode de paiement'))).toHaveLength(1)
      expect(all.filter((t) => t === 'Cumul net payé')).toHaveLength(1)
      expect(all.filter((t) => /Rubrique \d+$/.test(t))).toHaveLength(n)
    })
  }

  it('un long texte libre et une longue mention de pied de page restent dans la feuille', async () => {
    const pages = await placedTexts(await renderPayslipPdf({
      ...base,
      template: {
        footerText: 'mention '.repeat(50).trim(),
        blocks: [{ id: 'identity' }, { id: 'table' }, { id: 'recap' }, { id: 'net' },
          { id: 'freeText', text: Array.from({ length: 60 }, (_, i) => `ligne libre ${i + 1}`).join('\n') }],
      },
    }))
    expect(pages.length).toBeGreaterThan(1)
    for (const texts of pages) {
      const foot = texts.filter((t) => t.text.startsWith('mention'))
      expect(foot.length).toBeGreaterThan(1)
      const top = Math.max(...foot.map((t) => t.y))
      expect(texts.filter((t) => t.text.startsWith('ligne libre')).every((t) => t.y > top + 8)).toBe(true)
      expect(texts.every((t) => t.y > 20)).toBe(true)
      expect(foot.every((t) => t.text.length < 180)).toBe(true)
    }
    expect(pages.flat().filter((t) => t.text.startsWith('ligne libre'))).toHaveLength(60)
  })
})

describe('Bulletin PDF — blocs obligatoires', () => {
  it('tableau, récapitulatif et net présents même désactivés, omis ou en double', async () => {
    const configs = [
      [{ id: 'identity', enabled: false }, { id: 'table', enabled: false }, { id: 'recap', enabled: false }, { id: 'net', enabled: false }],
      [{ id: 'payment' }],
      [{ id: 'net' }, { id: 'net' }, { id: 'table' }, { id: 'table' }],
    ]
    for (const blocks of configs) {
      const all = (await placedTexts(await renderPayslipPdf({ ...base, template: { blocks } }))).flat().map((t) => t.text)
      for (const wanted of ['SALARIÉ', 'Rubrique', 'Salaire brut', 'NET À PAYER']) {
        expect(all.filter((t) => t === wanted), wanted).toHaveLength(1)
      }
    }
  })
})

describe('Bulletin PDF — pied de page par pays', () => {
  const footerOf = async (d: Partial<PayslipPdfData>) =>
    (await placedTexts(await renderPayslipPdf({ ...base, ...d }))).flat()
      .filter((t) => t.y < FOOT_LINE_Y).map((t) => t.text).join(' ')

  it('Côte d’Ivoire ou pays non précisé : mention historique', async () => {
    for (const country of [undefined, 'CIV']) {
      expect(await footerOf({ country })).toContain('Code du travail ivoirien et à la réglementation CNPS')
    }
  })
  it('autre pays : ni droit ivoirien ni CNPS', async () => {
    const f = await footerOf({ country: 'SEN', countryLabel: 'Sénégal', caisseLabel: 'IPRES + CSS' })
    expect(f).toContain('Sénégal')
    expect(f).toContain('IPRES')
    expect(f).not.toMatch(/ivoirien|CNPS/)
  })
  it('la mention choisie par l’entreprise reste prioritaire', async () => {
    expect(await footerOf({ country: 'SEN', template: { footerText: 'Mention maison.' } })).toContain('Mention maison.')
  })
})
