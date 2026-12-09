import { describe, it, expect } from 'vitest'
import { sniffImageKind, imageBytesMatchMime, isPdfBytes, uploadBytesMatchMime } from './image-sniff.js'

// Fabrique un tampon d'au moins 12 octets commençant par une signature donnée.
function withSig(bytes: number[]): Buffer {
  const b = Buffer.alloc(16)
  for (let i = 0; i < bytes.length; i++) b[i] = bytes[i]!
  return b
}

const PNG = withSig([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG = withSig([0xff, 0xd8, 0xff, 0xe0])
const GIF = withSig([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
// WEBP : "RIFF" aux octets 0-3, "WEBP" aux octets 8-11
const WEBP = withSig([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])

describe('sniffImageKind', () => {
  it('reconnaît chaque format par ses octets magiques', () => {
    expect(sniffImageKind(PNG)).toBe('png')
    expect(sniffImageKind(JPEG)).toBe('jpeg')
    expect(sniffImageKind(GIF)).toBe('gif')
    expect(sniffImageKind(WEBP)).toBe('webp')
  })

  it('renvoie null pour du HTML, du SVG ou un tampon trop court', () => {
    expect(sniffImageKind(Buffer.from('<html><script>alert(1)</script>'))).toBeNull()
    expect(sniffImageKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull()
    expect(sniffImageKind(Buffer.from([0x89, 0x50]))).toBeNull()
  })
})

describe('imageBytesMatchMime', () => {
  it('accepte quand octets et MIME concordent', () => {
    expect(imageBytesMatchMime(PNG, 'image/png')).toBe(true)
    expect(imageBytesMatchMime(JPEG, 'image/jpeg')).toBe(true)
    expect(imageBytesMatchMime(WEBP, 'image/webp')).toBe(true)
  })

  it('refuse du HTML déguisé en image/png (le cœur de la faille)', () => {
    expect(imageBytesMatchMime(Buffer.from('<html>…</html>'), 'image/png')).toBe(false)
  })

  it('refuse un PNG réel déclaré image/jpeg (incohérence octets/MIME)', () => {
    expect(imageBytesMatchMime(PNG, 'image/jpeg')).toBe(false)
  })

  it('refuse un MIME hors allowlist, même avec de vrais octets', () => {
    expect(imageBytesMatchMime(PNG, 'image/svg+xml')).toBe(false)
  })
})

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(8)])

describe('isPdfBytes', () => {
  it('reconnaît un vrai PDF et rejette le reste', () => {
    expect(isPdfBytes(PDF)).toBe(true)
    expect(isPdfBytes(PNG)).toBe(false)
    expect(isPdfBytes(Buffer.from('<html>'))).toBe(false)
  })
})

describe('uploadBytesMatchMime (images + PDF)', () => {
  it('accepte un PDF déclaré application/pdf et une image cohérente', () => {
    expect(uploadBytesMatchMime(PDF, 'application/pdf')).toBe(true)
    expect(uploadBytesMatchMime(PNG, 'image/png')).toBe(true)
  })

  it('refuse du HTML déclaré application/pdf et une image déclarée PDF', () => {
    expect(uploadBytesMatchMime(Buffer.from('<html>…</html>'), 'application/pdf')).toBe(false)
    expect(uploadBytesMatchMime(PNG, 'application/pdf')).toBe(false)
  })
})
