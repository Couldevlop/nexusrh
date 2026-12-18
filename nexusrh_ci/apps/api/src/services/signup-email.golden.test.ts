/**
 * GOLDEN — Courriels de l'inscription en ligne : contenu du visiteur échappé,
 * aucun saut de ligne dans le sujet, aucun mot de passe transmis.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { sendMailMock } = vi.hoisted(() => ({ sendMailMock: vi.fn().mockResolvedValue(undefined) }))
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn(() => ({ sendMail: sendMailMock, verify: vi.fn() })) },
  createTransport: vi.fn(() => ({ sendMail: sendMailMock, verify: vi.fn() })),
}))
vi.mock('../db/pool.js', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }))
vi.mock('../config.js', () => ({
  config: {
    env: 'test',
    smtp: { host: 'smtp.test', port: 587, user: 'u', pass: 'p', from: 'NexusRH <no-reply@openlabconsulting.com>' },
    jwt: { secret: 'test-secret-minimum-32-characters-ok!' },
  },
}))

import { sendSignupNotificationEmail, sendSignupVerificationEmail } from './email.js'

beforeEach(() => { sendMailMock.mockReset().mockResolvedValue(undefined) })

interface Sent { html: string; text: string; subject: string; to: string; replyTo?: string }

describe('sendSignupVerificationEmail', () => {
  it('échappe la raison sociale, porte le lien et ne parle d’aucun mot de passe en clair', async () => {
    await sendSignupVerificationEmail({
      to: 'awa@acme.ci', firstName: '<b>Awa</b>', company: '<img src=x onerror=alert(1)>',
      verifyUrl: 'https://app.test/inscription/confirmer#token=abc_DEF-123', expiresInHours: 24, lang: 'fr',
    })
    const sent = sendMailMock.mock.calls[0]![0] as Sent
    expect(sent.to).toBe('awa@acme.ci')
    expect(sent.html).not.toContain('<img src=x')
    expect(sent.html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(sent.html).toContain('https://app.test/inscription/confirmer#token=abc_DEF-123')
    expect(sent.subject).toBe('NexusRH — confirmez votre adresse')
    expect(sent.text).not.toMatch(/mot de passe\s*:/i)
  })
  it('version anglaise', async () => {
    await sendSignupVerificationEmail({
      to: 'a@b.ci', firstName: 'Awa', company: 'ACME', verifyUrl: 'https://x/#token=y', expiresInHours: 24, lang: 'en',
    })
    const sent = sendMailMock.mock.calls[0]![0] as Sent
    expect(sent.subject).toBe('NexusRH — confirm your email')
    expect(sent.html).toContain('lang="en"')
  })
})

describe('sendSignupNotificationEmail', () => {
  it('sujet sans caractère de contrôle, valeurs échappées, réponse au prospect', async () => {
    await sendSignupNotificationEmail({
      to: 'waopron@openlabconsulting.com', company: 'ACME\r\nBcc: evil@x.y', fullName: 'Awa <K>',
      email: 'awa@acme.ci', country: 'Côte d\'Ivoire', city: 'Abidjan', headcount: '21-50', plan: 'business',
      partnerCode: 'XYZ', partnerLabel: null, tenantSlug: 'acme', trialEndsAt: '2027-01-17',
    })
    const sent = sendMailMock.mock.calls[0]![0] as Sent
    expect(sent.subject).not.toMatch(/[\r\n]/)
    expect(sent.replyTo).toBe('awa@acme.ci')
    expect(sent.html).toContain('Awa &lt;K&gt;')
    expect(sent.html).toContain('XYZ (code non reconnu)')
  })
})
