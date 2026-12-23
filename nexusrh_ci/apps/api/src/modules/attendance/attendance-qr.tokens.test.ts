import { describe, it, expect } from 'vitest'
import {
  BADGE_ALPHABET, QR_WINDOW_MS, decideAutoDirection, displayName, generateBadgeCode, generateKioskToken,
  normalizeBadgeCode, normalizeDeviceId, parseKioskToken, signRotatingToken, verifyRotatingToken,
  checkGeofence, haversineMeters, roundCoord, clampMaxShiftHours, rechainDirections,
} from './attendance-qr.tokens.js'

const KIOSK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const KIOSK_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SECRET = 'secret-hmac-de-la-borne-a-0123456789abcdef'
// Début exact d'une fenêtre, pour raisonner à la milliseconde.
const T0 = 1_766_000_000_000 - (1_766_000_000_000 % QR_WINDOW_MS)

describe('QR tournant (mode A)', () => {
  it('valide dans la fenêtre courante', () => {
    const { token, refreshInMs } = signRotatingToken(SECRET, KIOSK_A, T0 + 1_000)
    expect(refreshInMs).toBe(29_000)
    expect(verifyRotatingToken(SECRET, KIOSK_A, token, T0 + 29_999)).toBe('valid')
  })

  it('encore valide sur la fenêtre suivante (fenêtre précédente acceptée)', () => {
    const { token } = signRotatingToken(SECRET, KIOSK_A, T0 + 29_000)
    expect(verifyRotatingToken(SECRET, KIOSK_A, token, T0 + QR_WINDOW_MS + 29_999)).toBe('valid')
  })

  it('expiré au-delà de deux fenêtres (60 s au plus)', () => {
    const { token } = signRotatingToken(SECRET, KIOSK_A, T0)
    expect(verifyRotatingToken(SECRET, KIOSK_A, token, T0 + 2 * QR_WINDOW_MS)).toBe('expired')
  })

  it('signature falsifiée → invalide', () => {
    const { token } = signRotatingToken(SECRET, KIOSK_A, T0)
    const [w, sig] = token.split('.') as [string, string]
    const forged = `${w}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`
    expect(verifyRotatingToken(SECRET, KIOSK_A, forged, T0)).toBe('invalid')
    // Fenêtre décalée avec l'ancienne signature : la signature couvre la fenêtre.
    expect(verifyRotatingToken(SECRET, KIOSK_A, `${Number(w) + 1}.${sig}`, T0 + QR_WINDOW_MS)).toBe('invalid')
  })

  it('jeton d’une autre borne ou d’un autre secret → invalide', () => {
    const { token } = signRotatingToken(SECRET, KIOSK_A, T0)
    expect(verifyRotatingToken(SECRET, KIOSK_B, token, T0)).toBe('invalid')
    expect(verifyRotatingToken('autre-secret-0123456789', KIOSK_A, token, T0)).toBe('invalid')
  })

  it('fenêtre future → invalide ; formes absurdes → invalide', () => {
    const { token } = signRotatingToken(SECRET, KIOSK_A, T0 + QR_WINDOW_MS)
    expect(verifyRotatingToken(SECRET, KIOSK_A, token, T0)).toBe('invalid')
    for (const bad of ['', 'abc', '12.', null, 42, 'x'.repeat(200)]) {
      expect(verifyRotatingToken(SECRET, KIOSK_A, bad, T0)).toBe('invalid')
    }
  })
})

describe('sens automatique (dernier pointage de moins de 16 h)', () => {
  const at = (ms: number) => new Date(T0 + ms)
  const H = 3_600_000
  it('aucun pointage → entrée', () => {
    expect(decideAutoDirection(null, T0)).toEqual({ kind: 'punch', direction: 'in' })
  })

  it('alternance entrée → sortie → entrée', () => {
    expect(decideAutoDirection({ punchedAt: at(0), direction: 'in' }, T0 + 3 * H)).toEqual({ kind: 'punch', direction: 'out' })
    expect(decideAutoDirection({ punchedAt: at(0), direction: 'out' }, T0 + 600_000)).toEqual({ kind: 'punch', direction: 'in' })
  })

  it('double scan à moins de 2 minutes → doublon', () => {
    expect(decideAutoDirection({ punchedAt: at(0), direction: 'in' }, T0 + 119_999).kind).toBe('duplicate')
    expect(decideAutoDirection({ punchedAt: at(0), direction: 'in' }, T0 + 120_000).kind).toBe('punch')
  })

  it('poste de nuit : entrée 22 h, sortie 6 h le lendemain', () => {
    const entry = new Date('2026-12-20T22:00:00Z')
    expect(decideAutoDirection({ punchedAt: entry, direction: 'in' }, Date.parse('2026-12-21T06:00:00Z')))
      .toEqual({ kind: 'punch', direction: 'out' })
  })

  it('entrée de plus de 16 h : sortie manquante, le pointage est une entrée', () => {
    const d = decideAutoDirection({ punchedAt: at(0), direction: 'in' }, T0 + 16 * H)
    expect(d).toEqual({ kind: 'punch', direction: 'in', missingOutSince: at(0) })
  })

  it('sortie de plus de 16 h : simple entrée, aucune alerte', () => {
    expect(decideAutoDirection({ punchedAt: at(0), direction: 'out' }, T0 + 20 * H)).toEqual({ kind: 'punch', direction: 'in' })
  })

  it('seuil réglable par tenant (borné 4–24 h)', () => {
    expect(decideAutoDirection({ punchedAt: at(0), direction: 'in' }, T0 + 9 * H, 8).kind).toBe('punch')
    expect(decideAutoDirection({ punchedAt: at(0), direction: 'in' }, T0 + 9 * H, 8)).toMatchObject({ direction: 'in', missingOutSince: at(0) })
    expect(clampMaxShiftHours(null)).toBe(16)
    expect(clampMaxShiftHours(2)).toBe(4)
    expect(clampMaxShiftHours(48)).toBe(24)
  })

  it('sens inconnu (badgeuse externe) → entrée', () => {
    expect(decideAutoDirection({ punchedAt: at(0), direction: 'unknown' }, T0 + 600_000)).toEqual({ kind: 'punch', direction: 'in' })
  })
})

