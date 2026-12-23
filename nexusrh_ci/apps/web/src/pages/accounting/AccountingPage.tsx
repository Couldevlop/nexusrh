/** Écritures comptables de la paie clôturée (module opt-in « accounting »). */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { BookOpenCheck, Download } from 'lucide-react'
import { api } from '@/lib/api'
import { AccountsForm } from '@/components/accounting/AccountsForm'
import { JournalTable, type Journal } from '@/components/accounting/JournalTable'
import { download, financeErrorKey } from '@/components/accounting/finance-api'

interface PayrollJournal { month: string; journals: Journal[]; openPayslips: number; otherCurrencyPayslips: number }

/** Mois précédent (AAAA-MM) : le dernier qui a des chances d'être clôturé. */
function previousMonth(): string {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7)
}

export default function AccountingPage() {
  const { t } = useTranslation('accounting')
  const [month, setMonth] = useState(previousMonth)
  const [exportError, setExportError] = useState<string | null>(null)
  const { data, error, isFetching, refetch } = useQuery<PayrollJournal>({
    queryKey: ['accounting', 'payroll', month],
    queryFn: async () => (await api.get(`/accounting/payroll-journal?month=${month}`)).data,
    enabled: /^\d{4}-\d{2}$/.test(month),
    retry: false,
  })

  async function exportFile(format: 'CSV' | 'XLSX') {
    setExportError(null)
    try {
      await download(`/accounting/payroll-journal/export?month=${month}&format=${format}`, `journal-paie_${month}.${format.toLowerCase()}`)
    } catch { setExportError(t('errors.export')) }
  }

  const ready = (data?.journals.length ?? 0) > 0 && !error
  return (
    <div className="space-y-6 p-6">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary"><BookOpenCheck className="h-5 w-5" /></div>
        <div>
          <h1 className="text-xl font-bold">{t('title')}</h1>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">{t('month')}
          <input type="month" data-testid="accounting-month" value={month} onChange={e => setMonth(e.target.value)}
            className="ml-2 rounded-md border border-border bg-background px-2 py-1.5 text-sm" />
        </label>
        {(['XLSX', 'CSV'] as const).map(format => (
          <button key={format} type="button" data-testid={`export-${format}`} disabled={!ready} onClick={() => void exportFile(format)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm font-medium disabled:opacity-50">
            <Download className="h-4 w-4" /> {t(`export.${format}`)}
          </button>
        ))}
      </div>
      {exportError && <p className="text-sm text-rose-700">{exportError}</p>}
      {error && <p data-testid="accounting-error" className="text-sm text-rose-700">{t(financeErrorKey(error))}</p>}
      {isFetching && !data && <p className="text-sm text-muted-foreground">{t('loading')}</p>}
      {data && !error && (
        <>
          {data.openPayslips > 0 && <p className="text-sm text-amber-800">{t('openPayslips', { count: data.openPayslips })}</p>}
          {data.otherCurrencyPayslips > 0 && <p className="text-sm text-amber-800">{t('otherCurrency', { count: data.otherCurrencyPayslips })}</p>}
          {data.journals.length === 0 && <p className="text-sm text-muted-foreground">{t('noClosedPayroll')}</p>}
          {data.journals.map((j, i) => <JournalTable key={`${j.entity}-${i}`} journal={j} />)}
        </>
      )}
      <AccountsForm url="/accounting/accounts" onSaved={() => void refetch()} />
    </div>
  )
}
