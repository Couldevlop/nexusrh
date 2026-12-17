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

describe('renderInvoicePdf', () => {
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
