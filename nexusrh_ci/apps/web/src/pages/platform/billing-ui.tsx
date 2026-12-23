/** Éléments d'affichage communs aux onglets de l'écran « Facturation ». */
import { AlertCircle, CheckCircle, X } from 'lucide-react'

export interface Msg { ok: boolean; text: string }

export function Notice({ message }: { message: Msg | null }) {
  if (!message) return null
  const Icon = message.ok ? CheckCircle : AlertCircle
  return (
    <p data-testid="billing-notice" className={`flex items-center gap-2 text-sm ${message.ok ? 'text-green-700' : 'text-red-600'}`}>
      <Icon className="h-4 w-4 shrink-0" />{message.text}
    </p>
  )
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 shadow-xl">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-slate-900">{title}</h3>
          <button onClick={onClose} aria-label="close"><X className="h-4 w-4" /></button>
        </div>
        {children}
      </div>
    </div>
  )
}
