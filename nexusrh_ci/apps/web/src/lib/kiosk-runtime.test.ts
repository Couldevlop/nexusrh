import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  classifyError, clockOffset, enqueueScan, keepScreenOn, newScanId, OFFLINE_QUEUE_KEY, OFFLINE_QUEUE_MAX,
  presenceCodeOf, readQueue, recordRefused, refusedCount, REFUSED_DISPLAY_MS, removeQueued,
} from './kiosk-runtime'

const err = (status: number | null, data: Record<string, unknown> = {}) =>
  Object.assign(new Error('x'), status === null ? {} : { response: { status, data } })

beforeEach(() => { localStorage.clear() })

describe('file hors ligne', () => {
  it('ajoute, déduplique par scanId, retire', () => {
    const a = { scanId: newScanId(), code: 'NXBA', scannedAt: '2026-12-20T07:55:00.000Z' }
    expect(enqueueScan(a)).toBe(1)
    expect(enqueueScan(a)).toBe(1)
    enqueueScan({ ...a, scanId: newScanId() })
    expect(readQueue()).toHaveLength(2)
    removeQueued(a.scanId)
    expect(readQueue().map((x) => x.scanId)).not.toContain(a.scanId)
  })

  it('plafonnée : les plus anciens sont abandonnés', () => {
    for (let i = 0; i < OFFLINE_QUEUE_MAX + 3; i++) enqueueScan({ scanId: `id-${i}`, code: 'NXB', scannedAt: 'x' })
    const q = readQueue()
    expect(q).toHaveLength(OFFLINE_QUEUE_MAX)
    expect(q[0]!.scanId).toBe('id-3')
  })

  it('contenu illisible ou falsifié : file vide, jamais d’exception', () => {
    localStorage.setItem(OFFLINE_QUEUE_KEY, '{pas du json')
    expect(readQueue()).toEqual([])
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify([{ scanId: 1 }, { scanId: 'a', code: 'b', scannedAt: 'c' }]))
    expect(readQueue()).toHaveLength(1)
  })
})

describe('tri des erreurs', () => {
  it('panne réseau ≠ refus', () => {
    expect(classifyError(err(null))).toBe('network')
    expect(classifyError(err(502))).toBe('network')
    expect(classifyError(err(503))).toBe('network')
    expect(classifyError(err(503, { offline: true }))).toBe('auth')
    expect(classifyError(err(429))).toBe('throttled')
    expect(classifyError(err(401))).toBe('auth')
    expect(classifyError(err(403, { moduleDisabled: true }))).toBe('auth')
    expect(classifyError(err(403, { code: 'wrong_site' }))).toBe('refused')
    expect(classifyError(err(422, { code: 'offline_rejected', dropFromQueue: true }))).toBe('refused')
    expect(classifyError(err(404))).toBe('refused')
  })
})

describe('horloge, code de présence, scanId', () => {
  it('décalage mesuré au milieu de l’aller-retour', () => {
    expect(clockOffset('2026-12-20T08:00:10.000Z', Date.parse('2026-12-20T08:00:00.000Z'), Date.parse('2026-12-20T08:00:02.000Z'))).toBe(9_000)
    expect(clockOffset('n’importe quoi', 0, 0)).toBe(0)
  })
  it('code de présence : 6 chiffres, avec ou sans préfixe NXP', () => {
    expect(presenceCodeOf('NXP482913')).toBe('482913')
    expect(presenceCodeOf(' 482913 ')).toBe('482913')
    expect(presenceCodeOf('NXB482913')).toBeNull()
    expect(presenceCodeOf('48291')).toBeNull()
  })
  it('scanId au format uuid v4', () => {
    expect(newScanId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('écran allumé', () => {
  it('sans Wake Lock : aucune erreur', () => {
    expect(() => keepScreenOn()()).not.toThrow()
  })
  it('Wake Lock demandé, redemandé au retour au premier plan, refus toléré', async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error('NotAllowed')).mockResolvedValue({ release: vi.fn(() => Promise.resolve()) })
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request } })
    const stop = keepScreenOn()
    await Promise.resolve()
    document.dispatchEvent(new Event('visibilitychange'))
    expect(request).toHaveBeenCalledTimes(2)
    stop()
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: undefined })
  })
})

describe('rejeux refusés affichés', () => {
  it('comptés, puis oubliés après 12 h', () => {
    expect(recordRefused(1_000)).toBe(1)
    expect(recordRefused(2_000)).toBe(2)
    expect(refusedCount(2_000)).toBe(2)
    expect(refusedCount(1_500 + REFUSED_DISPLAY_MS)).toBe(1)
    expect(refusedCount(3_000 + REFUSED_DISPLAY_MS)).toBe(0)
  })
})

