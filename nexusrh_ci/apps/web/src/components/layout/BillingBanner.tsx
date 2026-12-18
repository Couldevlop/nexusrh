/**
 * Bandeau de facturation (abonnement SaaS).
 *
 * Lit `GET /billing/status` (rafraîchi toutes les 5 min) :
 *  - `locked`   : TOUS les rôles voient le bandeau rouge permanent (la lecture
 *                 seule les touche tous) ; seul l'admin a le lien vers l'onglet.
 *  - `overdue`  : admin seulement, orange appuyé.
 *  - `due_soon` : admin seulement, orange.
 * Un manager ou un employé ne règle pas la facture du client : rien à leur dire
 * tant que le compte n'est pas verrouillé.
 *
 * Écoute aussi `nexusrh:billing-locked` (émis par l'intercepteur sur un 402) :
 * message transitoire + relecture immédiate du statut.
 */
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Lock } from 'lucide-react'
import { api, formatDate } from '@/lib/api'
import { useAuthStore } from '@/stores/authStore'

export interface BillingStatus {
  state: 'ok' | 'due_soon' | 'overdue' | 'locked'
  invoiceNumber: string | null
  dueDate: string | null
}

const TOAST_MS = 6000

export default function BillingBanner() {
  const { t } = useTranslation('nav')
  const qc = useQueryClient()
  const token = useAuthStore(s => s.token)
  const role = useAuthStore(s => s.user?.role)
  const isAdmin = role === 'admin'
  const [toast, setToast] = useState<string | null>(null)

  const { data } = useQuery<BillingStatus>({
    queryKey: ['billing-status'],
    enabled: !!token,
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
    queryFn: () => api.get<BillingStatus>('/billing/status').then(r => r.data),
  })

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onLocked = (e: Event) => {
      const message = (e as CustomEvent<{ message?: string }>).detail?.message
      setToast(message || t('billing.readOnlyToast'))
      clearTimeout(timer)
      timer = setTimeout(() => setToast(null), TOAST_MS)
      void qc.invalidateQueries({ queryKey: ['billing-status'] })
    }
    window.addEventListener('nexusrh:billing-locked', onLocked)
    return () => {
      window.removeEventListener('nexusrh:billing-locked', onLocked)
      clearTimeout(timer)
    }
  }, [qc, t])

  const state = data?.state ?? 'ok'
  const visible = state === 'locked' || (isAdmin && (state === 'due_soon' || state === 'overdue'))
  const number = data?.invoiceNumber ?? ''
  const due = data?.dueDate ? formatDate(data.dueDate) : ''

  return (
    <>
      {visible && (
        <div
          role="status"
          data-testid="billing-banner"
          data-state={state}
          className={`flex items-center gap-3 border-b px-4 py-2 text-sm ${
            state === 'locked'
              ? 'border-red-300 bg-red-600 text-white'
              : state === 'overdue'
                ? 'border-orange-400 bg-orange-500 text-white'
                : 'border-orange-200 bg-orange-50 text-orange-900'
          }`}
        >
          {state === 'locked' ? <Lock className="h-4 w-4 shrink-0" /> : <AlertTriangle className="h-4 w-4 shrink-0" />}
          <span className="flex-1">
            {state === 'locked'
              ? t(number ? 'billing.locked' : 'billing.lockedNoInvoice', { number })
              : t(state === 'overdue' ? 'billing.overdue' : 'billing.dueSoon', { number, date: due })}
          </span>
          {isAdmin && (
            <Link
              to="/settings?tab=billing"
              data-testid="billing-banner-link"
              className="shrink-0 font-semibold underline underline-offset-2 hover:no-underline"
            >
              {t('billing.cta')}
            </Link>
          )}
        </div>
      )}
      {toast && (
        <div
          role="alert"
          data-testid="billing-toast"
          className="fixed bottom-4 right-4 z-50 max-w-sm rounded-md bg-red-600 px-4 py-3 text-sm text-white shadow-lg"
        >
          {toast}
        </div>
      )}
    </>
  )
}
