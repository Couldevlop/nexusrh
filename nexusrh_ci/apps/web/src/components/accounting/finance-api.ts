import { api } from '@/lib/api'

const KNOWN = ['NOT_CONFIGURED', 'UNAVAILABLE', 'URL_INVALID', 'URL_NOT_ALLOWED', 'KEY_REQUIRED_FOR_NEW_URL', 'KEY_INVALID', 'SETTINGS_INCOMPLETE', 'NCC_INVALID', 'TEST_NCC_REQUIRED',
  'TRANSITION_REFUSED', 'CHANGED_MEANWHILE', 'RECEIPT_INVALID', 'ACCOUNT_INVALID', 'PERIOD_INVALID', 'INVALID_REQUEST', 'NO_CLOSED_PAYROLL']

/** Clé i18n (espace « accounting ») du refus renvoyé par l'API. */
export function financeErrorKey(err: unknown): string {
  const reason = (err as { response?: { data?: { reason?: string } } } | null)?.response?.data?.reason
  return `errors.${reason && KNOWN.includes(reason) ? reason : 'default'}`
}

export async function download(url: string, filename: string): Promise<void> {
  const res = await api.get(url, { responseType: 'blob' })
  const href = URL.createObjectURL(res.data as Blob)
  const a = document.createElement('a')
  a.href = href
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(href), 10_000)
}
