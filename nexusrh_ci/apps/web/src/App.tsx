import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { Suspense, lazy } from 'react'
import { ChunkLoadErrorBoundary } from '@/components/ChunkLoadErrorBoundary'
import { useAuthStore, useMfaPending } from '@/stores/authStore'
import { AuthGuard, PlatformGuard, RoleGuard, AgencyGuard, RhDashboardGuard } from '@/guards/RoleGuard'
import { ModuleGuard } from '@/guards/ModuleGuard'
import { RedirectIfSubsidiaries } from '@/components/guards/RedirectIfSubsidiaries'
import { ConfirmDialogHost } from '@/components/shared/ConfirmDialog'
import { SEO_PATHS } from '@/pages/public/seo/paths'

// ── Layouts ───────────────────────────────────────────────────────────────────
const MainLayout       = lazy(() => import('@/components/layout/MainLayout'))
const PlatformLayout   = lazy(() => import('@/components/layout/PlatformLayout'))
const EmployeeLayout   = lazy(() => import('@/components/layout/EmployeeLayout'))
const AgencyLayout     = lazy(() => import('@/components/layout/AgencyLayout'))

// ── Auth ──────────────────────────────────────────────────────────────────────
const LoginPage          = lazy(() => import('@/pages/auth/LoginPage'))
const RafPeriodsPage     = lazy(() => import('@/pages/raf/RafPeriodsPage'))
const ForgotPasswordPage = lazy(() => import('@/pages/auth/ForgotPasswordPage'))
const MfaEnrollmentPage  = lazy(() => import('@/pages/auth/MfaEnrollmentPage'))
const ResetPasswordPage  = lazy(() => import('@/pages/auth/ResetPasswordPage'))
const ChangePasswordPage = lazy(() => import('@/pages/auth/ChangePasswordPage'))
const HomePage           = lazy(() => import('@/pages/public/HomePage'))
const LegalPage          = lazy(() => import('@/pages/public/LegalPage'))
const SeoContentPage     = lazy(() => import('@/pages/public/SeoContentPage'))
const PublicCareersPage  = lazy(() => import('@/pages/public/PublicCareersPage'))
const PublicInterviewSimPage = lazy(() => import('@/pages/public/PublicInterviewSimPage'))
// Badgeuse QR : écran de la borne (sans session) et page ouverte par le scan du salarié.
const KioskPage          = lazy(() => import('@/pages/attendance/KioskPage'))
const PointerPage        = lazy(() => import('@/pages/attendance/PointerPage'))

// ── Platform (super_admin) ────────────────────────────────────────────────────
const PlatformDashboard   = lazy(() => import('@/pages/platform/PlatformDashboard'))
const PlatformTenants     = lazy(() => import('@/pages/platform/PlatformTenants'))
const PlatformTenantNew   = lazy(() => import('@/pages/platform/PlatformTenantNew'))
const PlatformTenantDetail  = lazy(() => import('@/pages/platform/PlatformTenantDetail'))
const PlatformSettings      = lazy(() => import('@/pages/platform/PlatformSettings'))
const PlatformAiUsage       = lazy(() => import('@/pages/platform/PlatformAiUsage'))
const PlatformLogs          = lazy(() => import('@/pages/platform/PlatformLogs'))
const PlatformLegalWatch    = lazy(() => import('@/pages/platform/PlatformLegalWatch'))
const PlatformLegislation   = lazy(() => import('@/pages/platform/PlatformLegislation'))
const PlatformAgencies      = lazy(() => import('@/pages/platform/PlatformAgencies'))
const PlatformAgencyDetail  = lazy(() => import('@/pages/platform/PlatformAgencyDetail'))
const PlatformBilling       = lazy(() => import('@/pages/platform/PlatformBilling'))
const PlatformLeads         = lazy(() => import('@/pages/platform/PlatformLeads'))