describe('Jeton de borne', () => {
  it('se relit (slug + borne) et n’est stocké que haché', () => {
    const { token, hash } = generateKioskToken('sotra', KIOSK_A)
    expect(parseKioskToken(token)).toEqual({ slug: 'sotra', kioskId: KIOSK_A })
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toContain(token)
  })
  it('refuse les formes malformées', () => {
    for (const bad of ['', 'nxq_', `nxq_sotra.${KIOSK_A}`, `nxk_sotra.${KIOSK_A}.${'a'.repeat(43)}`, 'nxq_SOTRA.x.y', null]) {
      expect(parseKioskToken(bad)).toBeNull()
    }
  })
})

describe('Code de badge (mode B)', () => {
  it('opaque, sans URL ni donnée personnelle, lettres identiques AZERTY/QWERTY', () => {
    const code = generateBadgeCode()
    expect(code).toMatch(/^NXB[A-Z]{32}$/)
    expect(code.slice(3)).not.toMatch(/[AQZWM0-9:/.]/)
    for (const ch of code.slice(3)) expect(BADGE_ALPHABET).toContain(ch)
    expect(generateBadgeCode()).not.toBe(code)
  })
  it('normalise la saisie douchette (espaces, minuscules)', () => {
    const code = generateBadgeCode()
    expect(normalizeBadgeCode(` ${code.toLowerCase()}\r\n`)).toBe(code)
    expect(normalizeBadgeCode('https://exemple.ci')).toBeNull()
    expect(normalizeBadgeCode('NXBAAAA')).toBeNull()
  })
})

describe('Correction du sens après un changement dans le passé', () => {
  const t = (h: number) => new Date(Date.UTC(2026, 11, 15, h))
  const p = (h: number, direction: string, source = 'qr_badge') => ({ id: `p${h}`, punchedAt: t(h), direction, source })
  it('inverse la suite, s’arrête au premier sens déjà juste', () => {
    expect(rechainDirections({ punchedAt: t(9), direction: 'in' }, [p(10, 'in'), p(12, 'out'), p(13, 'out')]).map((f) => [f.id, f.to]))
      .toEqual([['p10', 'out'], ['p12', 'in']])
    expect(rechainDirections({ punchedAt: t(9), direction: 'in' }, [p(10, 'out'), p(12, 'out')])).toEqual([])
  })
  it('sans prédécesseur, ou prédécesseur trop ancien : entrée', () => {
    expect(rechainDirections(null, [p(10, 'out')]).map((f) => f.to)).toEqual(['in'])
    expect(rechainDirections({ punchedAt: t(1), direction: 'in' }, [p(10, 'out')], 4).map((f) => f.to)).toEqual(['in'])
  })
  it('jamais au-delà d’un pointage manuel', () => {
    expect(rechainDirections({ punchedAt: t(9), direction: 'in' }, [p(10, 'in', 'manual'), p(12, 'in')])).toEqual([])
  })
})

describe('Divers', () => {
  it('affiche prénom + initiale seulement', () => {
    expect(displayName('Awa', 'Koné')).toBe('Awa K.')
    expect(displayName('Awa', '')).toBe('Awa')
  })
  it('identifiant d’appareil : forme bornée', () => {
    expect(normalizeDeviceId('a'.repeat(32))).toBe('a'.repeat(32))
    expect(normalizeDeviceId('court')).toBeNull()
    expect(normalizeDeviceId('<script>'.repeat(5))).toBeNull()
  })
})

describe('géorepérage', () => {
  const fence = { lat: 5.32, lng: -4.02, radiusM: 150 }
  it('haversine : 0,001° de latitude ≈ 111 m', () => {
    expect(Math.round(haversineMeters(5.32, -4.02, 5.321, -4.02))).toBe(111)
  })
  it('dans le rayon / hors du rayon / position absente / précision insuffisante', () => {
    expect(checkGeofence(fence, { lat: 5.3205, lng: -4.02, accuracy: 30 })).toMatchObject({ ok: true })
    expect(checkGeofence(fence, { lat: 5.322, lng: -4.02, accuracy: 30 })).toMatchObject({ ok: false, reason: 'too_far' })
    expect(checkGeofence(fence, null)).toMatchObject({ ok: false, reason: 'missing' })
    expect(checkGeofence(fence, { lat: 5.32, lng: -4.02, accuracy: 300 })).toMatchObject({ ok: true })
    expect(checkGeofence(fence, { lat: 5.32, lng: -4.02, accuracy: 301 })).toMatchObject({ ok: false, reason: 'inaccurate' })
  })
  it('arrondi à 4 décimales', () => {
    expect(roundCoord(5.320_456_7)).toBe(5.3205)
    expect(roundCoord(-4.020_44)).toBe(-4.0204)
  })
})

