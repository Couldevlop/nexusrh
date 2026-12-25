/**
 * PDF de facture / d'avoir — rendu PDFKit depuis l'instantané figé.
 */
import { describe, it, expect } from 'vitest'
import type { InvoiceSnapshot } from '@nexusrhci/shared/billing-store'
import { formatFcfa, renderInvoicePdf } from './invoice-pdf.js'

const SNAPSHOT: InvoiceSnapshot = {
  seller: {
    legalName: 'OpenLab Consulting',
    legalAddress: 'Cocody, Rivièra Faya, Abidjan',
    rccm: 'CI-ABJ-2020-B-1234',
    ncc: '2012345A',
    taxMention: 'TVA non applicable',
    certificationNote: null,
    bank: { bankName: 'Banque Atlantique', accountHolder: 'OpenLab Consulting', rib: 'CI0000000000000000000000', iban: null, swift: null },
  },
  buyer: { name: 'SOTRA — Société des transports abidjanais', address: 'Abidjan' },
  planType: 'business',
  tierIndex: null,
  employeesCounted: 84,
  label: 'Abonnement Business — 84 salariés',
  periodStart: '2027-01-15',
  periodEnd: '2028-01-15',
  dueDate: '2027-01-15',
  amountFcfa: 1_234_567,
  reference: 'NX-2027-0004',
}

describe('formatFcfa', () => {
  it('entier, séparateur de milliers = espace simple U+0020, suffixe FCFA', () => {
    expect(formatFcfa(1_234_567)).toBe('1 234 567 FCFA')
    expect(formatFcfa(900_000)).toBe('900 000 FCFA')
    expect(formatFcfa(0)).toBe('0 FCFA')
    expect(formatFcfa(999)).toBe('999 FCFA')
    expect(formatFcfa(1_234_567)).not.toMatch(/[\u202F\u00A0]/)
  })

  it('arrondit à l’entier (aucune décimale affichée)', () => {
    expect(formatFcfa(1500.6)).toBe('1 501 FCFA')
  })
})

/** Texte de la page 1 et nombre de pages (extraction réelle, flux décompressés). */
async function extract(buf: Buffer): Promise<{ pages: number; text: string }> {
  const { getDocumentProxy } = await import('unpdf')
  const pdf = await getDocumentProxy(new Uint8Array(buf))
  const page = await pdf.getPage(1)
  const tc = await page.getTextContent()
  const items = tc.items as Array<{ str?: string }>
  const text = items.map(i => i.str ?? '').join('\n')
  return { pages: pdf.numPages, text }
}

describe('renderInvoicePdf — mentions obligatoires (spec § 4)', () => {
  it('numéro, date, échéance, période, offre, salariés, montant, mention fiscale, banque, consigne de référence', async () => {
    const buf = await renderInvoicePdf(SNAPSHOT, 'NX-2027-0004', 'invoice', { issuedOn: '2026-12-16' })
    const { pages, text } = await extract(buf)
    expect(pages).toBe(1)
    for (const s of [
      'OpenLab Consulting', 'RCCM : CI-ABJ-2020-B-1234', 'Compte contribuable (NCC) : 2012345A',
      'N° NX-2027-0004', 'Date : 16/12/2026', 'Échéance : 15/01/2027',
      'Période du 15/01/2027 au 15/01/2028', 'Offre : Business', 'Salariés actifs décomptés : 84',
      '1 234 567 FCFA', 'TVA non applicable', 'Banque : Banque Atlantique',
      'Indiquez la référence NX-2027-0004 dans le libellé de votre virement.',
    ]) expect(text, s).toContain(s)
    expect(text).not.toMatch(/Mobile Money|Wave|Orange Money|MTN/)
    expect(text).not.toContain('null')
  })

  it('champs à leur longueur maximale → toujours une seule page, rien de perdu', async () => {
    const long = (n: number, w: string) => Array.from({ length: Math.ceil(n / (w.length + 1)) }, () => w).join(' ').slice(0, n)
    const snap: InvoiceSnapshot = {
      ...SNAPSHOT,
      seller: {
        ...SNAPSHOT.seller,
        legalAddress: long(300, 'adresse'),
        taxMention: long(500, 'mention'),
        certificationNote: `${long(990, 'certification')} FIN-NOTE`,
      },
      buyer: { name: long(200, 'Raison sociale du client'), address: long(200, 'Adresse client') },
      label: long(200, 'Abonnement'),
    }
    const { pages, text } = await extract(await renderInvoicePdf(snap, 'NX-2027-0004', 'invoice', { issuedOn: '2026-12-16' }))
    expect(pages).toBe(1)
    expect(text).toContain('FIN-NOTE')
    expect(text).toContain('Indiquez la référence NX-2027-0004')
  })
})

describe('renderInvoicePdf', () => {
  it('vendeur OpenLab Consulting → logo en en-tête, raison sociale gardée en pied de page ; autre vendeur → texte', async () => {
    const images = (b: Buffer) => b.toString('latin1').split('/Subtype /Image').length - 1
    const own = await renderInvoicePdf(SNAPSHOT, 'NX-2027-0004', 'invoice')
    const other = await renderInvoicePdf({ ...SNAPSHOT, seller: { ...SNAPSHOT.seller, legalName: 'Autre SARL' } }, 'NX-2027-0004', 'invoice')
    expect(images(own)).toBe(1)
    expect(images(other)).toBe(0)
    const lines = (await extract(own)).text.split('\n')
    expect(lines).not.toContain('OpenLab Consulting')
    expect(lines.join('\n')).toContain('OpenLab Consulting - document généré par NexusRH')
    expect((await extract(other)).text.split('\n')).toContain('Autre SARL')
  })

  it('facture → document PDF (commence par %PDF)', async () => {
    const buf = await renderInvoicePdf(SNAPSHOT, 'NX-2027-0004', 'invoice')
    expect(Buffer.isBuffer(buf)).toBe(true)
    expect(buf.subarray(0, 4).toString('latin1')).toBe('%PDF')
    expect(buf.length).toBeGreaterThan(1000)
  })

  it('avoir, champs vendeur vides et mention fiscale absente → rendu sans erreur', async () => {
    const snap: InvoiceSnapshot = {
      ...SNAPSHOT,
      seller: {
        legalName: null, legalAddress: null, rccm: null, ncc: null, taxMention: null, certificationNote: null,
        bank: { bankName: null, accountHolder: null, rib: null, iban: null, swift: null },
      },
      buyer: { name: 'Client « spécial » \u202F\u{1F600}', address: null },
    }
    const buf = await renderInvoicePdf(snap, 'AV-2027-0001', 'credit_note', { creditOfNumber: 'NX-2027-0004' })
    expect(buf.subarray(0, 4).toString('latin1')).toBe('%PDF')
  })
})