// ── Cabinet de recrutement ─────────────────────────────────────────────────────
const AgencyDashboard  = lazy(() => import('@/pages/agency/AgencyDashboard'))
const AgencyClients    = lazy(() => import('@/pages/agency/AgencyClients'))
const AgencyMembers    = lazy(() => import('@/pages/agency/AgencyMembers'))
const AgencySettings   = lazy(() => import('@/pages/agency/AgencySettings'))

// ── RH Dashboard ─────────────────────────────────────────────────────────────
const DashboardPage    = lazy(() => import('@/pages/dashboard/DashboardPage'))

// ── Vue DG (Directeur Général) ───────────────────────────────────────────────
const DgDashboardPage  = lazy(() => import('@/pages/dg/DgDashboardPage'))
const DgActivityPage   = lazy(() => import('@/pages/dg/DgActivityPage'))

// ── Employees ─────────────────────────────────────────────────────────────────
const EmployeesPage    = lazy(() => import('@/pages/employees/EmployeesPage'))
const EmployeeDetail   = lazy(() => import('@/pages/employees/EmployeeDetail'))

// ── Payroll ───────────────────────────────────────────────────────────────────
const PayrollPage      = lazy(() => import('@/pages/payroll/PayrollPage'))
const PayrollMultiSitesPage = lazy(() => import('@/pages/payroll/PayrollMultiSitesPage'))
const PaySlipsPage     = lazy(() => import('@/pages/payroll/PaySlipsPage'))
const ItsSimulatorPage = lazy(() => import('@/pages/payroll/ItsSimulatorPage'))

// ── Absences ──────────────────────────────────────────────────────────────────
const AbsencesPage     = lazy(() => import('@/pages/absences/AbsencesPage'))
// « Mes validations » (circuit N+1 … N+n → RH) — servie dans l'espace RH et dans Mon espace
const ApprovalsPage    = lazy(() => import('@/pages/approvals/ApprovalsPage'))

// ── Expenses (RH) ─────────────────────────────────────────────────────────────
const ExpensesPage     = lazy(() => import('@/pages/expenses/ExpensesPage'))

// ── Recruitment ───────────────────────────────────────────────────────────────
const RecruitmentPage  = lazy(() => import('@/pages/recruitment/RecruitmentPage'))

// ── Training ──────────────────────────────────────────────────────────────────
const TrainingPage     = lazy(() => import('@/pages/training/TrainingPage'))

// ── Careers ───────────────────────────────────────────────────────────────────
const CareersPage      = lazy(() => import('@/pages/careers/CareersPage'))

// ── Reporting ─────────────────────────────────────────────────────────────────
const ReportingPage    = lazy(() => import('@/pages/reporting/ReportingPage'))

// ── Settings ──────────────────────────────────────────────────────────────────
const SettingsPage     = lazy(() => import('@/pages/settings/SettingsPage'))

// ── CNPS ──────────────────────────────────────────────────────────────────────
const CnpsPage         = lazy(() => import('@/pages/cnps/CnpsPage'))
const CnpsAuditPage    = lazy(() => import('@/pages/cnps/CnpsAuditPage'))

// ── Contracts ─────────────────────────────────────────────────────────────────
const ContractsPage    = lazy(() => import('@/pages/contracts/ContractsPage'))

// ── Mobile Money ─────────────────────────────────────────────────────────────
const MobileMoneyPage  = lazy(() => import('@/pages/mobile-money/MobileMoneyPage'))

// ── Référentiel Droit CI ──────────────────────────────────────────────────────
const ReferentielsPage = lazy(() => import('@/pages/referentiels/ReferentielsPage'))

// ── Organigramme dynamique ────────────────────────────────────────────────────
const OrgChartPage = lazy(() => import('@/pages/org-chart/OrgChartPage'))

// ── Gestion disciplinaire ─────────────────────────────────────────────────────
const DisciplinePage = lazy(() => import('@/pages/discipline/DisciplinePage'))

