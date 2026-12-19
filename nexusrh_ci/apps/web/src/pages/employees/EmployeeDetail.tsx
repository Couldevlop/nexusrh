import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useEffect, useRef, useState } from 'react'
import { api, formatFCFA, formatDate } from '@/lib/api'
import { ArrowLeft, Camera, Loader2 } from 'lucide-react'
import { useAuthStore } from '@/stores/authStore'
import { InterviewFocusPanel } from '@/components/interview-focus/InterviewFocusPanel'
import { EmployeeAccess } from '@/components/employees/EmployeeAccess'
import { SignedContractsPanel } from '@/components/contracts/SignedContractsPanel'
import { ContractProposalsPanel } from '@/components/contracts/ContractProposalsPanel'
import { paymentMethodLabel } from '@/lib/payment'
import { useCategoryLabel } from './ProfessionalCategoryField'
import {
  formatCustomFieldValue, useEmployeeFieldDefinitions, type CustomFieldValues,
} from '@/components/employees/CustomFields'
import { isCivPayrollScope, type CivScopeEntity } from '@/lib/civ-scope'

interface EmployeeDetails {
  id: string; first_name: string; last_name: string; email: string
  phone: string; gender: string; birth_date: string; nni: string
  cnps_number: string; job_title: string; job_level: string
  employee_number?: string | null
  contract_type: string; hire_date: string; base_salary: string
  weekly_hours: string | null; professional_category: string | null
  iban: string | null; bank_name: string | null; payment_method?: string | null
  // Compte utilisateur lié (rôles RH seulement — null sinon)
  linked_user_id?: string | null; linked_user_role?: string | null
  department_name: string; manager_first_name: string; manager_last_name: string
  mobile_money_provider: string; mobile_money_phone: string
  marital_status: string; children_count: number; city: string
  // CMU : conjoint sans emploi (null = non renseigné) ; enfants de moins de 21 ans
  // couverts (null = enfants à charge)
  cmu_spouse_covered?: boolean | null; cmu_children_covered?: number | null
  legal_entity_id?: string | null
  // EMP-009 — ancienneté calculée renvoyée par l'API
  seniority_label?: string; seniority_months?: number
  // EMP-015 — photo de profil
  profile_photo_url?: string | null
  // Champs personnalisés du tenant (les sensibles sont retirés par l'API
  // pour les lecteurs sans accès RH)
  custom_fields?: CustomFieldValues | null
}

