/**
 * Onglet « Abonnement et factures » (admin du tenant) — GET /billing/me.
 * Le PDF d'une facture est lu en blob via l'instance axios (le JWT n'est pas
 * transmis par un simple lien).
 */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2, FileText } from 'lucide-react'
import { api, formatDate, formatFCFA } from '@/lib/api'

interface BillingInvoice {
  id: string
  number: string
  kind: string
  reason: string
  installmentNo: number
  periodStart: string
  periodEnd: string
  dueDate: string
  amountFcfa: number
  paidFcfa: number
  status: string
  creditOf: string | null
  issuedAt: string
}

interface BillingMe {
  subscription: {
    billingEnabled: boolean
    planType: string | null
    tierIndex: number | null
    cycle: string
    periodStart: string | null
    periodEnd: string | null
    state: string
    employeesCounted: number | null
  }
  invoices: BillingInvoice[]
  bank: {
    bankName: string | null
    accountHolder: string | null
    rib: string | null
    iban: string | null
    swift: string | null
  }
  taxMention: string
}

export default function BillingTab() {
  const { t } = useTranslation('settings')
  const [pdfError, setPdfError] = useState<'pdfFailed' | 'pdfPending' | null>(null)
  const { data, isLoading, isError } = useQuery<BillingMe>({
    queryKey: ['billing-me'],
    queryFn: () => api.get<BillingMe>('/billing/me').then(r => r.data),
  })

  async function openPdf(inv: BillingInvoice) {
    setPdfError(null)
    try {
      const res = await api.get(`/billing/invoices/${inv.id}/pdf`, { responseType: 'blob' })
      const url = URL.createObjectURL(new Blob([res.data as BlobPart], { type: 'application/pdf' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${inv.number}.pdf`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (err) {
      // 409 : facture encore en certification à la DGI.
      setPdfError((err as { response?: { status?: number } }).response?.status === 409 ? 'pdfPending' : 'pdfFailed')
    }
  }

  if (isLoading) return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t('billing.loading')}</div>
  if (isError || !data) return <p className="text-sm text-red-600">{t('billing.loadFailed')}</p>

  const { subscription: sub, invoices, bank } = data
  if (!sub.billingEnabled) {
    return <p data-testid="billing-disabled" className="text-sm text-muted-foreground">{t('billing.disabled')}</p>
  }

  const due = invoices.filter(i => i.kind === 'invoice' && i.status === 'due')
  const balance = due.reduce((s, i) => s + Math.max(0, i.amountFcfa - i.paidFcfa), 0)
  const nextDue = due.map(i => i.dueDate).sort()[0] ?? null
  const plan = sub.planType
    ? t(`billing.plan.${sub.planType}`, { defaultValue: sub.planType }) + (sub.tierIndex !== null ? ` — ${t('billing.tier', { n: sub.tierIndex + 1 })}` : '')
    : '—'
  const reference = due[0]?.number ?? 'NX-AAAA-NNNN'

  return (
    <div className="space-y-6 max-w-4xl">
      <section className="grid grid-cols-1 gap-3 rounded-lg border bg-card p-4 text-sm sm:grid-cols-2">
        <div><div className="text-xs text-muted-foreground">{t('billing.offer')}</div><div data-testid="billing-plan" className="font-medium">{plan}</div></div>
        <div><div className="text-xs text-muted-foreground">{t('billing.period')}</div>
          <div className="font-medium">{sub.periodStart && sub.periodEnd ? `${formatDate(sub.periodStart)} → ${formatDate(sub.periodEnd)}` : '—'}</div></div>
        <div><div className="text-xs text-muted-foreground">{t('billing.employeesCounted')}</div>
          <div data-testid="billing-employees" className="font-medium">{sub.employeesCounted ?? '—'}</div></div>
        <div><div className="text-xs text-muted-foreground">{t('billing.nextDue')}</div>
          <div className="font-medium">{nextDue ? formatDate(nextDue) : '—'}</div></div>
        <div><div className="text-xs text-muted-foreground">{t('billing.balance')}</div>
          <div data-testid="billing-balance" className="font-semibold">{formatFCFA(balance)}</div></div>
      </section>

      <section data-testid="billing-bank" className="rounded-lg border bg-card p-4 text-sm space-y-1">
        <h3 className="font-semibold">{t('billing.bankTitle')}</h3>
        <div>{t('billing.bankName')} : {bank.bankName ?? '—'}</div>
        <div>{t('billing.accountHolder')} : {bank.accountHolder ?? '—'}</div>
        <div>RIB : {bank.rib ?? '—'}</div>
        <div>IBAN : {bank.iban ?? '—'}</div>
        <div>SWIFT : {bank.swift ?? '—'}</div>
        <p className="pt-2 text-muted-foreground">{t('billing.referenceHint', { reference })}</p>
        <p className="text-xs text-muted-foreground">{data.taxMention}</p>
      </section>

      <section className="space-y-2">
        <h3 className="font-semibold">{t('billing.invoicesTitle')}</h3>
        {pdfError && <p className="text-sm text-red-600">{t(`billing.${pdfError}`)}</p>}
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('billing.col.number')}</th>
                <th className="px-3 py-2">{t('billing.col.period')}</th>
                <th className="px-3 py-2">{t('billing.col.dueDate')}</th>
                <th className="px-3 py-2 text-right">{t('billing.col.amount')}</th>
                <th className="px-3 py-2 text-right">{t('billing.col.paid')}</th>
                <th className="px-3 py-2">{t('billing.col.status')}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {invoices.length === 0 && (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">{t('billing.empty')}</td></tr>
              )}
              {invoices.map(inv => (
                <tr key={inv.id} data-testid={`billing-invoice-${inv.id}`} className="border-t">
                  <td className="px-3 py-2 font-mono">{inv.number}</td>
                  <td className="px-3 py-2">{formatDate(inv.periodStart)} → {formatDate(inv.periodEnd)}</td>
                  <td className="px-3 py-2">{formatDate(inv.dueDate)}</td>
                  <td className="px-3 py-2 text-right">{formatFCFA(inv.amountFcfa)}</td>
                  <td className="px-3 py-2 text-right">{formatFCFA(inv.paidFcfa)}</td>
                  <td className="px-3 py-2">{t(`billing.status.${inv.status}`, { defaultValue: inv.status })}</td>
                  <td className="px-3 py-2 text-right">
                    <button
                      type="button"
                      data-testid={`billing-pdf-${inv.id}`}
                      onClick={() => { void openPdf(inv) }}
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                    >
                      <FileText className="h-3 w-3" />{t('billing.pdf')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