// ── Processus de sortie (offboarding) ─────────────────────────────────────────
const OffboardingPage = lazy(() => import('@/pages/offboarding/OffboardingPage'))

// ── Enquêtes climat social ────────────────────────────────────────────────────
const ClimatePage = lazy(() => import('@/pages/climate/ClimatePage'))
const MonClimat   = lazy(() => import('@/pages/mon-espace/MonClimat'))

// ── Plans de succession ───────────────────────────────────────────────────────
const SuccessionPage = lazy(() => import('@/pages/succession/SuccessionPage'))

// ── Référentiel postes & compétences (Bloom) ──────────────────────────────────
const CompetenciesPage = lazy(() => import('@/pages/competencies/CompetenciesPage'))

// ── Calibrage (9-box) ─────────────────────────────────────────────────────────
const CalibrationPage = lazy(() => import('@/pages/calibration/CalibrationPage'))

// ── Mobilités ─────────────────────────────────────────────────────────────────
const MobilityPage = lazy(() => import('@/pages/mobility/MobilityPage'))

// ── Classification des données ───────────────────────────────────────────────
const ClassificationPage = lazy(() => import('@/pages/classification/ClassificationPage'))
const HabilitationsPage = lazy(() => import('@/pages/habilitations/HabilitationsPage'))

// ── Signature électronique ───────────────────────────────────────────────────
const SignaturePage = lazy(() => import('@/pages/signature/SignaturePage'))

// ── Sécurité & conformité (SSO/AD + SIEM) ────────────────────────────────────
const SecurityPage = lazy(() => import('@/pages/security/SecurityPage'))

// ── Interface SAGE (export amont-paie) ────────────────────────────────────────
const SagePage = lazy(() => import('@/pages/sage/SagePage'))
const AccountingPage = lazy(() => import('@/pages/accounting/AccountingPage'))

// ── Marque employeur (tableau de bord agrégé) ────────────────────────────────
const EmployerBrandPage = lazy(() => import('@/pages/employer-brand/EmployerBrandPage'))

// ── Badgeuse / Pointage ────────────────────────────────────────────────────────
const AttendancePage = lazy(() => import('@/pages/attendance/AttendancePage'))

// ── Parcours d'intégration (onboarding) ──────────────────────────────────────
const OnboardingPage   = lazy(() => import('@/pages/onboarding/OnboardingPage'))

// ── Espace employé ────────────────────────────────────────────────────────────
const MonEspace        = lazy(() => import('@/pages/mon-espace/MonEspace'))
const MonIntegration   = lazy(() => import('@/pages/mon-espace/MonIntegration'))
const MesAbsences      = lazy(() => import('@/pages/mon-espace/MesAbsences'))
const MesBulletins     = lazy(() => import('@/pages/mon-espace/MesBulletins'))
const MonContrat       = lazy(() => import('@/pages/mon-espace/MonContrat'))
const MesNotesDesFrais = lazy(() => import('@/pages/mon-espace/MesNotesDesFrais'))
const MaFormation      = lazy(() => import('@/pages/mon-espace/MaFormation'))
const MaCarriere       = lazy(() => import('@/pages/mon-espace/MaCarriere'))
const MonProfil        = lazy(() => import('@/pages/mon-espace/MonProfil'))
const MesOffresInternes = lazy(() => import('@/pages/mon-espace/MesOffresInternes'))
const MesPointages      = lazy(() => import('@/pages/mon-espace/MesPointages'))
const MesAvertissements = lazy(() => import('@/pages/mon-espace/MesAvertissements'))

// ── Loader ────────────────────────────────────────────────────────────────────
function PageLoader() {
  return (
    <div className="flex h-screen items-center justify-center">
      <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
    </div>
  )
}