export default function EmployeeDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { t } = useTranslation('employees')
  const categoryLabel = useCategoryLabel()
  const queryClient = useQueryClient()
  const role = useAuthStore((s) => s.user?.role ?? '')
  const canEditPhoto = ['admin', 'hr_manager', 'hr_officer'].includes(role)
  const fileRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const [photoSrc, setPhotoSrc] = useState<string | null>(null)
  const [photoVersion, setPhotoVersion] = useState(0)

  const { data, isLoading } = useQuery<{ data: EmployeeDetails }>({
    queryKey: ['employee', id],
    queryFn: () => api.get(`/employees/${id}`).then(r => r.data),
  })
  // CMU : paie ivoirienne seulement (filiale CIV, sinon pays du tenant). Les
  // filiales ne sont lisibles que par les rôles RH ; à défaut, pays du tenant.
  const tenantCountry = useAuthStore((s) => s.tenantConfig?.defaultCountryCode)
  const hasSubsidiaries = useAuthStore((s) => s.tenantConfig?.hasSubsidiaries === true)
  const { data: leData } = useQuery<{ data: CivScopeEntity[] }>({
    queryKey: ['settings-legal-entities'],
    queryFn: () => api.get('/settings/legal-entities').then(r => r.data).catch(() => ({ data: [] })),
    enabled: hasSubsidiaries && ['admin', 'hr_manager', 'hr_officer'].includes(role),
  })
  const fieldDefs = useEmployeeFieldDefinitions()

  // A08-2 — la photo est désormais servie par un endpoint AUTHENTIFIÉ
  // (GET /employees/:id/photo) : une balise <img> ne portant pas le header
  // Authorization, on récupère l'image en BLOB via le client api (patron déjà
  // utilisé partout pour les téléchargements authentifiés : bulletins PDF,
  // exports CNPS, CV…) puis on pose une object URL locale.
  const photoPath = data?.data?.profile_photo_url ?? null
  useEffect(() => {
    if (!photoPath) { setPhotoSrc(null); return }
    // Rétro-compat : ancienne URL publique absolue (transition avant migration).
    if (!photoPath.startsWith('/employees/')) { setPhotoSrc(photoPath); return }
    let cancelled = false
    let objectUrl: string | null = null
    api.get(photoPath, { responseType: 'blob' })
      .then((r) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(r.data as Blob)
        setPhotoSrc(objectUrl)
      })
      .catch(() => { if (!cancelled) setPhotoSrc(null) })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [photoPath, photoVersion])

  // EMP-015 — upload de la photo de profil (multipart) puis rafraîchissement.
  async function handlePhotoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setUploading(true)
    try {
      const form = new FormData()
      form.append('file', file)
      await api.post(`/employees/${id}/photo`, form, { headers: { 'Content-Type': 'multipart/form-data' } })
      await queryClient.invalidateQueries({ queryKey: ['employee', id] })
      // L'URL ne change pas d'un upload à l'autre (elle est dérivée de l'id) :
      // on force le rechargement de l'image via un compteur de version.
      setPhotoVersion((v) => v + 1)
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const emp = data?.data
  if (isLoading) return <div className="p-6 text-center text-muted-foreground">{t('loadingEmployee')}</div>
  if (!emp) return <div className="p-6 text-center text-destructive">{t('employeeNotFound')}</div>
  const cmuApplicable = isCivPayrollScope(emp.legal_entity_id ?? null, leData?.data ?? [], tenantCountry)

  const MARITAL_LABEL: Record<string, string> = {
    single: t('detail.maritalValues.single'), married: t('detail.maritalValues.married'),
    divorced: t('detail.maritalValues.divorced'), widowed: t('detail.maritalValues.widowed'),
  }

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <button onClick={() => navigate('/employees')}
        className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-4 w-4" /> {t('detail.back')}
      </button>

      {/* Header — avatar = vraie photo si disponible, sinon initiales (EMP-015) */}
      <div className="flex items-center gap-4">
        <div className="relative h-14 w-14 shrink-0">
          {photoSrc ? (
            <img
              src={photoSrc}
              alt={`${emp.first_name} ${emp.last_name}`}
              className="h-14 w-14 rounded-full object-cover border border-border"
            />
          ) : (
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-primary text-lg font-bold text-primary-foreground">
              {emp.first_name?.[0]}{emp.last_name?.[0]}
            </div>
          )}
          {canEditPhoto && (
            <>
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={uploading}
                title={t('detail.changePhoto', 'Changer la photo')}
                className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full border border-border bg-card shadow hover:bg-accent disabled:opacity-50">
                {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Camera className="h-3.5 w-3.5" />}
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={handlePhotoUpload}
                className="hidden"
              />
            </>
          )}
        </div>
        <div>
          <h1 className="text-2xl font-bold">{emp.first_name} {emp.last_name}</h1>
          <p className="text-muted-foreground">{emp.job_title ?? '—'} · {emp.department_name ?? '—'}</p>
          {canEditPhoto && <div className="mt-1.5"><EmployeeAccess employee={emp} /></div>}
        </div>
      </div>

      {/* Grille infos */}
      <div className="grid grid-cols-2 gap-6">
        {/* Infos personnelles */}
        <div className="rounded-xl border border-border bg-card p-5 space-y-3">
          <h2 className="font-semibold border-b border-border pb-2">{t('detail.personalInfo')}</h2>
          {[
            [t('detail.fields.employeeNumber'), emp.employee_number ?? '—'],
            [t('detail.fields.email'), emp.email],
            [t('detail.fields.phone'), emp.phone],
            [t('detail.fields.gender'), emp.gender === 'F' ? t('detail.genderValues.female') : emp.gender === 'M' ? t('detail.genderValues.male') : '—'],
            [t('detail.fields.birthDate'), emp.birth_date ? formatDate(emp.birth_date) : '—'],
            [t('detail.fields.nni'), emp.nni ?? '—'],
            [t('detail.fields.cnpsNumber'), emp.cnps_number ?? '—'],
            [t('detail.fields.familySituation'), MARITAL_LABEL[emp.marital_status] ?? emp.marital_status],
            [t('detail.fields.childrenCount'), String(emp.children_count ?? 0)],
            ...(cmuApplicable ? [[t('form.cmu.beneficiaries'), t('form.cmu.beneficiariesValue', {
              // Conjoint compté seulement pour un salarié marié dont le conjoint est sans emploi.
              spouse: emp.marital_status === 'married' && emp.cmu_spouse_covered === true ? t('form.cmu.spouseSuffix') : '',
              children: emp.cmu_children_covered == null
                ? t('form.cmu.childrenDefault', { count: emp.children_count ?? 0 })
                : String(emp.cmu_children_covered),
            })]] : []),
            [t('detail.fields.city'), emp.city ?? '—'],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between text-sm">
              <span className="text-muted-foreground">{k}</span>
              <span className="font-medium">{v ?? '—'}</span>
            </div>
          ))}
          {cmuApplicable && emp.marital_status === 'married' && emp.cmu_spouse_covered == null && (
            <p role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              {t('form.cmu.spouseToVerify')}
            </p>
          )}
        </div>

        {/* Infos contractuelles */}
        <div className="rounded-xl border border-border bg-card p-5 space-y-3">
          <h2 className="font-semibold border-b border-border pb-2">{t('detail.contractualInfo')}</h2>
          {[
            [t('detail.fields.contractType'), emp.contract_type?.toUpperCase()],
            [t('detail.fields.hireDate'), emp.hire_date ? formatDate(emp.hire_date) : '—'],
            [t('detail.fields.seniority', 'Ancienneté'), emp.seniority_label ?? '—'],
            [t('detail.fields.baseSalary'), formatFCFA(parseInt(emp.base_salary ?? '0'))],
            [t('detail.fields.weeklyHours'), emp.weekly_hours ? `${parseFloat(emp.weekly_hours)} h` : '40 h'],
            [t('detail.fields.professionalCategory'), categoryLabel(emp.professional_category) ?? '—'],
            [t('detail.fields.department'), emp.department_name],
            [t('detail.fields.manager'), emp.manager_first_name ? `${emp.manager_first_name} ${emp.manager_last_name}` : '—'],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between text-sm">
              <span className="text-muted-foreground">{k}</span>
              <span className="font-medium">{v ?? '—'}</span>
            </div>
          ))}

          <div className="mt-4 pt-4 border-t border-border">
            <h3 className="text-sm font-semibold mb-2">{t('detail.payment')}</h3>
            <div className="mb-2 flex justify-between text-sm">
              <span className="text-muted-foreground">{t('table.paymentMethod')}</span>
              <span className="font-medium">{paymentMethodLabel(emp.payment_method === 'bank_transfer' ? 'bank_transfer' : 'mobile_money')}</span>
            </div>
            {emp.mobile_money_provider ? (
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{paymentMethodLabel(emp.mobile_money_provider)}</span>
                <span className="font-mono">{emp.mobile_money_phone}</span>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t('detail.mobileMoneyNotSet')}</p>
            )}
            {emp.iban ? (
              <div className="mt-2 space-y-1">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{t('detail.fields.iban')}</span>
                  <span className="font-mono text-xs">{emp.iban}</span>
                </div>
                {emp.bank_name && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">{t('detail.fields.bankName')}</span>
                    <span className="font-medium">{emp.bank_name}</span>
                  </div>
                )}
              </div>
            ) : (
              <p className="mt-1 text-sm text-muted-foreground">{t('detail.ibanNotSet')}</p>
            )}
          </div>
        </div>
      </div>

      {/* Champs personnalisés : seuls ceux renvoyés par l'API sont visibles */}
      {fieldDefs.some(d => emp.custom_fields?.[d.key] !== undefined) && (
        <div className="rounded-xl border border-border bg-card p-5 space-y-3">
          <h2 className="font-semibold border-b border-border pb-2">{t('customFields.section')}</h2>
          {fieldDefs.filter(d => emp.custom_fields?.[d.key] !== undefined).map(d => (
            <div key={d.key} className="flex justify-between text-sm">
              <span className="text-muted-foreground">{d.label}</span>
              <span className="font-medium">
                {formatCustomFieldValue(d, emp.custom_fields?.[d.key], { yes: t('customFields.yes'), no: t('customFields.no') })}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Contrat signé : RH (dépôt/consultation) ; manager si l'option tenant l'autorise */}
      <SignedContractsPanel employeeId={emp.id} />
      {/* Proposition générée au recrutement (non signée) — distincte du contrat signé */}
      <ContractProposalsPanel employeeId={emp.id} />

      <div className="mt-4">
        <InterviewFocusPanel
          endpoint={`/employees/${emp.id}/interview-focus`}
          queryKeyId={emp.id}
        />
      </div>
    </div>
  )
}
