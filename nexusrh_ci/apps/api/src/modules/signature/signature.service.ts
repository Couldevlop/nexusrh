/**
 * Signature électronique — logique PURE (workflow & dérivation de statut).
 *
 * Une demande de signature (signature_request) porte un document et une liste
 * ordonnée de signataires. Le statut de la demande se DÉDUIT de l'état des
 * signataires (et de l'échéance) ; ce service centralise ces règles sans
 * dépendance Fastify/DB → testable.
 *
 * Conforme à l'exigence DAO « signature électronique » : piste d'audit par
 * signataire (qui, quand, IP) gérée côté routes (OWASP A09).
 */
import { createHash } from 'node:crypto'

export const REQUEST_STATUSES = ['draft', 'pending', 'signed', 'declined', 'cancelled', 'expired'] as const
export type RequestStatus = (typeof REQUEST_STATUSES)[number]

export const SIGNATORY_STATUSES = ['pending', 'signed', 'declined'] as const
export type SignatoryStatus = (typeof SIGNATORY_STATUSES)[number]

// Types de documents signables (bornés — OWASP A03).
export const DOCUMENT_TYPES = ['contract', 'amendment', 'certificate', 'disciplinary', 'offer', 'policy', 'other'] as const
export type DocumentType = (typeof DOCUMENT_TYPES)[number]

export interface Signatory {
  status: SignatoryStatus
  orderIndex: number
}

/** Une demande à l'état brouillon peut-elle être envoyée ? (au moins un signataire). */
export function canSend(status: RequestStatus, signatoryCount: number): boolean {
  return status === 'draft' && signatoryCount >= 1
}

/** Statuts depuis lesquels l'annulation est possible. */
export function canCancel(status: RequestStatus): boolean {
  return status === 'draft' || status === 'pending'
}

/** Seule une demande brouillon est supprimable (sinon : annuler pour conserver la piste). */
export function canDelete(status: RequestStatus): boolean {
  return status === 'draft'
}

/**
 * Déduit le statut d'une demande ENVOYÉE à partir de ses signataires :
 *  - un refus → declined
 *  - tous signés → signed
 *  - échéance dépassée → expired
 *  - sinon → pending
 */
export function deriveStatus(signatories: Signatory[], opts: { expired?: boolean } = {}): RequestStatus {
  if (signatories.some((s) => s.status === 'declined')) return 'declined'
  if (signatories.length > 0 && signatories.every((s) => s.status === 'signed')) return 'signed'
  if (opts.expired) return 'expired'
  return 'pending'
}

/**
 * Ordre du prochain signataire à devoir agir. En mode séquentiel, c'est le plus
 * petit orderIndex parmi les signataires en attente ; en mode parallèle, tous
 * les « pending » peuvent signer (retourne null = pas de contrainte d'ordre).
 */
export function nextSignatoryOrder(signatories: Signatory[], sequential: boolean): number | null {
  if (!sequential) return null
  const pending = signatories.filter((s) => s.status === 'pending').map((s) => s.orderIndex)
  return pending.length ? Math.min(...pending) : null
}

/** Un signataire donné peut-il signer maintenant ? (demande active, à son tour). */
export function canSignatorySign(
  requestStatus: RequestStatus,
  signatory: Signatory | undefined,
  allSignatories: Signatory[],
  sequential: boolean,
): boolean {
  if (requestStatus !== 'pending') return false
  if (!signatory || signatory.status !== 'pending') return false
  const next = nextSignatoryOrder(allSignatories, sequential)
  return next === null || signatory.orderIndex === next
}

// ── Empreinte du document (loi CI n° 2013-546, art. 23 et 36) ─────────────────
// Le lien entre la signature et l'acte doit pouvoir se prouver. L'empreinte
// SHA-256 est figée à l'envoi sur la demande, puis recopiée sur chaque
// signataire au moment où il signe : une signature porte ainsi la trace exacte
// de ce qui a été signé.
//  - document du dossier salarié (document_id) : SHA-256 des octets du fichier ;
//  - sinon : SHA-256 d'un descripteur canonique de la demande (identifiant,
//    intitulé, type, lien, message), qui est ce que le signataire voit.

/** Champs d'une demande qui décrivent l'acte soumis à signature. */
export interface SignableDescriptor {
  id: string
  title: string
  document_type: string
  document_id: string | null
  document_url: string | null
  message: string | null
}

/** SHA-256 hexadécimal du descripteur canonique (ordre des clés fixe). */
export function documentDescriptorSha256(d: SignableDescriptor): string {
  const canonical = JSON.stringify([
    'nexusrh-signature-v1', d.id, d.title, d.document_type, d.document_id ?? null, d.document_url ?? null, d.message ?? null,
  ])
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * Empreinte calculée et ce sur quoi elle porte. `descriptor` = l'intitulé, le
 * type, le lien et le message de la demande, PAS le contenu d'un fichier :
 * l'écran ne doit jamais le présenter comme l'empreinte d'un PDF.
 */
export interface DocumentFingerprint { sha256: string; source: 'file' | 'descriptor' }

export interface IntegritySignatory { id: string; status: string; document_sha256: string | null }

export interface IntegrityReport {
  /** true = intact ; false = altéré ; null = aucune empreinte figée (demande antérieure). */
  intact: boolean | null
  frozenSha256: string | null
  currentSha256: string
  signatories: Array<{ id: string; status: string; signedSha256: string | null; matches: boolean | null }>
}

/** Compare l'empreinte courante à l'empreinte figée et à celle de chaque signature. */
export function checkIntegrity(
  frozenSha256: string | null, currentSha256: string, signatories: IntegritySignatory[],
): IntegrityReport {
  const rows = signatories.map((s) => ({
    id: s.id,
    status: s.status,
    signedSha256: s.document_sha256,
    matches: s.document_sha256 ? s.document_sha256 === (frozenSha256 ?? currentSha256) : null,
  }))
  const intact = frozenSha256 === null
    ? null
    : frozenSha256 === currentSha256 && rows.every((r) => r.matches !== false)
  return { intact, frozenSha256, currentSha256, signatories: rows }
}
