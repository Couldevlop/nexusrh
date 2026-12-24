import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2, X } from 'lucide-react'
import { api, formatMonth } from '@/lib/api'

export interface VariablesRow { id: string; name: string; values: Record<string, number> }
export interface VariablesSheet {
  month: string
  status: string | null
  editable: boolean
  codes: Array<{ code: string; label: string }>
  rows: VariablesRow[]
}

export function apiError(err: unknown): string | undefined {
  return (err as { response?: { data?: { error?: string } } } | null)?.response?.data?.error
}

/** Montants saisis → entiers positifs ; null si une saisie n'en est pas un. */
function parseDraft(draft: Record<string, string>): Record<string, number> | null {
  const out: Record<string, number> = {}
  for (const [code, raw] of Object.entries(draft)) {
    const text = raw.replace(/\s/g, '')
    if (text === '') continue
    if (!/^\d{1,9}$/.test(text)) return null
    out[code] = parseInt(text, 10)
  }
  return out
}

/** Saisie des primes, heures supplémentaires et retenues d'un salarié pour le mois. */
export function PayrollVariablesModal({ sheet, row, onClose }: { sheet: VariablesSheet; row: VariablesRow; onClose: () => void }) {
  const { t } = useTranslation('payroll')
  const qc = useQueryClient()
  const [draft, setDraft] = useState<Record<string, string>>(
    () => Object.fromEntries(sheet.codes.map(c => [c.code, row.values[c.code] ? String(row.values[c.code]) : ''])))
  const [invalid, setInvalid] = useState(false)
  const save = useMutation({
    mutationFn: (values: Record<string, number>) => api.put(`/payroll/periods/${sheet.month}/variables/${row.id}`, { values }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['payroll-variables', sheet.month] })
      void qc.invalidateQueries({ queryKey: ['payroll-periods'] })
      onClose()
    },
  })
  const submit = () => {
    const values = parseDraft(draft)
    setInvalid(!values)
    if (values) save.mutate(values)
  }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={row.name}>
      <form onSubmit={e => { e.preventDefault(); submit() }}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <div>
            <h3 className="font-semibold">{row.name}</h3>
            <p className="text-xs capitalize text-muted-foreground">{formatMonth(sheet.month)}</p>
          </div>
          <button type="button" onClick={onClose} aria-label={t('variables.cancel')} className="rounded-md p-1 text-muted-foreground hover:bg-accent">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="overflow-y-auto px-5 py-4">
          <p className="mb-3 text-xs text-muted-foreground">{t('variables.formHint')}</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {sheet.codes.map(c => (
              <label key={c.code} className="flex flex-col justify-end text-xs font-medium text-muted-foreground">
                {c.label}
                <input type="text" inputMode="numeric" value={draft[c.code] ?? ''} placeholder="0"
                  onChange={e => setDraft(d => ({ ...d, [c.code]: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-input bg-background px-3 py-2 text-right text-sm tabular-nums text-foreground outline-none focus:ring-2 focus:ring-ring" />
              </label>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
          {(invalid || save.isError) && (
            <p role="alert" className="mr-auto text-sm text-destructive">
              {invalid ? t('variables.invalid') : apiError(save.error) ?? t('variables.saveError')}
            </p>
          )}
          <button type="button" onClick={onClose} className="rounded-lg border border-border px-4 py-2 text-sm hover:bg-accent">{t('variables.cancel')}</button>
          <button type="submit" disabled={save.isPending}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
            {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />}{t('variables.save')}
          </button>
        </div>
      </form>
    </div>
  )
}
