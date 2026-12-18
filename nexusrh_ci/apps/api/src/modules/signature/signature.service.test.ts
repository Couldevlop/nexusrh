import { describe, it, expect } from 'vitest'
import {
  canSend,
  canCancel,
  canDelete,
  deriveStatus,
  nextSignatoryOrder,
  canSignatorySign,
  documentDescriptorSha256,
  checkIntegrity,
  type Signatory,
} from './signature.service.js'

const sig = (status: Signatory['status'], orderIndex = 0): Signatory => ({ status, orderIndex })

describe('signature.service — transitions', () => {
  it('envoi : brouillon avec ≥1 signataire seulement', () => {
    expect(canSend('draft', 1)).toBe(true)
    expect(canSend('draft', 0)).toBe(false)
    expect(canSend('pending', 2)).toBe(false)
  })
  it('annulation : brouillon ou en cours ; suppression : brouillon seul', () => {
    expect(canCancel('draft')).toBe(true)
    expect(canCancel('pending')).toBe(true)
    expect(canCancel('signed')).toBe(false)
    expect(canDelete('draft')).toBe(true)
    expect(canDelete('pending')).toBe(false)
  })
})

describe('signature.service — dérivation de statut', () => {
  it('un refus prime sur tout', () => {
    expect(deriveStatus([sig('signed'), sig('declined'), sig('pending')])).toBe('declined')
  })
  it('tous signés → signed', () => {
    expect(deriveStatus([sig('signed'), sig('signed')])).toBe('signed')
  })
  it('échéance dépassée et personne n\'a refusé → expired', () => {
    expect(deriveStatus([sig('pending'), sig('signed')], { expired: true })).toBe('expired')
  })
  it('en cours par défaut', () => {
    expect(deriveStatus([sig('pending'), sig('signed')])).toBe('pending')
  })
  it('liste vide → pending (jamais "signed" par vacuité)', () => {
    expect(deriveStatus([])).toBe('pending')
  })
})

describe('signature.service — ordre & droit de signer', () => {
  const list = [sig('signed', 0), sig('pending', 1), sig('pending', 2)]
  it('séquentiel : prochain = plus petit ordre en attente', () => {
    expect(nextSignatoryOrder(list, true)).toBe(1)
    expect(nextSignatoryOrder([sig('signed', 0), sig('signed', 1)], true)).toBeNull()
  })
  it('parallèle : aucune contrainte d\'ordre (null)', () => {
    expect(nextSignatoryOrder(list, false)).toBeNull()
  })
  it('séquentiel : seul le signataire dont c\'est le tour peut signer', () => {
    expect(canSignatorySign('pending', list[1], list, true)).toBe(true)
    expect(canSignatorySign('pending', list[2], list, true)).toBe(false) // pas son tour
  })
  it('parallèle : tout signataire en attente peut signer', () => {
    expect(canSignatorySign('pending', list[2], list, false)).toBe(true)
  })
  it('refuse si demande non active, signataire déjà signé, ou inconnu', () => {
    expect(canSignatorySign('draft', list[1], list, true)).toBe(false)
    expect(canSignatorySign('pending', list[0], list, true)).toBe(false) // déjà signé
    expect(canSignatorySign('pending', undefined, list, true)).toBe(false)
  })
})

// Loi CI n° 2013-546 art. 23 et 36 (étude ARTCI du 18/12/2026, écart E-03) :
// le lien entre la signature et l'acte doit pouvoir se prouver. L'empreinte
// SHA-256 du document est figée à l'envoi et recopiée sur chaque signature.
describe('signature.service — empreinte du document', () => {
  const base = {
    id: '11111111-1111-1111-1111-111111111111', title: 'CDI Kouassi', document_type: 'contract',
    document_id: null, document_url: null, message: null,
  }
  it('empreinte descriptive : SHA-256 hexadécimal (64 car.), déterministe', () => {
    const a = documentDescriptorSha256(base)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(documentDescriptorSha256({ ...base })).toBe(a)
  })
  it('toute modification du titre, du lien ou du message change l\'empreinte', () => {
    const a = documentDescriptorSha256(base)
    expect(documentDescriptorSha256({ ...base, title: 'CDI Kouassi bis' })).not.toBe(a)
    expect(documentDescriptorSha256({ ...base, document_url: 'https://x/doc.pdf' })).not.toBe(a)
    expect(documentDescriptorSha256({ ...base, message: 'Merci' })).not.toBe(a)
  })
  it('vérification : intact seulement si l\'empreinte courante égale l\'empreinte figée et celle de chaque signature', () => {
    const h = 'a'.repeat(64)
    const ok = checkIntegrity(h, h, [{ id: 's1', status: 'signed', document_sha256: h }, { id: 's2', status: 'pending', document_sha256: null }])
    expect(ok.intact).toBe(true)
    expect(ok.signatories).toEqual([
      { id: 's1', status: 'signed', signedSha256: h, matches: true },
      { id: 's2', status: 'pending', signedSha256: null, matches: null },
    ])
    expect(checkIntegrity(h, 'b'.repeat(64), []).intact).toBe(false)
    expect(checkIntegrity(h, h, [{ id: 's1', status: 'signed', document_sha256: 'c'.repeat(64) }]).intact).toBe(false)
    // Aucune empreinte figée (demande antérieure au correctif) : non vérifiable.
    expect(checkIntegrity(null, h, []).intact).toBe(null)
  })
})
