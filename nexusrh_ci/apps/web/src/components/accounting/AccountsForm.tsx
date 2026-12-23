/** Numéros de compte utilisés par un journal, modifiables par l'entreprise. */
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '@/lib/api'
import { financeErrorKey } from './finance-api'

interface Account { key: string; label: string; account: string; defaultAccount: string }

export function AccountsForm({ url, onSaved }: { url: string; onSaved: () => void }) {
  const { t } = useTranslation('accounting')
  const qc = useQueryClient()
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const { data, isError } = useQuery<Account[]>({ queryKey: ['accounts', url], queryFn: async () => (await api.get(url)).data, retry: false })
  const save = useMutation({
    mutationFn: async () => (await api.put(url, Object.fromEntries((data ?? []).map(a => [a.key, (edits[a.key] ?? a.account).trim()])))).data as Account[],
    onSuccess: (saved) => { qc.setQueryData(['accounts', url], saved); setEdits({}); setMessage({ ok: true, text: t('accounts.saved') }); onSaved() },
    onError: err => setMessage({ ok: false, text: t(financeErrorKey(err)) }),
  })
  if (isError || !data) return null
  return (
    <section className="max-w-3xl space-y-3 rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold">{t('accounts.title')}</h2>
      <p className="text-xs text-muted-foreground">{t('accounts.note')}</p>
      <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        {data.map(a => (
          <label key={a.key} className="flex items-center justify-between gap-3 text-sm">
            <span>{a.label}</span>
            <input data-testid={`account-${a.key}`} inputMode="numeric" maxLength={12} value={edits[a.key] ?? a.account} placeholder={a.defaultAccount}
              onChange={e => setEdits({ ...edits, [a.key]: e.target.value })}
              className="w-28 shrink-0 rounded-md border border-border bg-background px-2 py-1 text-right font-mono text-sm" />
          </label>
        ))}
      </div>
      <div className="flex items-center justify-end gap-3">
        {message && <p className={`text-sm ${message.ok ? 'text-emerald-700' : 'text-rose-700'}`}>{message.text}</p>}
        <button type="button" data-testid="accounts-save" disabled={save.isPending} onClick={() => save.mutate()}
          className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50">{t('accounts.save')}</button>
      </div>
    </section>
  )
}
