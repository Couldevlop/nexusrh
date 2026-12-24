import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation, Trans } from 'react-i18next'
import { api, formatFCFA } from '@/lib/api'
import { useAuthStore } from '@/stores/authStore'
import { FileText, Download, Loader2, Send, ShieldCheck, AlertTriangle, CheckCircle, XCircle, ClipboardList, Building2, RefreshCw } from 'lucide-react'

interface LegalEntity {
  id: string; name: string; city?: string | null; cnps_number?: string | null
  country_code?: string | null; legislation_pack_code?: string | null
}

/**
 * Les déclarations sociales ne couvrent que la CNPS Côte d'Ivoire : une filiale
 * d'un autre pays (CNSS Burkina, Bénin…) ne peut pas être déclarée ici.
 * Même règle que l'API : pack explicite CIV-* prioritaire, sinon pays (défaut CIV).
 */
function isCivEntity(le: Pick<LegalEntity, 'country_code' | 'legislation_pack_code'>): boolean {
  const pack = le.legislation_pack_code?.trim()
  if (pack) return pack.toUpperCase().startsWith('CIV-')
  return (le.country_code?.trim() || 'CIV').toUpperCase() === 'CIV'
}

type ApiError = { response?: { data?: { error?: string } } }

/**
 * Message d'erreur de l'API, y compris pour un téléchargement (responseType
 * 'blob' : le corps JSON de l'erreur arrive alors sous forme de Blob).
 */
async function apiErrorMessage(e: unknown, fallback: string): Promise<string> {
  const data = (e as { response?: { data?: unknown } })?.response?.data
  if (data instanceof Blob) {
    try {
      const text = typeof data.text === 'function'
        ? await data.text()
        : await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            // `readAsText` ne produit qu'une chaîne ; `String()` sur le type
            // déclaré (`string | ArrayBuffer | null`) aurait rendu la chaîne
            // « [object ArrayBuffer] » au lieu d'échouer. Le test de type dit
            // ce que la lecture garantit réellement.
            reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
            reader.onerror = () => reject(reader.error ?? new Error('Lecture de la réponse impossible'))
            reader.readAsText(data)
          })
      const parsed = JSON.parse(text) as { error?: unknown }
      if (typeof parsed.error === 'string' && parsed.error) return parsed.error
    } catch { /* corps non JSON : message par défaut */ }
    return fallback
  }
  const msg = (data as { error?: unknown } | undefined)?.error
  return typeof msg === 'string' && msg ? msg : fallback
}

interface CnpsDeclaration {
  id: string; year: number; quarter: number; months: string[]
  total_cotisations_salariales: string; total_cotisations_patronales: string
  total_cotisations: string; masse_salariale: string; employees_count: number
  status: string; submitted_at: string | null
}

interface ValidationIssue {
  code: string
  severity: 'blocking' | 'warning'
  message: string
  employeeId?: string
  employeeName?: string
}

/** Clôture des mois de la période à déclarer (GET /cnps/declarations/closure). */
interface PeriodClosure {
  totalMonths: number
  closedMonths: string[]
  partialMonths: string[]
  openMonths: string[]
  emptyMonths: string[]
  anyClosed: boolean
  complete: boolean
}

function isPeriodClosure(v: unknown): v is PeriodClosure {
  const c = v as Partial<PeriodClosure> | null | undefined
  return !!c && typeof c.anyClosed === 'boolean' && Array.isArray(c.closedMonths)
    && Array.isArray(c.openMonths) && Array.isArray(c.emptyMonths) && typeof c.totalMonths === 'number'
}

/** Contrôles préalables de la DISA (réponse de POST /cnps/disa/generate). */
interface DisaEmployeeRef { employee_id: string; nom: string; prenoms: string }
interface DisaChecks { missingCnps: DisaEmployeeRef[]; missingBirthDate: DisaEmployeeRef[] }

function isDisaChecks(v: unknown): v is DisaChecks {
  const c = v as Partial<DisaChecks> | null | undefined
  return !!c && Array.isArray(c.missingCnps) && Array.isArray(c.missingBirthDate)
}

/** Liste lisible des salariés signalés, tronquée au-delà de `max` noms. */
function employeeList(refs: DisaEmployeeRef[], max = 10): { names: string; more: number } {
  return {
    names: refs.slice(0, max).map(r => `${r.nom} ${r.prenoms}`.trim()).join(', '),
    more: Math.max(0, refs.length - max),
  }
}

/** DISA enregistrée (GET /cnps/disa) — cycle de vie draft → filed (P1-3). */
interface DisaRecord {
  id: string; year: number; status: string | null
  employees_count?: number | null; updated_at?: string | null
  filed_at?: string | null
}

function isDisaRecordList(v: unknown): v is DisaRecord[] {
  return Array.isArray(v) && v.every(r => !!r && typeof (r as DisaRecord).id === 'string' && typeof (r as DisaRecord).year === 'number')
}

/** Date ISO → JJ/MM/AAAA (fuseau Abidjan = UTC). */
function frDay(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '')
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ''
}

/** Rapprochement DISA ↔ déclarations périodiques (GET /cnps/disa/:year/reconciliation). */
interface ReconAmounts { brut: number; amPfAt: number; retraite: number; cotisations: number }
interface ReconMonth {
  month: string
  disa: ReconAmounts & { slips: number }
  declared: (ReconAmounts & { slips: number }) | null
  gap: ReconAmounts | null
  status: 'ok' | 'gap' | 'missing' | 'legacy' | 'empty'
  source: 'monthly' | 'quarterly' | null
  overlap: boolean
}
interface ReconLegacy {
  declarationId: string; months: string[]; partial: boolean
  gap: { brut: number; cotisations: number } | null
}
interface DisaReconciliation {
  months: ReconMonth[]; legacy: ReconLegacy[]; balanced: boolean
  totals: { gap: ReconAmounts }
  disaSource: 'disa' | 'payslips'
}

