/**
 * Inscription en ligne — pages publiques.
 *
 * Invariants : aucun prix affiché, captcha et consentements transmis, écran de
 * succès neutre (jamais « compte créé »), jeton lu dans le FRAGMENT puis effacé
 * de la barre d'adresse et envoyé dans le corps du POST, aucune création à la
 * simple ouverture du lien.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: { get: getMock, post: postMock, put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

vi.mock('react-i18next', async () => {
  const fr = (await import('@/i18n/locales/fr/signup.json')).default as Record<string, unknown>
  const resolve = (key: string, opts?: Record<string, string>): string => {
    const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], fr)
    if (typeof v !== 'string') return key
    return v.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => opts?.[k] ?? '')
  }
  return {
    useTranslation: () => ({ t: resolve, i18n: { language: 'fr', changeLanguage: vi.fn() } }),
    Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
    initReactI18next: { type: '3rdParty', init: () => {} },
  }
})

import SignupPage from './SignupPage'
import SignupConfirmPage from './SignupConfirmPage'
import { passwordAcceptable } from './signup-options'

const CHALLENGE = { token: 'nonce.9999999999999.sig', question: '3 + sept ?' }

beforeEach(() => {
  getMock.mockReset().mockResolvedValue({ data: CHALLENGE })
  postMock.mockReset().mockResolvedValue({ data: { ok: true } })
})
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/') })

const renderSignup = (url = '/inscription?plan=business&code=cab-01') =>
  render(<MemoryRouter initialEntries={[url]}><SignupPage /></MemoryRouter>)

function fillSignup() {
  fireEvent.change(screen.getByLabelText(/Raison sociale/i), { target: { value: 'ACME CI' } })
  fireEvent.change(screen.getByLabelText(/^Ville$/i), { target: { value: 'Abidjan' } })
  fireEvent.change(screen.getByLabelText(/Effectif estimé/i), { target: { value: '21-50' } })
  fireEvent.change(screen.getByLabelText(/Prénom/i), { target: { value: 'Awa' } })
  fireEvent.change(screen.getByLabelText(/^Nom$/i), { target: { value: 'Koné' } })
  fireEvent.change(screen.getByLabelText(/E-mail professionnel/i), { target: { value: 'awa@acme.ci' } })
  fireEvent.change(screen.getByLabelText(/Test anti-robot/i), { target: { value: '10' } })
}

describe('SignupPage', () => {
  it('n’affiche aucun prix et rappelle l’offre choisie', () => {
    const { container } = renderSignup()
    expect(container.textContent).not.toMatch(/FCFA|F CFA|\d[\d\s]{3,}\s?F\b/)
    expect(screen.getByText(/Offre envisagée : Business/)).toBeTruthy()
  })

  it('refuse l’envoi sans les deux consentements', async () => {
    renderSignup()
    fireEvent.focus(screen.getByLabelText(/Raison sociale/i))
    await waitFor(() => expect(getMock).toHaveBeenCalled())
    fillSignup()
    fireEvent.click(screen.getByText(/Créer mon espace d'essai/i))
    expect(await screen.findByText(/Merci d'accepter/i)).toBeTruthy()
    expect(postMock).not.toHaveBeenCalled()
  })

  it('envoie la demande (captcha, consentements, code partenaire, offre) puis un écran neutre', async () => {
    renderSignup()
    fireEvent.focus(screen.getByLabelText(/Raison sociale/i))
    await waitFor(() => expect(getMock).toHaveBeenCalled())
    expect(String(getMock.mock.calls[0]![0])).toContain('/public/demo/captcha')
    fillSignup()
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
    fireEvent.click(screen.getByText(/Créer mon espace d'essai/i))
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1))
    const [url, body] = postMock.mock.calls[0]! as [string, Record<string, unknown>]
    expect(url).toBe('/public/signup/request')
    expect(body).toMatchObject({
      company: 'ACME CI', countryCode: 'CIV', headcount: '21-50', email: 'awa@acme.ci',
      partnerCode: 'cab-01', plan: 'business', acceptTerms: true, acceptDataProcessing: true,
      captchaToken: CHALLENGE.token, captchaAnswer: '10', website: '',
    })
    expect(await screen.findByText(/Vérifiez votre boîte e-mail/i)).toBeTruthy()
  })

  it('inscriptions fermées : message dédié', async () => {
    postMock.mockRejectedValueOnce({ response: { status: 403, data: { signupsClosed: true, error: 'x' } } })
    renderSignup('/inscription')
    fireEvent.focus(screen.getByLabelText(/Raison sociale/i))
    await waitFor(() => expect(getMock).toHaveBeenCalled())
    fillSignup()
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
    fireEvent.click(screen.getByText(/Créer mon espace d'essai/i))
    expect(await screen.findByText(/momentanément fermées/i)).toBeTruthy()
  })
})

describe('SignupConfirmPage', () => {
  const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde'
  const open = () => {
    window.history.replaceState(null, '', `/inscription/confirmer#token=${TOKEN}`)
    return render(<MemoryRouter><SignupConfirmPage /></MemoryRouter>)
  }

  it('lit le jeton dans le fragment, l’efface de l’adresse et ne crée rien à l’ouverture', () => {
    open()
    expect(window.location.hash).toBe('')
    expect(postMock).not.toHaveBeenCalled()
    expect(screen.getByText(/Choisissez votre mot de passe/i)).toBeTruthy()
  })

  it('mot de passe trop simple ou différent : refus local, aucun appel', () => {
    open()
    fireEvent.change(screen.getByLabelText(/^Mot de passe$/i), { target: { value: 'abcdefghijkl' } })
    fireEvent.change(screen.getByLabelText(/Confirmer le mot de passe/i), { target: { value: 'abcdefghijkl' } })
    fireEvent.click(screen.getByRole('button', { name: /Créer mon espace/i }))
    expect(postMock).not.toHaveBeenCalled()
  })

  it('envoie le jeton dans le corps et affiche l’écran de connexion', async () => {
    postMock.mockResolvedValueOnce({ data: { ok: true, email: 'awa@acme.ci' } })
    open()
    fireEvent.change(screen.getByLabelText(/^Mot de passe$/i), { target: { value: 'Abidjan-2026-paie' } })
    fireEvent.change(screen.getByLabelText(/Confirmer le mot de passe/i), { target: { value: 'Abidjan-2026-paie' } })
    fireEvent.click(screen.getByRole('button', { name: /Créer mon espace/i }))
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1))
    expect(postMock.mock.calls[0]).toEqual(['/public/signup/confirm', { token: TOKEN, password: 'Abidjan-2026-paie' }])
    expect(await screen.findByText(/Votre espace d'essai est prêt/i)).toBeTruthy()
    expect(screen.getByText(/awa@acme\.ci/)).toBeTruthy()
  })

  it('lien expiré → proposer de recommencer', async () => {
    postMock.mockRejectedValueOnce({ response: { status: 410, data: {} } })
    open()
    fireEvent.change(screen.getByLabelText(/^Mot de passe$/i), { target: { value: 'Abidjan-2026-paie' } })
    fireEvent.change(screen.getByLabelText(/Confirmer le mot de passe/i), { target: { value: 'Abidjan-2026-paie' } })
    fireEvent.click(screen.getByRole('button', { name: /Créer mon espace/i }))
    expect(await screen.findByText(/invalide, expiré ou déjà utilisé/i)).toBeTruthy()
    expect(screen.getByText(/Recommencer l'inscription/i)).toBeTruthy()
  })

  it('sans jeton : message et lien vers l’inscription', () => {
    window.history.replaceState(null, '', '/inscription/confirmer')
    render(<MemoryRouter><SignupConfirmPage /></MemoryRouter>)
    expect(screen.getByText(/lien est incomplet/i)).toBeTruthy()
  })
})

describe('passwordAcceptable', () => {
  it('même règle que l’API', () => {
    expect(passwordAcceptable('Abcdefghij12')).toBe(true)
    expect(passwordAcceptable('abcdefghij12')).toBe(false)
    expect(passwordAcceptable('Ab1!')).toBe(false)
  })
})