// ── Redirect selon rôle ────────────────────────────────────────────────────────
export function RootRedirect() {
  const user = useAuthStore((s) => s.user)
  const activeTenant = useAuthStore((s) => s.activeTenant)
  const mfaPending = useMfaPending()
  // Visiteur non connecté : la racine du domaine sert la page de présentation
  // publique (aucun appel API, aucune donnée de tenant). L'accès à
  // l'application reste sur /login, atteignable depuis les deux boutons.
  if (!user) return <HomePage />
  // MFA obligatoire : session restreinte (claim JWT mfaPending) → enrôlement,
  // AVANT tout aiguillage par rôle (sinon rebond vers un espace 100 % en 403).
  if (mfaPending) return <Navigate to="/mfa-setup" replace />
  if (user.role === 'super_admin') return <Navigate to="/platform/dashboard" replace />
  // Cabinet en contexte cabinet → portail cabinet ; en session scopée (admin
  // délégué sur un tenant) → app RH normale.
  if (user.actorType === 'agency' && !activeTenant) return <Navigate to="/agency/dashboard" replace />
  if (user.role === 'dg') return <Navigate to="/dg" replace />
  if (user.role === 'employee') return <Navigate to="/mon-espace" replace />
  return <Navigate to="/dashboard" replace />
}

