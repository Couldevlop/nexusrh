/**
 * Détection du type réel d'une image par ses octets magiques (file signature).
 *
 * OWASP A05 — les routes d'upload ne reçoivent que le `Content-Type` ANNONCÉ
 * par le client dans la partie multipart. Un contenu HTML/SVG déguisé en
 * `image/png` passait l'allowlist de MIME puis était stocké et resservi tel
 * quel (notamment par `/public/brand/:id`, non authentifié, depuis l'origine de
 * l'API) — la seule défense restante était l'en-tête `X-Content-Type-Options:
 * nosniff`. On vérifie désormais que les octets correspondent au type déclaré.
 */

export type ImageKind = 'png' | 'jpeg' | 'webp' | 'gif'

const MIME_TO_KIND: Record<string, ImageKind> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/**
 * Renvoie le type d'image déduit des octets magiques, ou `null` si aucun format
 * image connu n'est reconnu (dont le cas d'un tampon trop court).
 */
export function sniffImageKind(buf: Buffer): ImageKind | null {
  if (buf.length < 12) return null
  // PNG : 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png'
  // JPEG : FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  // GIF : 47 49 46 38 ("GIF8")
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif'
  // WEBP : "RIFF" .... "WEBP"
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'webp'
  return null
}

/**
 * `true` seulement si les octets du tampon correspondent au type MIME déclaré.
 * Un MIME hors allowlist, ou des octets qui ne correspondent pas (ou illisibles),
 * renvoient `false` — l'appelant répond alors 400.
 */
export function imageBytesMatchMime(buf: Buffer, declaredMime: string): boolean {
  const expected = MIME_TO_KIND[(declaredMime || '').toLowerCase()]
  if (!expected) return false
  return sniffImageKind(buf) === expected
}

/** `true` si les octets commencent par la signature PDF « %PDF- ». */
export function isPdfBytes(buf: Buffer): boolean {
  return buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-'
}

/**
 * Pour les uploads qui acceptent images ET PDF (reçus de notes de frais) :
 * `application/pdf` → signature `%PDF-`, sinon → octets image vs MIME. `false`
 * pour tout MIME hors de ces deux familles, ou des octets incohérents.
 */
export function uploadBytesMatchMime(buf: Buffer, declaredMime: string): boolean {
  const mime = (declaredMime || '').toLowerCase()
  if (mime === 'application/pdf') return isPdfBytes(buf)
  return imageBytesMatchMime(buf, mime)
}
