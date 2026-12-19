import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api, formatFCFA } from '@/lib/api'
import { apecMetaPairs } from '@/lib/apec'
import { Briefcase, MapPin, Send, CheckCircle, Lock } from 'lucide-react'
import { OfferInterviewRunner } from '@/components/interview-sim/OfferInterviewRunner'
import { useAuthStore } from '@/stores/authStore'
import { isModuleEnabled } from '@/lib/modules'

interface InternalJob {
  id: string
  title: string
  department_name: string | null
  location: string
  contract_type: string
  salary_min: string | null
  salary_max: string | null
  description: string | null
  requirements: string | null
  visibility: string
  target_min_seniority_months: number | null
  created_at: string
  already_applied: number
  // ── Champs APEC ──
  reference?: string | null
  experience_level?: string | null
  job_level?: string | null
  sector?: string | null
  required_education?: string | null
  benefits?: string | null
  work_mode?: string | null
  start_date?: string | null
  recruitment_process?: string | null
}

export default function MesOffresInternes() {
  const { t } = useTranslation('monEspace')
  const contractLabel = (type: string) =>
    t(`offers.contractTypes.${type}`, { defaultValue: type.toUpperCase() })
  const { tenantConfig } = useAuthStore()
  // Module opt-in (défaut désactivé) : le bouton ne doit s'afficher que si le
  // tenant a activé interview_sim, sinon l'API 403 (hook global) et l'écran
  // affiche une erreur trompeuse « offre plus disponible ».
  const interviewSimEnabled = isModuleEnabled(tenantConfig, 'interview_sim')
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<InternalJob | null>(null)
  const [mode, setMode] = useState<'detail' | 'interview'>('detail')
  const [coverLetter, setCoverLetter] = useState('')
  const [phone, setPhone] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  const { data, isLoading } = useQuery<{ data: InternalJob[] }>({
    queryKey: ['internal-jobs'],
    queryFn: () => api.get('/recruitment/internal-jobs').then(r => r.data),
  })

  const apply = useMutation({
    mutationFn: (vars: { id: string; cover_letter: string; phone?: string }) =>
      api.post(`/recruitment/internal-jobs/${vars.id}/apply`, {
        cover_letter: vars.cover_letter,
        phone: vars.phone || undefined,
      }),
    onSuccess: () => {
      setSuccess(t('offers.applicationSent'))
      setError(null)
      setSelected(null)
      setCoverLetter('')
      setPhone('')
      void queryClient.invalidateQueries({ queryKey: ['internal-jobs'] })
    },
    onError: (err: unknown) => {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error
      setError(msg ?? t('offers.applicationError'))
      setSuccess(null)
    },
  })

  const jobs = data?.data ?? []

  return (
    <div className="space-y-5 p-4 md:p-6">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10">
          <Lock className="h-5 w-5 text-primary" />
        </div>
        <div>
          <h1 className="text-xl font-bold md:text-2xl">{t('offers.title')}</h1>
          <p className="text-sm text-muted-foreground">
            {t('offers.subtitle')}
          </p>
        </div>
      </div>

      {success && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
          {success}
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center p-12">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        </div>
      ) : jobs.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card/50 p-10 text-center">
          <Briefcase className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
          <p className="font-medium">{t('offers.emptyTitle')}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('offers.emptyHint')}
          </p>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {jobs.map(job => (
            <div key={job.id} className="rounded-xl border border-border bg-card p-4 transition-all hover:border-primary hover:shadow-sm">
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <h3 className="font-semibold truncate">{job.title}</h3>
                  {job.department_name && (
                    <p className="text-xs text-muted-foreground mt-0.5">{job.department_name}</p>
                  )}
                </div>
                {job.already_applied > 0 && (
                  <span className="flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                    <CheckCircle className="h-3 w-3" /> {t('offers.applied')}
                  </span>
                )}
              </div>

              <div className="mt-3 flex flex-wrap gap-2 text-xs">
                <span className="flex items-center gap-1 rounded-md bg-muted/60 px-2 py-1 text-muted-foreground">
                  <MapPin className="h-3 w-3" /> {job.location}
                </span>
                <span className="rounded-md bg-muted/60 px-2 py-1 font-medium text-foreground">
                  {contractLabel(job.contract_type)}
                </span>
                {job.salary_min && job.salary_max && (
                  <span className="rounded-md bg-primary/10 px-2 py-1 font-medium text-primary">
                    {formatFCFA(parseInt(job.salary_min))} – {formatFCFA(parseInt(job.salary_max))}
                  </span>
                )}
                {job.target_min_seniority_months !== null && (
                  <span className="rounded-md bg-purple-50 px-2 py-1 text-purple-700">
                    {t('offers.minSeniority', { count: job.target_min_seniority_months })}
                  </span>
                )}
              </div>

              {job.description && (
                <p className="mt-3 text-sm text-muted-foreground line-clamp-2">{job.description}</p>
              )}

              <div className="mt-4 flex justify-end">
                <button onClick={() => { setSelected(job); setMode('detail'); setError(null); setSuccess(null) }}
                  className="flex items-center gap-1.5 rounded-lg border border-primary px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary/5">
                  {t('offers.viewOffer')} <Send className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => { setSelected(null); setMode('detail') }}>
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-xl" onClick={e => e.stopPropagation()}>
            <h3 className="text-lg font-semibold">{selected.title}</h3>
            {(selected.location || selected.department_name) && (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {[selected.department_name, selected.location].filter(Boolean).join(' · ')}
              </p>
            )}

            {mode === 'interview' ? (
              <div className="mt-4">
                <OfferInterviewRunner jobId={selected.id} jobTitle={selected.title} onBack={() => setMode('detail')} />
              </div>
            ) : (
              <>
                {/* Grille méta APEC (référence, statut, expérience, secteur…) */}
                {apecMetaPairs(selected).length > 0 && (
                  <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg bg-muted/30 p-3 sm:grid-cols-3">
                    {apecMetaPairs(selected).map(({ label, value }) => (
                      <div key={label}>
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
                        <p className="text-xs font-medium text-foreground">{value}</p>
                      </div>
                    ))}
                  </div>
                )}

                {/* Intégralité de l'offre (aperçu → détail complet, façon APEC) */}
                <div className="mt-3 space-y-3 rounded-lg border border-border bg-muted/20 p-3">
                  {selected.description && (
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('offers.jobDescription')}</p>
                      <p className="mt-1 whitespace-pre-line text-sm text-foreground">{selected.description}</p>
                    </div>
                  )}
                  {selected.requirements && (
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('offers.candidateProfile')}</p>
                      <p className="mt-1 whitespace-pre-line text-sm text-foreground">{selected.requirements}</p>
                    </div>
                  )}
                  {selected.benefits && (
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('offers.benefits')}</p>
                      <p className="mt-1 whitespace-pre-line text-sm text-foreground">{selected.benefits}</p>
                    </div>
                  )}
                  {selected.recruitment_process && (
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('offers.recruitmentProcess')}</p>
                      <p className="mt-1 whitespace-pre-line text-sm text-foreground">{selected.recruitment_process}</p>
                    </div>
                  )}
                  {!selected.description && !selected.requirements && (
                    <p className="text-sm text-muted-foreground">{t('offers.noDetails')}</p>
                  )}
                </div>

                <p className="mt-3 text-xs text-muted-foreground">
                  {t('offers.profileNote')}
                </p>

                {error && (
                  <div className="mt-3 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700">{error}</div>
                )}

                <div className="mt-4 space-y-3">
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('offers.phoneOptional')}</label>
                    <input type="tel" value={phone} onChange={e => setPhone(e.target.value)}
                      placeholder={t('offers.phonePlaceholder')}
                      className="mt-1 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm" />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('offers.coverLetter')}</label>
                    <textarea value={coverLetter} onChange={e => setCoverLetter(e.target.value)}
                      rows={6} placeholder={t('offers.coverLetterPlaceholder')}
                      className="mt-1 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm resize-none" />
                  </div>
                </div>

                <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
                  {interviewSimEnabled && (
                    <button onClick={() => setMode('interview')}
                      className="mr-auto inline-flex items-center gap-1.5 rounded-lg border border-primary px-4 py-2 text-sm font-medium text-primary hover:bg-primary/5">
                      {t('offers.trainInterview')}
                    </button>
                  )}
                  <button onClick={() => setSelected(null)}
                    className="rounded-lg border border-border px-4 py-2 text-sm hover:bg-accent">
                    {t('common.cancel')}
                  </button>
                  <button onClick={() => apply.mutate({ id: selected.id, cover_letter: coverLetter, phone })}
                    disabled={apply.isPending || coverLetter.trim().length < 10}
                    className="rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50">
                    {apply.isPending ? t('offers.sending') : t('offers.sendApplication')}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