export default function App() {
  return (
    <BrowserRouter>
      <ChunkLoadErrorBoundary>
      <Suspense fallback={<PageLoader />}>
        <Routes>
          {/* Racine */}
          <Route path="/" element={<RootRedirect />} />

          {/* Auth */}
          <Route path="/login" element={<LoginPage />} />
          {/* Enrôlement MFA imposé : token restreint (mfaPending) → hors de tout
              layout gardé, sinon les rôles sans accès à /settings (super_admin,
              employee…) atterrissent sur un écran vide en 403. */}
          <Route path="/mfa-setup" element={<MfaEnrollmentPage />} />
          {/* Changement de mot de passe : hors layout gardé, comme /mfa-setup.
              Elle doit s'ouvrir pour TOUS (super_admin, cabinet, employé) et
              accepter un token restreint `pwdResetRequired`, qui n'autorise
              que ce parcours. C'est la cible du bandeau d'avertissement, du
              rappel par email et du `redirectTo` de l'API. */}
          <Route path="/change-password" element={<ChangePasswordPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />

          {/* ── Pages légales publiques (sans auth) ────────────────── */}
          <Route path="/legal/:doc" element={<LegalPage />} />
          {/* ── Pages de contenu publiques (pré-générées, indexables) ── */}
          {SEO_PATHS.map((p) => <Route key={p} path={p} element={<SeoContentPage />} />)}

          {/* ── Page carrières publique (sans auth) ───────────────── */}
          <Route path="/careers/:tenantSlug" element={<PublicCareersPage />} />
          {/* ── Entraînement d'entretien public (sans auth, éphémère) ── */}
          <Route path="/entrainement-entretien/:token" element={<PublicInterviewSimPage />} />
          {/* Badgeuse QR — hors de tout garde : la borne n'a pas de session, et
              /pointer gère elle-même la connexion puis le retour. */}
          <Route path="/borne" element={<KioskPage />} />
          <Route path="/pointer" element={<PointerPage />} />

          {/* ── Portail super_admin ─────────────────────────────── */}
          <Route path="/platform" element={
            <PlatformGuard><PlatformLayout /></PlatformGuard>
          }>
            <Route index element={<Navigate to="/platform/dashboard" replace />} />
            <Route path="dashboard"    element={<PlatformDashboard />} />
            <Route path="tenants"      element={<PlatformTenants />} />
            <Route path="tenants/new"  element={<PlatformTenantNew />} />
            <Route path="tenants/:id"  element={<PlatformTenantDetail />} />
            <Route path="ai-usage"     element={<PlatformAiUsage />} />
            <Route path="logs"         element={<PlatformLogs />} />
            <Route path="settings"     element={<PlatformSettings />} />
            <Route path="legal-watch"  element={<PlatformLegalWatch />} />
            <Route path="legislation"  element={<PlatformLegislation />} />
            <Route path="agencies"     element={<PlatformAgencies />} />
            <Route path="agencies/:id" element={<PlatformAgencyDetail />} />
            <Route path="billing"      element={<PlatformBilling />} />
            <Route path="leads"        element={<PlatformLeads />} />
          </Route>

          {/* ── Portail cabinet de recrutement ───────────────────── */}
          <Route path="/agency" element={
            <AgencyGuard><AgencyLayout /></AgencyGuard>
          }>
            <Route index element={<Navigate to="/agency/dashboard" replace />} />
            <Route path="dashboard" element={<AgencyDashboard />} />
            <Route path="clients"   element={<AgencyClients />} />
            <Route path="members"   element={<AgencyMembers />} />
            <Route path="settings"  element={<AgencySettings />} />
          </Route>

          {/* ── Application RH (admin, hr_manager, hr_officer, manager, readonly) ── */}
          <Route path="/" element={
            <AuthGuard><MainLayout /></AuthGuard>
          }>
            <Route path="dashboard" element={<RhDashboardGuard><DashboardPage /></RhDashboardGuard>} />

            {/* ── Vue DG 360° (rôle dg + module opt-in dg_view) ── */}
            <Route path="dg" element={
              <RoleGuard allowedRoles={['dg']}>
                <ModuleGuard moduleKey="dg_view">
                  <DgDashboardPage />
                </ModuleGuard>
              </RoleGuard>
            } />
            <Route path="dg/activity" element={
              <RoleGuard allowedRoles={['dg']}>
                <ModuleGuard moduleKey="dg_view">
                  <DgActivityPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="employees" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <EmployeesPage />
              </RoleGuard>
            } />
            <Route path="employees/:id" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <EmployeeDetail />
              </RoleGuard>
            } />

            <Route path="payroll" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="payroll">
                  <RedirectIfSubsidiaries>
                    <PayrollPage />
                  </RedirectIfSubsidiaries>
                </ModuleGuard>
              </RoleGuard>
            } />
            <Route path="payroll/multi-filiales" element={
              // hr_officer / readonly : consultation (un hr_officer peut être valideur désigné
              // du circuit de paie) — les actions de pilotage restent admin / hr_manager.
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="payroll">
                  <PayrollMultiSitesPage />
                </ModuleGuard>
              </RoleGuard>
            } />
            <Route path="raf/periods" element={
              <RoleGuard allowedRoles={['raf_site','admin','hr_manager']}>
                <ModuleGuard moduleKey="payroll">
                  <RafPeriodsPage />
                </ModuleGuard>
              </RoleGuard>
            } />
            <Route path="payroll/payslips" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="payroll">
                  <PaySlipsPage />
                </ModuleGuard>
              </RoleGuard>
            } />
            <Route path="payroll/simulateur-its" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer']}>
                <ModuleGuard moduleKey="payroll">
                  <ItsSimulatorPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="absences" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <ModuleGuard moduleKey="absences">
                  <AbsencesPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            {/* Mes validations — un employé (chef d'équipe N+1) la retrouve dans Mon espace */}
            <Route path="approvals" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']} redirectTo="/mon-espace/validations">
                <ApprovalsPage />
              </RoleGuard>
            } />

            <Route path="expenses-rh" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager']}>
                <ModuleGuard moduleKey="expenses">
                  <ExpensesPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="recruitment" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <ModuleGuard moduleKey="recruitment">
                  <RecruitmentPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="onboarding" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <ModuleGuard moduleKey="onboarding">
                  <OnboardingPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="training" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="training">
                  <TrainingPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="careers" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <ModuleGuard moduleKey="careers">
                  <CareersPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="reporting" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="reporting">
                  <ReportingPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="settings" element={
              <RoleGuard allowedRoles={['admin']}>
                <SettingsPage />
              </RoleGuard>
            } />

            <Route path="contracts" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="contracts">
                  <ContractsPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="cnps" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="cnps">
                  <CnpsPage />
                </ModuleGuard>
              </RoleGuard>
            } />
            <Route path="cnps/audit" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer']}>
                <ModuleGuard moduleKey="cnps">
                  <CnpsAuditPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="mobile-money" element={
              <RoleGuard allowedRoles={['admin','hr_manager']}>
                <ModuleGuard moduleKey="mobile_money">
                  <MobileMoneyPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="referentiels" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ReferentielsPage />
              </RoleGuard>
            } />

            <Route path="org-chart" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <ModuleGuard moduleKey="org_chart">
                  <OrgChartPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="discipline" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer']}>
                <ModuleGuard moduleKey="discipline">
                  <DisciplinePage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="offboarding" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="offboarding">
                  <OffboardingPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="climate" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="climate">
                  <ClimatePage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="succession" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="succession">
                  <SuccessionPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="competencies" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <ModuleGuard moduleKey="competencies">
                  <CompetenciesPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="calibration" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','readonly']}>
                <ModuleGuard moduleKey="calibration">
                  <CalibrationPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="mobility" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <ModuleGuard moduleKey="mobility">
                  <MobilityPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            {/* Habilitations RH : l'admin administre, et TOUT utilisateur du
                tenant peut y être acteur d'une fiche (un N+1 validateur n'a
                aucune case de la grille — la route ne peut donc pas être
                réservée aux rôles RH). */}
            <Route path="habilitations" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly','dg','raf_site','employee']}>
                <HabilitationsPage />
              </RoleGuard>
            } />

            <Route path="classification" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly','dg']}>
                <ModuleGuard moduleKey="classification">
                  <ClassificationPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="signature" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager','readonly']}>
                <ModuleGuard moduleKey="signature">
                  <SignaturePage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="security" element={
              <RoleGuard allowedRoles={['admin']}>
                <ModuleGuard moduleKey="security">
                  <SecurityPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="sage" element={
              <RoleGuard allowedRoles={['admin','hr_manager']}>
                <ModuleGuard moduleKey="sage">
                  <SagePage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="accounting" element={
              <RoleGuard allowedRoles={['admin','hr_manager']}>
                <ModuleGuard moduleKey="accounting">
                  <AccountingPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="employer-brand" element={
              <RoleGuard allowedRoles={['admin','hr_manager','readonly','dg']}>
                <ModuleGuard moduleKey="employer_brand">
                  <EmployerBrandPage />
                </ModuleGuard>
              </RoleGuard>
            } />

            <Route path="attendance" element={
              <RoleGuard allowedRoles={['admin','hr_manager','hr_officer','manager']}>
                <ModuleGuard moduleKey="attendance">
                  <AttendancePage />
                </ModuleGuard>
              </RoleGuard>
            } />
          </Route>

          {/* ── Espace employé (self-service) ──────────────────────── */}
          <Route path="/mon-espace" element={
            <RoleGuard allowedRoles={['employee','admin','hr_manager','hr_officer','manager','readonly']}>
              <EmployeeLayout />
            </RoleGuard>
          }>
            <Route index               element={<MonEspace />} />
            <Route path="integration"  element={<MonIntegration />} />
            <Route path="absences"     element={<MesAbsences />} />
            <Route path="bulletins"    element={<MesBulletins />} />
            <Route path="contrat"      element={<MonContrat />} />
            <Route path="frais"        element={<MesNotesDesFrais />} />
            <Route path="formation"    element={<MaFormation />} />
            <Route path="carriere"     element={<MaCarriere />} />
            <Route path="offres"       element={<MesOffresInternes />} />
            <Route path="climat"       element={<MonClimat />} />
            <Route path="pointages"    element={<MesPointages />} />
            <Route path="avertissements" element={<MesAvertissements />} />
            <Route path="profil"       element={<MonProfil />} />
            <Route path="validations"  element={<ApprovalsPage />} />
          </Route>

          {/* 404 */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      <ConfirmDialogHost />
      </ChunkLoadErrorBoundary>
    </BrowserRouter>
  )
}
