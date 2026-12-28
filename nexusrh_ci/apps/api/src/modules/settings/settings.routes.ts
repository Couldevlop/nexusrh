import { meetsMinimumWage } from '../../services/minimum-wage.js'
import type { FastifyPluginAsync } from 'fastify'
import { isSelfAction, SELF_ACTION_ERROR } from '../../services/habilitation.service.js'
import { randomBytes } from 'crypto'
import { z } from 'zod'
import { config } from '../../config.js'
import { pool } from '../../db/pool.js'
import bcrypt from 'bcryptjs'
import { provisionTenantSchema } from '../../db/provisioning.js'
import { importRowWithoutLegalEntityError } from '../../db/payslip-legal-entity.js'
import { sendEmployeeWelcomeEmail, sendTestEmail } from '../../services/email.js'
import { loadTenantMailById } from '../../services/tenant-mail.service.js'
import { encrypt, decryptIfPresent, encryptIfPresent } from '@nexusrhci/shared/crypto'
import { setTokenEpoch } from '../../services/redis.js'
import { maskKey, isEncryptionAvailable } from '../../services/ai-credentials.service.js'
import { loadAiModels } from '../../services/sourcing-config.service.js'
import { buildLegislationConfig } from '../../services/legislation-config.service.js'
import { renderPayslipPdf } from '../payroll/payslip-pdf.js'
import {
  nextMonth, splitPayslipConfig, toPayslipTemplate, withMandatoryBlocks, withMandatoryColumns, withNewPayslipModel,
  PAYSLIP_COLUMNS, PAYSLIP_CUMULS_LAYOUTS, PAYSLIP_HEADER_STYLES, PAYSLIP_LOGO_POSITIONS,
  PAYSLIP_TABLE_STYLES, PAYSLIP_TEXT_SIZES, type PayslipBlock, type PayslipColumn,
} from '../payroll/payslip-template.service.js'
import { payslipLineCatalog } from '../payroll/payslip-line-catalog.js'
import { COUNTRY_LABELS, isSupportedCountry, getLegislationPack, getPackByCountry, DEFAULT_LEGISLATION_PACK } from '../../services/legislation-packs.js'
import { isSafeOutboundUrl, assertSafeOutboundHost, SsrfBlockedError } from '@nexusrhci/shared/ssrf-guard'
import { describeDbError } from '../../utils/db-error.js'
import { imageBytesMatchMime } from '../../utils/image-sniff.js'
import { scanBuffer, scanRejectionMessage } from '../../services/antivirus.service.js'
import { lireClasseurImport, WorkbookRejectedError } from './import-workbook.service.js'
import { auditTenant } from '../../utils/audit-log.js'
import {
  clampApplicationRetentionMonths, DEFAULT_APPLICATION_RETENTION_MONTHS,
  MIN_APPLICATION_RETENTION_MONTHS, MAX_APPLICATION_RETENTION_MONTHS,
} from '@nexusrhci/shared/application-retention'
import { HAB_FILIALE_PREFIX, HAB_GROUP_NAME, revokeHabilitationOnRoleChange } from '../../db/habilitations-bootstrap.js'
import { revokeAllForUser } from '../../services/habilitation.service.js'
import { requestHrScope, requestEmployeeScope, employeeInHrScope } from '../../utils/hr-scope.js'
import { canonicalEmployeeMmProvider } from '../../services/mobile-money-providers.js'
import { MANAGER_SCOPES } from '../../services/manager-scope.service.js'
import { fieldDefinitionsSchema, parseFieldDefinitions } from '../../services/employee-custom-fields.service.js'
import {
  DEFAULT_DEPARTURE_REASON_CATEGORIES, departureReasonCategoriesSchema, parseDepartureReasonCategories,
} from '../../services/departure-reasons.service.js'
import {
  professionalCategoriesSchema, parseProfessionalCategories, categoriesForCountry,
  PROFESSIONAL_CATEGORIES_MAX,
} from '../../services/professional-categories.service.js'
import { legalWeeklyHours, loadTenantCategorySettings, migrateFreeTextCategories, normalizeCategoryValue } from '../../services/category-minimum.service.js'
import {
  effectiveTerminationRules, parseTerminationRules, terminationRulesSchema,
} from '../../services/termination-rules.service.js'
import { effectiveLeavePolicy, leavePolicySchema, parseLeavePolicy } from '../../services/paid-leave.service.js'
import { loadEmployeeTenantContext } from '../../services/employee-tenant-context.service.js'
import { MIN_RESPONSES_CEIL, MIN_RESPONSES_FLOOR, resolveMinResponses } from '../climate/climate.service.js'
import { activeSubordinates, checkNewEmployeeManager, describeSubordinates, findApex, planImportHierarchy } from '../../services/employee-hierarchy.guard.js'
import { createsCycle } from '../../services/hierarchy.service.js'
import { PAYROLL_VARIABLE_CODES } from '../../services/payroll-engine-ci.js'
import { isCustomVariable, loadCustomVariables, VARIABLE_FORMULA_RE } from '../../services/payroll-variable-elements.js'

// OWASP A03 — patterns de validation stricts
const UUID_RE        = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_COLOR_RE   = /^#[0-9A-Fa-f]{6}$/
const CNPS_NUMBER_RE = /^[A-Z0-9-]{1,40}$/
const DGI_NUMBER_RE  = /^[A-Z0-9-]{1,40}$/
const RCCM_RE        = /^[A-Z0-9-]{1,60}$/
const URL_OR_DATA_RE = /^(https?:\/\/|data:image\/)/

// OWASP A04 — bornes anti-fraude CNPS CI : le taux AT légal est entre 2% et 5%.
// Hors plage = fraude potentielle (sous-cotisation ou erreur de saisie destructrice).
const AT_RATE_MIN = 0.02
const AT_RATE_MAX = 0.05
// Filiales : bornes larges au schéma (tous pays), puis bornes légales du pack
// du pays de la filiale (CI 2-5 %, BF 1,5 %…) via atRateError.
const LE_AT_RATE_MIN = 0.005
const LE_AT_RATE_MAX = 0.10

/** Message d'erreur si le taux AT sort des bornes légales du pack de la filiale. */
function atRateError(rate: number, packCode: string | null | undefined, country: string | null | undefined): string | null {
  const pack = packCode ? getLegislationPack(packCode) : (getPackByCountry(country ?? 'CIV') ?? getLegislationPack(null))
  const min = pack.tauxAtMin ?? LE_AT_RATE_MIN
  const max = pack.tauxAtMax ?? LE_AT_RATE_MAX
  if (rate >= min - 1e-9 && rate <= max + 1e-9) return null
  const pct = (n: number) => `${(n * 100).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} %`
  return min === max
    ? `Taux AT ${pct(rate)} invalide pour ${pack.code} : le taux légal est ${pct(min)}.`
    : `Taux AT ${pct(rate)} invalide pour ${pack.code} : il doit être compris entre ${pct(min)} et ${pct(max)}.`
}

// OWASP A04 — cap import CSV pour éviter DoS (memory spike + DB starvation).
const IMPORT_MAX_HEADERS = 50
const IMPORT_MAX_ROWS    = 10_000

// OWASP A07 — rate-limits sur les écritures de paramétrage (cibles fraude).
const SETTINGS_WRITE_RATE_LIMIT = { rateLimit: { max: 20, timeWindow: '1 minute' } }
const IMPORT_RATE_LIMIT         = { rateLimit: { max: 10, timeWindow: '1 hour'   } }

// OWASP A09 — audit log non bloquant des modifications de paramétrage tenant.
// Changements CNPS/AT/DGI sont des vecteurs de fraude : modif numéro CNPS =
// re-routage des cotisations vers un compte attaquant ; baisse taux AT = sous-
// cotisation. Traçabilité 100% obligatoire (loi 2013-450 CI cybercriminalité).
function auditLogSettings(
  schema: string, userId: string, action: string,
  entityId: string | null, changes: Record<string, unknown>, ip: string | null,
): void {
  auditTenant(schema, { userId: userId, action: action, entity: 'settings', entityId: entityId, changes: changes, ip: ip })
}

/**
 * Rattachement compte ↔ fiche employé : la fiche doit exister dans le schéma
 * du tenant courant (jamais un autre tenant : la requête est bornée au schéma
 * du token) et ne pas être déjà liée à un AUTRE compte (1 compte ↔ 1 fiche).
 */
async function checkEmployeeLinkable(
  schema: string, employeeId: string, exceptUserId: string | null,
): Promise<{ status: number; error: string } | null> {
  const emp = await pool.query<{ id: string }>(
    `SELECT id FROM "${schema}".employees WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [employeeId],
  )
  if (!emp.rows[0]) return { status: 404, error: 'Fiche employé introuvable' }
  const taken = await pool.query<{ id: string }>(
    `SELECT id FROM "${schema}".users WHERE employee_id = $1 AND ($2::uuid IS NULL OR id <> $2::uuid) LIMIT 1`,
    [employeeId, exceptUserId],
  )
  if (taken.rows[0]) return { status: 409, error: 'Cette fiche employé est déjà liée à un autre compte.' }
  return null
}

// Date d'affiliation CNPS (RNS) : AAAA-MM-JJ, passée ; '' = effacer (NULL).
const cnpsAffiliationDateSchema = z.union([
  z.iso.date().refine((d) => d >= '1950-01-01' && d <= new Date().toISOString().slice(0, 10), 'Date d\'affiliation invalide'),
  z.literal('').transform(() => null),
]).optional().nullable()

// OWASP A03 — schémas Zod stricts
const patchTenantSchema = z.object({
  name:            z.string().min(1).max(200).optional(),
  // Secteur d'activité (formulaire « Général ») — liste fermée côté UI, mais on
  // reste souple côté API ('' = non défini). Sans ce champ, le PATCH du
  // formulaire Général renvoyait 400 (schéma .strict()).
  sector:          z.string().max(50).optional().nullable().or(z.literal('')),
  primary_color:   z.string().regex(HEX_COLOR_RE, 'Format hex requis (#RRGGBB)').optional(),
  secondary_color: z.string().regex(HEX_COLOR_RE, 'Format hex requis (#RRGGBB)').optional(),
  // Le logo est uploadé en data URL base64 (limite front 1 Mo). Une image de
  // 1 Mo ≈ 1,37 M caractères une fois encodée : plafond à 1,5 M (marge), sinon
  // .max(8192) rejetait TOUT vrai logo → PATCH 400 → ni logo ni couleurs appliqués.
  logo_url:        z.string().regex(URL_OR_DATA_RE, 'URL http(s) ou data:image requise').max(1_500_000).optional().nullable(),
  city:            z.string().min(1).max(100).optional(),
  cnps_number:     z.string().regex(CNPS_NUMBER_RE).optional().nullable(),
  cnps_affiliation_date: cnpsAffiliationDateSchema,
  dgi_number:      z.string().regex(DGI_NUMBER_RE).optional().nullable(),
  rccm:            z.string().regex(RCCM_RE).optional().nullable(),
  // coerce : le formulaire « Général » envoie le taux AT en chaîne ("0.03").
  at_rate:         z.coerce.number().min(AT_RATE_MIN).max(AT_RATE_MAX).optional(),
  // OWASP A07 — l'admin tenant peut DURCIR la politique MFA de son tenant.
  // L'effet ne peut qu'imposer le MFA (jamais l'assouplir sous la politique
  // globale plateforme) : cf. effectiveTenantMfaRequired côté login.
  mfa_required:    z.boolean().optional(),
  // Périmètre des managers : équipe directe ou toute la branche hiérarchique.
  manager_scope:   z.enum(MANAGER_SCOPES).optional(),
  // Contrat signé : consultable par l'employé (/mon-espace) / déposable par le manager.
  employee_contract_access: z.boolean().optional(),
  manager_contract_upload:  z.boolean().optional(),
  // Génération de proposition de contrat au recrutement (opt-in).
  contract_generation_enabled: z.boolean().optional(),
  // Expéditeur email configurable par le tenant : adresse "From" des emails
  // envoyés aux membres de la société (création d'accès, réinitialisation).
  // '' / null → repli sur l'expéditeur plateforme.
  sender_email:    z.email('Email expéditeur invalide').max(255).optional().nullable().or(z.literal('')),
  sender_name:     z.string().max(150).optional().nullable(),
  // Seuil d'anonymat des enquêtes climat social (nb minimal de réponses avant
  // toute restitution). coerce : le champ du formulaire arrive en chaîne.
  climate_min_responses: z.coerce.number().int().min(MIN_RESPONSES_FLOOR).max(MIN_RESPONSES_CEIL).optional(),
}).strict()

const createLegalEntitySchema = z.object({
  name:                  z.string().min(1).max(200),
  rccm:                  z.string().regex(RCCM_RE).optional().nullable(),
  cnps_number:           z.string().regex(CNPS_NUMBER_RE).optional().nullable(),
  cnps_affiliation_date: cnpsAffiliationDateSchema,
  dgi_number:            z.string().regex(DGI_NUMBER_RE).optional().nullable(),
  address:               z.string().max(500).optional().nullable(),
  city:                  z.string().max(100).optional(),
  // Inclut les formes proposées par l'UI (SASU/SNC/Association/ONG/Établissement
  // public) en plus des formes historiques — sinon ces choix renvoyaient un 400.
  legal_form:            z.enum(['SARL', 'SA', 'SAS', 'SASU', 'SNC', 'EURL', 'SCI', 'SCOP', 'GIE', 'EI', 'Association', 'ONG', 'Établissement public', 'AUTRE']).optional(),
  collective_agreement:  z.string().max(200).optional().nullable(),
  // coerce : le formulaire envoie le taux AT en chaîne.
  at_rate:               z.coerce.number().min(LE_AT_RATE_MIN).max(LE_AT_RATE_MAX).optional(),
  country_code:          z.string().regex(/^[A-Z]{2,3}$/).optional(),
  legislation_pack_code: z.string().max(50).optional().nullable(),
  // Responsable paie de la filiale (RAF) : reçoit la paie déclinée et la soumet.
  raf_user_id:           z.guid().optional().nullable(),
  // Filiale « siège social » : couverte par le sous-groupe RH Siège (habilitations).
  isHeadOffice:          z.boolean().optional(),
}).strict()

/** Rôles pouvant tenir la paie d'une filiale (RAF). */
const RAF_ROLES = ['raf_site', 'admin', 'hr_manager'] as const
const RAF_INVALID = 'Le RAF doit être un utilisateur actif du tenant (rôle RAF filiale, admin ou DRH).'

/** true si l'utilisateur peut être désigné RAF d'une filiale du tenant. */
async function isValidRaf(schema: string, userId: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1 FROM "${schema}".users WHERE id = $1 AND is_active = true AND role = ANY($2::text[]) LIMIT 1`,
    [userId, [...RAF_ROLES]],
  )
  return (r.rowCount ?? 0) > 0
}

/** Ajoute `isHeadOffice` (camelCase) à une ligne legal_entities, sans retirer is_head_office. */
function withHeadOffice<T extends Record<string, unknown>>(row: T): T & { isHeadOffice: boolean } {
  return { ...row, isHeadOffice: row['is_head_office'] === true }
}

const patchLegalEntitySchema = createLegalEntitySchema.partial().extend({
  is_active: z.boolean().optional(),
}).strict()

const RULE_FORMULA_ERROR = 'Les cotisations et l\'impôt sont calculés par la législation du pays. Créez un gain ou une retenue : son montant se saisit chaque mois dans la paie.'
const RULE_IN_USE_ERROR = 'Des montants sont saisis pour cette rubrique dans une paie non clôturée. Retirez-les d\'abord, ou attendez la clôture.'

/**
 * Montants d'une rubrique propre au client saisis dans une paie non clôturée :
 * la retirer les ferait disparaître du bulletin sans prévenir.
 */
async function ruleHasPendingAmounts(schema: string, ruleId: string): Promise<boolean> {
  const res = await pool.query<{ rule_code: string }>(
    `SELECT DISTINCT ve.rule_code
       FROM "${schema}".payroll_rules r
       JOIN "${schema}".variable_elements ve ON r.formula = 'VAR:' || ve.rule_code
       JOIN "${schema}".pay_periods p ON p.id = ve.period_id
      WHERE r.id = $1 AND p.status <> 'closed'`, [ruleId],
  )
  return (res?.rows ?? []).some(r => isCustomVariable(r.rule_code ?? ''))
}

const createPayrollRuleSchema = z.object({
  code:         z.string().min(1).max(10).regex(/^[A-Za-z0-9_-]+$/),
  name:         z.string().min(1).max(200),
  type:         z.enum(['earning', 'deduction', 'employee_contribution', 'employer_contribution']),
  formula:      z.string().max(500).optional().nullable(),
  rate:         z.number().min(-10).max(10).optional().nullable(),
  ceiling_type: z.string().max(50).optional().nullable(),
  is_active:    z.boolean().optional(),
  order:        z.number().int().min(0).max(9999).optional(),
  description:  z.string().max(1000).optional().nullable(),
  // Assujettissement CNPS / ITS de la rubrique (null = règle du pack législatif)
  subject_social: z.boolean().optional().nullable(),
  subject_tax:    z.boolean().optional().nullable(),
}).strict()

const patchPayrollRuleSchema = createPayrollRuleSchema.omit({ code: true, type: true }).partial().strict()

const importBodySchema = z.object({
  headers: z.array(z.string().max(100)).min(1).max(IMPORT_MAX_HEADERS),
  rows:    z.array(z.array(z.string().max(2000))).min(1).max(IMPORT_MAX_ROWS),
}).strict()

// Liste des types d'import supportés par le handler ci-dessous. Doit rester
// synchronisée avec les templates frontend (SettingsPage.tsx — IMPORT_TEMPLATES).
const IMPORT_TYPES = [
  'employees', 'departments', 'absences',
  'pay-slips', 'mobile-money', 'contracts', 'expenses',
] as const

/**
 * SMIG mensuel du pays par défaut du tenant (pack législatif résolu comme la
 * paie). Sert de salaire plancher aux dossiers créés sans salaire (squelette à
 * la création d'un compte, import CSV sans colonne salaire) : 75 000 FCFA n'est
 * valable qu'en Côte d'Ivoire. Repli pack par défaut si la lecture échoue.
 */
async function tenantDefaultSmig(schema: string): Promise<number> {
  try {
    const ctx = await loadEmployeeTenantContext(pool, schema, null)
    return ctx.legislation.legislationPack.smigMensuel
  } catch {
    return DEFAULT_LEGISLATION_PACK.smigMensuel
  }
}

/**
 * Devise du pays par défaut du tenant (même résolution que la paie). Un bulletin
 * repris pour un tenant ghanéen n'est pas en XOF : la valeur par défaut de la
 * colonne ne vaut que pour la zone UEMOA.
 */
async function tenantCurrency(schema: string): Promise<string> {
  try {
    const ctx = await loadEmployeeTenantContext(pool, schema, null)
    return ctx.legislation.legislationPack.currency
  } catch {
    return DEFAULT_LEGISLATION_PACK.currency
  }
}

function generateTempPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const lower = 'abcdefghijkmnpqrstuvwxyz'
  const digits = '23456789'
  const special = '!@#$'
  const all = upper + lower + digits + special
  const rand = (s: string) => s[randomBytes(1)[0]! % s.length]!
  const chars = [rand(upper), rand(lower), rand(digits), rand(special),
    ...Array.from({ length: 8 }, () => rand(all))]
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomBytes(1)[0]! % (i + 1)
    ;[chars[i], chars[j]] = [chars[j]!, chars[i]!]
  }
  return chars.join('')
}

// Config email d'envoi du tenant (expéditeur + SMTP propre option C) —
// centralisée dans services/tenant-mail.service.ts (partagée avec absences,
// bank-transfer…). Alias local pour garder les appels existants lisibles.
const loadTenantMail = loadTenantMailById

// Disponibilité : la réponse HTTP (création d'utilisateur, reset…) ne doit
// jamais rester suspendue derrière un SMTP qui rame — au-delà de cette borne,
// on répond avec `emailSent: false` (le mot de passe temporaire dans la réponse
// sert de filet) et l'envoi continue en arrière-plan. Surchargeable par env
// (EMAIL_WAIT_MS) pour l'exploitation et les tests.
const EMAIL_WAIT_MS = Number(process.env['EMAIL_WAIT_MS'] ?? 8_000)
const EMAIL_TIMED_OUT = Symbol('email-timeout')
function waitAtMost<T>(p: Promise<T>, ms: number): Promise<T | typeof EMAIL_TIMED_OUT> {
  return Promise.race([
    p,
    new Promise<typeof EMAIL_TIMED_OUT>((resolve) => { setTimeout(() => resolve(EMAIL_TIMED_OUT), ms).unref?.() }),
  ])
}

// Applique les migrations lazy (legal_entities, variable_elements.month, etc.)
async function ensureMigrated(schemaName: string) {
  try { await provisionTenantSchema(schemaName) } catch { /* ignore */ }
}

