/**
 * Lecture d'un QR code par la caméra de la borne.
 *
 * Le décodeur du navigateur (`BarcodeDetector`) est utilisé quand il marche ;
 * il n'existe pas dans Chrome sous Windows, Firefox ni Safari. On décode alors
 * l'image nous-mêmes (jsQR), sans aucun appel réseau : la borne lit aussi les
 * badges hors ligne.
 */
import jsQR from 'jsqr'

/** API `BarcodeDetector` (Shape Detection) — absente de la bibliothèque DOM de TypeScript. */
interface DetectedBarcode { rawValue: string }
interface BarcodeDetectorLike { detect(source: HTMLVideoElement): Promise<DetectedBarcode[]> }
type BarcodeDetectorCtor = new (opts: { formats: string[] }) => BarcodeDetectorLike

/** Plus grand côté de l'image analysée : assez pour un badge, léger pour une petite tablette. */
const MAX_SIDE = 640

export type QrReader = (video: HTMLVideoElement) => Promise<string | null>

/** La page a-t-elle accès à une caméra ? (navigateur trop ancien ou page non sécurisée : non) */
export function cameraAvailable(): boolean {
  return typeof navigator.mediaDevices?.getUserMedia === 'function'
}

export function decodeQr(pixels: Uint8ClampedArray, width: number, height: number): string | null {
  return jsQR(pixels, width, height, { inversionAttempts: 'dontInvert' })?.data || null
}

function nativeDetector(): BarcodeDetectorLike | null {
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
  if (typeof ctor !== 'function') return null
  try { return new ctor({ formats: ['qr_code'] }) } catch { return null }
}

export function createQrReader(): QrReader {
  let native = nativeDetector()
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  return async (video) => {
    if (native) {
      try {
        return (await native.detect(video))[0]?.rawValue || null
      } catch {
        // Annoncé par le navigateur mais inutilisable sur cet appareil : notre décodeur prend le relais.
        native = null
      }
    }
    const { videoWidth, videoHeight } = video
    if (!ctx || !videoWidth || !videoHeight) return null
    const scale = Math.min(1, MAX_SIDE / Math.max(videoWidth, videoHeight))
    canvas.width = Math.round(videoWidth * scale)
    canvas.height = Math.round(videoHeight * scale)
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    return decodeQr(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)
  }
}
