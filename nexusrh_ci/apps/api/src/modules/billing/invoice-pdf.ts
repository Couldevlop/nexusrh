/**
 * PDF d'une facture ou d'un avoir d'abonnement NexusRH (PDFKit, A4 portrait).
 *
 * Rendu EXCLUSIVEMENT depuis l'instantané figé à l'émission (`invoices.snapshot`) :
 * raison sociale, adresse, RCCM/NCC, coordonnées bancaires et mention fiscale du
 * vendeur sont ceux du jour d'émission, jamais les paramètres courants — une
 * facture émise est un document comptable immuable.
 *
 * Montants : FCFA entiers, séparateur de milliers = espace simple (U+0020).
 * `toLocaleString('fr-FR')` produit une espace fine insécable (U+202F) que la
 * police standard Helvetica (WinAnsi) ne sait pas encoder : on ne l'emploie pas.
 * Paiement par virement uniquement — aucun Mobile Money sur la facture.
 */
import { readFileSync } from 'node:fs'
import PDFDocument from 'pdfkit'
import QRCode from 'qrcode'
import type { FneCertificate } from '@nexusrhci/shared/finance-client'
import type { InvoiceSnapshot } from '@nexusrhci/shared/billing-store'

const NAVY = '#0F2A44'
const ACCENT = '#E85D04'
const SLATE = '#475569'
const LINE = '#CBD5E1'
const LIGHT = '#F2F4F7'

const LOGO_HEIGHT = 46
/** Lu au démarrage : un fichier absent de l'image Docker se voit tout de suite. */
const OPENLAB_LOGO_PNG = readFileSync(new URL('../../assets/openlab-logo.png', import.meta.url))

const DEFAULT_TAX_MENTION = 'TVA non applicable'

/** Montant FCFA entier, milliers séparés par une espace simple : `1 234 567 FCFA`. */
export function formatFcfa(amount: number): string {
  const n = Math.round(amount)
  const sign = n < 0 ? '-' : ''
  const digits = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
  return `${sign}${digits} FCFA`
}

/**
 * Neutralise les caractères que Helvetica (WinAnsi) n'encode pas : espaces
 * insécables/fines → espace simple, tirets et guillemets typographiques →
 * équivalents, tout autre caractère hors Latin-1 → `?`.
 */
function pdfSafe(s: string): string {
  const mapped = s
    .replace(/[\u00A0\u202F\u2007\u2009]/g, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/\u2026/g, '...')
  let out = ''
  for (const ch of mapped) out += (ch.codePointAt(0) ?? 0) <= 0xff ? ch : '?'
  return out
}

/** `AAAA-MM-JJ` → `JJ/MM/AAAA` (texte inchangé s'il n'a pas ce format). */
function frDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso
}

const present = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim() !== ''

export interface InvoicePdfOptions {
  /** Numéro de la facture annulée par cet avoir (affiché sur l'avoir). */
  creditOfNumber?: string | null
  /** Date d'émission `AAAA-MM-JJ` (immuable, `invoices.issued_at`). */
  issuedOn?: string | null
  /** Certification DGI : numéro, QR code de vérification et mention FNE. */
  fne?: FneCertificate | null
}

const PLAN_LABELS: Record<string, string> = {
  starter: 'Starter',
  business: 'Business',
  enterprise: 'Entreprise',
  public_sector: 'Secteur public',
}

/** Libellé de l'offre figée dans l'instantané : `Entreprise (palier 2)`. */
function offerLabel(planType: string, tierIndex: number | null): string {
  const base = PLAN_LABELS[planType] ?? planType
  return tierIndex !== null ? `${base} (palier ${tierIndex + 1})` : base
}

