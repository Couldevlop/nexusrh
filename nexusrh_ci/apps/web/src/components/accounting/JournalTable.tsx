/** Journal comptable en partie double : lignes, totaux et points à vérifier. */
import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import { formatFCFA } from '@/lib/api'

export interface Journal {
  code: string
  entity: string
  total: number
  lines: Array<{ date: string; reference: string; account: string; label: string; debit: number; credit: number }>
  warnings: Array<{ code: 'UNKNOWN_PAY_LINE' | 'UNBALANCED_PAYSLIPS' | 'PAYSLIPS_WITHOUT_DETAIL'; detail: string; amount: number }>
}

export function JournalTable({ journal }: { journal: Journal }) {
  const { t } = useTranslation('accounting')
  return (
    <section className="rounded-xl border border-border bg-card" data-testid="journal">
      <h3 className="border-b border-border px-4 py-3 text-sm font-semibold">{journal.entity}</h3>
      {journal.warnings.length > 0 && (
        <ul className="space-y-1 border-b border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {journal.warnings.map((w, i) => (
            <li key={`${w.code}-${i}`} className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              {t(`warnings.${w.code}`, { detail: w.detail.trim() || '—', amount: formatFCFA(w.amount) })}
            </li>
          ))}
        </ul>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-4 py-2">{t('columns.date')}</th>
              <th className="px-4 py-2">{t('columns.reference')}</th>
              <th className="px-4 py-2">{t('columns.account')}</th>
              <th className="px-4 py-2">{t('columns.label')}</th>
              <th className="px-4 py-2 text-right">{t('columns.debit')}</th>
              <th className="px-4 py-2 text-right">{t('columns.credit')}</th>
            </tr>
          </thead>
          <tbody>
            {journal.lines.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-muted-foreground">{t('empty')}</td></tr>}
            {journal.lines.map((l, i) => (
              <tr key={i} className="border-t border-border">
                <td className="whitespace-nowrap px-4 py-1.5">{l.date}</td>
                <td className="whitespace-nowrap px-4 py-1.5">{l.reference}</td>
                <td className="px-4 py-1.5 font-mono">{l.account}</td>
                <td className="px-4 py-1.5">{l.label}</td>
                <td className="whitespace-nowrap px-4 py-1.5 text-right tabular-nums">{l.debit > 0 ? formatFCFA(l.debit) : ''}</td>
                <td className="whitespace-nowrap px-4 py-1.5 text-right tabular-nums">{l.credit > 0 ? formatFCFA(l.credit) : ''}</td>
              </tr>
            ))}
          </tbody>
          {journal.lines.length > 0 && (
            <tfoot className="border-t-2 border-border font-semibold">
              <tr>
                <td colSpan={4} className="px-4 py-2">{t('total')}</td>
                <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums">{formatFCFA(journal.total)}</td>
                <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums">{formatFCFA(journal.total)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </section>
  )
}
