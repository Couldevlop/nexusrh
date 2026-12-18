/**
 * Inscription en ligne — essai de 30 jours (`/inscription`).
 *
 * Aucun prix n'est affiché (la vitrine reste « Sur devis »). L'offre éventuelle
 * arrive par `?plan=` et n'est qu'une indication commerciale. Le formulaire
 * n'envoie qu'une DEMANDE : rien n'est créé tant que l'adresse n'est pas
 * confirmée par le lien reçu. La réponse du serveur est la même que l'adresse
 * soit nouvelle ou non : l'écran de succès ne dit donc jamais « compte créé ».
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '@/lib/api'
import { PLAN_OFFER_TYPES, type PlanOfferType } from './plan-offers'
import { SIGNUP_COUNTRIES, SIGNUP_HEADCOUNTS } from './signup-options'

type Status = 'idle' | 'sending' | 'sent' | 'error'

const EMPTY = {
  company: '', countryCode: 'CIV', city: '', headcount: '', firstName: '', lastName: '',
  email: '', phone: '', partnerCode: '', captchaAnswer: '', website: '',
}

function isPlan(v: string | null): v is PlanOfferType {
  return v !== null && (PLAN_OFFER_TYPES as readonly string[]).includes(v)
}

export default function SignupPage() {
  const { t, i18n } = useTranslation('signup')
  const [params] = useSearchParams()
  const planParam = params.get('plan')
  const plan = isPlan(planParam) ? planParam : null
  const [form, setForm] = useState({ ...EMPTY, partnerCode: (params.get('code') ?? '').slice(0, 32) })
  const [consents, setConsents] = useState({ terms: false, data: false })
  const [captcha, setCaptcha] = useState<{ token: string; question: string } | null>(null)
  const [status, setStatus] = useState<Status>('idle')
  const [error, setError] = useState<string | null>(null)
  const asked = useRef(false)

  useEffect(() => { document.title = t('meta.title') }, [t])

  const lang: 'fr' | 'en' = i18n.language?.startsWith('en') ? 'en' : 'fr'

  const set = (k: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))

  const loadCaptcha = useCallback(async () => {
    try {
      const res = await api.get<{ token: string; question: string }>(`/public/demo/captcha?lang=${lang}`)
      setCaptcha(res.data)
    } catch {
      setCaptcha(null)
    }
  }, [lang])

  const onFirstTouch = () => {
    if (asked.current) return
    asked.current = true
    void loadCaptcha()
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (status === 'sending') return
    if (!consents.terms || !consents.data) {
      setError(t('form.errorConsent'))
      setStatus('error')
      return
    }
    setStatus('sending')
    setError(null)
    try {
      await api.post('/public/signup/request', {
        company: form.company.trim(),
        countryCode: form.countryCode,
        city: form.city.trim(),
        headcount: form.headcount,
        firstName: form.firstName.trim(),
        lastName: form.lastName.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
        partnerCode: form.partnerCode.trim(),
        acceptTerms: true,
        acceptDataProcessing: true,
        lang,
        captchaToken: captcha?.token ?? '',
        captchaAnswer: form.captchaAnswer.trim(),
        website: form.website,
        ...(plan ? { plan } : {}),
      })
      setStatus('sent')
    } catch (err: unknown) {
      const e2 = err as { response?: { status?: number; data?: { error?: string; signupsClosed?: boolean } } }
      const data = e2.response?.data
      setError(data?.signupsClosed ? t('form.closed') : (data?.error ?? t('form.errorGeneric')))
      setStatus('error')
      void loadCaptcha() // le défi précédent est consommé
      setForm(f => ({ ...f, captchaAnswer: '' }))
    }
  }

  const field = 'w-full rounded-lg border border-[#D7DDE2] bg-white px-4 py-3 text-[15px] text-[#0F1214] outline-none transition-colors placeholder:text-[#A9B4BD] focus:border-[#F04E10] focus:ring-1 focus:ring-[#F04E10]'
  const label = 'mb-1.5 block text-xs font-bold uppercase tracking-[0.1em] text-[#5A6672]'
  const optional = <span className="normal-case opacity-60">({t('form.optional')})</span>

  return (
    <div className="min-h-screen bg-[#F7F8F9] text-[#0F1214]">
      <div className="border-b border-[#E4E8EB] bg-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-5">
          <Link to="/" className="flex items-center gap-3 text-sm font-medium text-[#5A6672] transition-colors hover:text-[#C43C08]">
            <span aria-hidden>←</span> {t('page.back')}
          </Link>
          <img src="/openlab.png" alt="OpenLab Consulting" className="h-7 w-auto" />
        </div>
      </div>

      <main className="mx-auto grid max-w-5xl gap-10 px-6 py-12 lg:grid-cols-[1fr_1.4fr]">
        <section>
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#C43C08]">{t('page.eyebrow')}</p>
          <h1 className="mt-3 text-3xl font-semibold leading-tight">{t('page.title')}</h1>
          <p className="mt-4 text-[15px] leading-relaxed text-[#5A6672]">{t('page.lead')}</p>
          <ul className="mt-6 space-y-3 text-sm text-[#243038]">
            {(['p1', 'p2', 'p3'] as const).map(k => (
              <li key={k} className="flex gap-3"><span aria-hidden className="font-bold text-[#C43C08]">✓</span>{t(`page.points.${k}`)}</li>
            ))}
          </ul>
          <p className="mt-8 text-sm text-[#5A6672]">
            {t('page.preferDemo')}{' '}
            <Link to="/#demo" className="font-bold text-[#C43C08] underline-offset-4 hover:underline">{t('page.demoLink')}</Link>
          </p>
        </section>

        {status === 'sent' ? (
          <div role="status" className="rounded-2xl border-2 border-[#0F1214] bg-white p-8 text-center shadow-[8px_8px_0_0_#F04E10]">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-[#FFF3EE] text-2xl text-[#C43C08]" aria-hidden>✉</div>
            <h2 className="text-xl font-semibold">{t('sent.title')}</h2>
            <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[#5A6672]">{t('sent.text')}</p>
            <p className="mx-auto mt-3 max-w-sm text-xs leading-relaxed text-[#6B7785]">{t('sent.spam')}</p>
          </div>
        ) : (
          <form onSubmit={onSubmit} onFocusCapture={onFirstTouch} noValidate
            className="relative rounded-2xl border-2 border-[#0F1214] bg-white p-6 shadow-[8px_8px_0_0_#F04E10] sm:p-8">
            {plan && (
              <p className="mb-5 rounded-lg border border-[#F04E10] bg-[#FFF3EE] px-4 py-3 text-sm font-semibold text-[#C43C08]">
                {t('form.planChosen', { plan: t(`form.planNames.${plan}`) })}
              </p>
            )}
            <h2 className="mb-4 text-sm font-bold text-[#243038]">{t('form.sectionCompany')}</h2>
            <div className="grid gap-5 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className={label} htmlFor="su-company">{t('form.company')}</label>
                <input id="su-company" className={field} value={form.company} onChange={set('company')}
                  required minLength={2} maxLength={160} autoComplete="organization" />
              </div>
              <div>
                <label className={label} htmlFor="su-country">{t('form.country')}</label>
                <select id="su-country" className={field} value={form.countryCode} onChange={set('countryCode')}>
                  {SIGNUP_COUNTRIES.map(c => <option key={c} value={c}>{t(`countries.${c}`)}</option>)}
                </select>
              </div>
              <div>
                <label className={label} htmlFor="su-city">{t('form.city')}</label>
                <input id="su-city" className={field} value={form.city} onChange={set('city')}
                  required minLength={2} maxLength={100} autoComplete="address-level2" />
              </div>
              <div className="sm:col-span-2">
                <label className={label} htmlFor="su-headcount">{t('form.headcount')}</label>
                <select id="su-headcount" className={field} value={form.headcount} onChange={set('headcount')} required>
                  <option value="">{t('form.headcountPh')}</option>
                  {SIGNUP_HEADCOUNTS.map(h => <option key={h} value={h}>{t(`form.headcounts.${h}`)}</option>)}
                </select>
              </div>
            </div>

            <h2 className="mb-4 mt-8 text-sm font-bold text-[#243038]">{t('form.sectionAdmin')}</h2>
            <div className="grid gap-5 sm:grid-cols-2">
              <div>
                <label className={label} htmlFor="su-first">{t('form.firstName')}</label>
                <input id="su-first" className={field} value={form.firstName} onChange={set('firstName')}
                  required maxLength={100} autoComplete="given-name" />
              </div>
              <div>
                <label className={label} htmlFor="su-last">{t('form.lastName')}</label>
                <input id="su-last" className={field} value={form.lastName} onChange={set('lastName')}
                  required maxLength={100} autoComplete="family-name" />
              </div>
              <div>
                <label className={label} htmlFor="su-email">{t('form.email')}</label>
                <input id="su-email" type="email" className={field} value={form.email} onChange={set('email')}
                  required maxLength={254} autoComplete="email" />
              </div>
              <div>
                <label className={label} htmlFor="su-phone">{t('form.phone')} {optional}</label>
                <input id="su-phone" className={field} value={form.phone} onChange={set('phone')}
                  maxLength={40} autoComplete="tel" />
              </div>
              <div>
                <label className={label} htmlFor="su-partner">{t('form.partnerCode')} {optional}</label>
                <input id="su-partner" className={field} value={form.partnerCode} onChange={set('partnerCode')}
                  maxLength={32} autoComplete="off" aria-describedby="su-partner-hint" />
                <span id="su-partner-hint" className="mt-1.5 block text-[11px] text-[#6B7785]">{t('form.partnerCodeHint')}</span>
              </div>
              <div>
                <label className={label} htmlFor="su-captcha">{t('form.captcha')}</label>
                <div className="flex items-center gap-2">
                  <span className="shrink-0 rounded-lg border border-[#D7DDE2] bg-[#FFF3EE] px-3 py-3 font-mono text-[15px] font-bold text-[#C43C08]">
                    {captcha?.question ?? '…'}
                  </span>
                  <input id="su-captcha" className={field} value={form.captchaAnswer} onChange={set('captchaAnswer')}
                    inputMode="numeric" required maxLength={6} autoComplete="off" />
                </div>
                <button type="button" onClick={() => void loadCaptcha()}
                  className="mt-1.5 text-[11px] text-[#5A6672] underline-offset-2 hover:underline">
                  {t('form.captchaReload')}
                </button>
              </div>
            </div>

            <div className="mt-7 space-y-3 text-sm text-[#243038]">
              <label className="flex items-start gap-3">
                <input type="checkbox" className="mt-1" checked={consents.terms}
                  onChange={e => setConsents(c => ({ ...c, terms: e.target.checked }))} />
                <span>
                  {t('form.acceptTermsBefore')}{' '}
                  <Link to="/legal/conditions" target="_blank" rel="noopener noreferrer" className="font-semibold text-[#C43C08] underline-offset-2 hover:underline">{t('form.acceptTermsLink')}</Link>
                </span>
              </label>
              <label className="flex items-start gap-3">
                <input type="checkbox" className="mt-1" checked={consents.data}
                  onChange={e => setConsents(c => ({ ...c, data: e.target.checked }))} />
                <span>
                  {t('form.acceptDataBefore')}{' '}
                  <Link to="/legal/confidentialite" target="_blank" rel="noopener noreferrer" className="font-semibold text-[#C43C08] underline-offset-2 hover:underline">{t('form.acceptDataLink')}</Link>
                </span>
              </label>
            </div>

            {/* Piège à robots : hors flux, hors tabulation, hors lecteurs d'écran. */}
            <div aria-hidden className="absolute h-0 w-0 overflow-hidden opacity-0">
              <label htmlFor="su-website">Website</label>
              <input id="su-website" name="website" tabIndex={-1} autoComplete="off"
                value={form.website} onChange={set('website')} />
            </div>

            {error && (
              <p role="alert" className="mt-5 rounded-lg border border-[#F04E10] bg-[#FFF3EE] px-4 py-3 text-sm font-medium text-[#C43C08]">
                {error}
              </p>
            )}

            <button type="submit" disabled={status === 'sending'}
              className="mt-7 rounded-lg bg-[#C43C08] px-7 py-4 text-sm font-bold text-white transition-all hover:bg-[#9E3007] disabled:opacity-60">
              {status === 'sending' ? t('form.sending') : t('form.submit')}
            </button>
          </form>
        )}
      </main>
    </div>
  )
}
