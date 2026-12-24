/**
 * Lecture QR par la caméra de la borne, y compris sans `BarcodeDetector`
 * (Chrome sous Windows, Firefox, Safari).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createQrReader, decodeQr } from './qr-camera'

/** QR « NXBTESTBADGE », correction M. */
const QR = [
  '#######...#.#.#######',
  '#.....#.....#.#.....#',
  '#.###.#.###.#.#.###.#',
  '#.###.#.#..#..#.###.#',
  '#.###.#.#.#.#.#.###.#',
  '#.....#.#..#..#.....#',
  '#######.#.#.#.#######',
  '........#............',
  '#.#####....#..#####..',
  '#.####.....##.#..##..',
  '##...##..##.###...###',
  '..##.#..#..####.#.#.#',
  '#.#...##....#...###..',
  '........#.#.#..#.....',
  '#######..#.#....#.##.',
  '#.....#.##..........#',
  '#.###.#.####...#...#.',
  '#.###.#.#.#########..',
  '#.###.#.#...#.##..#..',
  '#.....#...#####.....#',
  '#######.##..#..##....',
]

function pixels(rows: string[], scale = 6, margin = 4) {
  const size = (rows.length + margin * 2) * scale
  const data = new Uint8ClampedArray(size * size * 4).fill(255)
  rows.forEach((row, y) => [...row].forEach((c, x) => {
    if (c !== '#') return
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const i = (((y + margin) * scale + dy) * size + (x + margin) * scale + dx) * 4
      data[i] = data[i + 1] = data[i + 2] = 0
    }
  }))
  return { data, size }
}

function stubCanvas(data: Uint8ClampedArray) {
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    { drawImage, getImageData: () => ({ data }) } as unknown as CanvasRenderingContext2D & RenderingContext as never,
  )
  return drawImage
}
const video = (size: number) => ({ videoWidth: size, videoHeight: size }) as HTMLVideoElement

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('qr-camera', () => {
  it('décode un vrai QR ; image sans QR → null', () => {
    const { data, size } = pixels(QR)
    expect(decodeQr(data, size, size)).toBe('NXBTESTBADGE')
    expect(decodeQr(new Uint8ClampedArray(size * size * 4).fill(255), size, size)).toBeNull()
  })

  it('navigateur sans BarcodeDetector : notre décodeur lit le badge', async () => {
    const { data, size } = pixels(QR)
    stubCanvas(data)
    expect(await createQrReader()(video(size))).toBe('NXBTESTBADGE')
  })

  it('BarcodeDetector disponible : utilisé, sans passer par le canvas', async () => {
    const drawImage = stubCanvas(new Uint8ClampedArray(4))
    vi.stubGlobal('BarcodeDetector', class { detect() { return Promise.resolve([{ rawValue: 'NXBNATIF' }]) } })
    expect(await createQrReader()(video(100))).toBe('NXBNATIF')
    expect(drawImage).not.toHaveBeenCalled()
  })

  it('BarcodeDetector annoncé mais en panne : notre décodeur prend le relais', async () => {
    const { data, size } = pixels(QR)
    stubCanvas(data)
    vi.stubGlobal('BarcodeDetector', class { detect() { return Promise.reject(new Error('Service unavailable')) } })
    expect(await createQrReader()(video(size))).toBe('NXBTESTBADGE')
  })
})
