import { describe, expect, it } from 'vitest'
import { isAnonymousPublicUrl, isCsrfExemptUrl } from './public-routes.js'

describe('isAnonymousPublicUrl — routes appelables sans session', () => {
  it('page carrières publique d\'un tenant (liste, détail, candidature)', () => {
    expect(isAnonymousPublicUrl('/recruitment/public/sotra/jobs')).toBe(true)
    expect(isAnonymousPublicUrl('/recruitment/public/sotra/jobs/11111111-1111-4111-8111-111111111111')).toBe(true)
    expect(isAnonymousPublicUrl('/recruitment/public/sotra/jobs/11111111-1111-4111-8111-111111111111/apply')).toBe(true)
  })

  it('préfixe /public/ (logos, offres, démo, simulation d\'entretien)', () => {
    expect(isAnonymousPublicUrl('/public/plans')).toBe(true)
    expect(isAnonymousPublicUrl('/public/brand/abc')).toBe(true)
  })

  it('ignore la chaîne de requête', () => {
    expect(isAnonymousPublicUrl('/recruitment/public/sotra/jobs?lang=fr')).toBe(true)
  })

  it('les routes RH authentifiées du recrutement ne sont PAS publiques', () => {
    expect(isAnonymousPublicUrl('/recruitment/jobs')).toBe(false)
    expect(isAnonymousPublicUrl('/recruitment/applications/1')).toBe(false)
    expect(isAnonymousPublicUrl('/recruitment/publication')).toBe(false)
    expect(isAnonymousPublicUrl('/recruitment/public-settings')).toBe(false)
  })

  it('aucune autre route tenant n\'est exemptée', () => {
    expect(isAnonymousPublicUrl('/employees')).toBe(false)
    expect(isAnonymousPublicUrl('/cnps/disa/2025/export')).toBe(false)
    expect(isAnonymousPublicUrl('/publicity')).toBe(false)
    expect(isAnonymousPublicUrl('')).toBe(false)
  })
})

describe('isCsrfExemptUrl — routes POST hors contrôle CSRF', () => {
  it('flux d\'authentification, webhooks signés et borne de pointage (jeton en en-tête)', () => {
    expect(isCsrfExemptUrl('/auth/login')).toBe(true)
    expect(isCsrfExemptUrl('/mobile-money/webhooks/wave')).toBe(true)
    expect(isCsrfExemptUrl('/public/attendance-kiosk/scan')).toBe(true)
    expect(isCsrfExemptUrl('/public/attendance-kiosk/scan?x=1')).toBe(true)
  })

  it('le pointage du salarié (cookie de session) et les autres routes publiques restent contrôlés', () => {
    expect(isCsrfExemptUrl('/attendance/qr/punch')).toBe(false)
    expect(isCsrfExemptUrl('/attendance/kiosks')).toBe(false)
    expect(isCsrfExemptUrl('/public/demo/request')).toBe(false)
    expect(isCsrfExemptUrl('/x/public/attendance-kiosk/scan')).toBe(false)
  })
})
