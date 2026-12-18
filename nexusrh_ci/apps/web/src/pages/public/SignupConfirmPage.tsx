/**
 * Confirmation de l'inscription (`/inscription/confirmer#token=…`).
 *
 * Le jeton arrive dans le FRAGMENT de l'URL : le navigateur ne l'envoie ni au
 * serveur web ni dans l'en-tête Referer. Il est lu une fois puis effacé de la
 * barre d'adresse (history.replaceState), et transmis uniquement dans le CORPS
 * d'un POST. Le simple fait d'ouvrir la page ne crée rien : la création
 * n'a lieu qu'à la validation du mot de passe (un antivirus de messagerie qui
 * précharge le lien ne déclenche donc aucune création).
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api } from '@/lib/api'
import { passwordAcceptable } from './signup-options'

type Phase = 'form' | 'sending' | 'done'
type Failure = null | 'expired' | 'already' | 'generic' | 'password' | 'mismatch' | 'closed'

/** Lit `token` dans le fragment courant, puis l'efface de la barre d'adresse. */
function takeTokenFromHash(): string {
  if (typeof window === 'undefined') return ''
  const hash = window.location.hash.replace(/^#/, '')
  const token = new URLSearchParams(hash).get('token') ?? ''
  if (hash) {
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    } catch {
      // Navigateur sans History API : le fragment reste local au poste.
    }
  }
  return /^[A-Za-z0-9_-]{20,100}$/.test(token) ? token : ''
}

export default function SignupConfirmPage() {
  const { t } = useTranslation('signup')
  const [token] = useState(takeTokenFromHash)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [phase, setPhase] = useState<Phase>('form')
  const [failure, setFailure] = useState<Failure>(null)
  const [serverMessage, setServerMessage] = useState<string | null>(null)
  const [email, setEmail] = useState('')

  useEffect(() => { document.title = t('meta.title') }, [t])

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (phase === 'sending') return
    setServerMessage(null)
    if (!passwordAcceptable(password)) { setFailure('password'); return }
    if (password !== confirm) { setFailure('mismatch'); return }
    setFailure(null)
    setPhase('sending')
    try {
      const res = await api.post<{ ok: boolean; email: string }>('/public/signup/confirm', { token, password })
      setEmail(res.data.email)
      setPassword(''); setConfirm('')
      setPhase('done')
    } catch (err: unknown) {
      const e2 = err as { response?: { status?: number; data?: { error?: string; signupsClosed?: boolean } } }
      const status = e2.response?.status
      if (status === 410) setFailure('expired')
      else if (status === 409) setFailure('already')
      else if (status === 403 && e2.response?.data?.signupsClosed) setFailure('closed')
      else if (status === 400) { setFailure('password'); setServerMessage(e2.response?.data?.error ?? null) }
      else setFailure('generic')
      setPhase('form')
    }
  }

  const card = 'w-full max-w-md rounded-2xl border-2 border-[#0F1214] bg-white p-8 shadow-[8px_8px_0_0_#F04E10]'
  const field = 'w-full rounded-lg border border-[#D7DDE2] bg-white px-4 py-3 text-[15px] outline-none focus:border-[#F04E10] focus:ring-1 focus:ring-[#F04E10]'
  const label = 'mb-1.5 block text-xs font-bold uppercase tracking-[0.1em] text-[#5A6672]'
  const btn = 'inline-block rounded-lg bg-[#C43C08] px-6 py-3 text-sm font-bold text-white transition-all hover:bg-[#9E3007] disabled:opacity-60'

  let body: React.ReactNode
  if (!token) {
    body = (
      <div className={card}>
        <p role="alert" className="text-sm text-[#243038]">{t('confirm.noToken')}</p>
        <Link to="/inscription" className={`${btn} mt-6`}>{t('confirm.restart')}</Link>
      </div>
    )
  } else if (phase === 'done') {
    body = (
      <div role="status" className={`${card} text-center`}>
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-[#FFF3EE] text-2xl text-[#C43C08]" aria-hidden>✓</div>
        <h1 className="text-xl font-semibold">{t('confirm.doneTitle')}</h1>
        <p className="mt-3 text-sm leading-relaxed text-[#5A6672]">{t('confirm.doneText', { email })}</p>
        <Link to="/login" className={`${btn} mt-6`}>{t('confirm.doneCta')}</Link>
      </div>
    )
  } else if (failure === 'expired' || failure === 'already') {
    body = (
      <div className={card}>
        <p role="alert" className="text-sm text-[#243038]">{t(failure === 'expired' ? 'confirm.expired' : 'confirm.already')}</p>
        <div className="mt-6 flex flex-wrap gap-3">
          {failure === 'expired'
            ? <Link to="/inscription" className={btn}>{t('confirm.restart')}</Link>
            : <>
                <Link to="/login" className={btn}>{t('confirm.login')}</Link>
                <Link to="/forgot-password" className="px-2 py-3 text-sm font-bold text-[#C43C08] underline-offset-4 hover:underline">{t('confirm.forgot')}</Link>
              </>}
        </div>
      </div>
    )
  } else {
    const message =
      failure === 'mismatch' ? t('confirm.mismatch')
      : failure === 'password' ? (serverMessage ?? t('confirm.rules'))
      : failure === 'closed' ? t('form.closed')
      : failure === 'generic' ? t('confirm.errorGeneric')
      : null
    body = (
      <form onSubmit={onSubmit} noValidate className={card}>
        <h1 className="text-xl font-semibold">{t('confirm.title')}</h1>
        <p className="mt-2 text-sm text-[#5A6672]">{t('confirm.lead')}</p>
        <div className="mt-6 space-y-5">
          <div>
            <label className={label} htmlFor="sc-password">{t('confirm.password')}</label>
            <input id="sc-password" type="password" className={field} value={password}
              onChange={e => setPassword(e.target.value)} autoComplete="new-password" maxLength={128} required
              aria-describedby="sc-rules" />
            <span id="sc-rules" className="mt-1.5 block text-[11px] text-[#6B7785]">{t('confirm.rules')}</span>
          </div>
          <div>
            <label className={label} htmlFor="sc-confirm">{t('confirm.passwordConfirm')}</label>
            <input id="sc-confirm" type="password" className={field} value={confirm}
              onChange={e => setConfirm(e.target.value)} autoComplete="new-password" maxLength={128} required />
          </div>
        </div>
        {message && (
          <p role="alert" className="mt-5 rounded-lg border border-[#F04E10] bg-[#FFF3EE] px-4 py-3 text-sm font-medium text-[#C43C08]">{message}</p>
        )}
        <button type="submit" disabled={phase === 'sending'} className={`${btn} mt-6`}>
          {phase === 'sending' ? t('confirm.sending') : t('confirm.submit')}
        </button>
      </form>
    )
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F7F8F9] p-6 text-[#0F1214]">
      {body}
    </div>
  )
}
