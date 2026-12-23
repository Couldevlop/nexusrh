/** Journal des ventes d'OpenLab : factures, avoirs et virements reçus. */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '@/lib/api'
import { AccountsForm } from '@/components/accounting/AccountsForm'
import { JournalTable, type Journal } from '@/components/accounting/JournalTable'
import { download, financeErrorKey } from '@/components/accounting/finance-api'
import { Notice } from './billing-ui'
import { BTN, INPUT } from './billing-styles'

const BASE = '/platform/billing/finance'

export default function SalesJournalTab() {
  const { t } = useTranslation('platform')
  const { t: ta } = useTranslation('accounting')
  const today = new Date().toISOString().slice(0, 10)
  const [from, setFrom] = useState(`${today.slice(0, 7)}-01`)
  const [to, setTo] = useState(today)
  const [failed, setFailed] = useState(false)
  const { data, error, refetch } = useQuery<Journal>({
    queryKey: ['sales-journal', from, to],
    queryFn: async () => (await api.get(`${BASE}/sales-journal?from=${from}&to=${to}`)).data,
    enabled: from !== '' && to !== '',
    retry: false,
  })
  const exportFile = async (format: 'CSV' | 'XLSX') => {
    setFailed(false)
    try {
      await download(`${BASE}/sales-journal/export?from=${from}&to=${to}&format=${format}`, `journal-ventes_${from}_${to}.${format.toLowerCase()}`)
    } catch { setFailed(true) }
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">{t('billing.sales.from')}<input data-testid="sales-from" type="date" className={INPUT} value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label className="text-sm">{t('billing.sales.to')}<input data-testid="sales-to" type="date" className={INPUT} value={to} onChange={e => setTo(e.target.value)} /></label>
        {(['XLSX', 'CSV'] as const).map(f => (
          <button key={f} className={BTN} disabled={!data || data.lines.length === 0 || Boolean(error)} onClick={() => void exportFile(f)}>{ta(`export.${f}`)}</button>
        ))}
      </div>
      <Notice message={error ? { ok: false, text: ta(financeErrorKey(error)) } : failed ? { ok: false, text: ta('errors.export') } : null} />
      {data && !error && <JournalTable journal={data} />}
      <AccountsForm url={`${BASE}/accounts`} onSaved={() => void refetch()} />
    </div>
  )
}
