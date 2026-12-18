import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api, formatFCFA, formatDate, formatMonth } from '@/lib/api'
import { useAuthStore } from '@/stores/authStore'
import { Calendar, FileText, ShieldCheck, BookOpen, Download } from 'lucide-react'
import { Link } from 'react-router-dom'

/**
 * Droit d'accès / portabilité (loi CI 2013-450, art. 29 et 38) : télécharge le
 * JSON de GET /me/data-export. L'identité vient du jeton côté API.
 */
function DataExportButton() {
  const { t } = useTranslation('monEspace')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const download = async () => {
    setBusy(true)
    setFailed(false)
    try {
      const res = await api.get('/me/data-export', { responseType: 'blob' })
      const url = URL.createObjectURL(res.data as Blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `mes-donnees-${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <button
        type="button" onClick={() => { void download() }} disabled={busy}
        className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-accent disabled:opacity-50">
        <Download className="h-3.5 w-3.5" /> {busy ? t('dashboard.dataExportBusy') : t('dashboard.dataExport')}
      </button>
      <span className="text-[11px] text-muted-foreground">{t('dashboard.dataExportHint')}</span>
      {failed && <span className="text-[11px] text-red-600">{t('dashboard.dataExportError')}</span>}
    </div>
  )
}

interface AbsenceBalance {
  absence_type_id: string; label: string; code: string; color: string
  acquired: number; taken: number; pending: number; remaining: number
}

interface PaySlip {
  id: string; month: string; net_payable: string
  status: string; viewed_by_employee_at: string | null
}

interface Absence {
  id: string; type_label: string; type_color: string
  start_date: string; end_date: string; days: number; status: string
}

// Journal ARTCI : accès aux données DU salarié connecté, avec l'auteur.
interface AccessLog {
  id: string; action: string; entity: string; ip_address: string | null; created_at: string
  actor_first_name: string | null; actor_last_name: string | null
  actor_role: string | null; actor_is_self: boolean | null
}

const ACCESS_ENTITIES = ['employee', 'absence', 'expense_report', 'payslip', 'pay_slip', 'contract', 'contrat',
  'disciplinary_action', 'offboarding_case', 'career'] as const

interface TrainingReco {
  id: string; title: string; duration: number | null; duration_unit: string
  format: string; category: string | null
}

export default function MonEspace() {
  const { t } = useTranslation('monEspace')
  const user = useAuthStore(s => s.user)
  const tenantConfig = useAuthStore(s => s.tenantConfig)

  const { data: balancesData } = useQuery<{ data: AbsenceBalance[] }>({
    queryKey: ['my-balances'],
    queryFn: () => api.get('/absences/balances').then(r => r.data),
  })

  const { data: slipsData } = useQuery<{ data: PaySlip[] }>({
    queryKey: ['my-payslips'],
    queryFn: () => api.get('/payroll/my-payslips').then(r => r.data),
  })

  const { data: absencesData } = useQuery<{ data: Absence[] }>({
    queryKey: ['my-absences'],
    queryFn: () => api.get('/absences/my-absences').then(r => r.data),
  })

  const { data: accessLogData } = useQuery<{ data: AccessLog[] }>({
    queryKey: ['my-access-log'],
    queryFn: () => api.get('/employees/me/access-log').then(r => r.data),
  })

  // ESP-007 — formations recommandées (2 cards) sur le dashboard
  const { data: trainingsData } = useQuery<{ data: TrainingReco[] }>({
    queryKey: ['my-recommended-trainings'],
    queryFn: () => api.get('/training/catalog').then(r => r.data).catch(() => ({ data: [] })),
  })

  const balances = balancesData?.data ?? []
  const slips = slipsData?.data ?? []
  const absences = absencesData?.data ?? []
  const accessLogs = accessLogData?.data ?? []
  const recommendedTrainings = (trainingsData?.data ?? []).slice(0, 2)

  const lastSlip = slips[0]
  const recentAbsences = absences.slice(0, 3)

  const STATUS_CONFIG: Record<string, { label: string; color: string }> = {
    pending:   { label: t('common.status.pending'),   color: 'bg-yellow-100 text-yellow-700' },
    submitted: { label: t('common.status.pending'),   color: 'bg-yellow-100 text-yellow-700' },
    approved:  { label: t('common.status.approved'),  color: 'bg-green-100 text-green-700' },
    rejected:  { label: t('common.status.rejected'),  color: 'bg-red-100 text-red-700' },
    cancelled: { label: t('common.status.cancelled'), color: 'bg-gray-100 text-gray-600' },
  }

  return (
    <div className="p-6 space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold">{t('dashboard.greeting', { name: user?.firstName })}</h1>
        <p className="text-sm text-muted-foreground mt-1">{t('dashboard.subtitle', { tenant: tenantConfig?.name })}</p>
      </div>

      {/* Soldes congés */}
      {balances.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-6">
          <h2 className="font-semibold mb-4 flex items-center gap-2">
            <Calendar className="h-4 w-4" /> {t('dashboard.leaveBalances')}
          </h2>
          <div className="grid grid-cols-2 gap-4">
            {balances.map(b => (
              <div key={b.absence_type_id} className="space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="font-medium">{b.label}</span>
                  <span className="text-muted-foreground">{t('dashboard.remainingOfAcquired', { remaining: b.remaining, acquired: b.acquired })}</span>
                </div>
                <div className="h-2 rounded-full bg-muted overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${b.acquired > 0 ? Math.round((b.taken / b.acquired) * 100) : 0}%`,
                      backgroundColor: b.color ?? 'hsl(var(--primary))',
                    }}
                  />
                </div>
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>{t('dashboard.taken', { count: b.taken })}</span>
                  {b.pending > 0 && <span className="text-yellow-600">{t('dashboard.pending', { count: b.pending })}</span>}
                </div>
              </div>
            ))}
          </div>
          <Link to="/mon-espace/absences"
            className="mt-4 block text-center text-sm text-primary hover:underline">
            {t('dashboard.requestAbsence')}
          </Link>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Dernier bulletin */}
        <div className="rounded-xl border border-border bg-card p-6">
          <h2 className="font-semibold mb-4 flex items-center gap-2">
            <FileText className="h-4 w-4" /> {t('dashboard.lastPayslip')}
          </h2>
          {lastSlip ? (
            <div>
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm text-muted-foreground capitalize">{formatMonth(lastSlip.month)}</p>
                  <p className="text-2xl font-bold mt-1">{formatFCFA(parseInt(lastSlip.net_payable ?? '0'))}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">{t('dashboard.netPayable')}</p>
                </div>
                {!lastSlip.viewed_by_employee_at && (
                  <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground">
                    {t('common.status.new')}
                  </span>
                )}
              </div>
              <Link to="/mon-espace/bulletins"
                className="mt-4 block text-sm text-primary hover:underline">
                {t('dashboard.viewAllPayslips')}
              </Link>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('dashboard.noPayslip')}</p>
          )}
        </div>

        {/* Absences récentes */}
        <div className="rounded-xl border border-border bg-card p-6">
          <h2 className="font-semibold mb-4 flex items-center gap-2">
            <Calendar className="h-4 w-4" /> {t('dashboard.recentAbsences')}
          </h2>
          {recentAbsences.length > 0 ? (
            <div className="space-y-3">
              {recentAbsences.map(abs => (
                <div key={abs.id} className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium">{abs.type_label}</p>
                    <p className="text-xs text-muted-foreground">
                      {t('dashboard.absenceDays', { date: formatDate(abs.start_date), count: abs.days })}
                    </p>
                  </div>
                  <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_CONFIG[abs.status]?.color ?? 'bg-muted'}`}>
                    {STATUS_CONFIG[abs.status]?.label ?? abs.status}
                  </span>
                </div>
              ))}
              <Link to="/mon-espace/absences"
                className="block text-sm text-primary hover:underline mt-2">
                {t('dashboard.viewAllAbsences')}
              </Link>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('dashboard.noAbsence')}</p>
          )}
        </div>
      </div>
      {/* ESP-007 — Formations recommandées (2 cards) */}
      {recommendedTrainings.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-6">
          <h2 className="font-semibold mb-3 flex items-center gap-2">
            <BookOpen className="h-4 w-4" /> {t('dashboard.recommendedTrainings', { defaultValue: 'Formations recommandées' })}
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {recommendedTrainings.map(tr => (
              <Link key={tr.id} to="/mon-espace/formation"
                className="rounded-lg border border-border p-4 hover:border-primary/40 hover:bg-primary/5 transition-colors">
                <p className="font-medium text-sm">{tr.title}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {tr.category && <span>{tr.category} · </span>}
                  {tr.duration ? `${tr.duration} ${tr.duration_unit === 'hours' ? 'h' : 'j'} · ` : ''}{tr.format}
                </p>
              </Link>
            ))}
          </div>
        </div>
      )}
      {/* Journal d'accès ARTCI */}
      <div className="rounded-xl border border-border bg-card p-6">
        <h2 className="font-semibold mb-3 flex items-center gap-2">
          <ShieldCheck className="h-4 w-4" /> {t('dashboard.accessLog')}
        </h2>
        <p className="text-xs text-muted-foreground mb-3">
          {t('dashboard.accessLogIntro')}
        </p>
        <DataExportButton />
        {accessLogs.length > 0 ? (
          <div className="space-y-1.5">
            {accessLogs.slice(0, 5).map(log => (
              <div key={log.id} className="flex items-center justify-between text-xs py-1 border-b border-border last:border-0">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="rounded bg-gray-100 px-1.5 py-0.5 font-mono text-gray-600">
                    {log.action}
                  </span>
                  <span className="text-muted-foreground">
                    {(ACCESS_ENTITIES as readonly string[]).includes(log.entity) ? t(`dashboard.accessEntities.${log.entity}`) : log.entity}
                  </span>
                  <span className="truncate font-medium">
                    {log.actor_is_self
                      ? t('dashboard.accessActorSelf')
                      : log.actor_first_name
                        ? `${log.actor_first_name} ${log.actor_last_name ?? ''}`.trim()
                        : t('dashboard.accessActorSystem')}
                    {!log.actor_is_self && log.actor_role && (
                      <span className="ml-1 font-normal text-muted-foreground">({t(`dashboard.accessRoles.${log.actor_role}`, { defaultValue: log.actor_role })})</span>
                    )}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-muted-foreground">
                  {log.ip_address && <span className="font-mono">{log.ip_address}</span>}
                  <span>{formatDate(log.created_at)}</span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">{t('dashboard.noAccessLog')}</p>
        )}
      </div>
    </div>
  )
}
