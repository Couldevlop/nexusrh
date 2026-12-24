import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Coins, Loader2, Pencil } from 'lucide-react'
import { api, formatFCFA, formatMonth } from '@/lib/api'
import { recentMonths } from '@/lib/months'
import { apiError, PayrollVariablesModal, type VariablesRow, type VariablesSheet } from './PayrollVariablesModal'

const FIELD = 'mt-1 block rounded-lg border border-input bg-background px-3 py-2 text-sm font-normal outline-none focus:ring-2 focus:ring-ring'

/** Primes, heures supplémentaires et retenues du mois (entreprise sans filiale). */
export function PayrollVariablesCard() {
  const { t } = useTranslation('payroll')
  const months = recentMonths(12)
  const [month, setMonth] = useState(months[0] ?? '')
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<VariablesRow | null>(null)
  const query = useQuery<VariablesSheet | null>({
    queryKey: ['payroll-variables', month],
    queryFn: () => api.get(`/payroll/periods/${month}/variables`).then(r => (r.data as { data: VariablesSheet }).data ?? null),
    enabled: !!month,
  })
  const sheet = query.data
  const labels = new Map(sheet?.codes?.map(c => [c.code, c.label]))
  const needle = search.trim().toLowerCase()
  const rows = (sheet?.rows ?? []).filter(r => r.name.toLowerCase().includes(needle))

  return (
    <div className="rounded-xl border border-border bg-card p-6">
      <h2 className="mb-1 flex items-center gap-2 font-semibold"><Coins className="h-4 w-4" /> {t('variables.title')}</h2>
      <p className="mb-4 text-xs text-muted-foreground">{t('variables.intro')}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <label className="text-sm font-medium">
          {t('variables.month')}
          <select value={month} onChange={e => setMonth(e.target.value)} className={FIELD}>
            {months.map(m => <option key={m} value={m}>{formatMonth(m)}</option>)}
          </select>
        </label>
        <label className="text-sm font-medium">
          {t('variables.search')}
          <input type="search" value={search} onChange={e => setSearch(e.target.value)} className={FIELD} />
        </label>
      </div>
      {query.isLoading && <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />}
      {query.isError && <p role="alert" className="text-sm text-destructive">{apiError(query.error) ?? t('variables.loadError')}</p>}
      {sheet && !sheet.editable && (
        <p role="status" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900">{t('variables.locked')}</p>
      )}
      {sheet && (
        <div className="max-h-96 overflow-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-muted text-left text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('variables.employee')}</th>
                <th className="px-3 py-2">{t('variables.amounts')}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map(r => {
                const entries = Object.entries(r.values).filter(([, v]) => v !== 0)
                return (
                  <tr key={r.id}>
                    <td className="px-3 py-2 font-medium">{r.name}</td>
                    <td className="px-3 py-2 text-xs">
                      {entries.length === 0
                        ? <span className="text-muted-foreground">{t('variables.none')}</span>
                        : entries.map(([code, v]) => (
                          <span key={code} className="my-0.5 mr-2 inline-block rounded bg-muted px-2 py-0.5">{labels.get(code) ?? code} : {formatFCFA(v)}</span>
                        ))}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {sheet.editable && (
                        <button type="button" onClick={() => setEditing(r)} aria-label={t('variables.editFor', { name: r.name })}
                          className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1 text-xs font-medium hover:bg-accent">
                          <Pencil className="h-3 w-3" />{t('variables.edit')}
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
              {rows.length === 0 && <tr><td colSpan={3} className="px-3 py-6 text-center text-muted-foreground">{t('variables.empty')}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {sheet && editing && <PayrollVariablesModal key={`${sheet.month}-${editing.id}`} sheet={sheet} row={editing} onClose={() => setEditing(null)} />}
    </div>
  )
}