const settingsRoutes: FastifyPluginAsync = async (fastify) => {

  // GET /settings/tenant
  fastify.get('/tenant', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      try {
        const res = await pool.query(
          `SELECT id, slug, name, plan_type, status, sector, city, cnps_number,
                  TO_CHAR(cnps_affiliation_date, 'YYYY-MM-DD') AS cnps_affiliation_date,
                  dgi_number, rccm, at_rate, max_users, max_employees,
                  primary_color, secondary_color, logo_url, trial_ends_at,
                  COALESCE(mfa_required, false) AS mfa_required,
                  COALESCE(manager_scope, 'direct') AS manager_scope,
                  COALESCE(employee_contract_access, false) AS employee_contract_access,
                  COALESCE(manager_contract_upload, false) AS manager_contract_upload,
                  COALESCE(contract_generation_enabled, false) AS contract_generation_enabled,
                  sender_email, sender_name, climate_min_responses,
                  created_at, updated_at
           FROM platform.tenants WHERE id = $1`, [tenantId]
        )
        const row = res.rows[0] as Record<string, unknown> | undefined
        if (!row) return reply.status(404).send({ error: 'Tenant introuvable' })
        // Seuil effectif (NULL en base = défaut applicatif) : l'admin voit la
        // valeur réellement appliquée aux résultats d'enquête.
        return reply.send({ data: { ...row, climate_min_responses: resolveMinResponses(row['climate_min_responses']) } })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PATCH /settings/tenant
  fastify.patch('/tenant', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      // OWASP A03 — validation Zod stricte (refuse champs inconnus, bornes AT,
      // regex hex/CNPS/DGI/RCCM, URL logo http(s) ou data:image uniquement)
      const parsed = patchTenantSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const body = parsed.data as Record<string, unknown>
      const allowed = ['name','sector','primary_color','secondary_color','logo_url','city','cnps_number','cnps_affiliation_date','dgi_number','rccm','at_rate','mfa_required','manager_scope','employee_contract_access','manager_contract_upload','contract_generation_enabled','sender_email','sender_name','climate_min_responses']
      const updates: string[] = []
      const values: unknown[] = []
      const changedFields: Record<string, unknown> = {}
      for (const f of allowed) {
        if (f in body) {
          updates.push(`${f} = $${values.length + 1}`)
          values.push(body[f])
          changedFields[f] = body[f]
        }
      }
      if (!updates.length) return reply.status(400).send({ error: 'Aucun champ modifiable' })
      updates.push(`updated_at = now()`)
      values.push(tenantId)
      try {
        const res = await pool.query(
          `UPDATE platform.tenants SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING *`,
          values
        )
        // OWASP A09 — traçabilité modifications paramétrage critique (CNPS/DGI/AT)
        auditLogSettings(
          request.user.schemaName, request.user.sub, 'settings.tenant_updated',
          tenantId,
          { modifiedFields: Object.keys(changedFields), changes: changedFields },
          request.ip ?? null,
        )
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── GET /settings/legislation — paramétrage légal (pays) du tenant ──────────
  // Retourne le pack législatif appliqué (SMIG, barème impôt, cotisations
  // sociales, conventions/congés) + la liste des pays sélectionnables. Choisir
  // un pays installe automatiquement toute la configuration paie/RH du pays.
  // Lecture ouverte aux rôles RH : le simulateur de salaire a besoin de la
  // liste des pays pris en charge et du pays du tenant, et il est accessible
  // aux responsables et gestionnaires RH. L'ÉCRITURE (PUT) reste à l'admin :
  // changer de pays change barème, cotisations et devise.
  // `?country=ISO3` retourne le pack d'un AUTRE pays, en lecture seule : le
  // simulateur en a besoin pour adapter son formulaire (natures d'heures
  // supplémentaires, santé, ancienneté, devise) AVANT de lancer un calcul.
  // Cela ne change rien au paramétrage du tenant — seul le PUT le fait.
  fastify.get('/legislation', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      const asked = (request.query as { country?: string } | undefined)?.country
      if (asked !== undefined) {
        if (!/^[A-Za-z]{3}$/.test(asked) || !isSupportedCountry(asked.toUpperCase())) {
          return reply.status(400).send({ error: `Pays non pris en charge : ${asked}` })
        }
        return reply.send({ data: buildLegislationConfig(asked.toUpperCase()) })
      }
      try {
        const res = await pool.query<{ default_country_code: string | null }>(
          `SELECT default_country_code FROM platform.tenants WHERE id = $1 LIMIT 1`, [tenantId],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
        return reply.send({ data: buildLegislationConfig(res.rows[0].default_country_code) })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── PUT /settings/legislation — applique le pays/pack législatif au tenant ──
  // 100 % automatisé : un seul choix (pays) installe SMIG + barème impôt +
  // cotisations + conventions. OWASP A03 (Zod) / A09 (audité — change de devise,
  // de barème fiscal et de cotisations : impact paie majeur).
  fastify.put('/legislation', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      const legSchema = z.object({
        countryCode: z.string().regex(/^[A-Z]{3}$/, 'Code pays ISO-3 requis'),
      }).strict()
      const parsed = legSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const countryCode = parsed.data.countryCode.toUpperCase()
      // A03 — le pays doit disposer d'un pack législatif connu (sinon paie cassée).
      if (!isSupportedCountry(countryCode)) {
        return reply.status(400).send({ error: 'Pays non pris en charge (aucun pack législatif disponible).' })
      }
      try {
        const before = await pool.query<{ default_country_code: string | null }>(
          `SELECT default_country_code FROM platform.tenants WHERE id = $1 LIMIT 1`, [tenantId],
        )
        if (!before.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
        await pool.query(
          `UPDATE platform.tenants SET default_country_code = $1, updated_at = now() WHERE id = $2`,
          [countryCode, tenantId],
        )
        auditLogSettings(
          request.user.schemaName, request.user.sub, 'settings.legislation_updated', tenantId,
          { before: before.rows[0].default_country_code, after: countryCode },
          request.ip ?? null,
        )
        return reply.send({ data: buildLegislationConfig(countryCode) })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── GET /settings/employee-fields — champs personnalisés du dossier ───────
  // Lecture pour tout membre du tenant : le formulaire et la fiche employé en
  // ont besoin. Ce ne sont que des libellés ; les VALEURS sensibles restent
  // filtrées par /employees (A01).
  fastify.get('/employee-fields', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'manager', 'readonly', 'employee')],
    handler: async (request, reply) => {
      const res = await pool.query<{ employee_custom_fields: unknown }>(
        `SELECT employee_custom_fields FROM platform.tenants WHERE schema_name = $1 LIMIT 1`,
        [request.user.schemaName],
      )
      if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      return reply.send({ data: parseFieldDefinitions(res.rows[0].employee_custom_fields) })
    },
  })

  // ── PUT /settings/employee-fields — définit les champs (admin) ────────────
  // OWASP A03 : définitions validées (clés, types, options) ; A09 : audité.
  // Retirer un champ ne supprime pas les valeurs déjà saisies (récupérables
  // en le recréant avec la même clé).
  fastify.put('/employee-fields', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const parsed = z.object({ fields: fieldDefinitionsSchema }).strict().safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Définitions de champs invalides',
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        })
      }
      const schema = request.user.schemaName
      const before = await pool.query<{ employee_custom_fields: unknown }>(
        `SELECT employee_custom_fields FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schema],
      )
      if (!before.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      await pool.query(
        `UPDATE platform.tenants SET employee_custom_fields = $1::jsonb, updated_at = now() WHERE schema_name = $2`,
        [JSON.stringify(parsed.data.fields), schema],
      )
      auditLogSettings(schema, request.user.sub, 'settings.employee_fields_updated', request.user.tenantId ?? null, {
        before: parseFieldDefinitions(before.rows[0].employee_custom_fields).map((f) => f.key),
        after: parsed.data.fields.map((f) => f.key),
      }, request.ip ?? null)
      return reply.send({ data: parsed.data.fields })
    },
  })

  // ── GET /settings/departure-reasons — catégories de motifs de départ ──────
  // Liste effective (défauts si le tenant n'a rien paramétré) : le formulaire
  // de sortie et le tableau de bord en ont besoin. `customized` indique si la
  // liste vient du tenant.
  fastify.get('/departure-reasons', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'readonly', 'dg')],
    handler: async (request, reply) => {
      try {
        const res = await pool.query<{ departure_reason_categories: unknown }>(
          `SELECT departure_reason_categories FROM platform.tenants WHERE schema_name = $1 LIMIT 1`,
          [request.user.schemaName],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
        const raw = res.rows[0].departure_reason_categories
        return reply.send({
          data: parseDepartureReasonCategories(raw),
          customized: raw !== null && raw !== undefined,
          defaults: DEFAULT_DEPARTURE_REASON_CATEGORIES,
        })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── PUT /settings/departure-reasons — définit la liste (admin) ────────────
  // OWASP A03 : clés/libellés validés, clés uniques ; A09 : audité. `reset`
  // revient à la liste par défaut. Les dossiers déjà classés gardent leur clé.
  fastify.put('/departure-reasons', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const parsed = z.union([
        z.object({ categories: departureReasonCategoriesSchema }).strict(),
        z.object({ reset: z.literal(true) }).strict(),
      ]).safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Liste de motifs de départ invalide',
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        })
      }
      const schema = request.user.schemaName
      const next = 'categories' in parsed.data ? parsed.data.categories : null
      try {
        const before = await pool.query<{ departure_reason_categories: unknown }>(
          `SELECT departure_reason_categories FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schema],
        )
        if (!before.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
        await pool.query(
          `UPDATE platform.tenants SET departure_reason_categories = $1::jsonb, updated_at = now() WHERE schema_name = $2`,
          [next === null ? null : JSON.stringify(next), schema],
        )
        auditLogSettings(schema, request.user.sub, 'settings.departure_reasons_updated', request.user.tenantId ?? null, {
          before: parseDepartureReasonCategories(before.rows[0].departure_reason_categories).map((c) => c.key),
          after: (next ?? DEFAULT_DEPARTURE_REASON_CATEGORIES).map((c) => c.key),
        }, request.ip ?? null)
        return reply.send({ data: next ?? parseDepartureReasonCategories(null), customized: next !== null })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── GET /settings/professional-categories — grille de classification ──────
  // Grille de la convention collective du tenant. Liste VIDE si rien n'est
  // paramétré : les écrans retombent alors sur la saisie libre. `?country=XXX`
  // ne rend que les catégories applicables à ce pays (une grille signée dans un
  // pays ne vaut pas dans un autre).
  fastify.get('/professional-categories', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'readonly', 'dg')],
    schema: { tags: ['settings'], summary: 'Grille des catégories professionnelles du tenant' },
    handler: async (request, reply) => {
      const asked = (request.query as { country?: string } | undefined)?.country
      let pays: string | null = null
      if (asked !== undefined && asked !== '') {
        if (!/^[A-Za-z]{3}$/.test(asked) || !isSupportedCountry(asked.toUpperCase())) {
          return reply.status(400).send({ error: `Pays non pris en charge : ${asked}` })
        }
        pays = asked.toUpperCase()
      }
      try {
        const res = await pool.query<{
          professional_categories: unknown; category_minimum_blocking?: boolean | null; default_country_code?: string | null
        }>(
          `SELECT professional_categories, category_minimum_blocking, default_country_code
             FROM platform.tenants WHERE schema_name = $1 LIMIT 1`,
          [request.user.schemaName],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
        const raw = res.rows[0].professional_categories
        const toutes = parseProfessionalCategories(raw)
        // Grille de RÉFÉRENCE du pays (pack législatif) : proposée au
        // pré-remplissage, jamais appliquée d'office (la grille du tenant reste
        // vide tant que l'admin ne l'a pas copiée).
        const refCountry = pays ?? (res.rows[0].default_country_code ?? 'CIV').toUpperCase()
        const refPack = getPackByCountry(refCountry)
        const formPack = refPack ?? DEFAULT_LEGISLATION_PACK
        return reply.send({
          data: pays === null ? toutes : categoriesForCountry(toutes, pays),
          configured: toutes.length > 0,
          max: PROFESSIONAL_CATEGORIES_MAX,
          blocking: res.rows[0].category_minimum_blocking === true,
          // Pour l'indication immédiate du formulaire salarié (le contrôle qui
          // fait foi reste celui de l'API, au pays de la filiale du salarié).
          legalWeeklyHours: legalWeeklyHours(formPack),
          currency: formPack.currency,
          reference: refPack?.referenceCategoryGrids?.length
            ? { countryCode: refPack.countryCode, packCode: refPack.code, grids: refPack.referenceCategoryGrids }
            : null,
        })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── PUT /settings/professional-categories — définit la grille (admin) ──────
  // OWASP A03 : clés/libellés/montants validés, clés uniques, pays connu du
  // catalogue ; A09 : audité (la grille porte des minima conventionnels, donc
  // des conséquences de paie). `reset` efface la grille et rend la saisie libre.
  fastify.put('/professional-categories', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    schema: { tags: ['settings'], summary: 'Définit la grille des catégories professionnelles' },
    handler: async (request, reply) => {
      const parsed = z.union([
        z.object({ categories: professionalCategoriesSchema }).strict(),
        z.object({ reset: z.literal(true) }).strict(),
        // Réglage seul : minimum catégoriel bloquant (défaut : avertissement).
        z.object({ blocking: z.boolean() }).strict(),
      ]).safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Grille de catégories invalide',
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        })
      }
      const schema = request.user.schemaName
      if ('blocking' in parsed.data) {
        try {
          const upd = await pool.query(
            `UPDATE platform.tenants SET category_minimum_blocking = $1, updated_at = now() WHERE schema_name = $2 RETURNING id`,
            [parsed.data.blocking, schema],
          )
          if (!upd.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
          auditLogSettings(schema, request.user.sub, 'settings.category_minimum_blocking_updated', request.user.tenantId ?? null, {
            blocking: parsed.data.blocking,
          }, request.ip ?? null)
          return reply.send({ blocking: parsed.data.blocking })
        } catch (err) {
          fastify.log.error(err)
          return reply.status(500).send({ error: 'Erreur serveur' })
        }
      }
      const next = 'categories' in parsed.data ? parsed.data.categories : null
      // Un pays inconnu du catalogue rendrait la catégorie INVISIBLE partout :
      // refusé à l'écriture plutôt que découvert plus tard sur un écran vide.
      const inconnu = (next ?? []).find((c) => c.countryCode !== null && !isSupportedCountry(c.countryCode))
      if (inconnu) {
        return reply.status(400).send({ error: `Pays non pris en charge : ${inconnu.countryCode}` })
      }
      try {
        const before = await pool.query<{ professional_categories: unknown }>(
          `SELECT professional_categories FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schema],
        )
        if (!before.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
        await pool.query(
          `UPDATE platform.tenants SET professional_categories = $1::jsonb, updated_at = now() WHERE schema_name = $2`,
          [next === null ? null : JSON.stringify(next), schema],
        )
        auditLogSettings(schema, request.user.sub, 'settings.professional_categories_updated', request.user.tenantId ?? null, {
          // Les minima font partie du changement audité : c'est ce qui pèse sur
          // la paie, pas la liste des intitulés.
          before: parseProfessionalCategories(before.rows[0].professional_categories)
            .map((c) => ({ key: c.key, minimum: c.minimum, countryCode: c.countryCode })),
          after: (next ?? []).map((c) => ({ key: c.key, minimum: c.minimum, countryCode: c.countryCode })),
        }, request.ip ?? null)
        // Fiches existantes : une valeur libre égale à un libellé de la grille
        // est rattachée à sa clé (idempotent, une valeur inconnue n'est jamais
        // touchée). Échec non bloquant : la grille est enregistrée.
        let migrated = 0
        if (next !== null) {
          try { migrated = await migrateFreeTextCategories(pool, schema, next) } catch (err) {
            request.log.error({ err, schema }, 'Migration des catégories libres vers la grille en échec')
          }
        }
        return reply.send({ data: next ?? [], configured: next !== null, migratedEmployees: migrated })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── GET /settings/termination-rules — préavis + indemnité de licenciement ──
  // Règles du pays du tenant (pack) + surcharge éventuelle (convention collective).
  fastify.get('/termination-rules', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    handler: async (request, reply) => {
      const ctx = await loadEmployeeTenantContext(pool, request.user.schemaName, null)
      const pack = ctx.legislation.legislationPack
      const effective = effectiveTerminationRules(ctx.tenantTerminationRules, pack)
      return reply.send({
        data: {
          legislationPackCode: pack.code,
          packRules: pack.terminationRules ?? null,
          tenantRules: parseTerminationRules(ctx.tenantTerminationRules),
          effectiveRules: effective.rules,
          source: effective.source,
        },
      })
    },
  })

  // ── PUT /settings/termination-rules — convention du tenant (admin) ────────
  // { rules: null } = retour aux règles du pays. A03 (paliers validés) / A09 :
  // impact direct sur les soldes de tout compte, donc audité.
  fastify.put('/termination-rules', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const parsed = z.object({ rules: terminationRulesSchema.nullable() }).strict().safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Règles de rupture invalides',
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        })
      }
      const schema = request.user.schemaName
      const res = await pool.query<{ id: string }>(
        `UPDATE platform.tenants SET termination_rules = $1::jsonb, updated_at = now()
         WHERE schema_name = $2 RETURNING id`,
        [parsed.data.rules ? JSON.stringify(parsed.data.rules) : null, schema],
      )
      if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      auditLogSettings(schema, request.user.sub, 'settings.termination_rules_updated', res.rows[0].id,
        { rules: parsed.data.rules }, request.ip ?? null)
      return reply.send({ data: { rules: parsed.data.rules } })
    },
  })

  // ── GET /settings/leave-policy — congés payés (pack du pays + surcharge) ──
  fastify.get('/leave-policy', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const ctx = await loadEmployeeTenantContext(pool, schema, null)
      const pack = ctx.legislation.legislationPack
      let raw: unknown = null
      try {
        const r = await pool.query<{ leave_policy: unknown }>(
          `SELECT leave_policy FROM platform.tenants WHERE schema_name = $1 LIMIT 1`, [schema])
        raw = r.rows[0]?.leave_policy ?? null
      } catch { /* colonne pas encore migrée */ }
      return reply.send({
        data: {
          legislationPackCode: pack.code,
          packRules: {
            daysPerMonth: pack.leaveRules?.annualLeaveDaysPerMonth ?? null,
            seniorityDays: pack.leaveRules?.annualLeaveSeniorityDays ?? [],
            leaveAllowance: pack.leaveRules?.leaveAllowance ?? null,
          },
          tenantPolicy: raw ? parseLeavePolicy(raw) : null,
          effective: effectiveLeavePolicy(pack.leaveRules, raw),
        },
      })
    },
  })

  // ── PUT /settings/leave-policy — admin, audité. { policy: null } = règles du pays.
  // Une convention ne peut qu'améliorer le minimum légal d'acquisition.
  fastify.put('/leave-policy', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const parsed = z.object({ policy: leavePolicySchema.nullable() }).strict().safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Politique de congés invalide',
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        })
      }
      const schema = request.user.schemaName
      const policy = parsed.data.policy
      const ctx = await loadEmployeeTenantContext(pool, schema, null)
      const legal = ctx.legislation.legislationPack.leaveRules?.annualLeaveDaysPerMonth
      if (policy?.daysPerMonth != null && legal != null && policy.daysPerMonth < legal) {
        return reply.status(422).send({
          error: `Acquisition inférieure au minimum légal du pays (${legal} j/mois) : seule une règle plus favorable au salarié est permise.`,
        })
      }
      const res = await pool.query<{ id: string }>(
        `UPDATE platform.tenants SET leave_policy = $1::jsonb, updated_at = now()
         WHERE schema_name = $2 RETURNING id`,
        [policy ? JSON.stringify(policy) : null, schema],
      )
      if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      auditLogSettings(schema, request.user.sub, 'settings.leave_policy_updated', res.rows[0].id,
        { policy }, request.ip ?? null)
      return reply.send({ data: { policy } })
    },
  })

  // ── GET /settings/recruitment-privacy — candidatures et loi CI 2013-450 ──
  // Durée de conservation des candidatures non retenues (NULL = 24 mois) et
  // contact « données personnelles » affiché dans la notice de la page carrières.
  fastify.get('/recruitment-privacy', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const r = await pool.query<{ application_retention_months: number | null; recruitment_privacy_contact: string | null }>(
          `SELECT application_retention_months, recruitment_privacy_contact FROM platform.tenants WHERE schema_name = $1 LIMIT 1`,
          [schema],
        )
        const row = r.rows[0]
        return reply.send({
          data: {
            retentionMonths: clampApplicationRetentionMonths(row?.application_retention_months),
            isDefault: row?.application_retention_months == null,
            contactEmail: row?.recruitment_privacy_contact ?? null,
            defaultMonths: DEFAULT_APPLICATION_RETENTION_MONTHS,
            minMonths: MIN_APPLICATION_RETENTION_MONTHS,
            maxMonths: MAX_APPLICATION_RETENTION_MONTHS,
          },
        })
      } catch (err) {
        request.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── PUT /settings/recruitment-privacy — admin, audité. null = défaut (24 mois).
  fastify.put('/recruitment-privacy', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const parsed = z.object({
        retentionMonths: z.number().int().min(MIN_APPLICATION_RETENTION_MONTHS).max(MAX_APPLICATION_RETENTION_MONTHS).nullable(),
        contactEmail: z.email().max(180).nullable().optional(),
      }).strict().safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: `Durée de conservation entre ${MIN_APPLICATION_RETENTION_MONTHS} et ${MAX_APPLICATION_RETENTION_MONTHS} mois, contact = adresse e-mail valide`,
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        })
      }
      const schema = request.user.schemaName
      const { retentionMonths } = parsed.data
      const contactEmail = parsed.data.contactEmail ?? null
      try {
        const res = await pool.query<{ id: string }>(
          `UPDATE platform.tenants
              SET application_retention_months = $1, recruitment_privacy_contact = $2, updated_at = now()
            WHERE schema_name = $3 RETURNING id`,
          [retentionMonths, contactEmail, schema],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
        auditLogSettings(schema, request.user.sub, 'settings.recruitment_privacy_updated', res.rows[0].id,
          { retentionMonths, contactEmail }, request.ip ?? null)
        return reply.send({ data: { retentionMonths: clampApplicationRetentionMonths(retentionMonths), isDefault: retentionMonths === null, contactEmail } })
      } catch (err) {
        request.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── GET /settings/ai — config IA du tenant (clé JAMAIS renvoyée en clair) ──
  // OWASP A02 : on n'expose que la présence d'une clé + son masque (4 derniers).
  fastify.get('/ai', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureMigrated(schema)
      try {
        const res = await pool.query<{
          claude_api_key_enc: string | null; claude_model: string | null
          mistral_api_key_enc: string | null; mistral_model: string | null
          preferred_provider: string | null
        }>(
          `SELECT claude_api_key_enc, claude_model, mistral_api_key_enc, mistral_model, preferred_provider
             FROM "${schema}".ai_settings LIMIT 1`,
        )
        const r = res.rows[0]
        const claudeKey  = decryptIfPresent(r?.claude_api_key_enc)
        const mistralKey = decryptIfPresent(r?.mistral_api_key_enc)
        // Catalogue de modèles curé par le super_admin (pour les listes déroulantes).
        const models = await loadAiModels().catch(() => [])
        return reply.send({
          data: {
            claude:  { hasKey: !!claudeKey,  keyMask: maskKey(claudeKey),  model: r?.claude_model ?? null },
            mistral: { hasKey: !!mistralKey, keyMask: maskKey(mistralKey), model: r?.mistral_model ?? null },
            preferredProvider: r?.preferred_provider === 'mistral' ? 'mistral' : 'claude',
            encryptionAvailable: isEncryptionAvailable(),
            // repli plateforme actif si une clé env existe (info pour l'UI)
            platformClaude:  !!config.ai.apiKey,
            platformMistral: !!config.mistral.apiKey,
            models: models.map(m => ({ provider: m.provider, modelId: m.model_id, displayName: m.display_name })),
          },
        })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── PUT /settings/ai — enregistre clé (chiffrée) + modèle par fournisseur ──
  // OWASP A02 : clés chiffrées AES-256-GCM. A03 : modèle validé contre le
  // catalogue ai_models actif. Champ absent = inchangé ; chaîne vide = effacé.
  fastify.put('/ai', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureMigrated(schema)

      const aiSchema = z.object({
        claudeApiKey:      z.string().max(300).nullable().optional(),
        mistralApiKey:     z.string().max(300).nullable().optional(),
        claudeModel:       z.string().max(100).nullable().optional(),
        mistralModel:      z.string().max(100).nullable().optional(),
        preferredProvider: z.enum(['claude', 'mistral']).optional(),
      }).strict()
      const parsed = aiSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const b = parsed.data

      // Chiffrement requis pour stocker une clé.
      const wantsKey = (b.claudeApiKey != null && b.claudeApiKey !== '') ||
                       (b.mistralApiKey != null && b.mistralApiKey !== '')
      if (wantsKey && !isEncryptionAvailable()) {
        return reply.status(400).send({
          error: 'Chiffrement non configuré côté plateforme (ENCRYPTION_KEY). Impossible de stocker une clé.',
        })
      }

      // A03 — le modèle choisi doit appartenir au catalogue actif du fournisseur.
      const models = await loadAiModels().catch(() => [])
      const validModel = (provider: 'claude' | 'mistral', model: string | null | undefined): boolean =>
        model == null || model === '' || models.some(m => m.provider === provider && m.model_id === model)
      if (!validModel('claude', b.claudeModel) || !validModel('mistral', b.mistralModel)) {
        return reply.status(400).send({ error: 'Modèle inconnu — choisissez un modèle du catalogue.' })
      }

      // Sentinelle KEEP = champ absent → inchangé. null/'' → effacé. string → posé.
      const KEEP = Symbol('keep')
      const keyVal = (v: string | null | undefined): string | null | typeof KEEP =>
        v === undefined ? KEEP : (v === '' || v === null ? null : encrypt(v))
      const colVal = (v: string | null | undefined): string | null | typeof KEEP =>
        v === undefined ? KEEP : (v === '' ? null : v)

      const fields: Array<{ col: string; val: string | null | typeof KEEP }> = [
        { col: 'claude_api_key_enc',  val: keyVal(b.claudeApiKey) },
        { col: 'mistral_api_key_enc', val: keyVal(b.mistralApiKey) },
        { col: 'claude_model',        val: colVal(b.claudeModel) },
        { col: 'mistral_model',       val: colVal(b.mistralModel) },
        { col: 'preferred_provider',  val: b.preferredProvider === undefined ? KEEP : b.preferredProvider },
      ]

      try {
        const existing = await pool.query<{ id: string }>(`SELECT id FROM "${schema}".ai_settings LIMIT 1`)
        if (!existing.rows[0]) {
          // INSERT : KEEP → valeur par défaut (null, sauf preferred_provider='claude')
          await pool.query(
            `INSERT INTO "${schema}".ai_settings
               (claude_api_key_enc, mistral_api_key_enc, claude_model, mistral_model, preferred_provider)
             VALUES ($1, $2, $3, $4, $5)`,
            fields.map(f => f.val === KEEP ? (f.col === 'preferred_provider' ? 'claude' : null) : f.val),
          )
        } else {
          const sets: string[] = []
          const vals: unknown[] = []
          for (const f of fields) {
            if (f.val === KEEP) continue
            sets.push(`${f.col} = $${vals.length + 1}`)
            vals.push(f.val)
          }
          if (sets.length) {
            sets.push('updated_at = now()')
            vals.push(existing.rows[0].id)
            await pool.query(
              `UPDATE "${schema}".ai_settings SET ${sets.join(', ')} WHERE id = $${vals.length}`,
              vals,
            )
          }
        }

        // OWASP A09 — trace SANS la valeur des clés (uniquement quels champs changés).
        auditLogSettings(
          schema, request.user.sub, 'settings.ai_updated', schema,
          {
            changed: fields.filter(f => f.val !== KEEP).map(f => f.col),
            claudeKeySet:  b.claudeApiKey != null && b.claudeApiKey !== '',
            mistralKeySet: b.mistralApiKey != null && b.mistralApiKey !== '',
          },
          request.ip ?? null,
        )
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── GET /settings/email — config expéditeur + SMTP tenant (mdp jamais renvoyé) ──
  fastify.get('/email', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      try {
        const r = await pool.query<{
          sender_email: string | null; sender_name: string | null
          smtp_host: string | null; smtp_port: number | null; smtp_secure: boolean | null
          smtp_user: string | null; smtp_pass_enc: string | null
        }>(
          `SELECT sender_email, sender_name, smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_enc
             FROM platform.tenants WHERE id = $1 LIMIT 1`, [tenantId],
        )
        const t = r.rows[0]
        if (!t) return reply.status(404).send({ error: 'Tenant introuvable' })
        return reply.send({
          data: {
            senderEmail: t.sender_email ?? null,
            senderName: t.sender_name ?? null,
            smtpHost: t.smtp_host ?? null,
            smtpPort: t.smtp_port ?? null,
            smtpSecure: t.smtp_secure ?? false,
            smtpUser: t.smtp_user ?? null,
            hasPassword: !!t.smtp_pass_enc,
            smtpConfigured: !!t.smtp_host,
            encryptionAvailable: isEncryptionAvailable(),
          },
        })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // Schéma d'un modèle (scope groupe ou pays) pour le constructeur par blocs.
  const PAYSLIP_BLOCK = z.object({
    id: z.string().max(40), enabled: z.boolean().optional(), text: z.string().max(2000).optional(),
  })
  const PAYSLIP_SCOPE = z.object({
    accentColor:      z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Couleur hex #RRGGBB attendue').nullable().optional(),
    logoAssetId:      z.guid().nullable().optional(),
    showBaseColumn:   z.boolean().optional(),
    showCodeColumn:   z.boolean().optional(),
    showEmployerCost: z.boolean().optional(),
    showAnnualCumuls: z.boolean().optional(),
    footerText:       z.string().max(400).nullable().optional(),
    blocks:           z.array(PAYSLIP_BLOCK).max(20).optional(),
    // null = tableau standard (colonnes Base et Code ci-dessus).
    columns:          z.array(z.enum(PAYSLIP_COLUMNS)).max(20).nullable().optional(),
    tableStyle:       z.enum(PAYSLIP_TABLE_STYLES).optional(),
    headerStyle:      z.enum(PAYSLIP_HEADER_STYLES).optional(),
    logoPosition:     z.enum(PAYSLIP_LOGO_POSITIONS).optional(),
    textSize:         z.enum(PAYSLIP_TEXT_SIZES).optional(),
    cumulsLayout:     z.enum(PAYSLIP_CUMULS_LAYOUTS).optional(),
    // Intitulé affiché par code de rubrique (même forme de code que les rubriques).
    lineLabels:       z.record(z.string().regex(/^[A-Za-z0-9-][A-Za-z0-9_-]{0,9}$/), z.string().trim().min(1).max(60))
      .refine((r) => Object.keys(r).length <= 100, 'Au plus 100 intitulés').optional(),
    showEmployeeDetails: z.boolean().optional(),
    showSubtotals:       z.boolean().optional(),
  }).strict()
  const PAYSLIP_CONFIG = PAYSLIP_SCOPE.extend({
    byCountry: z.record(z.string().min(2).max(3), PAYSLIP_SCOPE).optional(),
  }).strict()
  const PAYSLIP_PUT = PAYSLIP_CONFIG.extend({
    effectiveMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mois AAAA-MM attendu').optional(),
  }).strict()

  /**
   * Premier mois où un nouveau modèle peut s'appliquer : celui qui suit la
   * dernière paie clôturée (les bulletins clôturés sont remis aux salariés, ils
   * gardent leur modèle). null = aucune paie clôturée, aucun bulletin à protéger.
   */
  async function minPayslipModelMonth(schema: string): Promise<string | null> {
    const r = await pool.query<{ month: string | null }>(
      `SELECT MAX(month) AS month FROM "${schema}".pay_periods WHERE status = 'closed'`,
    )
    const last = r.rows[0]?.month
    return last ? nextMonth(last) : null
  }

  // ── GET /settings/payslip-template — modèle + détection auto mono/multi-pays ─
  fastify.get('/payslip-template', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      const r = await pool.query<{
        payslip_config: unknown; primary_color: string | null
        has_subsidiaries: boolean | null; default_country_code: string | null
      }>(
        `SELECT payslip_config, primary_color, has_subsidiaries, default_country_code
           FROM platform.tenants WHERE id = $1 LIMIT 1`, [tenantId],
      )
      const t = r.rows[0]
      if (!t) return reply.status(404).send({ error: 'Tenant introuvable' })
      const { current: cfg, effectiveFrom } = splitPayslipConfig(t.payslip_config)
      const minEffectiveMonth = await minPayslipModelMonth(request.user.schemaName)
      // Rubriques dont l'intitulé peut être changé : celles du moteur + celles du client.
      const customRules = await pool.query<{ code: string; label: string }>(
        `SELECT code, label FROM "${request.user.schemaName}".payroll_rules
          WHERE is_active = true AND formula LIKE 'VAR:%' ORDER BY "order", code`,
      ).then((res) => res.rows, () => [])
      // Détection automatique : pays distincts des filiales actives. Le système
      // décide seul mono- vs multi-pays (pas de saisie manuelle).
      let countries: string[] = []
      if (t.has_subsidiaries) {
        const ce = await pool.query<{ country_code: string }>(
          `SELECT DISTINCT country_code FROM "${request.user.schemaName}".legal_entities
            WHERE is_active = true AND country_code IS NOT NULL ORDER BY country_code`,
        ).catch(() => ({ rows: [] as Array<{ country_code: string }> }))
        countries = ce.rows.map(x => x.country_code)
      }
      return reply.send({
        data: {
          multiCountry: !!t.has_subsidiaries && countries.length > 1,
          countries,
          defaultCountry: t.default_country_code ?? 'CIV',
          defaultAccent: t.primary_color ?? '#E85D04',
          assetBase: `${config.apiUrl}/public/brand/`,
          effectiveFrom, minEffectiveMonth,
          rubrics: payslipLineCatalog(getPackByCountry(t.default_country_code ?? 'CIV'), customRules),
          config: cfg,
        },
      })
    },
  })

  // ── PUT /settings/payslip-template — enregistre le modèle complet (admin) ────
  // La config postée (groupe + byCountry + blocs) devient le modèle courant à
  // partir de `effectiveMonth` ; l'ancien est archivé pour les mois précédents.
  fastify.put('/payslip-template', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      const parsed = PAYSLIP_PUT.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      const { effectiveMonth, byCountry, ...group } = parsed.data

      const cur = await pool.query<{ payslip_config: unknown }>(
        `SELECT payslip_config FROM platform.tenants WHERE id = $1 LIMIT 1`, [tenantId],
      )
      if (!cur.rows[0]) return reply.status(404).send({ error: 'Tenant introuvable' })
      const stored = cur.rows[0].payslip_config ?? {}

      const min = await minPayslipModelMonth(request.user.schemaName)
      if (min && effectiveMonth && effectiveMonth < min) {
        return reply.status(400).send({
          error: `Les bulletins déjà clôturés gardent leur modèle : choisissez un mois d'effet à partir de ${min}.`,
        })
      }
      // Mois non précisé : on garde un mois d'effet déjà programmé, sinon le
      // premier mois non clôturé. Jamais « tous les mois » s'il existe des clôtures.
      const { effectiveFrom } = splitPayslipConfig(stored)
      const from = effectiveMonth ?? (min && effectiveFrom && effectiveFrom > min ? effectiveFrom : min)

      const withMandatory = <T extends { blocks?: PayslipBlock[]; columns?: PayslipColumn[] | null }>(s: T): T => ({
        ...s,
        ...(s.blocks?.length ? { blocks: withMandatoryBlocks(s.blocks) } : {}),
        ...(s.columns?.length ? { columns: withMandatoryColumns(s.columns) } : {}),
      })
      const next: Record<string, unknown> = withMandatory(group)
      if (byCountry) {
        next.byCountry = Object.fromEntries(Object.entries(byCountry).map(([c, s]) => [c, withMandatory(s)]))
      }
      // Écriture conditionnée à la config lue : deux enregistrements simultanés
      // ne peuvent pas effacer une version archivée.
      const upd = await pool.query(
        `UPDATE platform.tenants SET payslip_config = $1::jsonb, updated_at = now()
          WHERE id = $2 AND payslip_config = $3::jsonb`,
        [JSON.stringify(withNewPayslipModel(stored, next, from)), tenantId, JSON.stringify(stored)],
      )
      if (!upd.rowCount) {
        return reply.status(409).send({ error: 'Le modèle vient d\'être modifié par quelqu\'un d\'autre. Rechargez la page.' })
      }
      auditLogSettings(request.user.schemaName, request.user.sub, 'settings.payslip_template_updated',
        tenantId, { byCountry: Object.keys(byCountry ?? {}), effectiveFrom: from }, request.ip)
      return reply.send({ data: { ok: true, effectiveFrom: from } })
    },
  })

  // ── POST /settings/payslip-template/preview — aperçu PDF d'un modèle (live) ──
  fastify.post('/payslip-template/preview', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      // `country` : pays affiché dans le constructeur (mention légale par défaut).
      const parsed = PAYSLIP_SCOPE.extend({ country: z.string().min(2).max(3).optional() }).strict().safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      const b = parsed.data
      const tRes = await pool.query<{ name: string; cnps_number: string | null; city: string | null; rccm?: string | null; dgi_number?: string | null; default_country_code?: string | null }>(
        `SELECT name, cnps_number, city, rccm, dgi_number, default_country_code FROM platform.tenants WHERE id = $1 LIMIT 1`, [tenantId],
      )
      const t = tRes.rows[0]
      const country = b.country ?? t?.default_country_code ?? 'CIV'
      const pack = getPackByCountry(country)
      let logo: { bytes: Uint8Array; mime: string } | null = null
      if (b.logoAssetId) {
        const a = await pool.query<{ bytes: Buffer; mime: string }>(
          `SELECT bytes, mime FROM platform.brand_assets WHERE id = $1 LIMIT 1`, [b.logoAssetId],
        ).catch(() => ({ rows: [] as Array<{ bytes: Buffer; mime: string }> }))
        if (a.rows[0] && !/svg/i.test(a.rows[0].mime)) logo = { bytes: new Uint8Array(a.rows[0].bytes), mime: a.rows[0].mime }
      }
      // Bulletin d'exemple (données fictives) rendu avec le modèle en cours d'édition.
      const pdf = await renderPayslipPdf({
        tenantName: t?.name ?? 'Votre entreprise',
        // Mentions employeur RÉELLES du tenant : un N° CNPS manquant n'est plus
        // masqué par une valeur d'exemple, il est signalé (hrPreview).
        employer: {
          cnpsNumber: t?.cnps_number ?? null, city: t?.city ?? 'Abidjan',
          rccm: t?.rccm ?? null, dgiNumber: t?.dgi_number ?? null,
        },
        employee: {
          firstName: 'Awa', lastName: 'Koné', jobTitle: 'Exemple', cnpsNumber: 'CI-1234567', nni: 'CI000000001',
          hireDate: '2019-03-01', category: '5ème catégorie', department: 'Service exemple',
        },
        worked: { days: 30, hours: 173.33 },
        leaveBalance: { year: 2025, acquired: 11, taken: 3, remaining: 8 },
        hrPreview: true,
        month: '2025-05',
        lines: [
          { code: '1000', label: 'Salaire de base', type: 'earning', base: 250000, amount: 250000 },
          { code: '1300', label: 'Prime de transport', type: 'earning', base: null, amount: 30000 },
          { code: '2000', label: 'CNPS Retraite (6,3%)', type: 'employee_contribution', base: 250000, amount: 15750, rate: 0.063 },
          { code: '2100', label: 'ITS', type: 'employee_contribution', base: null, amount: 3200, family: { maritalStatus: 'married', children: 2, parts: 3 } },
          { code: '3000', label: 'CNPS Retraite patronal (7,7%)', type: 'employer_contribution', base: 250000, amount: 19250, rate: 0.077 },
          { code: '3300', label: 'CNPS Accidents du travail', type: 'employer_contribution', base: 75000, amount: 2250, rate: 0.03 },
        ],
        grossSalary: 280000, totalCnpsSal: 15750, its: 3200, totalDeductions: 18950,
        netPayable: 261050, employerCost: 301500, currency: 'XOF',
        paymentMethod: 'Wave', paymentReference: 'APERCU-0001', generatedAt: '2025-05-31',
        annualCumuls: { grossSalary: 1400000, totalCnpsSal: 78750, its: 16000, netPayable: 1305250 },
        lineCumuls: new Map([['1000', 1250000], ['1300', 150000], ['2000', 78750], ['2100', 16000], ['3000', 96250], ['3300', 11250]]),
        caisseLabel: pack?.labelCaisseSociale ?? null, impotLabel: pack?.labelImpotSalaire ?? null,
        country, countryLabel: COUNTRY_LABELS[country] ?? null,
        template: toPayslipTemplate(b, logo),
      })
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', 'inline; filename="apercu-bulletin.pdf"')
        .send(Buffer.from(pdf))
    },
  })

  // ── POST /settings/payslip-template/logo — logo raster du bulletin (admin) ──
  fastify.post('/payslip-template/logo', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      const file = await request.file()
      if (!file) return reply.status(400).send({ error: 'Aucun fichier reçu.' })
      // pdf-lib n'embarque que le raster : on impose PNG/JPEG (SVG refusé).
      if (!['image/png', 'image/jpeg'].includes(file.mimetype)) {
        return reply.status(400).send({ error: 'Format non supporté : logo PNG ou JPEG attendu (le SVG n\'est pas embarquable dans le PDF).' })
      }
      const buf = await file.toBuffer()
      if (buf.length > 1_000_000) return reply.status(400).send({ error: 'Logo trop volumineux (max 1 Mo).' })
      // OWASP A05 — octets magiques vs MIME déclaré (anti content-type spoofing).
      if (!imageBytesMatchMime(buf, file.mimetype)) {
        return reply.status(400).send({ error: 'Le contenu du fichier ne correspond pas au format déclaré.' })
      }
      // OWASP A08 — analyse antivirale (désactivée si CLAMAV_HOST absent).
      const av = await scanBuffer(buf)
      if (!av.clean) return reply.status(400).send({ error: scanRejectionMessage(av) })
      // Stocke l'image et renvoie l'id : le constructeur l'affecte au modèle
      // (groupe ou pays) puis l'enregistre via PUT — pas d'écriture config ici.
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO platform.brand_assets (mime, bytes) VALUES ($1, $2) RETURNING id`, [file.mimetype, buf],
      )
      const assetId = ins.rows[0]!.id
      auditLogSettings(request.user.schemaName, request.user.sub, 'settings.payslip_logo_uploaded', tenantId, {}, request.ip)
      return reply.send({ data: { logoAssetId: assetId, logoUrl: `${config.apiUrl}/public/brand/${assetId}` } })
    },
  })

  // ── PUT /settings/email — enregistre le SMTP tenant (mot de passe chiffré) ──
  // OWASP A02 : mot de passe SMTP chiffré AES-256-GCM. Sentinelle KEEP : champ
  // absent = inchangé ; '' / null = effacé. A09 : audité (sans le mot de passe).
  fastify.put('/email', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      const emailSchema = z.object({
        smtpHost:     z.string().max(255).nullable().optional(),
        smtpPort:     z.number().int().min(1).max(65535).nullable().optional(),
        smtpSecure:   z.boolean().optional(),
        smtpUser:     z.string().max(255).nullable().optional(),
        smtpPassword: z.string().max(300).nullable().optional(),
      }).strict()
      const parsed = emailSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const b = parsed.data
      // OWASP A10 — SSRF : un admin tenant ne peut pas pointer le SMTP vers le
      // réseau interne (metadata cloud 169.254.169.254, 10.x, postgres.<ns>.svc,
      // localhost…). On valide dès l'écriture pour ne jamais stocker un hôte
      // dangereux, en cohérence avec la garde des autres appels sortants. Le
      // message reste générique (pas de détail résolveur/DNS — A09/A10).
      if (b.smtpHost != null && b.smtpHost !== '') {
        try {
          await assertSafeOutboundHost(b.smtpHost)
        } catch (e) {
          if (e instanceof SsrfBlockedError) {
            return reply.status(422).send({ error: 'Hôte SMTP non autorisé' })
          }
          throw e
        }
      }
      if (b.smtpPassword != null && b.smtpPassword !== '' && !isEncryptionAvailable()) {
        return reply.status(400).send({
          error: 'Chiffrement non configuré côté plateforme (ENCRYPTION_KEY). Impossible de stocker le mot de passe SMTP.',
        })
      }

      const KEEP = Symbol('keep')
      type Val = string | number | boolean | null | typeof KEEP
      const norm = (v: string | null | undefined): Val => v === undefined ? KEEP : (v === '' ? null : v)
      const fields: Array<{ col: string; val: Val }> = [
        { col: 'smtp_host',     val: norm(b.smtpHost) },
        { col: 'smtp_port',     val: b.smtpPort === undefined ? KEEP : (b.smtpPort ?? null) },
        { col: 'smtp_secure',   val: b.smtpSecure === undefined ? KEEP : b.smtpSecure },
        { col: 'smtp_user',     val: norm(b.smtpUser) },
        { col: 'smtp_pass_enc', val: b.smtpPassword === undefined ? KEEP : (b.smtpPassword === '' || b.smtpPassword === null ? null : encrypt(b.smtpPassword)) },
      ]
      const sets: string[] = []
      const vals: unknown[] = []
      for (const f of fields) {
        if (f.val === KEEP) continue
        sets.push(`${f.col} = $${vals.length + 1}`)
        vals.push(f.val)
      }
      if (!sets.length) return reply.status(400).send({ error: 'Aucun champ' })
      sets.push('updated_at = now()')
      vals.push(tenantId)
      try {
        await pool.query(`UPDATE platform.tenants SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals)
        auditLogSettings(
          request.user.schemaName, request.user.sub, 'settings.email_smtp_updated', tenantId,
          {
            changed: fields.filter(f => f.val !== KEEP).map(f => f.col),
            passwordSet: b.smtpPassword != null && b.smtpPassword !== '',
          },
          request.ip ?? null,
        )
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── POST /settings/email/test — envoie un email de test via la config du tenant ──
  // Permet à l'admin de vérifier ses identifiants SMTP sans attendre un envoi
  // réel (création de compte, virement…). Destinataire = l'admin connecté par
  // défaut. Réponse 502 (et non 500) si le serveur SMTP refuse l'envoi.
  fastify.post('/email/test', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })
      const parsed = z.object({
        to: z.email('Email destinataire invalide').max(255).optional(),
      }).strict().safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const to = parsed.data.to ?? request.user.email
      if (!to) return reply.status(400).send({ error: 'Aucun destinataire — précisez une adresse email.' })
      try {
        const mail = await loadTenantMail(tenantId)
        const viaTenantSmtp = !!mail.smtp
        // OWASP A10 — défense en profondeur : re-vérifie l'hôte SMTP tenant au
        // moment de l'envoi (au cas où il aurait été enregistré avant ce correctif).
        if (mail.smtp?.host) {
          try {
            await assertSafeOutboundHost(mail.smtp.host)
          } catch (e) {
            if (e instanceof SsrfBlockedError) {
              return reply.status(422).send({ error: 'Hôte SMTP non autorisé' })
            }
            throw e
          }
        }
        try {
          await sendTestEmail({
            to,
            tenantName: mail.name,
            primaryColor: mail.primaryColor,
            from: mail.from,
            replyTo: mail.from,
            smtp: mail.smtp,
          })
        } catch (sendErr) {
          // OWASP A10 — ne JAMAIS renvoyer le message nodemailer brut au client :
          // il révèle port ouvert/fermé/filtré et les bannières de services
          // internes (oracle de scan de ports). Détail loggé côté serveur seul.
          fastify.log.warn({ sendErr }, 'test email failed')
          return reply.status(502).send({
            error: "Échec de l'envoi de l'email de test — vérifiez l'hôte, le port et les identifiants SMTP.",
            viaTenantSmtp,
          })
        }
        auditLogSettings(
          request.user.schemaName, request.user.sub, 'settings.email_test_sent', tenantId,
          { to, viaTenantSmtp }, request.ip ?? null,
        )
        return reply.send({ success: true, to, viaTenantSmtp })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── Mobile Money — config des providers + agrégateur par tenant (chiffré) ───
  // cinetpay = agrégateur (une intégration → tous les opérateurs).
  const MM_PROVIDERS_SET = ['wave', 'mtn_momo', 'orange_money', 'cinetpay'] as const
  // Crée la table si absente (tenant ancien) — idempotent.
  async function ensureMmConfig(schema: string): Promise<void> {
    await pool.query(`CREATE TABLE IF NOT EXISTS "${schema}".mobile_money_config (
      provider varchar(20) PRIMARY KEY, enabled boolean NOT NULL DEFAULT false,
      api_url text, api_key_enc text, webhook_secret_enc text,
      subscription_key_enc text, merchant_key_enc text, env varchar(20) DEFAULT 'sandbox',
      updated_at timestamptz NOT NULL DEFAULT now())`)
  }

  // GET /settings/mobile-money — état config des 3 providers (secrets masqués)
  fastify.get('/mobile-money', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        await ensureMmConfig(schema)
        const res = await pool.query<{
          provider: string; enabled: boolean; api_url: string | null
          api_key_enc: string | null; webhook_secret_enc: string | null
          subscription_key_enc: string | null; merchant_key_enc: string | null; env: string | null
        }>(`SELECT * FROM "${schema}".mobile_money_config`)
        const byProvider = new Map(res.rows.map(r => [r.provider, r]))
        const platform: Record<string, boolean> = {
          wave: !!config.mobileMoney.wave.apiKey,
          mtn_momo: !!config.mobileMoney.mtn.apiKey,
          orange_money: !!config.mobileMoney.orange.apiKey,
        }
        const data = MM_PROVIDERS_SET.map(p => {
          const r = byProvider.get(p)
          return {
            provider: p,
            enabled: r?.enabled ?? false,
            apiUrl: r?.api_url ?? null,
            env: r?.env ?? 'sandbox',
            hasApiKey: !!r?.api_key_enc,
            hasWebhookSecret: !!r?.webhook_secret_enc,
            hasSubscriptionKey: !!r?.subscription_key_enc,
            hasMerchantKey: !!r?.merchant_key_enc,
            platformFallback: platform[p] ?? false,
          }
        })
        return reply.send({ data, encryptionAvailable: isEncryptionAvailable() })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PUT /settings/mobile-money — enregistre la config d'UN provider (secrets chiffrés)
  fastify.put('/mobile-money', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const mmSchema = z.object({
        provider:        z.enum(MM_PROVIDERS_SET),
        enabled:         z.boolean().optional(),
        apiUrl:          z.string().max(300).nullable().optional(),
        apiKey:          z.string().max(300).nullable().optional(),
        webhookSecret:   z.string().max(300).nullable().optional(),
        subscriptionKey: z.string().max(300).nullable().optional(),
        merchantKey:     z.string().max(300).nullable().optional(),
        env:             z.enum(['sandbox', 'production']).optional(),
      }).strict()
      const parsed = mmSchema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      const b = parsed.data

      const wantsSecret = [b.apiKey, b.webhookSecret, b.subscriptionKey, b.merchantKey].some(v => v != null && v !== '')
      if (wantsSecret && !isEncryptionAvailable()) {
        return reply.status(400).send({ error: 'Chiffrement non configuré (ENCRYPTION_KEY) — impossible de stocker un secret.' })
      }

      // OWASP A10 (SSRF) — l'endpoint provider/agrégateur est appelé côté serveur
      // pendant une campagne de paiement. Un admin tenant ne doit pas pouvoir le
      // pointer vers le réseau interne / l'endpoint de métadonnées cloud. On exige
      // une URL http(s) publique (résolution DNS, rejet des plages privées).
      if (b.apiUrl != null && b.apiUrl !== '') {
        const verdict = await isSafeOutboundUrl(b.apiUrl)
        if (!verdict.ok) {
          return reply.status(400).send({ error: `URL d'API invalide ou interdite : ${verdict.reason}` })
        }
      }
      try {
        await ensureMmConfig(schema)
        const KEEP = Symbol('keep')
        const encVal = (v: string | null | undefined): string | null | typeof KEEP =>
          v === undefined ? KEEP : (v === '' || v === null ? null : encrypt(v))
        const plainVal = (v: string | null | undefined): string | null | typeof KEEP =>
          v === undefined ? KEEP : (v === '' ? null : v)
        const fields: Array<{ col: string; val: string | boolean | null | typeof KEEP }> = [
          { col: 'enabled',              val: b.enabled === undefined ? KEEP : b.enabled },
          { col: 'api_url',              val: plainVal(b.apiUrl) },
          { col: 'api_key_enc',          val: encVal(b.apiKey) },
          { col: 'webhook_secret_enc',   val: encVal(b.webhookSecret) },
          { col: 'subscription_key_enc', val: encVal(b.subscriptionKey) },
          { col: 'merchant_key_enc',     val: encVal(b.merchantKey) },
          { col: 'env',                  val: b.env === undefined ? KEEP : b.env },
        ]
        const existing = await pool.query<{ provider: string }>(
          `SELECT provider FROM "${schema}".mobile_money_config WHERE provider = $1`, [b.provider])
        if (!existing.rows[0]) {
          await pool.query(
            `INSERT INTO "${schema}".mobile_money_config
               (provider, enabled, api_url, api_key_enc, webhook_secret_enc, subscription_key_enc, merchant_key_enc, env)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [b.provider, ...fields.map(f => f.val === KEEP ? (f.col === 'enabled' ? false : f.col === 'env' ? 'sandbox' : null) : f.val)],
          )
        } else {
          const sets: string[] = []; const vals: unknown[] = []
          for (const f of fields) { if (f.val === KEEP) continue; sets.push(`${f.col} = $${vals.length + 1}`); vals.push(f.val) }
          if (sets.length) {
            sets.push('updated_at = now()'); vals.push(b.provider)
            await pool.query(`UPDATE "${schema}".mobile_money_config SET ${sets.join(', ')} WHERE provider = $${vals.length}`, vals)
          }
        }
        auditLogSettings(schema, request.user.sub, 'settings.mobile_money_updated', schema,
          { provider: b.provider, changed: fields.filter(f => f.val !== KEEP).map(f => f.col) }, request.ip ?? null)
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /settings/users
  fastify.get('/users', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const res = await pool.query(`
          SELECT u.id, u.email, u.first_name, u.last_name, u.role, u.is_active,
            u.last_login_at, u.created_at,
            le.id AS employee_id, le.job_title,
            le.first_name AS employee_first_name, le.last_name AS employee_last_name,
            le.link AS employee_link
          FROM "${schema}".users u
          -- Fiche liée : lien explicite users.employee_id, sinon repli historique
          -- par email (signalé 'email' pour inviter à rattacher explicitement).
          LEFT JOIN LATERAL (
            SELECT e.id, e.job_title, e.first_name, e.last_name,
                   CASE WHEN e.id = u.employee_id THEN 'explicit' ELSE 'email' END AS link
              FROM "${schema}".employees e
             WHERE e.deleted_at IS NULL
               AND (e.id = u.employee_id
                    OR (u.employee_id IS NULL AND e.email IS NOT NULL AND lower(e.email) = lower(u.email)))
             ORDER BY (e.id = u.employee_id) DESC NULLS LAST
             LIMIT 1
          ) le ON true
          ORDER BY u.created_at DESC
        `)
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /settings/users
  fastify.post('/users', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const tenantId = request.user.tenantId
      // OWASP A03 + A01 — validation Zod stricte + allowlist de rôles TENANT.
      // Sans cela, le body brut permettait d'injecter role='super_admin' à la
      // création (escalade de privilège plateforme). Aligné sur PATCH /users/:id.
      const createUserSchema = z.object({
        email:         z.email().max(200),
        first_name:    z.string().min(1).max(100).trim(),
        last_name:     z.string().min(1).max(100).trim(),
        role:          z.enum(['admin', 'hr_manager', 'hr_officer', 'manager', 'employee', 'readonly', 'raf_site', 'dg']).optional(),
        department_id: z.guid().optional(),
        // Responsable hiérarchique de la fiche squelette éventuellement créée.
        manager_id:    z.guid().optional(),
        // Lien EXPLICITE vers une fiche employé du même tenant (1 compte ↔ 1 fiche).
        employee_id:   z.guid().optional(),
        is_active:     z.boolean().optional(),
      }).strict()
      const parsed = createUserSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const body = parsed.data
      try {
        const tempPassword = generateTempPassword()
        const hash = await bcrypt.hash(tempPassword, 12)
        const isActive = body.is_active !== false

        // Fiche explicitement choisie : même tenant (requête sur le schéma du
        // token) et pas déjà rattachée à un autre compte.
        let employeeId: string | null = null
        if (body.employee_id) {
          const linkErr = await checkEmployeeLinkable(schema, body.employee_id, null)
          if (linkErr) return reply.status(linkErr.status).send({ error: linkErr.error })
          employeeId = body.employee_id
          // La fiche sans email reprend celui du compte (contact, notifications).
          await pool.query(
            `UPDATE "${schema}".employees SET email = $1, updated_at = now()
             WHERE id = $2 AND (email IS NULL OR email = '')`,
            [body.email, employeeId]
          )
          if (body.department_id) {
            await pool.query(
              `UPDATE "${schema}".employees SET department_id = $1, updated_at = now() WHERE id = $2`,
              [body.department_id, employeeId]
            )
          }
        } else if (body.department_id) {
          // Vérifier s'il existe déjà un employé avec cet email
          const existing = await pool.query(
            `SELECT id FROM "${schema}".employees WHERE email = $1 LIMIT 1`, [body.email]
          )
          if (existing.rows[0]) {
            employeeId = existing.rows[0].id as string
            await pool.query(
              `UPDATE "${schema}".employees SET department_id = $1, updated_at = now() WHERE id = $2`,
              [body.department_id, employeeId]
            )
          } else {
            // Squelette d'employé aligné sur le plancher SMIG contrôlé par
            // POST/PATCH /employees (SMIG du pack du pays du tenant) — un salaire
            // sous ce plancher créait un dossier impossible à re-sauvegarder.
            // Pas de salarié sans hiérarchie (sauf sommet) : même règle que POST /employees.
            const hierarchy = await checkNewEmployeeManager(pool, schema, body.manager_id ?? null)
            if (!hierarchy.ok) return reply.status(hierarchy.status).send({ error: hierarchy.error, code: hierarchy.code })
            const smig = await tenantDefaultSmig(schema)
            const emp = await pool.query(`
              INSERT INTO "${schema}".employees
                (first_name, last_name, email, hire_date, is_active, job_title, base_salary, contract_type, department_id, manager_id)
              VALUES ($1,$2,$3,NOW(),$4,'Employé',$6,'cdi',$5,$7) RETURNING id
            `, [body.first_name, body.last_name, body.email, isActive, body.department_id, smig, body.manager_id ?? null])
            employeeId = emp.rows[0].id as string
          }
        }

        const res = await pool.query(`
          INSERT INTO "${schema}".users
            (email, password_hash, first_name, last_name, role, is_active, employee_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7)
          RETURNING id, email, first_name, last_name, role, is_active, created_at
        `, [body.email, hash, body.first_name, body.last_name, body.role ?? 'employee', isActive, employeeId])


        // SET-004 — email d'invitation (non bloquant ET borné dans le temps).
        // Le tempPassword reste dans la réponse comme filet de sécurité si
        // l'envoi échoue ou dépasse la borne (SMTP lent → le 201 part quand même,
        // sinon le proxy coupe la requête et l'admin ne voit AUCUNE confirmation
        // alors que le compte est créé).
        let emailSent = false
        if (tenantId) {
          try {
            const mail = await loadTenantMail(tenantId)
            const sending = sendEmployeeWelcomeEmail({
              to: body.email,
              firstName: body.first_name,
              lastName: body.last_name,
              tenantName: mail.name,
              primaryColor: mail.primaryColor,
              loginUrl: config.appUrl ?? 'http://localhost:3001',
              tempPassword,
              from: mail.from,
              replyTo: mail.from,
              smtp: mail.smtp,
            })
            sending.catch((emailErr) => fastify.log.warn({ emailErr }, 'invitation email failed'))
            emailSent = (await waitAtMost(sending, EMAIL_WAIT_MS)) !== EMAIL_TIMED_OUT
          } catch (emailErr) {
            fastify.log.warn({ emailErr }, 'invitation email failed')
          }
        }

        return reply.status(201).send({ data: res.rows[0], tempPassword, emailSent })
      } catch (err) {
        fastify.log.error(err)
        // Email déjà pris, département introuvable… → message métier clair
        // (409/422) au lieu d'un 500 générique (OWASP A05 : pas d'erreur brute).
        const mapped = describeDbError(err, {
          entity: 'utilisateur',
          uniqueMessages: { email: 'Un utilisateur avec cet email existe déjà.' },
        })
        if (mapped) return reply.status(mapped.statusCode).send({ error: mapped.error, code: mapped.code })
        return reply.status(500).send({ error: 'Erreur lors de la création' })
      }
    },
  })

  // PATCH /settings/users/:id
  fastify.patch('/users/:id', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      const { role, is_active, employee_id } = (request.body ?? {}) as { role?: string; is_active?: boolean; employee_id?: string | null }
      if (employee_id !== undefined && employee_id !== null && (typeof employee_id !== 'string' || !UUID_RE.test(employee_id))) {
        return reply.status(400).send({ error: 'Fiche employé invalide' })
      }

      // OWASP A01 (escalade de privilège) — un admin de tenant ne peut attribuer
      // QUE des rôles tenant. 'super_admin' (plateforme) est interdit : sinon un
      // admin pourrait se hisser au niveau plateforme via un simple PATCH.
      const TENANT_ROLES = ['admin', 'hr_manager', 'hr_officer', 'manager', 'employee', 'readonly', 'raf_site', 'dg']
      if (role !== undefined && !TENANT_ROLES.includes(role)) {
        return reply.status(400).send({ error: 'Rôle invalide (rôles tenant uniquement)' })
      }
      // Un admin ne peut ni se retirer son propre rôle admin ni se désactiver :
      // le tenant risquerait de se retrouver sans aucun administrateur.
      if (id === request.user.sub && ((role !== undefined && role !== 'admin') || is_active === false)) {
        return reply.status(400).send({ error: 'Vous ne pouvez pas modifier votre propre rôle ni désactiver votre compte.' })
      }

      const updates: string[] = []
      const values: unknown[] = []
      if (role !== undefined)      { updates.push(`role = $${values.length + 1}`); values.push(role) }
      if (is_active !== undefined) { updates.push(`is_active = $${values.length + 1}`); values.push(is_active) }
      if (employee_id !== undefined) { updates.push(`employee_id = $${values.length + 1}`); values.push(employee_id) }
      if (!updates.length) return reply.status(400).send({ error: 'Aucun champ' })
      updates.push(`updated_at = now()`)
      values.push(id)
      try {
        // OWASP A09 — snapshot AVANT pour tracer le before/after (changement de
        // rôle = action sensible auditée).
        const before = await pool.query<{ role: string; is_active: boolean; employee_id?: string | null }>(
          `SELECT role, is_active, employee_id FROM "${schema}".users WHERE id = $1`, [id],
        )
        if (!before.rows[0]) return reply.status(404).send({ error: 'Utilisateur introuvable' })
        if (employee_id) {
          const linkErr = await checkEmployeeLinkable(schema, employee_id, id)
          if (linkErr) return reply.status(linkErr.status).send({ error: linkErr.error })
        }

        const res = await pool.query(
          `UPDATE "${schema}".users SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING id, email, role, is_active, employee_id`,
          values
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Utilisateur introuvable' })

        const roleChanged = role !== undefined && role !== before.rows[0].role
        const linkChanged = employee_id !== undefined && employee_id !== (before.rows[0].employee_id ?? null)
        auditLogSettings(
          schema, request.user.sub,
          roleChanged ? 'user.role_changed' : 'user.updated', id,
          {
            before: { role: before.rows[0].role, isActive: before.rows[0].is_active, ...(linkChanged ? { employeeId: before.rows[0].employee_id ?? null } : {}) },
            after:  { role: role ?? before.rows[0].role, isActive: is_active ?? before.rows[0].is_active, ...(linkChanged ? { employeeId: employee_id } : {}) },
          },
          request.ip ?? null,
        )
        // OWASP A01 — un changement de rôle ou une désactivation doit invalider
        // IMMÉDIATEMENT toute session existante de la cible : sinon un compte
        // démis/désactivé garde son accès (rôle périmé) jusqu'à expiration du
        // JWT (7j) via /auth/refresh. cf. plugins/auth.ts (token-epoch).
        // Le lien de fiche est porté par le JWT (employeeId) : un changement de
        // fiche invalide aussi les sessions pour ne pas agir sous l'ancienne.
        // Habilitations : quitter un rôle RH (hr_manager, hr_officer, raf_site)
        // révoque l'affectation active (revoked_at + audit habilitation.revoked).
        if (roleChanged && role !== undefined) {
          await revokeHabilitationOnRoleChange(schema, id, role, request.user.sub, request.ip ?? null)
        }
        const becameInactive = is_active === false
        // Désactivation : couper le login ne suffit pas. L'affectation et les
        // délégations (données comme reçues) doivent tomber avec le compte —
        // sinon une réactivation rendrait des droits que personne n'a
        // re-validés, et une délégation reçue laisserait un tiers agir au nom
        // d'un compte désactivé.
        if (becameInactive) {
          await revokeAllForUser(schema, id, 'user_disabled')
        }
        if (roleChanged || becameInactive || linkChanged) {
          try { await setTokenEpoch(id) } catch { /* fail-open : Redis indisponible */ }
        }
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /settings/absence-types
  fastify.get('/absence-types', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const res = await pool.query(`SELECT * FROM "${schema}".absence_types ORDER BY code`)
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /settings/departments
  fastify.get('/departments', {
    preHandler: [fastify.authorize('admin','hr_manager','hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const res = await pool.query(`
          SELECT d.*, COUNT(e.id)::int AS employees_count
          FROM "${schema}".departments d
          LEFT JOIN "${schema}".employees e ON e.department_id = d.id AND e.is_active = true
          GROUP BY d.id ORDER BY d.name
        `)
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /settings/departments
  fastify.post('/departments', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const body = (request.body ?? {}) as { name?: string; code?: string; manager_id?: string }
      if (typeof body.name !== 'string' || !body.name.trim()) {
        return reply.status(400).send({ error: 'Le nom du service est obligatoire.' })
      }
      try {
        const res = await pool.query(`
          INSERT INTO "${schema}".departments (name, code, manager_id)
          VALUES ($1,$2,$3) RETURNING *
        `, [body.name, body.code || null, body.manager_id || null])
        return reply.status(201).send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PATCH /settings/departments/:id
  fastify.patch('/departments/:id', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      const body = request.body as { name?: string; code?: string; manager_id?: string }
      const updates: string[] = []
      const values: unknown[] = []
      if (body.name !== undefined)       { updates.push(`name = $${values.length + 1}`);       values.push(body.name) }
      if (body.code !== undefined)       { updates.push(`code = $${values.length + 1}`);       values.push(body.code) }
      if (body.manager_id !== undefined) { updates.push(`manager_id = $${values.length + 1}`); values.push(body.manager_id) }
      if (!updates.length) return reply.status(400).send({ error: 'Aucun champ' })
      values.push(id)
      try {
        const res = await pool.query(
          `UPDATE "${schema}".departments SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING *`, values
        )
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // DELETE /settings/departments/:id
  fastify.delete('/departments/:id', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      try {
        const check = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM "${schema}".employees WHERE department_id = $1 AND is_active = true`, [id]
        )
        if ((check.rows[0]?.cnt ?? 0) > 0) {
          return reply.status(409).send({ error: 'Ce departement contient des employes actifs' })
        }
        const del = await pool.query(`DELETE FROM "${schema}".departments WHERE id = $1`, [id])
        if (del.rowCount === 0) return reply.status(404).send({ error: 'Département introuvable' })
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /settings/absence-types
  fastify.post('/absence-types', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const body = request.body as {
        code?: string; label?: string; color?: string
        requires_approval?: boolean; max_days_per_year?: number
        is_paid?: boolean; calculation_mode?: string
      }
      if (typeof body?.code !== 'string' || !body.code.trim() || typeof body.label !== 'string' || !body.label.trim()) {
        return reply.status(400).send({ error: 'Le code et le libellé du type d\'absence sont obligatoires.' })
      }
      try {
        const res = await pool.query(`
          INSERT INTO "${schema}".absence_types
            (code, label, color, requires_approval, max_days_per_year, is_paid, calculation_mode)
          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *
        `, [body.code, body.label, body.color || '#6366F1',
            body.requires_approval ?? true, body.max_days_per_year || null,
            body.is_paid ?? true, body.calculation_mode || 'working_days'])
        return reply.status(201).send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PATCH /settings/absence-types/:id
  fastify.patch('/absence-types/:id', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      const body = request.body as Record<string, unknown>
      const allowed = ['label','color','requires_approval','max_days_per_year','is_paid','calculation_mode','is_active']
      const updates: string[] = []
      const values: unknown[] = []
      for (const f of allowed) {
        if (f in body) { updates.push(`${f} = $${values.length + 1}`); values.push(body[f]) }
      }
      if (!updates.length) return reply.status(400).send({ error: 'Aucun champ' })
      values.push(id)
      try {
        const res = await pool.query(
          `UPDATE "${schema}".absence_types SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING *`, values
        )
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // DELETE /settings/absence-types/:id
  fastify.delete('/absence-types/:id', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      try {
        const check = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM "${schema}".absences WHERE absence_type_id = $1`, [id]
        )
        if ((check.rows[0]?.cnt ?? 0) > 0) {
          return reply.status(409).send({ error: 'Ce type est utilise par des absences existantes' })
        }
        const del = await pool.query(`DELETE FROM "${schema}".absence_types WHERE id = $1`, [id])
        if (del.rowCount === 0) return reply.status(404).send({ error: 'Type d\'absence introuvable' })
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /settings/payroll-rules
  fastify.get('/payroll-rules', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        // La table stocke `label` ; l'API/front exposent `name` → alias.
        const res = await pool.query(`SELECT *, label AS name FROM "${schema}".payroll_rules ORDER BY "order", code`)
        return reply.send({
          data: res.rows.map((r: { formula?: string | null }) => {
            const code = VARIABLE_FORMULA_RE.exec(r.formula ?? '')?.[1]
            return { ...r, custom: !!code && isCustomVariable(code) }
          }),
        })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /settings/payroll-rules
  fastify.post('/payroll-rules', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      // OWASP A03 — Zod stricte (type enum, rate borné -10..10, code max 20)
      const parsed = createPayrollRuleSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Rubrique invalide : code (10 lettres ou chiffres au plus) et libellé obligatoires.', issues: parsed.error.flatten() })
      }
      const body = parsed.data
      // Le moteur ne lit que les montants saisis chaque mois : une formule, un
      // taux ou une cotisation seraient enregistrés sans jamais être appliqués.
      const formula = body.formula?.trim() || `VAR:C_${body.code.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
      const variable = VARIABLE_FORMULA_RE.exec(formula)?.[1]
      if (body.rate != null || !variable || !isCustomVariable(variable) || (body.type !== 'earning' && body.type !== 'deduction')) {
        return reply.status(400).send({ error: RULE_FORMULA_ERROR })
      }
      if (/^[1-6]\d{3}$/.test(body.code)) {
        return reply.status(400).send({ error: 'Les codes 1000 à 6999 sont réservés aux rubriques standard. Choisissez un autre code, par exemple P01.' })
      }
      try {
        const taken = await pool.query(
          `SELECT 1 FROM "${schema}".payroll_rules WHERE lower(code) = lower($1) OR formula = $2 LIMIT 1`, [body.code, formula])
        if (taken.rows.length) return reply.status(409).send({ error: `Une rubrique porte déjà le code ${body.code}.` })
        const res = await pool.query<{ id: string }>(`
          INSERT INTO "${schema}".payroll_rules
            (code, label, type, formula, "order", is_active, subject_social, subject_tax)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *, label AS name
        `, [body.code, body.name, body.type, formula,
            body.order ?? 99, body.is_active ?? true,
            body.subject_social ?? null, body.subject_tax ?? null])
        const created = res.rows[0]
        // OWASP A09 — création règle de paie = action critique (taux cotisation)
        auditLogSettings(
          schema, request.user.sub, 'settings.payroll_rule_created',
          created?.id ?? null,
          { code: body.code, type: body.type, rate: body.rate, name: body.name },
          request.ip ?? null,
        )
        return reply.status(201).send({ data: created })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PATCH /settings/payroll-rules/:id
  fastify.patch('/payroll-rules/:id', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      // OWASP A03 — UUID validation
      if (!UUID_RE.test(id)) return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      // OWASP A03 — Zod stricte (rate borné, refus champs inconnus)
      const parsed = patchPayrollRuleSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const body = parsed.data
      // Indexation par clé dynamique, pour la boucle de mappage ci-dessous
      // uniquement. Zod vient de valider la forme : ce cast ne sert qu'à
      // l'accès par chaîne, et surtout il ne REMPLACE plus `body`, qui garde
      // donc les types inférés (`body.rate` reste un `number`).
      const champs = body as Record<string, unknown>
      if (body.rate != null || body.formula !== undefined) return reply.status(400).send({ error: RULE_FORMULA_ERROR })
      // Mappe le modèle API (name) vers les colonnes réelles (label).
      // ceiling_type/description ne sont pas stockés (colonnes absentes).
      const colMap: Record<string, string> = {
        name: 'label', is_active: 'is_active', order: '"order"',
        subject_social: 'subject_social', subject_tax: 'subject_tax',
      }
      const updates: string[] = []
      const values: unknown[] = []
      const changedFields: Record<string, unknown> = {}
      for (const [f, col] of Object.entries(colMap)) {
        if (f in champs) {
          updates.push(`${col} = $${values.length + 1}`)
          values.push(champs[f])
          changedFields[f] = champs[f]
        }
      }
      if (!updates.length) return reply.status(400).send({ error: 'Aucun champ' })
      values.push(id)
      try {
        if (body.is_active === false && await ruleHasPendingAmounts(schema, id)) {
          return reply.status(409).send({ error: RULE_IN_USE_ERROR })
        }
        const res = await pool.query(
          `UPDATE "${schema}".payroll_rules SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING *, label AS name`, values
        )
        // OWASP A09 — traçabilité modification règle paie (modif rate = impact direct cotisations)
        auditLogSettings(
          schema, request.user.sub, 'settings.payroll_rule_updated',
          id,
          { modifiedFields: Object.keys(changedFields), changes: changedFields },
          request.ip ?? null,
        )
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // DELETE /settings/payroll-rules/:id
  fastify.delete('/payroll-rules/:id', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      try {
        if (await ruleHasPendingAmounts(schema, id)) return reply.status(409).send({ error: RULE_IN_USE_ERROR })
        const del = await pool.query(`DELETE FROM "${schema}".payroll_rules WHERE id = $1`, [id])
        if (del.rowCount === 0) return reply.status(404).send({ error: 'Rubrique introuvable' })
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /settings/legal-entities
  fastify.get('/legal-entities', {
    preHandler: [fastify.authorize('admin','hr_manager','hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureMigrated(schema)
      try {
        const res = await pool.query(`
          SELECT le.*,
                 -- Chaîne AAAA-MM-JJ (le dernier champ homonyme l'emporte sur le.*) :
                 -- un objet Date serait sérialisé en UTC et reculerait d'un jour
                 -- hors fuseau UTC à chaque enregistrement du formulaire.
                 TO_CHAR(le.cnps_affiliation_date, 'YYYY-MM-DD') AS cnps_affiliation_date,
                 COUNT(e.id)::int AS employees_count
          FROM "${schema}".legal_entities le
          LEFT JOIN "${schema}".employees e ON e.legal_entity_id = le.id AND e.is_active = true AND e.deleted_at IS NULL
          GROUP BY le.id ORDER BY le.name
        `)
        return reply.send({ data: res.rows.map(withHeadOffice) })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /settings/legal-entities
  fastify.post('/legal-entities', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureMigrated(schema)
      // OWASP A03 + A04 — Zod (at_rate borné 0.02-0.05, name max 200, regex CNPS/DGI/RCCM)
      const parsed = createLegalEntitySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const body = parsed.data
      try {
        if (body.raf_user_id && !(await isValidRaf(schema, body.raf_user_id))) {
          return reply.status(400).send({ error: RAF_INVALID })
        }
        const atErr = atRateError(body.at_rate ?? 0.02, body.legislation_pack_code, body.country_code)
        if (atErr) return reply.status(400).send({ error: atErr })
        // Une seule instruction = une seule transaction : la filiale et son
        // sous-groupe « RH Filiale <nom> » (habilitations) naissent ensemble. Le
        // siège social n'a pas de sous-groupe propre (couvert par « RH Siège »).
        // Renommer la filiale ne renomme pas le sous-groupe.
        const res = await pool.query<{ id: string; _hab_group_ok?: boolean }>(`
          WITH ins AS (
            INSERT INTO "${schema}".legal_entities
              (name, rccm, cnps_number, dgi_number, address, city, legal_form,
               collective_agreement, at_rate, country_code, legislation_pack_code, raf_user_id,
               is_head_office, cnps_affiliation_date)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$16) RETURNING *
          ), sg AS (
            INSERT INTO "${schema}".hab_subgroups (group_id, name, kind, legal_entity_id)
            SELECT g.id, left($15 || ins.name, 150), 'entity', ins.id
              FROM ins CROSS JOIN "${schema}".hab_groups g
             WHERE g.name = $14 AND ins.is_head_office = false
            ON CONFLICT (legal_entity_id) DO NOTHING
          )
          SELECT ins.*, EXISTS (SELECT 1 FROM "${schema}".hab_groups WHERE name = $14) AS _hab_group_ok
            FROM ins
        `, [body.name, body.rccm ?? null, body.cnps_number ?? null, body.dgi_number ?? null,
            body.address ?? null, body.city ?? 'Abidjan', body.legal_form ?? 'SARL',
            body.collective_agreement ?? null, body.at_rate ?? 0.02,
            body.country_code ?? 'CIV', body.legislation_pack_code ?? null, body.raf_user_id ?? null,
            body.isHeadOffice ?? false, HAB_GROUP_NAME, HAB_FILIALE_PREFIX, body.cnps_affiliation_date ?? null])
        const { _hab_group_ok: habGroupOk, ...created } = res.rows[0] ?? ({} as { id?: string; _hab_group_ok?: boolean })
        if (habGroupOk === false) {
          // Groupe racine absent ou renommé : la filiale est créée SANS sous-groupe
          // (rattrapé au prochain démarrage par ensureHabilitationStructure).
          fastify.log.error({ schema }, `habilitations : groupe « ${HAB_GROUP_NAME} » introuvable, sous-groupe de filiale non créé`)
        }
        // Déclarer une filiale active le workflow paie multi-filiales du tenant :
        // sinon le lien « Paie multi-filiales » (qui porte l'initiation du draft)
        // reste masqué dans la sidebar (conditionné à tenantConfig.hasSubsidiaries).
        // Seulement à partir de la 2e entité : la PREMIÈRE est l'entreprise elle-même
        // (« Renseigner l'entité » d'un tenant mono-entité), qui doit garder sa paie simple.
        // Idempotent (ne réécrit que si false), non bloquant — un échec de cette
        // mise à jour secondaire ne doit jamais faire échouer la création.
        try {
          await pool.query(
            `UPDATE platform.tenants
                SET has_subsidiaries = true, payroll_mode = 'multi_country', updated_at = now()
              WHERE schema_name = $1 AND has_subsidiaries = false
                AND (SELECT count(*) FROM "${schema}".legal_entities) >= 2`,
            [schema],
          )
        } catch { /* non bloquant */ }
        // OWASP A09 — création d'entité légale = action critique (numéros CNPS/DGI officiels)
        auditLogSettings(
          schema, request.user.sub, 'settings.legal_entity_created',
          created.id ?? null,
          { name: body.name, cnpsNumber: body.cnps_number, dgiNumber: body.dgi_number, atRate: body.at_rate,
            isHeadOffice: body.isHeadOffice ?? false },
          request.ip ?? null,
        )
        return reply.status(201).send({ data: created.id ? withHeadOffice(created) : undefined })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PATCH /settings/legal-entities/:id
  fastify.patch('/legal-entities/:id', {
    preHandler: [fastify.authorize('admin')],
    config: SETTINGS_WRITE_RATE_LIMIT,
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureMigrated(schema)
      const { id } = request.params as { id: string }
      // OWASP A03 — UUID validation
      if (!UUID_RE.test(id)) return reply.status(400).send({ error: 'id invalide (UUID requis)' })
      // OWASP A03 + A04 — Zod (at_rate borné, regex CNPS/DGI/RCCM)
      const parsed = patchLegalEntitySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation', issues: parsed.error.flatten() })
      }
      const body = parsed.data as Record<string, unknown>
      // isHeadOffice (camelCase API) -> colonne is_head_office.
      if ('isHeadOffice' in body) { body.is_head_office = body.isHeadOffice; delete body.isHeadOffice }
      const allowed = ['name','rccm','cnps_number','cnps_affiliation_date','dgi_number','address','city',
        'legal_form','collective_agreement','at_rate','country_code','legislation_pack_code','is_active',
        'raf_user_id','is_head_office']
      const updates: string[] = []
      const values: unknown[] = []
      const changedFields: Record<string, unknown> = {}
      for (const f of allowed) {
        if (f in body) {
          updates.push(`${f} = $${values.length + 1}`)
          values.push(body[f])
          changedFields[f] = body[f]
        }
      }
      if (!updates.length) return reply.status(400).send({ error: 'Aucun champ' })
      updates.push(`updated_at = now()`)
      values.push(id)
      try {
        if (typeof body.raf_user_id === 'string' && !(await isValidRaf(schema, body.raf_user_id))) {
          return reply.status(400).send({ error: RAF_INVALID })
        }
        if (typeof body.at_rate === 'number') {
          let packCode = body.legislation_pack_code as string | null | undefined
          let country = body.country_code as string | null | undefined
          if (packCode === undefined && country === undefined) {
            const cur = await pool.query<{ legislation_pack_code: string | null; country_code: string | null }>(
              `SELECT legislation_pack_code, country_code FROM "${schema}".legal_entities WHERE id = $1`, [id])
            packCode = cur.rows[0]?.legislation_pack_code
            country = cur.rows[0]?.country_code
          }
          const atErr = atRateError(body.at_rate, packCode, country)
          if (atErr) return reply.status(400).send({ error: atErr })
        }
        const res = await pool.query(
          `UPDATE "${schema}".legal_entities SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING *`, values
        )
        // OWASP A09 — traçabilité modifications entité légale
        auditLogSettings(
          schema, request.user.sub, 'settings.legal_entity_updated',
          id,
          { modifiedFields: Object.keys(changedFields), changes: changedFields },
          request.ip ?? null,
        )
        return reply.send({ data: res.rows[0] ? withHeadOffice(res.rows[0]) : res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // DELETE /settings/legal-entities/:id
  fastify.delete('/legal-entities/:id', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      try {
        const check = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM "${schema}".employees WHERE legal_entity_id = $1 AND is_active = true`, [id]
        )
        if ((check.rows[0]?.cnt ?? 0) > 0) {
          return reply.status(409).send({ error: 'Cette entité a des employés actifs' })
        }
        const del = await pool.query(`DELETE FROM "${schema}".legal_entities WHERE id = $1`, [id])
        if (del.rowCount === 0) return reply.status(404).send({ error: 'Entité juridique introuvable' })
        return reply.send({ success: true })
      } catch (err) {
        // FK disa_records → legal_entities (ON DELETE RESTRICT) : une DISA est une
        // pièce légale, la filiale qui en porte une n'est pas supprimable.
        if ((err as { code?: string }).code === '23503') {
          return reply.status(409).send({ error: 'Cette entité porte des déclarations (DISA) — désactivez-la plutôt que de la supprimer' })
        }
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /settings/workflow
  fastify.get('/workflow', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const res = await pool.query(`SELECT * FROM "${schema}".workflow_configs ORDER BY module`)
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /settings/workflow/hr-team — membres de l'équipe RH (choix du valideur désigné)
  fastify.get('/workflow/hr-team', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const res = await pool.query(
          `SELECT id, first_name, last_name, email, role FROM "${schema}".users
            WHERE role IN ('admin','hr_manager','hr_officer') AND COALESCE(is_active, true)
            ORDER BY last_name, first_name`,
        )
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /settings/workflow/unlinked-managers — responsables hiérarchiques
  // (manager_id d'au moins un salarié actif) SANS compte utilisateur actif lié :
  // leurs validations N+1 resteraient bloquées. Lien explicite users.employee_id
  // ou, à défaut, repli historique par email.
  fastify.get('/workflow/unlinked-managers', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const res = await pool.query(
          `SELECT m.id, m.first_name, m.last_name, m.email, count(e.id)::int AS reports_count
             FROM "${schema}".employees m
             JOIN "${schema}".employees e ON e.manager_id = m.id AND e.deleted_at IS NULL
            WHERE m.deleted_at IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM "${schema}".users u
                 WHERE COALESCE(u.is_active, true)
                   AND (u.employee_id = m.id
                        OR (u.employee_id IS NULL AND m.email IS NOT NULL AND lower(u.email) = lower(m.email))))
            GROUP BY m.id, m.first_name, m.last_name, m.email
            ORDER BY m.last_name, m.first_name
            LIMIT 200`,
        )
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PATCH /settings/workflow
  fastify.patch('/workflow', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      // OWASP A03 — le corps DOIT être un tableau de configs ; sans validation un
      // corps non-itérable (objet) faisait planter le for...of → 500. → 400 propre.
      // Circuit N+1 … N+n → RH (absences, notes de frais) : niveaux hiérarchiques,
      // échéances (SLA), valideur RH désigné, délai de prévenance des absences.
      const circuitSchema = z.object({
        managerSlaDays:    z.number().int().min(1).max(30).optional(),
        hrSlaDays:         z.number().int().min(1).max(30).optional(),
        hrValidatorUserId: z.guid().nullable().optional(),
        notice: z.object({
          enabled:         z.boolean().optional(),
          typeCodes:       z.array(z.string().min(1).max(30)).max(50).optional(),
          shortMinDays:    z.number().int().min(1).max(365).optional(),
          shortMaxDays:    z.number().int().min(1).max(365).optional(),
          shortNoticeDays: z.number().int().min(0).max(365).optional(),
          longNoticeDays:  z.number().int().min(0).max(365).optional(),
        }).strict().optional(),
        // Clôture de paie : valideur nominatif par niveau (index = niveau - 1),
        // libellé de fonction et échéance (SLA) au-delà de laquelle l'équipe RH
        // prend la main. Réservé au module `payroll` (contrôlé plus bas).
        validators: z.array(z.object({
          userId:        z.guid().nullable(),
          functionLabel: z.string().trim().max(80).nullable().optional(),
          slaDays:       z.number().int().min(1).max(30).optional(),
        }).strict()).max(5).optional(),
      }).strict()
      const workflowSchema = z.array(z.object({
        module:       z.string().min(1).max(50),
        levels_count: z.number().int().min(1).max(10),
        config:       circuitSchema.optional(),
      })).max(50)
      const parsed = workflowSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Configuration workflow invalide', issues: parsed.error.flatten() })
      }
      const configs = parsed.data
      try {
        // Le valideur RH désigné doit être un membre de l'équipe RH du tenant.
        for (const cfg of configs) {
          const validator = cfg.config?.hrValidatorUserId
          if (validator) {
            const u = await pool.query(
              `SELECT 1 FROM "${schema}".users WHERE id = $1 AND role IN ('admin','hr_manager','hr_officer') LIMIT 1`,
              [validator],
            )
            if (!u.rows[0]) {
              return reply.status(400).send({ error: 'Le valideur RH désigné doit être un membre de l\'équipe RH (admin, RH manager ou gestionnaire RH).' })
            }
          }
          // Valideurs nominatifs de la paie : membres ACTIFS de l'équipe RH du
          // tenant (OWASP A01 — jamais un id d'un autre tenant), tous distincts
          // (un approbateur ne valide jamais deux niveaux).
          const validators = cfg.config?.validators
          if (validators) {
            if (cfg.module !== 'payroll') {
              return reply.status(400).send({ error: 'Les valideurs nominatifs ne se paramètrent que pour la clôture de paie.' })
            }
            if (validators.length > cfg.levels_count) {
              return reply.status(400).send({ error: 'Plus de valideurs désignés que de niveaux de validation : retirez les niveaux en trop.' })
            }
            const ids = validators.map(v => v.userId).filter((x): x is string => !!x)
            if (new Set(ids).size !== ids.length) {
              return reply.status(400).send({ error: 'Une même personne ne peut pas être désignée à deux niveaux de validation de la paie.' })
            }
            if (ids.length > 0) {
              const found = await pool.query<{ id: string }>(
                `SELECT id FROM "${schema}".users
                  WHERE id::text = ANY($1::text[]) AND role IN ('admin','hr_manager','hr_officer') AND COALESCE(is_active, true)`,
                [ids],
              )
              if ((found.rows ?? []).length !== ids.length) {
                return reply.status(400).send({ error: 'Chaque valideur de la paie doit être un membre actif de l\'équipe RH (administrateur, responsable RH ou gestionnaire RH).' })
              }
            }
          }
        }
        for (const cfg of configs) {
          await pool.query(`
            INSERT INTO "${schema}".workflow_configs (module, levels_count, config)
            VALUES ($1,$2,$3::jsonb)
            ON CONFLICT (module) DO UPDATE SET levels_count = EXCLUDED.levels_count,
              config = COALESCE("${schema}".workflow_configs.config, '{}'::jsonb) || EXCLUDED.config,
              updated_at = now()
          `, [cfg.module, cfg.levels_count, JSON.stringify(cfg.config ?? {})])
        }
        const res = await pool.query(`SELECT * FROM "${schema}".workflow_configs ORDER BY module`)
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // OWASP A04 — éléments variables de paie : montants qui alimentent directement
  // le moteur de paie et in fine les virements Mobile Money réels. RBAC restreint
  // à admin/hr_manager (aligné sur DELETE ci-dessous ; hr_officer n'a pas la main
  // sur la paie — cf. matrice RBAC nexusrh_ci/CLAUDE.md) + validation Zod stricte
  // bornée (montant plafonné, format mois/rule_code contraint).
  const VARIABLE_ELEMENT_AMOUNT_MIN = -100_000_000 // FCFA — plafond défensif (~100M, bien au-delà d'un salaire CI réaliste)
  const VARIABLE_ELEMENT_AMOUNT_MAX = 100_000_000
  const variableElementSchema = z.object({
    employee_id: z.guid(),
    rule_code:   z.string().min(1).max(30).regex(/^[A-Z0-9_]+$/, 'Code rubrique invalide (majuscules/chiffres/_)'),
    month:       z.string().regex(/^\d{4}-\d{2}$/, 'Format mois invalide (YYYY-MM)'),
    amount:      z.number().int().min(VARIABLE_ELEMENT_AMOUNT_MIN).max(VARIABLE_ELEMENT_AMOUNT_MAX),
    description: z.string().max(500).optional(),
  }).strict()

  // GET /settings/variable-elements
  fastify.get('/variable-elements', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureMigrated(schema)
      const { month } = request.query as { month?: string }
      try {
        // Périmètre filiale : un RH borné à une filiale ne voit que SES salariés
        // (sinon il lirait les primes de toute l'entreprise — IDOR).
        const scope = await requestHrScope(request, 'e')
        const res = await pool.query(`
          SELECT ve.*, e.first_name, e.last_name, e.employee_number AS registration_number
          FROM "${schema}".variable_elements ve
          JOIN "${schema}".employees e ON e.id = ve.employee_id
          WHERE ($1::text IS NULL OR ve.month = $1) AND ${scope}
          ORDER BY e.last_name, e.first_name, ve.rule_code
        `, [month || null])
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /settings/variable-elements
  fastify.post('/variable-elements', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const parsed = variableElementSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Élément variable invalide', issues: parsed.error.flatten() })
      }
      const body = parsed.data
      if (isSelfAction(request, body.employee_id)) return reply.status(403).send({ error: SELF_ACTION_ERROR })
      try {
        // Un code que le moteur ne lit pas serait accepté puis jamais payé.
        if (!PAYROLL_VARIABLE_CODES.has(body.rule_code)) {
          const custom = (await loadCustomVariables(pool, schema)).map(v => v.code)
          if (!custom.includes(body.rule_code)) {
            return reply.status(400).send({
              error: `Rubrique « ${body.rule_code} » inconnue du calcul de paie. Codes acceptés : ${[...PAYROLL_VARIABLE_CODES, ...custom].join(', ')}.`,
            })
          }
        }
        // Périmètre filiale : pas d'élément variable sur un salarié hors
        // périmètre (404, jamais 403 : le 403 révélerait son existence).
        if (!(await employeeInHrScope(schema, body.employee_id, await requestHrScope(request, 'e')))) {
          return reply.status(404).send({ error: 'Employé introuvable' })
        }
        // Le moteur de paie lit les éléments variables par period_id (colonne
        // NOT NULL) : on résout la période depuis le mois. Sans période ouverte
        // pour ce mois → 400 clair (au lieu d'un 500 NOT NULL).
        const per = await pool.query<{ id: string; status?: string }>(
          `SELECT id, status FROM "${schema}".pay_periods WHERE month = $1 LIMIT 1`, [body.month],
        )
        const status = per.rows[0]?.status
        if (status === 'closed' || status === 'pending_validation') {
          return reply.status(409).send({ error: 'La clôture de ce mois est déjà lancée : ce montant ne serait pas payé.' })
        }
        const periodId = per.rows[0]?.id
        if (!periodId) {
          return reply.status(400).send({ error: `Aucune période de paie pour le mois ${body.month}. Créez d'abord la période.` })
        }
        const res = await pool.query(`
          INSERT INTO "${schema}".variable_elements
            (employee_id, period_id, rule_code, amount, month, description)
          VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (employee_id, rule_code, month)
            DO UPDATE SET amount = EXCLUDED.amount, description = EXCLUDED.description, period_id = EXCLUDED.period_id
          RETURNING *
        `, [body.employee_id, periodId, body.rule_code, body.amount, body.month, body.description || null])
        return reply.status(201).send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // DELETE /settings/variable-elements/:id
  fastify.delete('/variable-elements/:id', {
    preHandler: [fastify.authorize('admin','hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!UUID_RE.test(id)) return reply.status(400).send({ error: 'Identifiant invalide' })
      try {
        // Garde « propre dossier » ET périmètre filiale : on retrouve le
        // salarié visé avant de supprimer, borné au périmètre — un élément
        // d'une autre filiale est donc introuvable (404), et le DELETE porte
        // le même périmètre pour qu'aucune course ne le contourne.
        const scope = await requestEmployeeScope(request, 'variable_elements.employee_id')
        const target = await pool.query<{ employee_id: string }>(
          `SELECT employee_id FROM "${schema}".variable_elements WHERE id = $1 AND ${scope}`, [id])
        const targetEmp = target.rows[0]?.employee_id
        if (!targetEmp) return reply.status(404).send({ error: 'Élément variable introuvable' })
        if (isSelfAction(request, targetEmp)) {
          return reply.status(403).send({ error: SELF_ACTION_ERROR })
        }
        await pool.query(`DELETE FROM "${schema}".variable_elements WHERE id = $1 AND ${scope}`, [id])
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // DELETE /settings/users/:id
  fastify.delete('/users/:id', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (id === request.user.sub) return reply.status(400).send({ error: 'Impossible de supprimer votre propre compte' })
      try {
        const del = await pool.query(`DELETE FROM "${schema}".users WHERE id = $1`, [id])
        if (del.rowCount === 0) return reply.status(404).send({ error: 'Utilisateur introuvable' })
        // OWASP A01 — un compte supprimé garderait sinon un accès valide via
        // son JWT (jusqu'à 7j) et pourrait même le renouveler via /auth/refresh
        // tant que le token n'a pas expiré. cf. plugins/auth.ts (token-epoch).
        try { await setTokenEpoch(id) } catch { /* fail-open : Redis indisponible */ }
        return reply.send({ success: true })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /settings/users/:id/reset-password — réinitialise le mot de passe et renvoie l'email
  fastify.post('/users/:id/reset-password', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      const tenantId = request.user.tenantId
      try {
        const userRes = await pool.query(
          `SELECT email, first_name, last_name FROM "${schema}".users WHERE id = $1 LIMIT 1`, [id]
        )
        const user = userRes.rows[0] as { email: string; first_name: string; last_name: string } | undefined
        if (!user) return reply.status(404).send({ error: 'Utilisateur introuvable' })

        const tempPassword = generateTempPassword()
        const hash = await bcrypt.hash(tempPassword, 12)
        await pool.query(
          `UPDATE "${schema}".users SET password_hash = $1, last_login_at = NULL, updated_at = now() WHERE id = $2`,
          [hash, id]
        )

        // Essayer d'envoyer l'email (non bloquant ET borné — cf. POST /users)
        let emailSent = false
        if (tenantId) {
          try {
            const mail = await loadTenantMail(tenantId)
            const sending = sendEmployeeWelcomeEmail({
              to: user.email,
              firstName: user.first_name,
              lastName: user.last_name,
              tenantName: mail.name,
              primaryColor: mail.primaryColor,
              loginUrl: config.appUrl ?? 'http://localhost:3001',
              tempPassword,
              from: mail.from,
              replyTo: mail.from,
              smtp: mail.smtp,
            })
            sending.catch((emailErr) => fastify.log.warn({ emailErr }, 'reset-password email failed'))
            emailSent = (await waitAtMost(sending, EMAIL_WAIT_MS)) !== EMAIL_TIMED_OUT
          } catch (emailErr) {
            fastify.log.warn({ emailErr }, 'reset-password email failed')
          }
        }

        return reply.send({ tempPassword, emailSent })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /settings/users/:id/reset-mfa — révoque le MFA d'un utilisateur.
  // OWASP A07 — la politique MFA peut être rendue obligatoire (mfa_required_tenant_users) :
  // un utilisateur qui perd à la fois son authenticator ET ses codes de secours est
  // sinon bloqué sans recours (hors intervention DB). Admin only, comme reset-password.
  fastify.post('/users/:id/reset-mfa', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      try {
        const userRes = await pool.query(
          `SELECT id FROM "${schema}".users WHERE id = $1 LIMIT 1`, [id]
        )
        if (!userRes.rows[0]) return reply.status(404).send({ error: 'Utilisateur introuvable' })

        await pool.query(
          `UPDATE "${schema}".users SET mfa_enabled = false, mfa_secret = NULL, updated_at = now() WHERE id = $1`,
          [id]
        )

        // Purge des codes de secours existants : table mfa_backup_codes, distincte
        // de "users" (cf. auth-mfa.routes.ts /mfa/disable, même logique). Best-effort :
        // certains tenants anciens n'ont pas encore cette table lazy-migrée.
        try {
          await pool.query(`DELETE FROM "${schema}".mfa_backup_codes WHERE user_id = $1`, [id])
        } catch { /* table pas encore migrée pour ce tenant : non bloquant */ }

        // OWASP A01 — une session déjà authentifiée (MFA déjà validé) garderait
        // sinon un accès jusqu'à expiration du JWT (7j) malgré la révocation MFA.
        try { await setTokenEpoch(id) } catch { /* fail-open : Redis indisponible */ }

        auditLogSettings(schema, request.user.sub, 'user.mfa_reset', id, {}, request.ip)

        return reply.send({ data: { id, mfaReset: true } })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── GET /settings/import/users-status ──────────────────────────────────────
  // Même critère que generate-users : un compte quel que soit son rôle.
  fastify.get('/import/users-status', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      try {
        const res = await pool.query(`
          SELECT COUNT(*) AS total_employees,
            COUNT(*) FILTER (
              WHERE EXISTS (SELECT 1 FROM "${schema}".users u WHERE u.email = e.email)
            ) AS total_users
          FROM "${schema}".employees e WHERE e.is_active = true AND e.email IS NOT NULL AND e.email != ''
        `)
        const total = parseInt(res.rows[0]?.total_employees ?? '0')
        const withAccount = parseInt(res.rows[0]?.total_users ?? '0')
        return reply.send({ data: { totalEmployees: total, withAccount, withoutAccount: total - withAccount } })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── POST /settings/import/generate-users ────────────────────────────────────
  fastify.post('/import/generate-users', {
    preHandler: [fastify.authorize('admin')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const tenantId = request.user.tenantId
      if (!tenantId) return reply.status(403).send({ error: 'Accès interdit' })

      try {
        // Récupérer infos tenant pour l'email
        const mail = await loadTenantMail(tenantId)
        const tenantName = mail.name
        const primaryColor = mail.primaryColor
        const loginUrl = config.appUrl ?? 'http://localhost:3001'
        // Expéditeur + SMTP propre au tenant (repli plateforme si absent).
        const from = mail.from
        const tenantSmtp = mail.smtp

        // Employés actifs sans compte utilisateur
        const empRes = await pool.query(`
          SELECT e.id, e.first_name, e.last_name, e.email
          FROM "${schema}".employees e
          WHERE e.is_active = true
            AND e.email IS NOT NULL AND e.email != ''
            AND NOT EXISTS (SELECT 1 FROM "${schema}".users u WHERE u.email = e.email)
          ORDER BY e.last_name, e.first_name
        `)
        const employees = empRes.rows as Array<{ id: string; first_name: string; last_name: string; email: string }>

        if (employees.length === 0) {
          return reply.send({ created: 0, emailSent: 0, emailFailed: 0, skipped: 0,
            message: 'Tous les employés actifs ont déjà un compte.' })
        }

        let created = 0
        let emailSent = 0
        let emailFailed = 0
        let emailError: string | null = null
        const BATCH_SIZE = 20

        for (let i = 0; i < employees.length; i += BATCH_SIZE) {
          const batch = employees.slice(i, i + BATCH_SIZE)

          // Générer et insérer les comptes en une seule transaction par batch
          const emailJobs: Array<{ emp: typeof batch[0]; tempPassword: string }> = []

          for (const emp of batch) {
            const tempPassword = generateTempPassword()
            const passwordHash = await bcrypt.hash(tempPassword, 12)
            try {
              await pool.query(`
                INSERT INTO "${schema}".users (email, password_hash, first_name, last_name, role, is_active, employee_id)
                VALUES ($1,$2,$3,$4,'employee',true,$5)
                ON CONFLICT (email) DO NOTHING
              `, [emp.email, passwordHash, emp.first_name, emp.last_name, emp.id])
              created++
              emailJobs.push({ emp, tempPassword })
            } catch {
              // doublon ou erreur → skip
            }
          }

          // Envoyer les emails du batch en parallèle
          const results = await Promise.allSettled(
            emailJobs.map(({ emp, tempPassword }) =>
              sendEmployeeWelcomeEmail({
                to: emp.email,
                firstName: emp.first_name,
                lastName: emp.last_name,
                tenantName,
                primaryColor,
                loginUrl,
                tempPassword,
                from,
                replyTo: from,
                smtp: tenantSmtp,
              })
            )
          )
          emailSent += results.filter(r => r.status === 'fulfilled').length
          const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[]
          emailFailed += rejected.length
          if (rejected.length > 0) {
            const first = rejected[0]
            const msg = first ? ((first.reason as Error | undefined)?.message ?? 'Erreur SMTP inconnue') : 'Erreur SMTP inconnue'
            fastify.log.error({ smtpError: msg }, 'Email batch failed')
            if (!emailError) emailError = msg
          }

          // Pause courte entre batches pour ne pas saturer le SMTP
          if (i + BATCH_SIZE < employees.length) {
            await new Promise(r => setTimeout(r, 300))
          }
        }

        return reply.send({
          created,
          emailSent,
          emailFailed,
          emailError,
          skipped: employees.length - created,
          total: employees.length,
        })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur lors de la génération des accès' })
      }
    },
  })

  // ── POST /settings/import/parse ─────────────────────────────────────────────
  //
  // Convertit un classeur Excel déposé en `{ headers, rows }` — exactement ce
  // qu'un CSV produit côté navigateur. Cette route ne CRÉE rien : elle lit, et
  // le client renvoie ensuite le résultat à POST /import/:type, qui garde sa
  // liste blanche, sa validation et sa piste d'audit.
  //
  // Pourquoi ici et pas dans le navigateur : lire un .xlsx y imposerait une
  // bibliothèque entière dans le bundle, alors que le serveur en a déjà une.
  // Pourquoi une route de LECTURE séparée plutôt qu'un upload vers l'import :
  // le chemin d'écriture n'a pas à apprendre un second format d'entrée.
  fastify.post('/import/parse', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    config: IMPORT_RATE_LIMIT,
    schema: { tags: ['settings'], summary: 'Lire un classeur Excel de reprise (ne crée rien)' },
    handler: async (request, reply) => {
      const file = await request.file()
      if (!file) return reply.status(400).send({ error: 'Aucun fichier reçu.' })
      const buf = await file.toBuffer()
      // OWASP A08 — analyse antivirale (désactivée si CLAMAV_HOST absent).
      const av = await scanBuffer(buf)
      if (!av.clean) return reply.status(400).send({ error: scanRejectionMessage(av) })
      try {
        // Le fichier n'est JAMAIS conservé : on en extrait les cellules, on
        // jette les octets.
        const table = await lireClasseurImport(buf)
        reply.header('Cache-Control', 'no-store')
        return reply.send({ data: table })
      } catch (err) {
        if (err instanceof WorkbookRejectedError) return reply.status(400).send({ error: err.message })
        request.log.error({ err }, 'Lecture du classeur de reprise impossible')
        return reply.status(400).send({ error: "Classeur illisible. Vérifiez qu'il s'agit bien d'un .xlsx." })
      }
    },
  })

  // ── POST /settings/import/:type ─────────────────────────────────────────────
  fastify.post('/import/:type', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    config: IMPORT_RATE_LIMIT,
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { type } = request.params as { type: string }
      // OWASP A03 — whitelist du type d'import (refus de "users", "tokens", etc.)
      if (!(IMPORT_TYPES as readonly string[]).includes(type)) {
        return reply.status(400).send({ error: `Type d'import invalide (autorisés : ${IMPORT_TYPES.join(', ')})` })
      }
      // OWASP A03 + A04 — Zod (cap 50 colonnes × 10 000 lignes pour éviter
      // DoS memory + traitement O(headers × rows))
      const parsed = importBodySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(413).send({
          error: `Fichier vide ou trop volumineux (max ${IMPORT_MAX_HEADERS} colonnes × ${IMPORT_MAX_ROWS} lignes)`,
          issues: parsed.error.flatten(),
        })
      }
      const { headers, rows } = parsed.data

      const idx = (col: string) => headers.indexOf(col)
      const get = (row: string[], col: string) => row[idx(col)]?.trim() ?? ''
      const toDate = (v: string) => {
        if (!v) return null
        // DD/MM/YYYY → YYYY-MM-DD
        const m = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
        if (m) { const [, d, mo, y] = m; if (d && mo && y) return `${y}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}` }
        return v // déjà au bon format
      }

      let inserted = 0
      let skipped = 0
      const errors: string[] = []

      try {
        if (type === 'employees') {
          // SMIG du pays du tenant, lu une seule fois et seulement si une ligne
          // n'a pas de salaire exploitable.
          // Mémoïse la PROMESSE (pas la valeur) : le SMIG n'est lu qu'une fois,
          // sans fenêtre entre le test et l'affectation — même si plusieurs
          // lignes le demandaient en parallèle (require-atomic-updates).
          let defaultSalaryPromise: Promise<number> | null = null
          const salaryOrSmig = async (raw: string): Promise<number> => {
            const v = parseInt(raw)
            return v || minimumWage()
          }
          const minimumWage = (): Promise<number> => {
            if (!defaultSalaryPromise) defaultSalaryPromise = tenantDefaultSmig(schema)
            return defaultSalaryPromise
          }
          // Services cités par le fichier mais absents de l'entreprise : créés à
          // la volée et annoncés (sinon la colonne serait perdue sans un mot).
          const departmentIds = new Map<string, string>()
          const createdDepartments: string[] = []
          const departmentIdFor = async (name: string): Promise<string | null> => {
            const key = name.toLowerCase()
            const known = departmentIds.get(key)
            if (known) return known
            const found = await pool.query<{ id: string }>(
              `SELECT id FROM "${schema}".departments WHERE lower(name) = $1 LIMIT 1`, [key])
            let id = found.rows[0]?.id
            if (!id) {
              const created = await pool.query<{ id: string }>(
                `INSERT INTO "${schema}".departments (name) VALUES ($1) RETURNING id`, [name])
              id = created.rows[0]?.id
              if (id) createdDepartments.push(name)
            }
            if (!id) return null
            departmentIds.set(key, id)
            return id
          }
          // Catégorie : un libellé exact de la grille est rattaché à sa clé
          // (grille lue une fois, seulement si le fichier porte des catégories).
          const categoryGrid = rows.some(r => get(r, 'categorie') !== '')
            ? (await loadTenantCategorySettings(pool, schema)).grid : []
          // Pas de salarié sans hiérarchie : colonne « email_responsable »
          // (email d'un salarié déjà en base OU d'une ligne PRÉCÉDENTE du
          // fichier). Seul le sommet (aucun salarié sans responsable en base)
          // peut être importé sans responsable. Une fiche existante déjà
          // rattachée garde son responsable si la colonne est vide.
          const managerCol = idx('email_responsable') >= 0 ? 'email_responsable' : 'responsable_email'
          const existingRes = await pool.query<{ email: string; id: string; manager_id: string | null }>(
            `SELECT lower(email) AS email, id, manager_id FROM "${schema}".employees
              WHERE email IS NOT NULL AND deleted_at IS NULL AND is_active = true`,
          )
          const existing = new Map(existingRes.rows.map((r) => [r.email, { id: r.id, hasManager: r.manager_id !== null }]))
          const plan = planImportHierarchy(
            rows.map((row, i) => ({ line: i + 2, email: get(row, 'email'), managerEmail: get(row, managerCol) || null }))
              .filter((r) => r.email),
            existing,
            (await findApex(pool, schema)) !== null,
          )
          const idByEmail = new Map(existingRes.rows.map((r) => [r.email, r.id]))
          // Carte salarié → responsable, tenue à jour ligne après ligne : une
          // réimportation ne doit pas créer de boucle (A responsable de B puis
          // B déclaré responsable de A).
          const managerOf = new Map<string, string | null>(existingRes.rows.map((r) => [r.id, r.manager_id]))
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const email = get(row, 'email')
            if (!email) { errors.push(`Ligne ${i + 2}: email manquant`); skipped++; continue }
            const planError = plan.errors.get(i + 2)
            if (planError) { errors.push(planError); skipped++; continue }
            const managerEmail = get(row, managerCol).toLowerCase()
            const managerId = managerEmail ? idByEmail.get(managerEmail) ?? null : null
            if (managerEmail && !managerId) {
              errors.push(`Ligne ${i + 2} : responsable ${managerEmail} non importé (sa ligne a été refusée).`); skipped++; continue
            }
            const existingId = idByEmail.get(email.toLowerCase())
            if (existingId && managerId && createsCycle(existingId, managerId, managerOf)) {
              errors.push(`Ligne ${i + 2} : ${managerEmail} ne peut pas être le responsable de ${email} (il dépend déjà de lui : boucle hiérarchique).`); skipped++; continue
            }
            if (existingId && get(row, 'statut') === 'inactive') {
              const team = await activeSubordinates(pool, schema, existingId, await requestHrScope(request, 'e'))
              if (team.length > 0) {
                errors.push(`Ligne ${i + 2} : ${email} ne peut pas être désactivé, ${team.length} subordonné(s) actif(s) à réaffecter d'abord (${describeSubordinates(team, 5)}).`); skipped++; continue
              }
            }
            const deptName = get(row, 'departement')
            try {
              const deptId = deptName ? await departmentIdFor(deptName) : null
              const baseSalary = await salaryOrSmig(get(row, 'salaire_brut'))
              const weeklyHours = parseFloat(get(row, 'heures_hebdo')) || 40
              const ins = await pool.query(`
                INSERT INTO "${schema}".employees
                  (first_name, last_name, email, birth_date, phone, job_title, department_id,
                   hire_date, base_salary, contract_type, is_active, gender, cnps_number, city,
                   weekly_hours, professional_category, iban, bank_name, employee_number, manager_id, payment_method)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NULLIF($19, ''),$20,$21)
                ON CONFLICT (email) DO UPDATE SET
                  first_name=EXCLUDED.first_name, last_name=EXCLUDED.last_name,
                  birth_date=EXCLUDED.birth_date, phone=EXCLUDED.phone,
                  job_title=EXCLUDED.job_title, department_id=EXCLUDED.department_id,
                  hire_date=EXCLUDED.hire_date, base_salary=EXCLUDED.base_salary,
                  contract_type=EXCLUDED.contract_type, is_active=EXCLUDED.is_active,
                  gender=EXCLUDED.gender, cnps_number=EXCLUDED.cnps_number,
                  city=EXCLUDED.city,
                  weekly_hours=EXCLUDED.weekly_hours,
                  professional_category=COALESCE(EXCLUDED.professional_category, "${schema}".employees.professional_category),
                  iban=COALESCE(EXCLUDED.iban, "${schema}".employees.iban),
                  bank_name=COALESCE(EXCLUDED.bank_name, "${schema}".employees.bank_name),
                  employee_number=COALESCE(NULLIF($19, ''), "${schema}".employees.employee_number),
                  manager_id=COALESCE(EXCLUDED.manager_id, "${schema}".employees.manager_id),
                  payment_method=CASE
                    WHEN EXCLUDED.payment_method = 'bank_transfer'
                     AND COALESCE("${schema}".employees.mobile_money_phone, '') = ''
                    THEN 'bank_transfer' ELSE "${schema}".employees.payment_method END,
                  updated_at=now()
                RETURNING id
              `, [
                get(row, 'prenom'), get(row, 'nom'), email,
                toDate(get(row, 'date_naissance')), get(row, 'telephone') || null,
                get(row, 'poste') || 'Employé', deptId,
                toDate(get(row, 'date_embauche')) || new Date().toISOString().slice(0, 10),
                baseSalary,
                (get(row, 'type_contrat') || 'cdi').toLowerCase(),
                get(row, 'statut') !== 'inactive',
                get(row, 'sexe') || null,
                get(row, 'numero_cnps') || null,
                get(row, 'ville') || 'Abidjan',
                // Temps de travail hebdo (base CI 40h) + catégorie conventionnelle
                weeklyHours,
                normalizeCategoryValue(get(row, 'categorie'), categoryGrid),
                // RGPD — RIB chiffré AES-256 (même traitement que le NNI)
                encryptIfPresent(get(row, 'iban') || undefined),
                get(row, 'banque') || null,
                // Matricule facultatif (colonne « matricule ») : vide → généré par la base.
                get(row, 'matricule').slice(0, 50),
                managerId,
                // RIB fourni → payé par virement ; sinon le salarié n'entrerait
                // jamais dans le fichier de virement (défaut : Mobile Money).
                get(row, 'iban') ? 'bank_transfer' : 'mobile_money',
              ])
              const newId = (ins.rows[0] as { id?: string } | undefined)?.id
              if (newId) {
                idByEmail.set(email.toLowerCase(), newId)
                if (managerId) managerOf.set(newId, managerId)
                else if (!managerOf.has(newId)) managerOf.set(newId, null)
              }
              inserted++
              // Importé quand même (reprise de l'existant), mais signalé.
              const minimum = await minimumWage()
              if (!meetsMinimumWage(baseSalary, weeklyHours, minimum)) {
                errors.push(`Ligne ${i + 2} : salaire de ${email} inférieur au SMIG (${baseSalary} pour un minimum de ${minimum} à temps plein) — importé, à régulariser.`)
              }
            } catch (e) { errors.push(`Ligne ${i + 2} (${email}): ${(e as Error).message}`); skipped++ }
          }
          if (createdDepartments.length > 0) {
            errors.push(`Services créés à partir du fichier : ${createdDepartments.join(', ')}. Vérifiez l'orthographe dans Paramètres → Départements.`)
          }

        } else if (type === 'departments') {
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const name = get(row, 'nom')
            if (!name) { skipped++; continue }
            const ex = await pool.query(`SELECT id FROM "${schema}".departments WHERE name ILIKE $1 LIMIT 1`, [name])
            if (ex.rows[0]) { skipped++; continue }
            // Lookup responsable_email → manager_id (l'utilisateur doit déjà exister)
            let managerId: string | null = null
            const responsableEmail = get(row, 'responsable_email')
            if (responsableEmail) {
              const u = await pool.query(
                `SELECT id FROM "${schema}".employees WHERE lower(email) = lower($1) AND deleted_at IS NULL LIMIT 1`,
                [responsableEmail],
              )
              managerId = u.rows[0]?.id ?? null
              if (!managerId) {
                errors.push(`Ligne ${i + 2}: responsable ${responsableEmail} introuvable (département créé sans manager)`)
              }
            }
            try {
              await pool.query(
                `INSERT INTO "${schema}".departments (name, code, manager_id) VALUES ($1,$2,$3)`,
                [name, get(row, 'code') || null, managerId],
              )
              inserted++
            } catch (e) { errors.push(`Ligne ${i + 2}: ${(e as Error).message}`); skipped++ }
          }

        } else if (type === 'absences') {
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const email = get(row, 'email_employe')
            if (!email) { skipped++; continue }
            const emp = await pool.query(`SELECT id FROM "${schema}".employees WHERE email = $1 LIMIT 1`, [email])
            if (!emp.rows[0]) { errors.push(`Ligne ${i + 2}: employé ${email} introuvable`); skipped++; continue }
            const typeLabel = get(row, 'type_absence')
            const absType = await pool.query(`SELECT id FROM "${schema}".absence_types WHERE label ILIKE $1 LIMIT 1`, [typeLabel])
            if (!absType.rows[0]) { errors.push(`Ligne ${i + 2}: type "${typeLabel}" inconnu`); skipped++; continue }
            const startDate = toDate(get(row, 'date_debut')) ?? get(row, 'date_debut')
            const endDate = toDate(get(row, 'date_fin')) ?? get(row, 'date_fin')
            const status = get(row, 'statut') || 'approved'
            const cur = new Date(startDate); const end = new Date(endDate); let days = 0
            while (cur <= end) { if (cur.getDay() !== 0) days++; cur.setDate(cur.getDate() + 1) }
            try {
              await pool.query(`
                INSERT INTO "${schema}".absences (employee_id, absence_type_id, start_date, end_date, days, status, reason)
                VALUES ($1,$2,$3,$4,$5,$6,$7)
              `, [emp.rows[0].id, absType.rows[0].id, startDate, endDate, days, status, get(row, 'motif') || null])
              inserted++
            } catch (e) { errors.push(`Ligne ${i + 2}: ${(e as Error).message}`); skipped++ }
          }

        } else if (type === 'pay-slips') {
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const email = get(row, 'email_employe')
            const month = get(row, 'periode')
            if (!email || !month) { skipped++; continue }
            // Forme du tenant lue avec la fiche (une seule requête par ligne) :
            // dans un tenant à filiales, un bulletin porte TOUJOURS sa filiale.
            const emp = await pool.query<{ id: string; legal_entity_id?: string | null; has_subsidiaries?: boolean | null }>(
              `SELECT e.id, e.legal_entity_id,
                      (SELECT t.has_subsidiaries FROM platform.tenants t WHERE t.schema_name = $2 LIMIT 1) AS has_subsidiaries
                 FROM "${schema}".employees e WHERE e.email = $1 LIMIT 1`,
              [email, schema],
            )
            if (!emp.rows[0]) { skipped++; errors.push(`Ligne ${i + 2}: ${email} introuvable`); continue }
            const hasSubsidiaries = emp.rows[0].has_subsidiaries === true
            const slipLegalEntityId = hasSubsidiaries ? (emp.rows[0].legal_entity_id ?? null) : null
            if (hasSubsidiaries && !slipLegalEntityId) {
              skipped++; errors.push(importRowWithoutLegalEntityError(i + 2, email)); continue
            }
            const ex = await pool.query(`SELECT id FROM "${schema}".pay_slips WHERE employee_id = $1 AND month = $2`, [emp.rows[0].id, month])
            if (ex.rows[0]) { skipped++; continue }
            let periodId: string
            // Tenant à filiales : période de la filiale du salarié, sinon période
            // globale du mois (sans filiale) — jamais celle d'une autre filiale.
            const per = hasSubsidiaries
              ? await pool.query(
                `SELECT id FROM "${schema}".pay_periods
                  WHERE month = $1 AND (legal_entity_id = $2 OR legal_entity_id IS NULL)
                  ORDER BY (legal_entity_id IS NULL), created_at LIMIT 1`,
                [month, slipLegalEntityId],
              )
              : await pool.query(`SELECT id FROM "${schema}".pay_periods WHERE month = $1 LIMIT 1`, [month])
            if (per.rows[0]) { periodId = per.rows[0].id }
            else {
              const np = await pool.query(`INSERT INTO "${schema}".pay_periods (month, status) VALUES ($1,'closed') RETURNING id`, [month])
              periodId = np.rows[0].id
            }
            try {
              // Colonnes RÉELLES de pay_slips : `total_cnps_sal`, `its`,
              // `total_deductions` — et `base_salary`, NOT NULL. L'ancienne
              // version citait employee_contributions / net_before_tax /
              // income_tax, qui n'ont jamais existé : chaque ligne échouait.
              // Invariant protégé par import-schema-conformity.golden.test.ts.
              const brutLigne = parseInt(get(row, 'salaire_brut')) || 0
              const cnpsSal   = parseInt(get(row, 'cotis_cnps_sal')) || 0
              const itsLigne  = parseInt(get(row, 'its')) || 0
              await pool.query(`
                INSERT INTO "${schema}".pay_slips
                  (employee_id, period_id, month, base_salary, gross_salary,
                   total_cnps_sal, its, total_deductions, net_payable, employer_cost,
                   currency, status, legal_entity_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'generated',$12)
              `, [
                emp.rows[0].id, periodId, month,
                // Le modèle ne porte qu'un salaire : il sert de base et de brut.
                brutLigne, brutLigne,
                cnpsSal, itsLigne,
                // Retenues salariales = CNPS salarié + impôt sur salaire.
                cnpsSal + itsLigne,
                parseInt(get(row, 'net_paye')) || 0,
                parseInt(get(row, 'cout_employeur')) || 0,
                await tenantCurrency(schema),
                // NULL en mono-entité ; filiale du salarié dans un tenant à filiales.
                slipLegalEntityId,
              ])
              inserted++
            } catch (e) { errors.push(`Ligne ${i + 2}: ${(e as Error).message}`); skipped++ }
          }

        } else if (type === 'mobile-money') {
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const email = get(row, 'email_employe')
            if (!email) { skipped++; continue }
            const emp = await pool.query(`SELECT id FROM "${schema}".employees WHERE email = $1 LIMIT 1`, [email])
            if (!emp.rows[0]) { skipped++; errors.push(`Ligne ${i + 2}: ${email} introuvable`); continue }
            // OWASP A03 — whitelist opérateurs (anti-injection valeur libre)
            // Formes historiques (mtn_momo/orange_money) acceptées, écrites en forme canonique.
            const rawProvider = get(row, 'operateur').toLowerCase()
            const provider = canonicalEmployeeMmProvider(rawProvider)
            if (!provider) {
              errors.push(`Ligne ${i + 2}: opérateur "${rawProvider}" invalide (autorisés : wave, mtn, orange, cofina)`); skipped++; continue
            }
            const phone = get(row, 'numero_telephone')
            try {
              await pool.query(
                `UPDATE "${schema}".employees SET mobile_money_provider=$1, mobile_money_phone=$2 WHERE id=$3`,
                [provider, phone, emp.rows[0].id],
              )
              inserted++
            } catch (e) { errors.push(`Ligne ${i + 2}: ${(e as Error).message}`); skipped++ }
          }

        } else if (type === 'contracts') {
          // Frontend template : email_employe, type_contrat, date_debut, date_fin,
          // salaire_base, periode_essai_jours, convention_collective, lieu_travail.
          // Mapping DB : employee_id, type, start_date, end_date, base_salary,
          // trial_end_date (= start_date + periode_essai_jours), convention, job_title.
          // (lieu_travail n'a pas de colonne dédiée — stocké dans job_title)
          const allowedContractTypes = ['cdi', 'cdd', 'apprentissage', 'stage', 'mission']
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const email = get(row, 'email_employe')
            if (!email) { skipped++; continue }
            const emp = await pool.query(`SELECT id FROM "${schema}".employees WHERE email = $1 LIMIT 1`, [email])
            if (!emp.rows[0]) { skipped++; errors.push(`Ligne ${i + 2}: ${email} introuvable`); continue }
            // OWASP A03 — type contrat dans whitelist
            const ctype = (get(row, 'type_contrat') || 'cdi').toLowerCase()
            if (!allowedContractTypes.includes(ctype)) {
              errors.push(`Ligne ${i + 2}: type "${ctype}" invalide (${allowedContractTypes.join(', ')})`); skipped++; continue
            }
            const startDate = toDate(get(row, 'date_debut')) ?? get(row, 'date_debut')
            const endDate   = toDate(get(row, 'date_fin')) || null
            // OWASP A04 — bornes salaire (FCFA entiers, max ~50M/mois en cadre CI extrême)
            const baseSalary = parseInt(get(row, 'salaire_base')) || 0
            if (baseSalary <= 0 || baseSalary > 50_000_000) {
              errors.push(`Ligne ${i + 2}: salaire ${baseSalary} hors borne (1 - 50 000 000 FCFA)`); skipped++; continue
            }
            const trialDays = parseInt(get(row, 'periode_essai_jours')) || 0
            let trialEndDate: string | null = null
            if (trialDays > 0 && startDate) {
              const sd = new Date(startDate)
              sd.setDate(sd.getDate() + trialDays)
              trialEndDate = sd.toISOString().slice(0, 10)
            }
            try {
              await pool.query(`
                INSERT INTO "${schema}".contracts
                  (employee_id, type, start_date, end_date, trial_end_date,
                   base_salary, convention, job_title, status)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active')
              `, [
                emp.rows[0].id, ctype, startDate, endDate, trialEndDate,
                baseSalary,
                get(row, 'convention_collective') || null,
                get(row, 'lieu_travail') || null,
              ])
              inserted++
            } catch (e) { errors.push(`Ligne ${i + 2}: ${(e as Error).message}`); skipped++ }
          }

        } else if (type === 'expenses') {
          // Frontend template : email_employe, titre, mois, montant_total, statut
          // Mapping DB expense_reports : employee_id, title, month (YYYY-MM),
          // total_amount, status (draft|submitted|approved|rejected|reimbursed|paid)
          const allowedStatuses = ['draft', 'submitted', 'approved', 'rejected', 'reimbursed', 'paid']
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!
            const email = get(row, 'email_employe')
            if (!email) { skipped++; continue }
            const emp = await pool.query(`SELECT id FROM "${schema}".employees WHERE email = $1 LIMIT 1`, [email])
            if (!emp.rows[0]) { skipped++; errors.push(`Ligne ${i + 2}: ${email} introuvable`); continue }
            const title = get(row, 'titre')
            if (!title) { errors.push(`Ligne ${i + 2}: titre requis`); skipped++; continue }
            const month = get(row, 'mois')
            // OWASP A03 — format mois strict YYYY-MM (ne pas accepter "12/24" etc.)
            if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
              errors.push(`Ligne ${i + 2}: mois "${month}" invalide (format YYYY-MM attendu)`); skipped++; continue
            }
            // OWASP A04 — bornes montant (anti-fraude : 0 < montant <= 10M FCFA / note)
            const total = parseInt(get(row, 'montant_total')) || 0
            if (total <= 0 || total > 10_000_000) {
              errors.push(`Ligne ${i + 2}: montant ${total} hors borne (1 - 10 000 000 FCFA)`); skipped++; continue
            }
            // OWASP A03 — statut whitelist
            const status = (get(row, 'statut') || 'approved').toLowerCase()
            if (!allowedStatuses.includes(status)) {
              errors.push(`Ligne ${i + 2}: statut "${status}" invalide (${allowedStatuses.join(', ')})`); skipped++; continue
            }
            try {
              await pool.query(`
                INSERT INTO "${schema}".expense_reports
                  (employee_id, title, month, total_amount, status)
                VALUES ($1,$2,$3,$4,$5)
              `, [emp.rows[0].id, title, month, total, status])
              inserted++
            } catch (e) { errors.push(`Ligne ${i + 2}: ${(e as Error).message}`); skipped++ }
          }

        } else {
          return reply.status(400).send({ error: `Type d'import inconnu : ${type}` })
        }

        // OWASP A09 — traçabilité import en masse (action puissante : crée des
        // employés en bulk, peut être utilisée pour injecter de faux salariés).
        auditLogSettings(
          schema, request.user.sub, 'settings.import_completed',
          null,
          { type, totalRows: rows.length, inserted, skipped, errorsCount: errors.length },
          request.ip ?? null,
        )

        return reply.send({ total: rows.length, inserted, skipped, errors })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur lors de l\'import' })
      }
    },
  })
}

export default settingsRoutes