function isReconciliation(v: unknown): v is DisaReconciliation {
  const r = v as Partial<DisaReconciliation> | null | undefined
  return !!r && Array.isArray(r.months) && Array.isArray(r.legacy) && typeof r.balanced === 'boolean' && !!r.totals
}

interface ValidationResult {
  valid: boolean
  year: number; quarter: number
  employerCnps: string | null
  totalPayslips: number
  errors: ValidationIssue[]
  warnings: Array<{ code: string; message: string }>
  summary: { blocking: number; warnings: number; message: string }
}

export default function CnpsPage() {
  const { t } = useTranslation('cnps')
  const queryClient = useQueryClient()
  const tenantConfig = useAuthStore(s => s.tenantConfig)
  const hasSubsidiaries = tenantConfig?.hasSubsidiaries === true
  // Dépôt de la DISA : réservé au DRH (admin, hr_manager), comme côté API.
  const role = useAuthStore(s => s.user?.role ?? '')
  const canFileDisa = role === 'admin' || role === 'hr_manager'

  const currentYear = new Date().getFullYear()
  const [year, setYear] = useState(currentYear)
  const [quarter, setQuarter] = useState<number>(Math.ceil((new Date().getMonth() + 1) / 3))
  // CNP-001 — période de déclaration : trimestrielle ou MENSUELLE (e-CNPS légal)
  const [declPeriod, setDeclPeriod] = useState<'quarterly' | 'monthly'>('quarterly')
  const [declMonth, setDeclMonth] = useState<number>(new Date().getMonth() + 1)
  const [legalEntityId, setLegalEntityId] = useState<string>('')
  const [validation, setValidation] = useState<ValidationResult | null>(null)
  const [validating, setValidating] = useState(false)
  const [validateError, setValidateError] = useState<string | null>(null)
  const [rnsYear, setRnsYear] = useState(currentYear)
  const [rnsLoading, setRnsLoading] = useState<'pdf' | 'csv' | null>(null)
  const [rnsError, setRnsError] = useState<string | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  // CNP-004/005 — DISA annuelle (génération + export CSV/Excel). Exercice
  // déclaré = année N-1 (dépôt avant le 31 mars N+1) : proposé par défaut.
  const [disaYear, setDisaYear] = useState(currentYear - 1)
  const [disaLoading, setDisaLoading] = useState<'generate' | 'csv' | 'xlsx' | 'dasc' | null>(null)
  const [disaMsg, setDisaMsg] = useState<string | null>(null)
  // P1-4 — salariés sans n° CNPS / date de naissance (avertissement non bloquant).
  const [disaChecks, setDisaChecks] = useState<DisaChecks | null>(null)
  // Dépôt en deux temps (bouton puis confirmation) : l'action est irréversible.
  const [disaFileConfirm, setDisaFileConfirm] = useState(false)
  // P1-2 — rapprochement DISA ↔ déclarations, chargé à la demande (lecture seule).
  const [recon, setRecon] = useState<DisaReconciliation | null>(null)
  const [reconLoading, setReconLoading] = useState(false)

  // Charge les filiales SEULEMENT en multi-filiales (cf. Palier 3)
  const { data: entitiesData } = useQuery<{ data: LegalEntity[] }>({
    queryKey: ['legal-entities-for-cnps'],
    queryFn: () => api.get('/settings/legal-entities').then(r => r.data),
    enabled: hasSubsidiaries && role !== 'readonly',
  })
  const legalEntities = entitiesData?.data ?? []
  // Filiale sélectionnée retenue seulement si elle relève de la CNPS CI.
  const selectedEntity = legalEntities.find(le => le.id === legalEntityId)
  const scopedEntityId = hasSubsidiaries && selectedEntity && isCivEntity(selectedEntity) ? selectedEntity.id : ''
  const monthValue = `${year}-${String(declMonth).padStart(2, '0')}`
  // Multi-filiales : chaque n° CNPS employeur a ses propres déclarations, NEVA,
  // RNS et DISA → toutes les actions de la page portent sur la filiale choisie.
  const subsidiaryMissing = hasSubsidiaries && !scopedEntityId
  const entityParams: Record<string, string> = scopedEntityId ? { legalEntityId: scopedEntityId } : {}

  const { data: declsData, isLoading } = useQuery<{ data: CnpsDeclaration[] }>({
    queryKey: ['cnps-declarations', year, scopedEntityId],
    queryFn: () => api.get('/cnps/declarations', { params: { year, ...entityParams } }).then(r => r.data),
    enabled: !subsidiaryMissing,
  })

  // Tuiles : périmètre CNPS CI (filiales étrangères exclues côté API), filtrées
  // sur la filiale choisie le cas échéant.
  // Clôture des mois de la période choisie, lue AVANT « Générer » : la
  // déclaration ne retient que les bulletins des périodes clôturées, et l'API
  // refuse (409) une période dont aucun mois n'est clôturé.
  const closureParams: Record<string, string | number> = declPeriod === 'monthly'
    ? { year, month: monthValue, ...entityParams }
    : { year, quarter, ...entityParams }
  const { data: closureData } = useQuery<{ data?: unknown }>({
    queryKey: ['cnps-declaration-closure', year, declPeriod, quarter, monthValue, scopedEntityId],
    queryFn: () => api.get('/cnps/declarations/closure', { params: closureParams }).then(r => r.data),
    enabled: !subsidiaryMissing,
  })
  const closure = isPeriodClosure(closureData?.data) ? closureData.data : null
  const excludedMonths = closure
    ? [...closure.openMonths, ...closure.partialMonths, ...closure.emptyMonths].sort().join(', ')
    : ''

  // DISA déjà enregistrées (statut draft / filed) de la filiale choisie.
  const { data: disaListData } = useQuery<{ data?: unknown }>({
    queryKey: ['cnps-disa', scopedEntityId],
    queryFn: () => api.get('/cnps/disa', { params: entityParams }).then(r => r.data),
    enabled: !subsidiaryMissing,
  })
  const disaRecord = isDisaRecordList(disaListData?.data)
    ? disaListData.data.find(r => r.year === disaYear) ?? null
    : null
  const disaFiled = disaRecord?.status === 'filed'

  const fileDisaMut = useMutation({
    mutationFn: (id: string) => api.post(`/cnps/disa/${id}/file`),
    onSuccess: () => {
      setDisaFileConfirm(false)
      setDisaMsg(t('disa.lifecycle.filedOk', { year: disaYear }))
      void queryClient.invalidateQueries({ queryKey: ['cnps-disa'] })
    },
    onError: async (e: unknown) => {
      setDisaFileConfirm(false)
      setDisaMsg(await apiErrorMessage(e, t('disa.lifecycle.fileError')))
    },
  })

  const { data: summaryData } = useQuery<{ data: unknown[]; totals: Record<string, number>; year: number; unclosedMonths?: string[] }>({
    queryKey: ['cnps-summary', year, scopedEntityId],
    queryFn: () => api.get('/cnps/summary', {
      params: scopedEntityId ? { year, legalEntityId: scopedEntityId } : { year },
    }).then(r => r.data),
  })

  const generateMut = useMutation({
    mutationFn: () => {
      const period = declPeriod === 'monthly'
        ? { year, month: monthValue }
        : { year, quarter }
      return api.post('/cnps/declarations/generate',
        scopedEntityId ? { ...period, legalEntityId: scopedEntityId } : period)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['cnps-declarations'] })
      void queryClient.invalidateQueries({ queryKey: ['cnps-declaration-closure'] })
      setValidation(null)
    },
  })

  const submitMut = useMutation({
    mutationFn: (id: string) => api.post(`/cnps/declarations/${id}/submit`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['cnps-declarations'] }),
  })

  const decls = declsData?.data ?? []
  const totals = summaryData?.totals

  // Valide EXACTEMENT la période et la filiale qui seront générées :
  // mois choisi en mensuel (prioritaire côté API), filiale en multi-filiales.
  const handleValidate = async () => {
    setValidating(true)
    setValidateError(null)
    try {
      const params: Record<string, string> = {}
      if (declPeriod === 'monthly') params.month = monthValue
      if (scopedEntityId) params.legalEntityId = scopedEntityId
      const res = await api.get<ValidationResult>(`/cnps/validate/${year}/${quarter}`, { params })
      setValidation(res.data)
    } catch (e) {
      setValidation(null)
      setValidateError((e as ApiError)?.response?.data?.error ?? t('validator.validateError', 'Échec de la validation des données.'))
    } finally {
      setValidating(false)
    }
  }
  const handleExport = async (id: string, qtr: number, format: 'csv' | 'neva' = 'csv') => {
    setExportError(null)
    try {
      // NEVA : en-tête employeur = filiale choisie (son n° CNPS), vérifié côté API.
      const res = format === 'neva'
        ? await api.get(`/cnps/declarations/${id}/neva`, { responseType: 'blob', params: entityParams })
        : await api.get(`/cnps/declarations/${id}/export`, { responseType: 'blob' })
      const blobUrl = URL.createObjectURL(res.data as Blob)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = format === 'neva' ? `NEVA_CNPS_${year}_T${qtr}.xml` : `CNPS_${year}_T${qtr}.csv`
      a.click()
      URL.revokeObjectURL(blobUrl)
    } catch (e) {
      setExportError(await apiErrorMessage(e, t('declarations.exportError', "Échec de l'export de la déclaration.")))
    }
  }

  const handleRnsDownload = async (format: 'pdf' | 'csv') => {
    setRnsLoading(format)
    setRnsError(null)
    try {
      const res = await api.get(
        format === 'pdf' ? `/cnps/rns/${rnsYear}/pdf` : `/cnps/rns/${rnsYear}/export`,
        { responseType: 'blob', params: entityParams }
      )
      const blobUrl = URL.createObjectURL(res.data as Blob)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = format === 'pdf'
        ? `RNS_CNPS_${rnsYear}_EN-GDAV-06.pdf`
        : `RNS_CNPS_${rnsYear}_eCNPS.csv`
      a.click()
      URL.revokeObjectURL(blobUrl)
    } catch (e) {
      setRnsError(await apiErrorMessage(e, t('rns.error', 'Échec du téléchargement du RNS.')))
    } finally {
      setRnsLoading(null)
    }
  }

  // CNP-004 — génère la DISA annuelle (cumuls 12 mois par employé)
  const handleDisaGenerate = async () => {
    setDisaLoading('generate'); setDisaMsg(null); setDisaChecks(null)
    try {
      const res = await api.post('/cnps/disa/generate',
        scopedEntityId ? { year: disaYear, legalEntityId: scopedEntityId } : { year: disaYear })
      const d = (res.data as { data?: {
        employeesCount?: number; unclosedPeriodsIgnored?: number; unclosedMonthsIgnored?: string[]; checks?: unknown
      } })?.data
      if (isDisaChecks(d?.checks)) setDisaChecks(d.checks)
      void queryClient.invalidateQueries({ queryKey: ['cnps-disa'] })
      const n = d?.employeesCount ?? 0
      const generated = t('disa.generated', { count: n, year: disaYear, defaultValue: `DISA ${disaYear} générée (${n} salariés).` })
      // Bulletins de périodes non clôturées : écartés par l'API, signalés ici.
      const ignored = d?.unclosedPeriodsIgnored ?? 0
      setDisaMsg(ignored > 0
        ? `${generated} ${t('disa.unclosedIgnored', {
            count: ignored, months: (d?.unclosedMonthsIgnored ?? []).join(', '),
            defaultValue: `${ignored} période(s) de paie non clôturée(s) ignorée(s) : ${(d?.unclosedMonthsIgnored ?? []).join(', ')}.`,
          })}`
        : generated)
    } catch (e) {
      setDisaMsg(await apiErrorMessage(e, t('disa.error', 'Échec de la génération DISA.')))
    } finally { setDisaLoading(null) }
  }
  const handleReconcile = async () => {
    setReconLoading(true); setDisaMsg(null)
    try {
      const res = await api.get(`/cnps/disa/${disaYear}/reconciliation`, { params: entityParams })
      const d = (res.data as { data?: unknown })?.data
      setRecon(isReconciliation(d) ? d : null)
    } catch (e) {
      setRecon(null)
      setDisaMsg(await apiErrorMessage(e, t('disa.recon.error')))
    } finally { setReconLoading(false) }
  }
  // P1-1 — DASC (EN-GRC-10 v05) : récapitulatif préparatoire en Excel.
  const handleDascExport = async () => {
    setDisaLoading('dasc'); setDisaMsg(null)
    try {
      const res = await api.get(`/cnps/disa/${disaYear}/dasc`, { responseType: 'blob', params: { ...entityParams, format: 'xlsx' } })
      const blobUrl = URL.createObjectURL(res.data as Blob)
      const a = document.createElement('a')
      a.href = blobUrl; a.download = `DASC_${disaYear}_CNPS_preparatoire.xlsx`; a.click()
      URL.revokeObjectURL(blobUrl)
    } catch (e) {
      setDisaMsg(await apiErrorMessage(e, t('disa.dasc.error')))
    } finally { setDisaLoading(null) }
  }
  // CNP-005 — export DISA (formulaire CNPS EN-GIC-11) en CSV ou Excel, celle
  // de la filiale choisie en multi-filiales.
  const handleDisaExport = async (format: 'csv' | 'xlsx') => {
    setDisaLoading(format)
    try {
      const params = format === 'csv' ? entityParams : { ...entityParams, format }
      const res = await api.get(`/cnps/disa/${disaYear}/export`, { responseType: 'blob', params })
      const blobUrl = URL.createObjectURL(res.data as Blob)
      const a = document.createElement('a')
      a.href = blobUrl; a.download = `DISA_${disaYear}_CNPS.${format}`; a.click()
      URL.revokeObjectURL(blobUrl)
    } catch (e) {
      setDisaMsg(await apiErrorMessage(e, t('disa.exportError', 'Aucune DISA pour cette année — générez-la d\'abord.')))
    } finally { setDisaLoading(null) }
  }

  return (
    <div className="p-6 space-y-6">
      <div>
        <h1 className="text-2xl font-bold">{t('page.title')}</h1>
        <p className="text-sm text-muted-foreground mt-1">
          {t('page.subtitle')}
        </p>
      </div>

      {/* ── Filiale (multi-filiales) : périmètre de TOUTES les actions ───────── */}
      {hasSubsidiaries && (
        <div className="rounded-xl border border-border bg-card p-4 flex items-end gap-4 flex-wrap">
          <div>
            <label className="text-sm font-medium mb-1 flex items-center gap-1">
              <Building2 className="h-3 w-3" /> {t('validator.subsidiary')} <span className="text-red-500">*</span>
            </label>
            <select
              aria-label={t('validator.subsidiary')}
              value={scopedEntityId}
              onChange={e => { setLegalEntityId(e.target.value); setValidation(null); setValidateError(null); setRnsError(null); setExportError(null); setDisaMsg(null); setDisaChecks(null) }}
              className="rounded-lg border border-input bg-background px-3 py-2 text-sm focus:ring-2 focus:ring-ring outline-none min-w-[220px]"
            >
              <option value="">{t('validator.chooseSubsidiary')}</option>
              {legalEntities.map(le => {
                const civ = isCivEntity(le)
                return (
                  <option key={le.id} value={le.id} disabled={!civ}>
                    {le.name}
                    {civ
                      ? (le.cnps_number ? ` ${t('validator.subsidiaryCnps', { number: le.cnps_number })}` : '')
                      : ` — ${t('validator.countryNotSupported', 'déclaration non prise en charge pour ce pays')}`}
                  </option>
                )
              })}
            </select>
          </div>
          <p className="text-xs text-muted-foreground max-w-xl pb-1">
            {t('scope.hint', 'Chaque numéro CNPS employeur a ses propres déclarations, fichiers NEVA, RNS et DISA : choisissez la filiale concernée.')}
          </p>
        </div>
      )}

      {/* ── Relevé Nominatif des Salaires ─────────────────────────────────── */}
      <div className="rounded-xl border-2 border-primary/30 bg-primary/5 p-5">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="flex items-start gap-3">
            <div className="rounded-lg bg-primary/10 p-2.5 shrink-0">
              <ClipboardList className="h-5 w-5 text-primary" />
            </div>
            <div>
              <p className="font-bold text-base">{t('rns.title')}</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                <Trans
                  i18nKey="rns.intro"
                  ns="cnps"
                  components={{
                    code: <span className="font-mono font-semibold" />,
                    strong: <span className="font-semibold" />,
                    link: <a href="https://ecnps.ci" target="_blank" rel="noreferrer" className="underline text-primary hover:opacity-80" />,
                  }}
                />
              </p>
            </div>
          </div>

          {/* Sélecteur année + boutons */}
          <div className="flex items-center gap-2 flex-wrap">
            <select
              value={rnsYear}
              onChange={e => setRnsYear(parseInt(e.target.value))}
              className="rounded-lg border border-input bg-background px-3 py-2 text-sm font-semibold focus:ring-2 focus:ring-ring outline-none"
            >
              {[currentYear, currentYear - 1, currentYear - 2].map(y => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>

            <button
              onClick={() => void handleRnsDownload('pdf')}
              disabled={rnsLoading !== null || subsidiaryMissing}
              className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50 transition-opacity"
            >
              {rnsLoading === 'pdf'
                ? <Loader2 className="h-4 w-4 animate-spin" />
                : <Download className="h-4 w-4" />}
              {t('rns.downloadPdf')}
            </button>

            <button
              onClick={() => void handleRnsDownload('csv')}
              disabled={rnsLoading !== null || subsidiaryMissing}
              className="flex items-center gap-2 rounded-lg border border-primary bg-background px-4 py-2 text-sm font-semibold text-primary hover:bg-primary/5 disabled:opacity-50 transition-colors"
            >
              {rnsLoading === 'csv'
                ? <Loader2 className="h-4 w-4 animate-spin" />
                : <Download className="h-4 w-4" />}
              {t('rns.exportCsv')}
            </button>
          </div>
        </div>

        {rnsError && (
          <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{rnsError}</p>
        )}

        {/* Rappel réglementaire */}
        <div className="mt-3 flex items-start gap-1.5 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2">
          <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0 mt-0.5" />
          <p className="text-[11px] text-amber-700">
            <Trans i18nKey="rns.deadlineNotice" ns="cnps" components={{ strong: <strong /> }} />
          </p>
        </div>
      </div>

      {/* ── DISA annuelle (CNP-004/005) ───────────────────────────────────── */}
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="flex items-start gap-3">
            <div className="rounded-lg bg-primary/10 p-2.5 shrink-0">
              <ClipboardList className="h-5 w-5 text-primary" />
            </div>
            <div>
              <p className="font-bold text-base">{t('disa.title', 'DISA — Déclaration Individuelle des Salaires Annuels')}</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {t('disa.intro', 'Formulaire CNPS EN-GIC-11 (loi 99-477) : salaires bruts et salaires soumis AM/PF/AT et retraite par salarié, périodes de paie clôturées uniquement. À déposer à la CNPS avant le 31 mars N+1, avec la DASC.')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <select value={disaYear} onChange={e => { setDisaYear(parseInt(e.target.value)); setDisaChecks(null); setDisaFileConfirm(false); setRecon(null) }}
              className="rounded-lg border border-input bg-background px-3 py-2 text-sm font-semibold focus:ring-2 focus:ring-ring outline-none">
              {[currentYear - 1, currentYear - 2, currentYear].map(y => <option key={y} value={y}>{y}</option>)}
            </select>
            <button onClick={() => void handleDisaGenerate()} disabled={disaLoading !== null || subsidiaryMissing || disaFiled}
              title={disaFiled ? t('disa.lifecycle.locked') : undefined}
              className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50">
              {disaLoading === 'generate' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {t('disa.generate', 'Générer la DISA')}
            </button>
            <button onClick={() => void handleDisaExport('xlsx')} disabled={disaLoading !== null || subsidiaryMissing}
              className="flex items-center gap-2 rounded-lg border border-primary bg-background px-4 py-2 text-sm font-semibold text-primary hover:bg-primary/5 disabled:opacity-50">
              {disaLoading === 'xlsx' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              {t('disa.exportXlsx', 'Exporter (Excel)')}
            </button>
            <button onClick={() => void handleDisaExport('csv')} disabled={disaLoading !== null || subsidiaryMissing}
              className="flex items-center gap-2 rounded-lg border border-primary bg-background px-4 py-2 text-sm font-semibold text-primary hover:bg-primary/5 disabled:opacity-50">
              {disaLoading === 'csv' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              {t('disa.exportCsv', 'Exporter (CSV)')}
            </button>
            <button onClick={() => void handleDascExport()} disabled={disaLoading !== null || subsidiaryMissing}
              title={t('disa.dasc.hint')}
              className="flex items-center gap-2 rounded-lg border border-primary bg-background px-4 py-2 text-sm font-semibold text-primary hover:bg-primary/5 disabled:opacity-50">
              {disaLoading === 'dasc' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              {t('disa.dasc.export')}
            </button>
            <button onClick={() => void handleReconcile()} disabled={reconLoading || subsidiaryMissing}
              className="flex items-center gap-2 rounded-lg border border-input bg-background px-4 py-2 text-sm font-semibold hover:bg-muted disabled:opacity-50">
              {reconLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
              {t('disa.recon.button')}
            </button>
          </div>
        </div>
        <p data-testid="dasc-note" className="mt-2 text-xs text-muted-foreground">{t('disa.dasc.hint')}</p>
        {disaRecord && (
          <div data-testid="disa-status" className={`mt-3 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
            disaFiled ? 'border-green-200 bg-green-50 text-green-800' : 'border-border bg-muted/40 text-muted-foreground'}`}>
            {disaFiled ? <CheckCircle className="h-3.5 w-3.5" /> : <FileText className="h-3.5 w-3.5" />}
            <span className="font-semibold">
              {disaFiled
                ? t('disa.lifecycle.filed', { year: disaYear, date: frDay(disaRecord.filed_at) })
                : t('disa.lifecycle.draft', { year: disaYear, date: frDay(disaRecord.updated_at) })}
            </span>
            {disaFiled && <span>{t('disa.lifecycle.locked')}</span>}
            {!disaFiled && canFileDisa && !disaFileConfirm && (
              <button type="button" onClick={() => setDisaFileConfirm(true)}
                className="ml-auto rounded-md border border-primary px-2.5 py-1 font-semibold text-primary hover:bg-primary/5">
                {t('disa.lifecycle.markFiled')}
              </button>
            )}
            {!disaFiled && canFileDisa && disaFileConfirm && (
              <span className="ml-auto flex items-center gap-2">
                <span>{t('disa.lifecycle.confirm')}</span>
                <button type="button" onClick={() => fileDisaMut.mutate(disaRecord.id)} disabled={fileDisaMut.isPending}
                  className="rounded-md bg-primary px-2.5 py-1 font-semibold text-primary-foreground disabled:opacity-50">
                  {fileDisaMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t('disa.lifecycle.confirmYes')}
                </button>
                <button type="button" onClick={() => setDisaFileConfirm(false)}
                  className="rounded-md border border-border px-2.5 py-1 font-semibold">
                  {t('disa.lifecycle.confirmNo')}
                </button>
              </span>
            )}
          </div>
        )}
        {disaMsg && <p className="mt-3 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">{disaMsg}</p>}
        {disaChecks && (disaChecks.missingCnps.length > 0 || disaChecks.missingBirthDate.length > 0) && (
          <div data-testid="disa-checks" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 space-y-1">
            <p className="font-semibold flex items-center gap-1">
              <AlertTriangle className="h-3.5 w-3.5" /> {t('disa.checks.title')}
            </p>
            {([
              ['missingCnps', disaChecks.missingCnps],
              ['missingBirthDate', disaChecks.missingBirthDate],
            ] as const).filter(([, refs]) => refs.length > 0).map(([key, refs]) => {
              const { names, more } = employeeList(refs)
              return (
                <p key={key}>
                  {t(`disa.checks.${key}`, { count: refs.length, names })}
                  {more > 0 ? ` ${t('disa.checks.more', { count: more })}` : ''}
                </p>
              )
            })}
          </div>
        )}
        {recon && (
          <div data-testid="disa-recon" className="mt-4 space-y-2">
            <p className={`flex items-center gap-1 text-xs font-semibold ${recon.balanced ? 'text-green-700' : 'text-amber-700'}`}>
              {recon.balanced ? <CheckCircle className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
              {recon.balanced ? t('disa.recon.balanced') : t('disa.recon.unbalanced', { gap: formatFCFA(recon.totals.gap.brut) })}
            </p>
            <p className="text-xs text-muted-foreground">
              {recon.disaSource === 'disa' ? t('disa.recon.sourceDisa') : t('disa.recon.sourcePayslips')}
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b text-left text-muted-foreground">
                    <th className="py-1 pr-2">{t('disa.recon.col.month')}</th>
                    <th className="py-1 pr-2 text-right">{t('disa.recon.col.disaGross')}</th>
                    <th className="py-1 pr-2 text-right">{t('disa.recon.col.declaredGross')}</th>
                    <th className="py-1 pr-2 text-right">{t('disa.recon.col.gapGross')}</th>
                    <th className="py-1 pr-2 text-right">{t('disa.recon.col.gapAmPfAt')}</th>
                    <th className="py-1 pr-2 text-right">{t('disa.recon.col.gapRetraite')}</th>
                    <th className="py-1 pr-2 text-right">{t('disa.recon.col.gapCotisations')}</th>
                    <th className="py-1">{t('disa.recon.col.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {recon.months.map(m => (
                    <tr key={m.month} data-testid={`recon-${m.month}`} className={`border-b ${m.status === 'gap' || m.status === 'missing' ? 'bg-amber-50' : ''}`}>
                      <td className="py-1 pr-2 font-medium">{m.month}</td>
                      <td className="py-1 pr-2 text-right">{formatFCFA(m.disa.brut)}</td>
                      <td className="py-1 pr-2 text-right">{m.declared ? formatFCFA(m.declared.brut) : '—'}</td>
                      <td className="py-1 pr-2 text-right">{m.gap ? formatFCFA(m.gap.brut) : '—'}</td>
                      <td className="py-1 pr-2 text-right">{m.gap ? formatFCFA(m.gap.amPfAt) : '—'}</td>
                      <td className="py-1 pr-2 text-right">{m.gap ? formatFCFA(m.gap.retraite) : '—'}</td>
                      <td className="py-1 pr-2 text-right">{m.gap ? formatFCFA(m.gap.cotisations) : '—'}</td>
                      <td className="py-1">
                        {t(`disa.recon.status.${m.status}`)}
                        {m.overlap ? ` · ${t('disa.recon.overlap')}` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {recon.legacy.map(g => (
              <p key={g.declarationId} className="text-xs text-muted-foreground">
                {g.gap
                  ? t('disa.recon.legacy', { months: g.months.join(', '), gross: formatFCFA(g.gap.brut), contributions: formatFCFA(g.gap.cotisations) })
                  : t('disa.recon.legacyPartial', { months: g.months.join(', ') })}
              </p>
            ))}
          </div>
        )}
      </div>

      {/* Récapitulatif annuel */}
      {totals && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {[
            { label: t('summary.grossPayroll'), value: formatFCFA(totals['gross'] ?? 0) },
            { label: t('summary.totalEmployeeCnps'), value: formatFCFA(totals['cnpsSal'] ?? 0) },
            { label: t('summary.totalEmployerCnps'), value: formatFCFA(totals['cnpsPat'] ?? 0) },
            { label: t('summary.totalIts'), value: formatFCFA(totals['its'] ?? 0) },
          ].map(({ label, value }) => (
            <div key={label} className="rounded-xl border border-border bg-card p-4">
              <p className="text-xs text-muted-foreground">{label}</p>
              <p className="text-sm font-bold mt-1">{value}</p>
            </div>
          ))}
          {(summaryData?.unclosedMonths?.length ?? 0) > 0 && (
            <p className="col-span-2 lg:col-span-4 text-xs text-amber-700">
              {t('summary.closedOnly', { months: (summaryData?.unclosedMonths ?? []).join(', ') })}
            </p>
          )}
        </div>
      )}

      {/* Validateur pré-DSN */}
      <div className="rounded-xl border border-border bg-card p-6">
        <h2 className="font-semibold mb-1 flex items-center gap-2">
          <ShieldCheck className="h-4 w-4" /> {t('validator.title')}
        </h2>
        <p className="text-xs text-muted-foreground mb-4">
          {t('validator.subtitle')}
        </p>

        <div className="flex items-end gap-3 flex-wrap mb-4">
          <div>
            <label className="text-sm font-medium mb-1 block">{t('validator.year')}</label>
            <select value={year} onChange={e => { setYear(parseInt(e.target.value)); setValidation(null) }}
              className="rounded-lg border border-input bg-background px-3 py-2 text-sm focus:ring-2 focus:ring-ring outline-none">
              {[currentYear, currentYear - 1, currentYear - 2].map(y => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-sm font-medium mb-1 block">{t('validator.periodType', 'Périodicité')}</label>
            <div className="flex gap-1 rounded-lg border border-border bg-muted/40 p-0.5">
              <button type="button" onClick={() => { setDeclPeriod('monthly'); setValidation(null) }}
                className={`rounded-md px-3 py-1.5 text-sm font-medium ${declPeriod === 'monthly' ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}>
                {t('validator.monthly', 'Mensuelle')}
              </button>
              <button type="button" onClick={() => { setDeclPeriod('quarterly'); setValidation(null) }}
                className={`rounded-md px-3 py-1.5 text-sm font-medium ${declPeriod === 'quarterly' ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}>
                {t('validator.quarterly', 'Trimestrielle')}
              </button>
            </div>
          </div>
          {declPeriod === 'monthly' ? (
            <div>
              <label className="text-sm font-medium mb-1 block">{t('validator.month', 'Mois')}</label>
              <select aria-label={t('validator.month', 'Mois')} value={declMonth} onChange={e => { setDeclMonth(parseInt(e.target.value)); setValidation(null) }}
                className="rounded-lg border border-input bg-background px-3 py-2 text-sm focus:ring-2 focus:ring-ring outline-none">
                {['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'].map((m, i) => (
                  <option key={i} value={i + 1}>{m}</option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <label className="text-sm font-medium mb-1 block">{t('validator.quarter')}</label>
              <select value={quarter} onChange={e => { setQuarter(parseInt(e.target.value)); setValidation(null) }}
                className="rounded-lg border border-input bg-background px-3 py-2 text-sm focus:ring-2 focus:ring-ring outline-none">
                <option value={1}>{t('validator.quarterOptions.q1')}</option>
                <option value={2}>{t('validator.quarterOptions.q2')}</option>
                <option value={3}>{t('validator.quarterOptions.q3')}</option>
                <option value={4}>{t('validator.quarterOptions.q4')}</option>
              </select>
            </div>
          )}

          <button
            onClick={handleValidate}
            disabled={validating || subsidiaryMissing}
            className="flex items-center gap-2 rounded-lg border border-primary px-4 py-2 text-sm font-medium text-primary hover:bg-primary/5 disabled:opacity-50">
            {validating ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
            {t('validator.validateData')}
          </button>
          <button
            onClick={() => generateMut.mutate()}
            disabled={generateMut.isPending || (validation !== null && !validation.valid) || subsidiaryMissing || (closure !== null && !closure.anyClosed)}
            className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
            {generateMut.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('validator.generateDeclaration')}
          </button>
        </div>

        {closure && !subsidiaryMissing && (
          !closure.anyClosed ? (
            <p role="alert" data-testid="closure-warning" className="mb-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              <XCircle className="h-4 w-4 mt-0.5 shrink-0" />
              {t('validator.closure.none', { months: excludedMonths })}
            </p>
          ) : !closure.complete ? (
            <p role="status" data-testid="closure-warning" className="mb-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
              <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
              {t('validator.closure.partial', {
                closed: closure.closedMonths.length, total: closure.totalMonths, months: excludedMonths,
              })}
            </p>
          ) : (
            <p data-testid="closure-ok" className="mb-3 flex items-center gap-2 text-xs text-green-700">
              <CheckCircle className="h-3.5 w-3.5" />
              {t('validator.closure.complete', { total: closure.totalMonths })}
            </p>
          )
        )}

        {validateError && (
          <p role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {validateError}
          </p>
        )}

        {/* Résultats de validation */}
        {validation && (
          <div className={`rounded-xl border p-4 space-y-3 ${validation.valid ? 'border-green-200 bg-green-50' : 'border-red-200 bg-red-50'}`}>
            <div className="flex items-center gap-2">
              {validation.valid
                ? <CheckCircle className="h-5 w-5 text-green-600" />
                : <XCircle className="h-5 w-5 text-red-600" />}
              <p className={`text-sm font-semibold ${validation.valid ? 'text-green-800' : 'text-red-800'}`}>
                {validation.summary.message}
              </p>
            </div>

            {/* Info employeur */}
            <div className="text-xs flex gap-4">
              <span className={validation.employerCnps ? 'text-green-700' : 'text-red-700'}>
                {validation.employerCnps ? t('validator.employerCnpsOk', { number: validation.employerCnps }) : t('validator.employerCnpsMissing')}
              </span>
              <span className="text-gray-600">{t('validator.payslipsFound', { count: validation.totalPayslips })}</span>
            </div>

            {/* Erreurs bloquantes */}
            {validation.errors.filter(e => e.severity === 'blocking').length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-red-700 flex items-center gap-1">
                  <XCircle className="h-3.5 w-3.5" /> {t('validator.blockers', { count: validation.errors.filter(e => e.severity === 'blocking').length })}
                </p>
                {validation.errors.filter(e => e.severity === 'blocking').slice(0, 8).map((e, i) => (
                  <div key={i} className="flex items-start gap-2 text-xs text-red-700 bg-red-100 rounded px-2 py-1">
                    <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                    <span>{e.employeeName ? <strong>{e.employeeName} — </strong> : null}{e.message}</span>
                  </div>
                ))}
                {validation.errors.filter(e => e.severity === 'blocking').length > 8 && (
                  <p className="text-xs text-red-600">
                    {t('validator.moreEmployees', { count: validation.errors.filter(e => e.severity === 'blocking').length - 8 })}
                  </p>
                )}
              </div>
            )}

            {/* Avertissements */}
            {validation.warnings.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs font-semibold text-amber-700">{t('validator.warnings', { count: validation.warnings.length })}</p>
                {validation.warnings.map((w, i) => (
                  <p key={i} className="text-xs text-amber-700">⚠ {w.message}</p>
                ))}
              </div>
            )}
          </div>
        )}

        {generateMut.isSuccess && (
          <p className="mt-2 text-sm text-green-600 flex items-center gap-1">
            <CheckCircle className="h-4 w-4" /> {t('validator.generateSuccess')}
          </p>
        )}
        {generateMut.isError && (
          <p className="mt-2 text-sm text-red-600">
            {(generateMut.error as { response?: { data?: { error?: string } } })?.response?.data?.error ?? t('validator.generateError')}
          </p>
        )}
      </div>

      {/* Liste des déclarations */}
      <div className="rounded-xl border border-border bg-card overflow-hidden">
        <div className="border-b border-border px-6 py-4 flex items-center justify-between">
          <h2 className="font-semibold">{t('declarations.title', { year })}</h2>
          <select value={year} onChange={e => setYear(parseInt(e.target.value))}
            className="rounded-lg border border-input bg-background px-3 py-2 text-sm focus:ring-2 focus:ring-ring outline-none">
            {[currentYear, currentYear - 1, currentYear - 2].map(y => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </div>

        {exportError && (
          <p role="alert" className="mx-6 mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{exportError}</p>
        )}

        {isLoading && !subsidiaryMissing ? (
          <div className="flex items-center justify-center p-8">
            <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-left text-muted-foreground">
                <th className="p-4">{t('declarations.quarterColumn')}</th>
                <th className="p-4">{t('declarations.monthsCovered')}</th>
                <th className="p-4 text-right">{t('declarations.grossPayroll')}</th>
                <th className="p-4 text-right">{t('declarations.totalCnps')}</th>
                <th className="p-4 text-center">{t('declarations.employees')}</th>
                <th className="p-4">{t('declarations.status')}</th>
                <th className="p-4">{t('declarations.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {decls.map(d => (
                <tr key={d.id} className="hover:bg-muted/30">
                  <td className="p-4 font-medium">{t('declarations.quarterCell', { quarter: d.quarter, year: d.year })}</td>
                  <td className="p-4 text-muted-foreground text-xs">{d.months?.join(', ')}</td>
                  <td className="p-4 text-right font-mono">{formatFCFA(parseInt(d.masse_salariale ?? '0'))}</td>
                  <td className="p-4 text-right font-mono text-orange-700">{formatFCFA(parseInt(d.total_cotisations ?? '0'))}</td>
                  <td className="p-4 text-center">{d.employees_count}</td>
                  <td className="p-4">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                      d.status === 'submitted' ? 'bg-green-100 text-green-700' : 'bg-yellow-100 text-yellow-700'
                    }`}>
                      {d.status === 'submitted' ? t('declarations.statusSubmitted') : t('declarations.statusDraft')}
                    </span>
                  </td>
                  <td className="p-4">
                    <div className="flex gap-1.5 flex-wrap">
                      <button onClick={() => handleExport(d.id, d.quarter, 'csv')}
                        className="flex items-center gap-1 rounded-lg bg-muted px-2 py-1 text-xs font-medium hover:bg-accent">
                        <Download className="h-3 w-3" /> CSV
                      </button>
                      <button onClick={() => handleExport(d.id, d.quarter, 'neva')}
                        className="flex items-center gap-1 rounded-lg bg-blue-100 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-200">
                        <Download className="h-3 w-3" /> NEVA
                      </button>
                      {d.status !== 'submitted' && (
                        <button
                          onClick={() => submitMut.mutate(d.id)}
                          disabled={submitMut.isPending}
                          className="flex items-center gap-1 rounded-lg bg-green-100 px-2 py-1 text-xs font-medium text-green-700 hover:bg-green-200 disabled:opacity-50">
                          <Send className="h-3 w-3" /> {t('declarations.submit')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {decls.length === 0 && (
                <tr>
                  <td colSpan={7} className="p-8 text-center text-muted-foreground">
                    <FileText className="mx-auto mb-2 h-8 w-8 opacity-30" />
                    {subsidiaryMissing
                      ? t('scope.chooseFirst', 'Choisissez une filiale pour afficher ses déclarations.')
                      : t('declarations.empty', { year })}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