/** Rend le PDF d'une facture (`invoice`) ou d'un avoir (`credit_note`) depuis son instantané. */
export async function renderInvoicePdf(
  snapshot: InvoiceSnapshot,
  number: string,
  kind: 'invoice' | 'credit_note',
  options: InvoicePdfOptions = {},
): Promise<Buffer> {
  const fne = options.fne ?? null
  const qr = fne ? await QRCode.toBuffer(fne.verificationUrl, { margin: 1, width: 360 }) : null
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 50,
        info: {
          Title: pdfSafe(`${kind === 'credit_note' ? 'Avoir' : 'Facture'} ${number}`),
          Author: pdfSafe(snapshot.seller.legalName ?? 'NexusRH'),
          Creator: 'NexusRH',
        },
      })
      const chunks: Buffer[] = []
      doc.on('data', (c: Buffer) => chunks.push(c))
      doc.on('end', () => resolve(Buffer.concat(chunks)))
      doc.on('error', reject)

      const left = 50
      const width = doc.page.width - 100
      const right = left + width
      const half = width / 2
      const text = (s: string) => pdfSafe(s)
      const isCredit = kind === 'credit_note'
      const { seller, buyer } = snapshot

      // ── En-tête : vendeur à gauche, titre du document à droite ────────────
      doc.rect(0, 0, doc.page.width, 6).fill(ACCENT)
      const top = 40
      // Le pied de page porte toujours la raison sociale en toutes lettres.
      if (/^openlab consulting$/i.test(seller.legalName?.trim() ?? '')) {
        doc.image(OPENLAB_LOGO_PNG, left, top, { height: LOGO_HEIGHT })
        doc.y = top + LOGO_HEIGHT + 8
      } else {
        doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(16)
          .text(text(seller.legalName ?? 'NexusRH'), left, top, { width: half - 10 })
      }
      doc.font('Helvetica').fontSize(9).fillColor(SLATE)
      const sellerLines = [
        seller.legalAddress,
        present(seller.rccm) ? `RCCM : ${seller.rccm}` : null,
        present(seller.ncc) ? `Compte contribuable (NCC) : ${seller.ncc}` : null,
      ].filter(present)
      for (const l of sellerLines) doc.text(text(l), left, doc.y, { width: half - 10 })
      const sellerBottom = doc.y

      doc.fillColor(ACCENT).font('Helvetica-Bold').fontSize(20)
        .text(isCredit ? 'AVOIR' : 'FACTURE', left + half, top, { width: half, align: 'right' })
      doc.fillColor(NAVY).font('Helvetica').fontSize(10)
        .text(text(`N° ${number}`), left + half, doc.y + 2, { width: half, align: 'right' })
      if (fne) doc.font('Helvetica-Bold').text(text(`FNE N° ${fne.reference}`), left + half, doc.y, { width: half, align: 'right' }).font('Helvetica')
      if (present(options.issuedOn)) {
        doc.text(text(`Date : ${frDate(options.issuedOn)}`), left + half, doc.y, { width: half, align: 'right' })
      }
      if (isCredit && present(options.creditOfNumber)) {
        doc.text(text(`Annule la facture ${options.creditOfNumber}`), left + half, doc.y, { width: half, align: 'right' })
      }
      if (!isCredit) {
        doc.text(text(`Échéance : ${frDate(snapshot.dueDate)}`), left + half, doc.y, { width: half, align: 'right' })
      }

      // ── Client : hauteur du cadre calculée sur le texte (noms longs) ──────
      const inner = width - 24
      const boxTop = Math.max(doc.y, sellerBottom, 120) + 20
      doc.font('Helvetica-Bold').fontSize(12)
      const nameH = doc.heightOfString(text(buyer.name), { width: inner })
      doc.font('Helvetica').fontSize(9)
      const addrH = present(buyer.address) ? doc.heightOfString(text(buyer.address), { width: inner }) + 1 : 0
      const boxH = 22 + nameH + addrH + 12
      doc.rect(left, boxTop, width, boxH).fill(LIGHT)
      doc.fillColor(SLATE).font('Helvetica').fontSize(8).text('FACTURÉ À', left + 12, boxTop + 10, { width: inner })
      doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(12).text(text(buyer.name), left + 12, boxTop + 22, { width: inner })
      if (present(buyer.address)) {
        doc.font('Helvetica').fontSize(9).fillColor(SLATE).text(text(buyer.address), left + 12, doc.y + 1, { width: inner })
      }

      // ── Ligne d'abonnement ───────────────────────────────────────────────
      let y = boxTop + boxH + 22
      const colAmount = 130
      const descWidth = width - colAmount - 20
      doc.rect(left, y, width, 22).fill(NAVY)
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(9)
      doc.text('Désignation', left + 10, y + 7, { width: descWidth })
      doc.text('Montant', right - colAmount - 10, y + 7, { width: colAmount, align: 'right' })
      y += 30
      doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(10).text(text(snapshot.label), left + 10, y, { width: descWidth })
      doc.font('Helvetica').fontSize(9).fillColor(SLATE)
      doc.text(text(`Offre : ${offerLabel(snapshot.planType, snapshot.tierIndex)}`), left + 10, doc.y + 2, { width: descWidth })
      doc.text(text(`Période du ${frDate(snapshot.periodStart)} au ${frDate(snapshot.periodEnd)}`), left + 10, doc.y + 1, { width: descWidth })
      doc.text(text(`Salariés actifs décomptés : ${snapshot.employeesCounted}`), left + 10, doc.y + 1, { width: descWidth })
      const lineBottom = doc.y
      doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(10)
        .text(formatFcfa(snapshot.amountFcfa), right - colAmount - 10, y, { width: colAmount, align: 'right' })
      y = Math.max(doc.y, lineBottom) + 14
      doc.moveTo(left, y).lineTo(right, y).lineWidth(0.5).strokeColor(LINE).stroke()

      // ── Total (montant unique, aucune TVA) ───────────────────────────────
      y += 12
      doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(12)
      doc.text(isCredit ? 'Montant de l\'avoir' : 'Net à payer', left + half, y, { width: half - colAmount - 10 })
      doc.text(formatFcfa(snapshot.amountFcfa), right - colAmount - 10, y, { width: colAmount, align: 'right' })
      doc.font('Helvetica').fontSize(9).fillColor(SLATE)
        .text(text(present(seller.taxMention) ? seller.taxMention : DEFAULT_TAX_MENTION), left + half, doc.y + 6, { width: half, align: 'right' })

      // ── Règlement par virement (facture uniquement) ──────────────────────
      if (!isCredit) {
        doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(10).text('Règlement par virement bancaire', left, doc.y + 30, { width })
        doc.font('Helvetica').fontSize(9).fillColor(SLATE)
        const bank = seller.bank
        const bankLines = [
          present(bank.bankName) ? `Banque : ${bank.bankName}` : null,
          present(bank.accountHolder) ? `Titulaire : ${bank.accountHolder}` : null,
          present(bank.rib) ? `RIB : ${bank.rib}` : null,
          present(bank.iban) ? `IBAN : ${bank.iban}` : null,
          present(bank.swift) ? `SWIFT/BIC : ${bank.swift}` : null,
        ].filter(present)
        if (bankLines.length === 0) bankLines.push('Coordonnées bancaires communiquées sur demande.')
        for (const l of bankLines) doc.text(text(l), left, doc.y + 2, { width })
        doc.fillColor(NAVY).font('Helvetica-Bold')
          .text(text(`Indiquez la référence ${number} dans le libellé de votre virement.`), left, doc.y + 6, { width })
      }

      // ── Facture normalisée électronique : QR code de vérification DGI ────
      if (fne && qr) {
        const fy0 = doc.y + 18
        const side = 86
        doc.rect(left, fy0, width, side + 12).lineWidth(1).strokeColor(NAVY).stroke()
        doc.image(qr, left + 6, fy0 + 6, { width: side, height: side })
        const tx = left + side + 20
        const tw = width - side - 30
        doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(12).text('FNE - FACTURE NORMALISÉE ÉLECTRONIQUE', tx, fy0 + 14, { width: tw })
        doc.font('Helvetica').fontSize(9).text(text(`Certifiée par la Direction Générale des Impôts sous le n° ${fne.reference}`), tx, doc.y + 4, { width: tw })
        doc.fillColor(SLATE).fontSize(8).text('Scannez le QR code pour vérifier cette facture sur le site de la DGI.', tx, doc.y + 4, { width: tw })
        doc.y = fy0 + side + 12
      }

      // ── Pied de page : ancré en bas, repoussé sous le contenu si besoin ──
      const footer = [
        present(seller.certificationNote) ? seller.certificationNote : null,
        `${seller.legalName ?? 'NexusRH'} - document généré par NexusRH`,
      ].filter(present).map(text)
      doc.font('Helvetica').fontSize(7.5).fillColor(SLATE)
      const footerH = footer.reduce((h, l) => h + doc.heightOfString(l, { width, align: 'center' }) + 2, 0)
      const contentBottom = doc.y + 16
      // Écrire dans la marge basse sans que PDFKit ajoute une page.
      doc.page.margins.bottom = 0
      let fy = Math.max(doc.page.height - 30 - footerH, contentBottom)
      for (const l of footer) {
        doc.text(l, left, fy, { width, align: 'center' })
        fy = doc.y + 2
      }

      doc.end()
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}
