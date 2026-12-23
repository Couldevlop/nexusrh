/**
 * Photo de contrôle d'un pointage QR (RH uniquement, dans son périmètre).
 * Chargée à la demande par l'API authentifiée (jamais une URL publique), puis
 * affichée en data: URL — la CSP autorise `data:` pour les images.
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Camera, X } from 'lucide-react'
import { api } from '@/lib/api'

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('lecture'))
    }
    reader.onerror = () => reject(new Error('lecture'))
    reader.readAsDataURL(blob)
  })
}

export default function PunchPhotoButton({ punchId }: { punchId: string }) {
  const { t } = useTranslation('attendance')
  const [src, setSrc] = useState<string | null>(null)
  const [state, setState] = useState<'idle' | 'loading' | 'missing'>('idle')

  const open = async () => {
    setState('loading')
    try {
      const res = await api.get(`/attendance/punches/${punchId}/photo`, { responseType: 'blob' })
      setSrc(await blobToDataUrl(res.data as Blob))
      setState('idle')
    } catch {
      // Purgée (30 jours), hors périmètre ou absente : même message.
      setState('missing')
    }
  }

  return (
    <>
      <button type="button" onClick={() => { void open() }} disabled={state === 'loading'}
        className="ml-2 inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px]">
        <Camera className="h-3 w-3" />{t('punches.photo.view')}
      </button>
      {state === 'missing' && <span className="ml-1 text-[11px] text-muted-foreground">{t('punches.photo.gone')}</span>}
      {src && (
        <div role="dialog" aria-label={t('punches.photo.title')} className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setSrc(null)}>
          <div className="rounded-xl bg-card p-3 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center justify-between gap-6">
              <p className="text-sm font-semibold">{t('punches.photo.title')}</p>
              <button type="button" aria-label={t('punches.photo.close')} onClick={() => setSrc(null)}><X className="h-4 w-4" /></button>
            </div>
            <img src={src} alt={t('punches.photo.title')} className="max-h-[70vh] w-80 rounded" data-testid="punch-photo" />
            <p className="mt-2 max-w-xs text-[11px] text-muted-foreground">{t('punches.photo.retention')}</p>
          </div>
        </div>
      )}
    </>
  )
}
