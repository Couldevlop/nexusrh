import { useRef } from 'react'
import { Navigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { api, formatFCFA, formatMonth } from '@/lib/api'
import { useAuthStore } from '@/stores/authStore'
import ManagerDashboard from './ManagerDashboard'
import { computedPeriods, type PayPeriod } from './payroll-periods'
import ApprovalsWidget from '@/components/approvals/ApprovalsWidget'
import {
  Users, CreditCard, FileText, AlertCircle, TrendingUp,
  ArrowUpRight, ArrowDownRight, Download, Printer,
  Briefcase, ShieldCheck, Calendar, Activity,
} from 'lucide-react'
import {
  ComposedChart, Bar, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, Legend, PieChart, Pie, Cell,
  AreaChart, Area,
} from 'recharts'

// ── Types ────────────────────────────────────────────────────────────────────

interface Employee {
  id: string
  department_name?: string | null
  is_active: boolean
  gross_salary?: string
}

interface AbsenceToday {
  id: string
  employee_name?: string
  type?: string
}

interface Insight {
  type: string
  severity: 'low' | 'medium' | 'high'
  title: string
  message: string
}

// ── Export helpers ────────────────────────────────────────────────────────────

function downloadCSV(rows: (string | number)[][], filename: string) {
  const csv = rows.map(r => r.join(';')).join('\n')
  const bom = '\uFEFF'
  const blob = new Blob([bom + csv], { type: 'text/csv;charset=utf-8;' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
}

// ── Couleurs ──────────────────────────────────────────────────────────────────

const PALETTE = ['#4F46E5', '#F97316', '#10B981', '#8B5CF6', '#EF4444', '#0EA5E9', '#F59E0B']

// ── Page ─────────────────────────────────────────────────────────────────────

export default function DashboardPage() {
  const { t } = useTranslation('dashboard')
  const user = useAuthStore(s => s.user)
  const tenantConfig = useAuthStore(s => s.tenantConfig)
  const printRef = useRef<HTMLDivElement>(null)

  // Le manager dispose d'un tableau de bord dédié (équipe + validations) qui
  // n'appelle aucun endpoint réservé RH/paie (évite les 403 sur /payroll/*).
  const isManager = user?.role === 'manager'

  // Un RAF de site travaille sur la paie de SA filiale : ce tableau de bord lit
  // des données du groupe qui lui sont refusées, il y verrait des zéros partout.
  const isSiteRaf = user?.role === 'raf_site' && tenantConfig?.hasSubsidiaries === true
  const enabled = !isManager && !isSiteRaf

  // Aucun `.catch` qui rendrait une liste vide : une lecture en échec doit se
  // voir (« — » et bandeau), jamais s'afficher comme un zéro.
  const periodsQ = useQuery<{ data: PayPeriod[] }>({
    queryKey: ['payroll-periods'],
    enabled,
    queryFn: () => api.get('/payroll/periods').then(r => r.data),
  })
  const periodsData = periodsQ.data

  const employeesQ = useQuery<{ data: Employee[] }>({
    queryKey: ['employees-active'],
    enabled,
    queryFn: () => api.get('/employees?isActive=true&limit=500').then(r => r.data),
  })

  const absencesQ = useQuery<{ data: AbsenceToday[] }>({
    queryKey: ['absences-today'],
    enabled,
    queryFn: () => api.get('/absences?status=approved&today=true').then(r => r.data),
  })

  // REP-007 — Insights IA (max 3 alertes calculées sur données réelles)
  const { data: insightsData } = useQuery<{ data: Insight[] }>({
    queryKey: ['reporting-insights'],
    enabled,
    queryFn: () => api.get('/reporting/insights').then(r => r.data).catch(() => ({ data: [] })),
  })

  const loadFailed = periodsQ.isError || employeesQ.isError || absencesQ.isError
  const periods  = computedPeriods(periodsData?.data ?? [])
  const employees = employeesQ.data?.data ?? []
  const absToday  = absencesQ.data?.data ?? []
  const insights  = insightsData?.data ?? []

  const last    = periods[0]
  const prev    = periods[1]
  const grossLast = parseInt(last?.total_gross ?? '0')
  const grossPrev = parseInt(prev?.total_gross ?? '0')
  const trend     = grossPrev > 0 ? ((grossLast - grossPrev) / grossPrev) * 100 : 0

  // Répartition par département
  const deptMap: Record<string, number> = {}
  employees.forEach(e => {
    const d = e.department_name ?? t('charts.noDepartment')
    deptMap[d] = (deptMap[d] ?? 0) + 1
  })
  const deptCount = Object.keys(deptMap).filter(d => d !== t('charts.noDepartment')).length
  const deptData = Object.entries(deptMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, value], i) => ({ name, value, fill: PALETTE[i % PALETTE.length] }))

  // Données graphique 6 mois
  const chartData = [...periods].reverse().slice(-6).map(p => ({
    mois:  formatMonth(p.month).slice(0, 3),
    brut:  Math.round(parseInt(p.total_gross ?? '0') / 1_000),
    net:   Math.round(parseInt(p.total_net   ?? '0') / 1_000),
    cnps:  Math.round(parseInt(p.total_cnps  ?? '0') / 1_000),
    its:   Math.round(parseInt(p.total_its   ?? '0') / 1_000),
    nb:    p.employee_count ?? 0,
  }))

  // Distribution masse salariale
  const paiePie = [
    { name: t('series.netPaid'),  value: parseInt(last?.total_net ?? '0'),  fill: '#10B981' },
    { name: t('series.cnpsTotal'), value: parseInt(last?.total_cnps ?? '0'), fill: '#F97316' },
    { name: t('series.itsDgi'),   value: parseInt(last?.total_its  ?? '0'), fill: '#8B5CF6' },
  ].filter(d => d.value > 0)


  const roleLabel: Record<string, string> = {
    admin: t('roles.admin'), hr_manager: t('roles.hr_manager'),
    hr_officer: t('roles.hr_officer'), manager: t('roles.manager'), readonly: t('roles.readonly'),
  }

  // ── Exports ────────────────────────────────────────────────────────────────

  const handleExportXLSX = () => {
    const header = [
      t('export.colPeriod'), t('export.colGross'), t('export.colNet'),
      t('export.colCnps'), t('export.colIts'), t('export.colHeadcount'),
    ]
    const rows = periods.slice(0, 12).map(p => [
      formatMonth(p.month),
      parseInt(p.total_gross ?? '0'),
      parseInt(p.total_net ?? '0'),
      parseInt(p.total_cnps ?? '0'),
      parseInt(p.total_its ?? '0'),
      p.employee_count ?? 0,
    ])
    const deptHeader = [t('export.colDept'), t('export.colDeptHeadcount')]
    const deptRows = deptData.map(d => [d.name, d.value])
    downloadCSV(
      [[t('export.dashboardTitle')], [t('export.company', { name: tenantConfig?.name ?? '' })],
       [t('export.exportedOn', { date: new Date().toLocaleDateString('fr-CI') })], [],
       header, ...rows, [], deptHeader, ...deptRows],
      `nexusrh-dashboard-${new Date().toISOString().slice(0, 10)}.csv`
    )
  }

  const handlePrint = () => window.print()

  // ── Render ─────────────────────────────────────────────────────────────────

  // Tableau de bord dédié au manager (équipe + demandes à valider).
  if (isManager) return <ManagerDashboard />
  if (isSiteRaf) return <Navigate to="/raf/periods" replace />

  const lastMonth = last ? formatMonth(last.month) : undefined

  return (
    <>
      {/* CSS print */}
      <style>{`
        @media print {
          body > * { display: none !important; }
          #dashboard-print { display: block !important; }
          .no-print { display: none !important; }
        }
      `}</style>

      <div id="dashboard-print" ref={printRef} className="px-4 py-4 sm:px-6 sm:py-5 lg:p-8 space-y-5 bg-background min-h-full">

        {/* ── En-tête ──────────────────────────────────────────── */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight">{t('title')}</h1>
            <p className="text-xs sm:text-sm text-muted-foreground mt-0.5">
              {tenantConfig?.name ?? t('defaultTenant')} · {roleLabel[user?.role ?? ''] ?? user?.role}
              · {new Date().toLocaleDateString('fr-CI', { day: 'numeric', month: 'long', year: 'numeric' })}
            </p>
          </div>
          <div className="no-print flex items-center gap-2">
            <button onClick={handleExportXLSX}
              className="flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs sm:text-sm font-medium hover:bg-muted">
              <Download className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-green-600" /> {t('actions.excel')}
            </button>
            <button onClick={handlePrint}
              className="flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs sm:text-sm font-medium hover:bg-muted">
              <Printer className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-red-500" /> {t('actions.pdf')}
            </button>
          </div>
        </div>

        {loadFailed && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {t('loadFailed')}
          </div>
        )}

        {/* ── KPI Cards ────────────────────────────────────────── */}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiCard
            label={t('kpi.headcount')}
            value={employees.length > 0 ? String(employees.length) : '—'}
            icon={Users} color="blue"
            sub={t('kpi.headcountSub', { count: deptCount })}
          />
          <KpiCard
            label={t('kpi.payroll')}
            value={grossLast > 0 ? formatFCFA(grossLast) : '—'}
            icon={CreditCard} color="orange"
            trend={trend}
            sub={lastMonth}
          />
          <KpiCard
            label={t('kpi.cnps')}
            value={last ? formatFCFA(parseInt(last.total_cnps ?? '0')) : '—'}
            icon={ShieldCheck} color="emerald"
            sub={lastMonth}
          />
          <KpiCard
            label={t('kpi.absencesToday')}
            value={absencesQ.data ? String(absToday.length) : '—'}
            icon={Calendar} color="red"
            sub={!absencesQ.data ? undefined
              : absToday.length > 0 ? t('kpi.absencesTodaySub', { count: absToday.length }) : t('kpi.absencesTodayNone')}
          />
          <KpiCard
            label={t('kpi.its')}
            value={last ? formatFCFA(parseInt(last.total_its ?? '0')) : '—'}
            icon={FileText} color="violet"
            sub={lastMonth}
          />
          <KpiCard
            label={t('kpi.netTotal')}
            value={last ? formatFCFA(parseInt(last.total_net ?? '0')) : '—'}
            icon={Activity} color="teal"
            sub={lastMonth}
          />
          <KpiCard
            label={t('kpi.payslipsGenerated')}
            value={periods.length > 0 ? String(periods.reduce((s, p) => s + (p.employee_count ?? 0), 0)) : '—'}
            icon={Briefcase} color="amber"
            sub={t('kpi.payslipsGeneratedSub', { count: periods.length })}
          />
          <KpiCard
            label={t('kpi.payrollTrend')}
            value={trend !== 0 ? `${trend > 0 ? '+' : ''}${trend.toFixed(1)} %` : '—'}
            icon={TrendingUp} color={trend >= 0 ? 'green' : 'red'}
            sub={t('kpi.payrollTrendSub')}
          />
        </div>

        {/* ── Mes validations (masqué s'il n'y a rien à suivre) ── */}
        <div className="no-print"><ApprovalsWidget /></div>

        {/* ── Graphiques ligne 1 ───────────────────────────────── */}
        <div className="grid gap-6 lg:grid-cols-3">

          {/* ComposedChart masse salariale */}
          <div className="lg:col-span-2 rounded-2xl border bg-card p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="font-semibold">{t('charts.payrollEvolution')}</h2>
                <p className="text-xs text-muted-foreground">{t('charts.payrollEvolutionSub')}</p>
              </div>
            </div>
            {chartData.length > 0 ? (
              <ResponsiveContainer width="100%" height={240}>
                <ComposedChart data={chartData} margin={{ top: 4, right: 16, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                  <XAxis dataKey="mois" tick={{ fontSize: 12 }} />
                  <YAxis tick={{ fontSize: 10 }}
                    tickFormatter={v => v >= 1000 ? `${(v/1000).toFixed(0)}M` : `${v}k`} />
                  <Tooltip
                    contentStyle={{ borderRadius: 8, fontSize: 12 }}
                    formatter={(v: number, n: string) => [t('charts.tooltipThousandsFcfa', { value: v.toLocaleString('fr-CI') }), n]}
                  />
                  <Legend iconSize={10} wrapperStyle={{ fontSize: 12 }}
                  formatter={(v: string) => <span className="text-foreground">{v}</span>} />
                  <Bar dataKey="brut" name={t('series.gross')} fill="#4F46E5" radius={[3,3,0,0]} />
                  <Bar dataKey="net"  name={t('series.net')}  fill="#10B981" radius={[3,3,0,0]} />
                  <Line dataKey="cnps" name={t('series.cnps')} stroke="#F97316" strokeWidth={2} dot={{ r: 3 }} type="monotone" />
                  <Line dataKey="its"  name={t('series.its')}  stroke="#8B5CF6" strokeWidth={2} dot={{ r: 3 }} strokeDasharray="4 2" type="monotone" />
                </ComposedChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex h-60 items-center justify-center text-muted-foreground text-sm">{t('charts.noData')}</div>
            )}
          </div>

          {/* Répartition masse salariale (Pie) */}
          <div className="rounded-2xl border bg-card p-5 shadow-sm">
            <h2 className="font-semibold mb-1">{t('charts.employerCostBreakdown')}</h2>
            <p className="text-xs text-muted-foreground mb-4">{t('charts.employerCostBreakdownSub')}</p>
            {paiePie.length > 0 ? (
              <>
                <ResponsiveContainer width="100%" height={160}>
                  <PieChart>
                    <Pie data={paiePie} cx="50%" cy="50%" innerRadius={45} outerRadius={70}
                      dataKey="value" paddingAngle={3}>
                      {paiePie.map((entry, i) => <Cell key={i} fill={entry.fill} />)}
                    </Pie>
                    <Tooltip formatter={(v: number) => formatFCFA(v)} contentStyle={{ borderRadius: 8, fontSize: 12 }} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="space-y-2 mt-2">
                  {paiePie.map(d => (
                    <div key={d.name} className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2">
                        <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: d.fill }} />
                        <span className="text-muted-foreground">{d.name}</span>
                      </div>
                      <span className="font-medium">{formatFCFA(d.value)}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="flex h-40 items-center justify-center text-muted-foreground text-sm">{t('charts.noData')}</div>
            )}
          </div>
        </div>

        {/* ── Graphiques ligne 2 ───────────────────────────────── */}
        <div className="grid gap-6 lg:grid-cols-3">

          {/* Effectifs par département */}
          <div className="rounded-2xl border bg-card p-5 shadow-sm">
            <h2 className="font-semibold mb-1">{t('charts.headcountByDept')}</h2>
            <p className="text-xs text-muted-foreground mb-4">{t('charts.headcountByDeptSub', { count: employees.length })}</p>
            {deptData.length > 0 ? (
              <div className="space-y-3">
                {deptData.map(d => (
                  <div key={d.name}>
                    <div className="flex items-center justify-between text-sm mb-1">
                      <span className="truncate text-muted-foreground">{d.name}</span>
                      <span className="font-semibold ml-2 shrink-0">{d.value}</span>
                    </div>
                    <div className="h-2 rounded-full bg-muted overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${Math.round((d.value / employees.length) * 100)}%`,
                          background: d.fill,
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex h-40 items-center justify-center text-muted-foreground text-sm">{t('charts.noData')}</div>
            )}
          </div>

          {/* Évolution effectifs (Area) */}
          <div className="rounded-2xl border bg-card p-5 shadow-sm">
            <h2 className="font-semibold mb-1">{t('charts.payslipsHeadcount')}</h2>
            <p className="text-xs text-muted-foreground mb-4">{t('charts.payslipsHeadcountSub')}</p>
            {chartData.some(d => d.nb > 0) ? (
              <ResponsiveContainer width="100%" height={200}>
                <AreaChart data={chartData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="gradNb" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%"  stopColor="#4F46E5" stopOpacity={0.3} />
                      <stop offset="95%" stopColor="#4F46E5" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                  <XAxis dataKey="mois" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 10 }} />
                  <Tooltip contentStyle={{ borderRadius: 8, fontSize: 12 }} />
                  <Area type="monotone" dataKey="nb" name={t('series.employees')} stroke="#4F46E5" strokeWidth={2} fill="url(#gradNb)" />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex h-48 items-center justify-center text-muted-foreground text-sm">{t('charts.unavailable')}</div>
            )}
          </div>

          {/* Indicateurs CNPS — barres circulaires */}
          <div className="rounded-2xl border bg-card p-5 shadow-sm">
            <h2 className="font-semibold mb-1">{t('charts.cnpsIndicators')}</h2>
            <p className="text-xs text-muted-foreground mb-4">{t('charts.cnpsIndicatorsSub')}</p>
            {/* Cette carte affichait 85 %, 97 % et 78 % ECRITS EN DUR, sous la
                mention « Basé sur le dernier audit ». Aucun audit ne les
                produisait : le commentaire disait « fictif si pas d'audit »
                mais aucune condition ne le vérifiait. Des taux de conformité
                CNPS et SMIG inventés, dans un logiciel de paie, peuvent être
                lus comme un constat. Ils sont retirés ; la carte renvoie
                désormais vers l'audit qui, lui, calcule. */}
            <div className="flex h-48 flex-col items-center justify-center gap-3 text-center">
              <p className="max-w-xs text-sm text-muted-foreground">{t('charts.cnpsIndicatorsEmpty')}</p>
              <a href="/cnps/audit" className="rounded-lg border px-4 py-2 text-sm font-semibold text-primary hover:bg-accent">
                {t('charts.cnpsIndicatorsAuditLink')}
              </a>
            </div>
          </div>
        </div>

        {/* ── Tableau périodes ─────────────────────────────────── */}
        {periods.length > 0 && (
          <div className="rounded-2xl border bg-card shadow-sm overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b">
              <div>
                <h2 className="font-semibold">{t('table.title')}</h2>
                <p className="text-xs text-muted-foreground">{t('table.subtitle', { count: periods.length })}</p>
              </div>
              <button onClick={handleExportXLSX}
                className="no-print flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground border rounded-lg px-3 py-1.5">
                <Download className="h-3.5 w-3.5" /> {t('actions.export')}
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-muted/40 text-left text-xs text-muted-foreground uppercase tracking-wide">
                    <th className="px-5 py-3">{t('table.period')}</th>
                    <th className="px-5 py-3 text-right">{t('table.gross')}</th>
                    <th className="px-5 py-3 text-right">{t('table.netPaid')}</th>
                    <th className="px-5 py-3 text-right">{t('table.cnps')}</th>
                    <th className="px-5 py-3 text-right">{t('table.itsDgi')}</th>
                    <th className="px-5 py-3 text-right">{t('table.employerCharge')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {periods.slice(0, 8).map((p, i) => {
                    const brut = parseInt(p.total_gross ?? '0')
                    const net  = parseInt(p.total_net ?? '0')
                    const cnps = parseInt(p.total_cnps ?? '0')
                    const its  = parseInt(p.total_its ?? '0')
                    const charge = cnps + its
                    const netRatio = brut > 0 ? Math.round((net / brut) * 100) : 0
                    return (
                      <tr key={p.month} className={i % 2 === 0 ? 'bg-background' : 'bg-muted/20'}>
                        <td className="px-5 py-3 font-medium capitalize">{formatMonth(p.month)}</td>
                        <td className="px-5 py-3 text-right font-mono">{formatFCFA(brut)}</td>
                        <td className="px-5 py-3 text-right">
                          <span className="font-mono text-emerald-700">{formatFCFA(net)}</span>
                          <span className="ml-1.5 text-xs text-muted-foreground">({netRatio}%)</span>
                        </td>
                        <td className="px-5 py-3 text-right font-mono text-orange-700">{formatFCFA(cnps)}</td>
                        <td className="px-5 py-3 text-right font-mono text-violet-600">{formatFCFA(its)}</td>
                        <td className="px-5 py-3 text-right font-mono text-muted-foreground">{formatFCFA(charge)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ── Insights IA (REP-007) — max 3 alertes calculées ──── */}
        {insights.length > 0 && (
          <div>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
              {t('insights.title', { defaultValue: 'Insights IA' })}
            </h2>
            <div className="grid gap-4 md:grid-cols-3">
              {insights.map((ins, i) => (
                <AlertCard
                  key={ins.type + i}
                  color={ins.severity === 'high' ? 'red' : ins.severity === 'medium' ? 'orange' : 'blue'}
                  icon={AlertCircle}
                  title={ins.title}
                  text={ins.message}
                />
              ))}
            </div>
          </div>
        )}

        {/* ── Alertes ──────────────────────────────────────────── */}
        <div className="grid gap-4 md:grid-cols-2">
          <AlertCard
            color="orange"
            icon={AlertCircle}
            title={t('alerts.cnpsTitle')}
            text={t('alerts.cnpsText')}
          />
          <AlertCard
            color="blue"
            icon={ShieldCheck}
            title={t('alerts.disaTitle')}
            text={t('alerts.disaText')}
          />
        </div>

      </div>
    </>
  )
}

// ── Composants ───────────────────────────────────────────────────────────────

export const COLOR_MAP: Record<string, { bg: string; text: string; icon: string }> = {
  blue:    { bg: 'bg-blue-50',    text: 'text-blue-700',    icon: 'text-blue-500' },
  orange:  { bg: 'bg-orange-50',  text: 'text-orange-700',  icon: 'text-orange-500' },
  emerald: { bg: 'bg-emerald-50', text: 'text-emerald-700', icon: 'text-emerald-500' },
  red:     { bg: 'bg-red-50',     text: 'text-red-700',     icon: 'text-red-500' },
  violet:  { bg: 'bg-violet-50',  text: 'text-violet-700',  icon: 'text-violet-500' },
  teal:    { bg: 'bg-teal-50',    text: 'text-teal-700',    icon: 'text-teal-500' },
  amber:   { bg: 'bg-amber-50',   text: 'text-amber-700',   icon: 'text-amber-500' },
  green:   { bg: 'bg-green-50',   text: 'text-green-700',   icon: 'text-green-500' },
}

export function KpiCard({ label, value, icon: Icon, color, trend, sub }: {
  label: string; value: string; icon: React.ElementType
  color: string; trend?: number; sub?: string
}) {
  const c = COLOR_MAP[color] ?? COLOR_MAP['blue']!
  return (
    <div className="rounded-2xl border bg-card p-4 shadow-sm hover:shadow-md transition-shadow">
      <div className="flex items-start justify-between mb-3">
        <p className="text-xs font-medium text-muted-foreground leading-tight">{label}</p>
        <div className={`rounded-xl p-2 ${c.bg}`}>
          <Icon className={`h-4 w-4 ${c.icon}`} />
        </div>
      </div>
      <p className={`text-xl font-bold ${c.text} leading-none`}>{value}</p>
      <div className="mt-2 flex items-center gap-1.5">
        {trend !== undefined && Math.abs(trend) > 0.1 && (
          trend > 0
            ? <ArrowUpRight className="h-3.5 w-3.5 text-emerald-500" />
            : <ArrowDownRight className="h-3.5 w-3.5 text-red-400" />
        )}
        {sub && <span className="text-xs text-muted-foreground">{sub}</span>}
      </div>
    </div>
  )
}

function AlertCard({ color, icon: Icon, title, text }: {
  color: 'orange' | 'blue' | 'red'; icon: React.ElementType; title: string; text: string
}) {
  const PALETTE = {
    orange: { border: 'border-orange-200', bg: 'bg-orange-50', title: 'text-orange-800', body: 'text-orange-700', icon: 'text-orange-500' },
    blue:   { border: 'border-blue-200',   bg: 'bg-blue-50',   title: 'text-blue-800',   body: 'text-blue-600',   icon: 'text-blue-500' },
    red:    { border: 'border-red-200',    bg: 'bg-red-50',    title: 'text-red-800',    body: 'text-red-600',    icon: 'text-red-500' },
  } as const
  const c = PALETTE[color]
  return (
    <div className={`rounded-2xl border ${c.border} ${c.bg} p-4 flex items-start gap-3`}>
      <Icon className={`h-5 w-5 shrink-0 mt-0.5 ${c.icon}`} />
      <div>
        <p className={`text-sm font-semibold ${c.title}`}>{title}</p>
        <p className={`text-xs mt-0.5 ${c.body}`}>{text}</p>
      </div>
    </div>
  )
}
