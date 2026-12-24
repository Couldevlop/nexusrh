import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { PoolClient } from 'pg'
import { ensureRecruitmentSchemaMigrated } from '../../db/provisioning.js'
import {
  analyzeCV, isModelAvailable,
  sourceProfiles, sourceProfilesCompare,
  type AiModelChoice, type JobContext, type SourcingContext,
  type RecruiterDecisionExample,
} from '../../services/recruitment-ai.service.js'
import {
  sanitizeCriteria, evaluateScreening, combineVerdicts,
  sanitizeQuestions, evaluateQuestions,
  type CandidateExtracted,
} from '../../services/recruitment-screening.service.js'
import { parseInterviewFocus } from '../../services/interview-focus.service.js'
import { resolveAiCreds } from '../../services/ai-credentials.service.js'
import { resolveSourcingCountries } from '../../services/sourcing-countries.service.js'
import { resolveSourcingPlatformNames } from '../../services/sourcing-config.service.js'
import { generateHRDocument, type HrDocumentType } from '../../services/hr-document-generator.service.js'
import { renderHrDocumentPdf } from './hr-document-pdf.js'
import { pool } from '../../db/pool.js'
import { mintPublicInterviewToken } from '../interview-sim/interview-sim.routes.js'
import { getModulesForSchema } from '../../services/tenant-modules.service.js'
import screeningRoutes from './screening.routes.js'
import { extractCvText, isMagicByteConsistent } from '../../services/cv-extraction.service.js'
import { scanBuffer, scanRejectionMessage } from '../../services/antivirus.service.js'
import { auditTenant } from '../../utils/audit-log.js'
import {
  REJECTION_REASONS, REJECTION_NOTE_MAX, actorUuid, withInitialStageHistory,
} from './stage-history.js'
import { hireApplication, getHirePrefill, HireError, fileProposalForHiredApplication, type HireResult } from './hire.service.js'
import funnelStatsRoutes from './funnel-stats.routes.js'
import { requestHrScope, legalEntityInHrScope, requestSensitiveCtx, denyUnlessSensitive } from '../../utils/hr-scope.js'
import { maskSensitive } from '../../services/sensitive-mask.js'
import contractProposalRoutes from './contract-proposal.routes.js'
import {
  CONTRACT_GENERATION_DISABLED, isContractGenerationEnabled, loadContractEmployer,
  saveContractProposal, proposalFileName,
} from './contract-proposal.service.js'
import {
  clampApplicationRetentionMonths, deleteApplicationsCascade,
} from '@nexusrhci/shared/application-retention'

// `extractCvText` et `isMagicByteConsistent` viennent de
// services/cv-extraction.service.ts. Ce fichier en hébergeait une COPIE locale
// d'extractCvText, ce qui laissait le service — et avec lui le contrôle de
// signature isMagicByteConsistent — non importé, donc jamais exécuté malgré ses
// tests verts. Une seule implémentation désormais (OWASP A03).

// Message commun aux voies d'entrée des candidatures : un email non conforme
// (accent, espace…) serait rejeté plus tard par la signature électronique.
const EMAIL_INVALID_MESSAGE = 'Adresse email invalide : utilisez uniquement des caractères sans accent ni espace (ex : prenom.nom@exemple.com).'

// Schéma Zod pour la candidature publique — OWASP A03 (Injection) + A04
// (Insecure Design). Limites stricts pour éviter spam et XSS.
const publicApplySchema = z.object({
  first_name:   z.string().min(1, 'Prénom requis').max(100).trim(),
  last_name:    z.string().min(1, 'Nom requis').max(100).trim(),
  email:        z.email(EMAIL_INVALID_MESSAGE).max(255).toLowerCase(),
  phone:        z.string().max(30).optional(),
  cover_letter: z.string().max(5000, 'Lettre de motivation trop longue (max 5000)').optional(),
  cv_text:      z.string().max(50000).optional(),
  /** Réponses aux questions éliminatoires de l'offre, indexées par id de question. */
  answers:      z.record(z.string(), z.union([z.boolean(), z.number(), z.string().max(200)])).optional(),
  /**
   * Acceptation de la notice d'information (loi CI n° 2013-450, art. 28).
   * Booléen en JSON, chaîne « true » / « on » en multipart (case à cocher).
   * Obligatoire : contrôlée explicitement après le parse pour un message clair.
   */
  privacy_consent: z.union([z.literal(true), z.literal('true'), z.literal('on')]).optional(),
})

/**
 * Version de la notice d'information candidat affichée par la page carrières.
 * Stockée avec l'horodatage du consentement : si la notice change, on sait
 * laquelle chaque candidat a acceptée.
 */
const PRIVACY_NOTICE_VERSION = '2026-12-18'
const PRIVACY_CONSENT_REQUIRED = 'Vous devez prendre connaissance de la notice sur le traitement de vos données personnelles et l\'accepter pour postuler.'

interface PrivacyNotice {
  controller: string
  retentionMonths: number
  contactEmail: string | null
  aiProcessing: boolean
  version: string
}

/**
 * Contenu de la notice d'information (art. 28) : le responsable du traitement
 * est l'entreprise qui recrute ; la durée de conservation est celle de son
 * réglage (24 mois par défaut) ; l'IA est mentionnée dès que le module est actif
 * (analyse des CV et pré-tri). En cas de doute sur les modules, on l'annonce :
 * mieux vaut une information de trop qu'un transfert tu.
 */
async function buildPrivacyNotice(
  t: { name: string; schema_name: string; application_retention_months: number | null; recruitment_privacy_contact: string | null },
): Promise<PrivacyNotice> {
  let aiProcessing = true
  try {
    const modules = await getModulesForSchema(pool, t.schema_name)
    aiProcessing = modules.ai !== false
  } catch { /* information maximale par défaut */ }
  return {
    controller: t.name,
    retentionMonths: clampApplicationRetentionMonths(t.application_retention_months),
    contactEmail: t.recruitment_privacy_contact ?? null,
    aiProcessing,
    version: PRIVACY_NOTICE_VERSION,
  }
}

// Limite de taille du CV déposé via la page carrières publique (5 Mo) — plus
// stricte que l'upload RH authentifié (10 Mo) pour limiter l'abus anonyme.
const PUBLIC_CV_MAX_BYTES = 5 * 1024 * 1024

/**
 * Retire le binaire du CV (`cv_blob`) d'une ligne de candidature et expose à la
 * place un drapeau `has_cv`. Évite de transporter le binaire (lourd) dans les
 * listes ; le CV se récupère à la demande via GET /applications/:id/cv-file.
 */
function stripCvBlob(row: Record<string, unknown>): Record<string, unknown> {
  const has_cv = row.cv_blob != null
  delete row.cv_blob
  return { ...row, has_cv }
}

type JobBody = {
  title?: string
  department_id?: string | null
  location?: string
  contract_type?: string
  salary_min?: number | string | null
  salary_max?: number | string | null
  description?: string | null
  requirements?: string | null
  status?: string
  visibility?: 'external' | 'internal' | 'both'
  target_departments?: string[]
  target_job_levels?: string[]
  target_min_seniority_months?: number | null
  target_legal_entity_id?: string | null
  hiring_manager_id?: string | null
  // ── Structure d'offre APEC (tous optionnels) ──
  experience_level?: string | null
  job_level?: string | null
  sector?: string | null
  required_education?: string | null
  benefits?: string | null
  work_mode?: string | null
  start_date?: string | null
  recruitment_process?: string | null
}

const STAGES = ['new', 'screening', 'interview', 'test', 'offer', 'hired', 'rejected'] as const
const VISIBILITIES = ['external', 'internal', 'both']

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// PATCH /applications/:id/stage — OWASP A03 : motif de rejet en liste fermée,
// note bornée, valeurs de la fiche employé (embauche) validées.
const stageBodySchema = z.object({
  stage: z.enum(STAGES),
  notes: z.string().max(5000).optional(),
  rejection_reason: z.enum(REJECTION_REASONS).optional(),
  rejection_note: z.string().max(REJECTION_NOTE_MAX).optional(),
  employee: z.object({
    hireDate: z.string().regex(ISO_DATE_RE, 'Date attendue au format YYYY-MM-DD').optional(),
    departmentId: z.guid().nullable().optional(),
    legalEntityId: z.guid().nullable().optional(),
    // Responsable hiérarchique : obligatoire sauf pour le sommet (employee-hierarchy.guard).
    managerId: z.guid().nullable().optional(),
    baseSalary: z.number().int().min(0).max(100_000_000).optional(),
    contractType: z.enum(['cdi', 'cdd', 'saisonnier', 'apprentissage', 'stage', 'mise_a_disposition']).optional(),
    jobTitle: z.string().trim().min(1).max(100).optional(),
    professionalCategory: z.string().trim().max(50).optional(),
    // Mode de paiement (facultatif) — cohérence vérifiée par hire.service (paymentOverridesError).
    paymentMethod: z.enum(['mobile_money', 'bank_transfer']).optional(),
    mobileMoneyProvider: z.enum(['wave', 'mtn', 'orange']).optional(),
    mobileMoneyPhone: z.string().trim().max(30).optional(),
    iban: z.string().trim().max(50).optional(),
    bankName: z.string().trim().max(100).optional(),
  }).strict().optional(),
})

const UUID_PARAM_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ── Énumérations standard APEC (whitelist de validation) ──────────────────────
const EXPERIENCE_LEVELS = ['debutant_accepte', 'min_1_an', '1_3_ans', '3_7_ans', 'min_7_ans']
const JOB_LEVELS_APEC   = ['employe_technicien', 'agent_maitrise', 'cadre', 'cadre_dirigeant']
const WORK_MODES        = ['on_site', 'hybrid', 'remote']
const EDUCATION_LEVELS  = ['aucun', 'cap_bep', 'bac', 'bac_2', 'bac_3', 'bac_5', 'doctorat']
const JOB_SECTORS       = ['industrie', 'commerce', 'services', 'btp', 'finance', 'sante',
                           'ong', 'public', 'transport', 'agriculture', 'mines', 'telecom', 'education', 'autre']

// Une valeur APEC est valide si absente/vide OU dans la liste blanche (OWASP A03).
function inEnum(v: string | null | undefined, allowed: string[]): boolean {
  return v == null || v === '' || allowed.includes(v)
}
// Retourne un message d'erreur si un champ énum APEC est hors liste, sinon null.
function validateApecEnums(b: JobBody): string | null {
  if (!inEnum(b.experience_level, EXPERIENCE_LEVELS)) return 'experience_level invalide'
  if (!inEnum(b.job_level, JOB_LEVELS_APEC))          return 'job_level invalide'
  if (!inEnum(b.work_mode, WORK_MODES))               return 'work_mode invalide'
  if (!inEnum(b.required_education, EDUCATION_LEVELS)) return 'required_education invalide'
  if (!inEnum(b.sector, JOB_SECTORS))                 return 'sector invalide'
  return null
}
// Normalise une valeur énum : '' → null ; sinon la valeur (déjà validée).
function enumOrNull(v: string | null | undefined): string | null {
  return v == null || v === '' ? null : v
}

function slugifyTitle(title: string): string {
  return title.toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
    .slice(0, 80)
}

function scoreToRecommendation(score: number | null): string | null {
  if (score === null || score === undefined) return null
  if (score >= 85) return 'strong_yes'
  if (score >= 70) return 'yes'
  if (score >= 55) return 'maybe'
  return 'no'
}

/**
 * Périmètre filiale (habilitations) d'une candidature : la filiale de l'OFFRE
 * (recruitment_jobs.target_legal_entity_id) doit être dans le périmètre de
 * l'acteur. Aucune requête quand le périmètre est ouvert ('TRUE').
 */
async function applicationInHrScope(request: FastifyRequest, schema: string, applicationId: string): Promise<boolean> {
  const sc = await requestHrScope(request, 'jsc')
  if (sc === 'TRUE') return true
  if (!UUID_PARAM_RE.test(applicationId)) return false
  const r = await pool.query(
    `SELECT 1 FROM "${schema}".applications a
       JOIN "${schema}".recruitment_jobs rj ON rj.id = a.job_id
       LEFT JOIN LATERAL (SELECT rj.target_legal_entity_id AS legal_entity_id) jsc ON true
      WHERE a.id = $1 AND ${sc} LIMIT 1`,
    [applicationId],
  )
  return r.rows.length > 0
}

/**
 * Habilitations : expression booléenne SQL « l'offre `jobAlias` est dans le périmètre »
 * (filiale cible de l'offre ; offre sans filiale = règles siège de hrScopeSql).
 * 'TRUE' sans restriction.
 */
async function jobScopeSql(request: FastifyRequest, jobAlias: string): Promise<string> {
  const sc = await requestHrScope(request, 'jsc')
  if (sc === 'TRUE') return 'TRUE'
  return `COALESCE((SELECT TRUE FROM (SELECT ${jobAlias}.target_legal_entity_id AS legal_entity_id) jsc WHERE ${sc}), false)`
}

/** Garde par id d'offre : faux (404 « Offre introuvable ») si l'offre est hors périmètre. */
async function jobInHrScope(request: FastifyRequest, schema: string, jobId: string): Promise<boolean> {
  const sc = await requestHrScope(request, 'jsc')
  if (sc === 'TRUE') return true
  if (!UUID_PARAM_RE.test(jobId)) return false
  const r = await pool.query(
    `SELECT 1 FROM "${schema}".recruitment_jobs rj
       LEFT JOIN LATERAL (SELECT rj.target_legal_entity_id AS legal_entity_id) jsc ON true
      WHERE rj.id = $1 AND ${sc} LIMIT 1`,
    [jobId],
  )
  return r.rows.length > 0
}

const JOB_NOT_FOUND = 'Offre introuvable'

const recruitmentRoutes: FastifyPluginAsync = async (fastify) => {

  // ── Capabilités IA (pour le sélecteur UI) ──────────────────────────────────
  fastify.get('/ai/capabilities', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (req, reply) => {
      const creds = await resolveAiCreds(req.user.schemaName)
      return reply.send({
        claude:  isModelAvailable('claude', creds),
        mistral: isModelAvailable('mistral', creds),
      })
    },
  })

  // ── OFFRES ─────────────────────────────────────────────────────────────────
  fastify.get('/jobs', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'manager', 'readonly')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { status, visibility, limit = '50', offset = '0' } = request.query as Record<string, string>
      let sql = `SELECT rj.*, d.name AS department_name,
                   COUNT(a.id)::int AS applications_count
                 FROM "${schema}".recruitment_jobs rj
                 LEFT JOIN "${schema}".departments d ON d.id = rj.department_id
                 LEFT JOIN "${schema}".applications a ON a.job_id = rj.id
                 WHERE ${await jobScopeSql(request, 'rj')}`
      const params: unknown[] = []
      let idx = 1
      if (status) { sql += ` AND rj.status = $${idx++}`; params.push(status) }
      if (visibility) { sql += ` AND rj.visibility = $${idx++}`; params.push(visibility) }
      sql += ` GROUP BY rj.id, d.name ORDER BY rj.created_at DESC`
      sql += ` LIMIT $${idx++} OFFSET $${idx}`
      params.push(parseInt(limit), parseInt(offset))
      try {
        const res = await pool.query(sql, params)
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  fastify.post('/jobs', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const body = request.body as JobBody
      if (!body.title) return reply.status(400).send({ error: 'Titre requis' })
      // OWASP A03 — valider les énumérations APEC avant insertion.
      const enumErr = validateApecEnums(body)
      if (enumErr) return reply.status(400).send({ error: enumErr })
      if (body.target_legal_entity_id && !UUID_PARAM_RE.test(String(body.target_legal_entity_id))) {
        return reply.status(400).send({ error: 'target_legal_entity_id invalide (UUID requis)' })
      }
      // Habilitations : l'offre ne peut viser qu'une filiale du périmètre (ni créer hors périmètre).
      if (!(await legalEntityInHrScope(schema, body.target_legal_entity_id || null, await requestHrScope(request, 'e')))) {
        return reply.status(403).send({ error: 'Filiale hors de votre périmètre' })
      }
      const visibility = VISIBILITIES.includes(body.visibility ?? '')
        ? body.visibility! : 'external'
      const status = body.status || 'open'
      // Référence APEC auto-générée : {SLUG}-{ANNÉE}-{séquence}. Le n° de séquence
      // est calculé atomiquement dans l'INSERT (sous-requête count) ; unicité
      // garantie par l'index partiel sur reference (collision rare → 409 propre).
      const slug = schema.replace(/^tenant_/, '').toUpperCase()
      const refPrefix = `${slug}-${new Date().getFullYear()}-`
      try {
        const res = await pool.query(`
          INSERT INTO "${schema}".recruitment_jobs
            (title, department_id, location, contract_type, salary_min, salary_max,
             description, requirements, status, published_at, created_by,
             visibility, target_departments, target_job_levels,
             target_min_seniority_months, target_legal_entity_id, hiring_manager_id,
             public_slug, reference,
             experience_level, job_level, sector, required_education,
             benefits, work_mode, start_date, recruitment_process)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
             $19 || lpad((SELECT count(*)+1 FROM "${schema}".recruitment_jobs WHERE reference LIKE $19 || '%')::text, 4, '0'),
             $20,$21,$22,$23,$24,$25,$26,$27)
          RETURNING *
        `, [
          body.title, body.department_id || null,
          body.location || 'Abidjan', body.contract_type || 'cdi',
          body.salary_min || null, body.salary_max || null,
          body.description || null, body.requirements || null,
          status, status === 'open' ? new Date() : null,
          request.user.sub,
          visibility,
          body.target_departments && body.target_departments.length ? body.target_departments : [],
          body.target_job_levels && body.target_job_levels.length ? body.target_job_levels : [],
          body.target_min_seniority_months ?? null,
          body.target_legal_entity_id || null,
          body.hiring_manager_id || null,
          slugifyTitle(body.title),
          refPrefix,
          enumOrNull(body.experience_level), enumOrNull(body.job_level),
          enumOrNull(body.sector), enumOrNull(body.required_education),
          body.benefits || null, enumOrNull(body.work_mode),
          body.start_date || null, body.recruitment_process || null,
        ])
        return reply.status(201).send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  fastify.get('/jobs/:id', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'manager', 'readonly')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      try {
        const jobRes = await pool.query(`
          SELECT rj.*, d.name AS department_name
          FROM "${schema}".recruitment_jobs rj
          LEFT JOIN "${schema}".departments d ON d.id = rj.department_id
          WHERE rj.id = $1
        `, [id])
        if (!jobRes.rows[0]) return reply.status(404).send({ error: 'Offre introuvable' })
        const appsRes = await pool.query(
          `SELECT * FROM "${schema}".applications WHERE job_id = $1 ORDER BY created_at DESC`, [id]
        )
        const appMask = await requestSensitiveCtx(request)
        const applications = appsRes.rows.map((r) => maskSensitive(stripCvBlob(r as Record<string, unknown>), appMask))
        return reply.send({ data: { ...jobRes.rows[0], applications } })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  fastify.patch('/jobs/:id', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const body = request.body as JobBody
      // OWASP A03 — valider les énumérations APEC avant mise à jour.
      const enumErr = validateApecEnums(body)
      if (enumErr) return reply.status(400).send({ error: enumErr })
      // `reference` est immuable (auto-générée à la création) → jamais modifiable.
      const scalarFields: Array<keyof JobBody> = [
        'title', 'department_id', 'location', 'contract_type',
        'salary_min', 'salary_max', 'description', 'requirements', 'status',
        'target_min_seniority_months', 'target_legal_entity_id', 'hiring_manager_id',
        // ── Champs APEC ──
        'experience_level', 'job_level', 'sector', 'required_education',
        'benefits', 'work_mode', 'start_date', 'recruitment_process',
      ]
      const updates: string[] = []
      const values: unknown[] = []
      for (const f of scalarFields) {
        if (f in body) { updates.push(`${f} = $${values.length + 1}`); values.push(body[f] ?? null) }
      }
      if ('visibility' in body && VISIBILITIES.includes(body.visibility ?? '')) {
        updates.push(`visibility = $${values.length + 1}`)
        values.push(body.visibility)
      }
      if ('target_departments' in body) {
        updates.push(`target_departments = $${values.length + 1}`)
        values.push(body.target_departments ?? [])
      }
      if ('target_job_levels' in body) {
        updates.push(`target_job_levels = $${values.length + 1}`)
        values.push(body.target_job_levels ?? [])
      }
      if (!updates.length) return reply.status(400).send({ error: 'Aucun champ' })
      if (body.target_legal_entity_id && !UUID_PARAM_RE.test(String(body.target_legal_entity_id))) {
        return reply.status(400).send({ error: 'target_legal_entity_id invalide (UUID requis)' })
      }
      if ('target_legal_entity_id' in body
        && !(await legalEntityInHrScope(schema, body.target_legal_entity_id || null, await requestHrScope(request, 'e')))) {
        return reply.status(403).send({ error: 'Filiale hors de votre périmètre' })
      }
      updates.push(`updated_at = now()`)
      values.push(id)
      try {
        const res = await pool.query(
          `UPDATE "${schema}".recruitment_jobs SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING *`,
          values,
        )
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /recruitment/jobs/:id/screening-criteria — règles de pré-tri de l'offre.
  // Retourne toujours une forme canonique (sanitizeCriteria) même si la colonne
  // est NULL → le panneau frontend s'hydrate avec des valeurs par défaut sûres.
  fastify.get('/jobs/:id/screening-criteria', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'manager', 'readonly')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      try {
        const res = await pool.query<{ screening_criteria: unknown }>(
          `SELECT screening_criteria FROM "${schema}".recruitment_jobs WHERE id = $1 LIMIT 1`,
          [id],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Offre introuvable' })
        return reply.send({ data: { criteria: sanitizeCriteria(res.rows[0].screening_criteria ?? {}) } })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PUT /recruitment/jobs/:id/screening-criteria — enregistre les règles de pré-tri.
  // OWASP A03 : sanitizeCriteria borne/normalise toutes les entrées (listes,
  // entiers, diplôme whitelisté) avant persistance dans la colonne jsonb.
  fastify.put('/jobs/:id/screening-criteria', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const body = (request.body ?? {}) as { criteria?: unknown }
      const clean = sanitizeCriteria(body.criteria ?? {})
      try {
        const res = await pool.query<{ id: string }>(
          `UPDATE "${schema}".recruitment_jobs SET screening_criteria = $1, updated_at = now()
           WHERE id = $2 RETURNING id`,
          [JSON.stringify(clean), id],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Offre introuvable' })
        return reply.send({ data: { criteria: clean } })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // GET /recruitment/jobs/:id/interview-focus — profil technique structuré de
  // l'offre (technologies+années, outils, méthodologies, langues), utilisé
  // (phase suivante) pour calibrer la génération de questions d'entretien.
  fastify.get('/jobs/:id/interview-focus', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'manager', 'readonly')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      try {
        const res = await pool.query<{ interview_focus: unknown }>(
          `SELECT interview_focus FROM "${schema}".recruitment_jobs WHERE id = $1 LIMIT 1`,
          [id],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Offre introuvable' })
        const focus = parseInterviewFocus(res.rows[0].interview_focus)
        return reply.send({ data: { focus: focus ?? { technologies: [], tools: [], methodologies: [], languages: [] } } })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // PUT /recruitment/jobs/:id/interview-focus — enregistre le profil technique.
  // OWASP A03 : parseInterviewFocus borne/valide intégralement avant persistance.
  fastify.put('/jobs/:id/interview-focus', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const body = (request.body ?? {}) as { focus?: unknown }
      const focus = parseInterviewFocus(body.focus)
      if (focus === null) return reply.status(400).send({ error: 'Profil technique invalide' })
      try {
        const res = await pool.query<{ id: string }>(
          `UPDATE "${schema}".recruitment_jobs SET interview_focus = $1, updated_at = now()
           WHERE id = $2 RETURNING id`,
          [JSON.stringify(focus), id],
        )
        if (!res.rows[0]) return reply.status(404).send({ error: 'Offre introuvable' })
        // OWASP A09 — audit non bloquant. Action nommée pour matcher
        // categorizeAction() (security.service.ts) → catégorie 'config',
        // exportable SIEM sans plomberie supplémentaire.
        auditTenant(schema, { userId: request.user.sub, action: 'recruitment.job.interview_focus_updated', entity: 'recruitment_job', entityId: id, changes: { focus }, ip: request.ip ?? null })
        return reply.send({ data: { focus } })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  fastify.delete('/jobs/:id', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      // Règle (loi CI 2013-450, art. 16) : une offre ne part jamais seule. Avant,
      // ses candidatures restaient en base, CV compris, sans offre pour les voir.
      //  - une candidature en cours OU embauchée bloque la suppression (409) :
      //    la première attend une réponse, la seconde est l'historique d'une
      //    embauche — il faut clôturer l'offre, pas la supprimer ;
      //  - sinon (aucune candidature, ou seulement des rejets), les candidatures
      //    sont effacées avec l'offre, dans la même transaction.
      let client: PoolClient | null = null
      try {
        const counts = await pool.query<{ active: number; total: number }>(
          `SELECT count(*) FILTER (WHERE COALESCE(stage, 'new') <> 'rejected')::int AS active,
                  count(*)::int AS total
             FROM "${schema}".applications WHERE job_id = $1`,
          [id],
        )
        const active = counts.rows[0]?.active ?? 0
        if (active > 0) {
          return reply.status(409).send({
            error: `Cette offre a ${active} candidature(s) en cours ou embauchée(s) : clôturez-la plutôt que de la supprimer, ou rejetez d'abord les candidatures en cours.`,
            reason: 'active_applications',
          })
        }
        client = await pool.connect()
        await client.query('BEGIN')
        const ids = await client.query<{ id: string }>(`SELECT id FROM "${schema}".applications WHERE job_id = $1`, [id])
        const deletedApplications = await deleteApplicationsCascade(client, schema, ids.rows.map((r) => r.id))
        const del = await client.query(`DELETE FROM "${schema}".recruitment_jobs WHERE id = $1`, [id])
        if (del.rowCount === 0) {
          await client.query('ROLLBACK')
          return reply.status(404).send({ error: JOB_NOT_FOUND })
        }
        await client.query('COMMIT')
        auditTenant(schema, {
          userId: request.user.sub, action: 'recruitment.job_deleted', entity: 'recruitment_job', entityId: id,
          changes: { deletedApplications }, ip: request.ip ?? null,
        })
        return reply.send({ success: true, deletedApplications })
      } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => undefined)
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      } finally {
        client?.release()
      }
    },
  })

  // DELETE /applications/:id — effacement définitif d'une candidature (droit à
  // l'effacement, loi CI 2013-450 art. 33 ; conservation limitée, art. 16).
  // CV (bytea), texte, lettre, réponses, proposition de contrat et décisions
  // liées partent ensemble. Une candidature embauchée est devenue un dossier
  // salarié : elle n'est pas effaçable ici (409).
  fastify.delete('/applications/:id', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!UUID_PARAM_RE.test(id)) return reply.status(400).send({ error: 'Identifiant invalide' })
      if (!(await applicationInHrScope(request, schema, id))) return reply.status(404).send({ error: 'Candidature introuvable' })
      let client: PoolClient | null = null
      try {
        const found = await pool.query<{ id: string; stage: string | null }>(
          `SELECT id, stage FROM "${schema}".applications WHERE id = $1`, [id],
        )
        const row = found.rows[0]
        if (!row) return reply.status(404).send({ error: 'Candidature introuvable' })
        if (row.stage === 'hired') {
          return reply.status(409).send({
            error: 'Candidature embauchée : elle fait partie du dossier du salarié et ne peut pas être effacée ici.',
            reason: 'hired',
          })
        }
        client = await pool.connect()
        await client.query('BEGIN')
        await deleteApplicationsCascade(client, schema, [id])
        await client.query('COMMIT')
        // Journal : identifiant seulement, jamais l'identité du candidat effacé.
        auditTenant(schema, {
          userId: request.user.sub, action: 'recruitment.application_deleted', entity: 'application', entityId: id,
          changes: { stage: row.stage }, ip: request.ip ?? null,
        })
        return reply.send({ success: true })
      } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => undefined)
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      } finally {
        client?.release()
      }
    },
  })

  // ── OFFRES INTERNES (côté employé) ─────────────────────────────────────────
  // Filtre les offres visibility ∈ {internal, both} dont les critères matchent
  // le profil de l'employé connecté.
  fastify.get('/internal-jobs', {
    preHandler: [fastify.authenticate],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      try {
        // Récupère l'employé lié au user connecté
        const empRes = await pool.query<{
          id: string
          department_id: string | null
          job_level: string | null
          hire_date: string | null
          legal_entity_id: string | null
        }>(
          `SELECT id, department_id, job_level, hire_date, legal_entity_id
             FROM "${schema}".employees
             WHERE id = (SELECT u.employee_id FROM "${schema}".users u WHERE u.id = $1) OR user_id = $1 OR email = $2
             ORDER BY (id = (SELECT u.employee_id FROM "${schema}".users u WHERE u.id = $1)) DESC NULLS LAST, user_id IS NOT NULL DESC
             LIMIT 1`,
          [request.user.sub, request.user.email],
        )
        const emp = empRes.rows[0]
        if (!emp) return reply.send({ data: [] })

        const seniorityMonths = emp.hire_date
          ? Math.max(0, Math.floor(
              (Date.now() - new Date(emp.hire_date).getTime()) / (1000 * 60 * 60 * 24 * 30.4375),
            ))
          : 0

        const res = await pool.query(`
          SELECT rj.*, d.name AS department_name,
                 COUNT(a.id) FILTER (WHERE a.internal_employee_id = $1)::int AS already_applied
          FROM "${schema}".recruitment_jobs rj
          LEFT JOIN "${schema}".departments d ON d.id = rj.department_id
          LEFT JOIN "${schema}".applications a ON a.job_id = rj.id
          WHERE rj.visibility IN ('internal','both')
            AND rj.status = 'open'
            AND (COALESCE(cardinality(rj.target_departments), 0) = 0
                 OR ($2::uuid IS NOT NULL AND $2::uuid = ANY(rj.target_departments)))
            AND (COALESCE(cardinality(rj.target_job_levels), 0) = 0
                 OR ($3::varchar IS NOT NULL AND $3::varchar = ANY(rj.target_job_levels)))
            AND (rj.target_min_seniority_months IS NULL
                 OR rj.target_min_seniority_months <= $4::int)
            AND (rj.target_legal_entity_id IS NULL
                 OR rj.target_legal_entity_id = $5::uuid)
          GROUP BY rj.id, d.name
          ORDER BY rj.created_at DESC
        `, [emp.id, emp.department_id, emp.job_level, seniorityMonths, emp.legal_entity_id])
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // POST /recruitment/internal-jobs/:id/apply — postulation interne par l'employé
  fastify.post('/internal-jobs/:id/apply', {
    preHandler: [fastify.authenticate],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      const body = (request.body ?? {}) as { cover_letter?: string; phone?: string }
      try {
        const empRes = await pool.query<{
          id: string; first_name: string; last_name: string
          email: string | null; phone: string | null
        }>(
          `SELECT id, first_name, last_name, email, phone
             FROM "${schema}".employees
             WHERE id = (SELECT u.employee_id FROM "${schema}".users u WHERE u.id = $1) OR user_id = $1 OR email = $2
             ORDER BY (id = (SELECT u.employee_id FROM "${schema}".users u WHERE u.id = $1)) DESC NULLS LAST
             LIMIT 1`,
          [request.user.sub, request.user.email],
        )
        const emp = empRes.rows[0]
        if (!emp) return reply.status(403).send({ error: 'Profil employé introuvable' })

        // Empêcher les doublons
        const dup = await pool.query(
          `SELECT id FROM "${schema}".applications
            WHERE job_id = $1 AND internal_employee_id = $2`,
          [id, emp.id],
        )
        if (dup.rows[0]) {
          return reply.status(409).send({ error: 'Vous avez déjà postulé à cette offre' })
        }

        const res = await pool.query(withInitialStageHistory(schema, `
          INSERT INTO "${schema}".applications
            (job_id, first_name, last_name, email, phone, cover_letter,
             stage, source, internal_employee_id)
          SELECT rj.id, $2::varchar, $3::varchar, $4::varchar, $5::varchar, $6::text, 'new', 'internal', $7::uuid
            FROM "${schema}".recruitment_jobs rj
           WHERE rj.id = $1 AND rj.status = 'open' AND rj.visibility IN ('internal','both')
          RETURNING *
        `, '$8'), [
          id, emp.first_name, emp.last_name,
          emp.email ?? request.user.email,
          body.phone ?? emp.phone,
          body.cover_letter ?? null,
          emp.id,
          actorUuid(request.user.sub),
        ])
        // Offre inexistante, fermée ou réservée aux candidats externes : même réponse.
        if (!res.rows[0]) return reply.status(404).send({ error: 'Cette offre n\'est pas ouverte aux candidatures internes.' })
        return reply.status(201).send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── CANDIDATURES ───────────────────────────────────────────────────────────
  fastify.get('/applications', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'manager', 'readonly')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { job_id, stage, pending } = request.query as Record<string, string>
      // Périmètre filiale (habilitations) : filiale de l'OFFRE (target_legal_entity_id).
      // Les offres sans filiale ciblée suivent les règles du siège (legal_entity_id NULL).
      let sql = `SELECT a.*, rj.title AS job_title
                 FROM "${schema}".applications a
                 JOIN "${schema}".recruitment_jobs rj ON rj.id = a.job_id
                 LEFT JOIN LATERAL (SELECT rj.target_legal_entity_id AS legal_entity_id) jsc ON true
                 WHERE ${await requestHrScope(request, 'jsc')}`
      const params: unknown[] = []
      let idx = 1
      if (job_id) { sql += ` AND a.job_id = $${idx++}`; params.push(job_id) }
      if (stage)  { sql += ` AND a.stage = $${idx}`; params.push(stage) }
      // ── Barrière du pré-tri (RGPD art. 22) ────────────────────────────────
      // Le pipeline n'affiche que des dossiers tranchés par un HUMAIN. Un
      // verdict machine ne fait entrer personne : `screening_decision` est la
      // seule porte. `?pending=true` sert la file de revue, qui montre l'inverse.
      sql += pending === 'true'
        ? ` AND a.screening_decision IS NULL`
        : ` AND a.screening_decision IS NOT NULL`
      sql += ` ORDER BY a.created_at DESC`
      try {
        const res = await pool.query(sql, params)
        const maskCtx = await requestSensitiveCtx(request)
        return reply.send({ data: res.rows.map((r) => maskSensitive(stripCvBlob(r as Record<string, unknown>), maskCtx)) })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  fastify.post('/applications', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      // REC-004 — validation Zod stricte + téléphone CI (+225 suivi de 8 à 10 chiffres)
      const CI_PHONE_RE = /^\+225\d{8,10}$/
      const rhApplicationSchema = z.object({
        job_id:       z.guid('Offre invalide'),
        first_name:   z.string().min(1, 'Prénom requis').max(100).trim(),
        last_name:    z.string().min(1, 'Nom requis').max(100).trim(),
        email:        z.preprocess(v => (v === '' ? undefined : v), z.email(EMAIL_INVALID_MESSAGE).max(255).toLowerCase().optional()),
        phone:        z.preprocess(v => (v === '' ? undefined : v),
                        z.string().refine(s => CI_PHONE_RE.test(String(s).replace(/\s/g, '')),
                          'Téléphone CI invalide : +225 suivi de 8 à 10 chiffres').optional()),
        cover_letter: z.string().max(5000).optional(),
        cv_text:      z.string().max(50000).optional(),
        source:       z.string().max(50).optional(),
      }).strict()
      const parsed = rhApplicationSchema.safeParse(request.body)
      if (!parsed.success) {
        const emailIssue = parsed.error.issues.find((i) => i.path[0] === 'email')
        return reply.status(400).send({
          error: emailIssue ? emailIssue.message : 'Validation',
          issues: parsed.error.flatten(),
        })
      }
      const body = parsed.data
      if (!body.email && !body.phone) {
        return reply.status(400).send({ error: 'Renseignez au moins un email ou un téléphone pour joindre le candidat.' })
      }
      // Habilitations : candidature sur une offre hors périmètre = offre introuvable, rien d'écrit.
      if (!(await jobInHrScope(request, schema, body.job_id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      try {
        // Anti-doublon atomique : même offre + même email ou même téléphone →
        // aucune ligne insérée (double clic, réseau lent, ressaisie).
        const res = await pool.query(withInitialStageHistory(schema, `
          INSERT INTO "${schema}".applications
            (job_id, first_name, last_name, email, phone, cover_letter,
             cv_text, stage, source)
          SELECT $1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, 'new', $8::text
          WHERE NOT EXISTS (
            SELECT 1 FROM "${schema}".applications d
            WHERE d.job_id = $1::uuid
              AND ((d.email IS NOT NULL AND lower(d.email) = lower($4::text))
                OR (d.phone IS NOT NULL AND d.phone = $5::text))
          )
          RETURNING *
        `, '$9'), [
          body.job_id, body.first_name, body.last_name, body.email ?? null,
          body.phone ? body.phone.replace(/\s/g, '') : null, body.cover_letter ?? null,
          body.cv_text ?? null,
          body.source ?? 'manual',
          actorUuid(request.user.sub),
        ])
        if (res.rows.length === 0) {
          return reply.status(409).send({ error: 'Ce candidat a déjà postulé à cette offre (même email ou même téléphone).' })
        }
        return reply.status(201).send({ data: maskSensitive(res.rows[0] as Record<string, unknown>, await requestSensitiveCtx(request)) })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  fastify.patch('/applications/:id/stage', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      const parsedBody = stageBodySchema.safeParse(request.body ?? {})
      if (!parsedBody.success) {
        const stageIssue = parsedBody.error.issues.some((i) => i.path[0] === 'stage')
        return reply.status(400).send({
          error: stageIssue ? 'Stage invalide' : 'Données invalides',
          details: parsedBody.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        })
      }
      const { stage, notes, rejection_reason: rejectionReason, rejection_note: rejectionNote, employee } = parsedBody.data
      // Rejet par une action humaine (fiche, kanban, bouton) : motif de la
      // liste fermée OBLIGATOIRE — l'entonnoir et les statistiques de motifs
      // n'ont de valeur que si chaque sortie est qualifiée. `rejected_auto_screening`
      // est réservé au pré-tri (décision /screening), jamais saisi ici.
      if (stage === 'rejected' && !rejectionReason) {
        return reply.status(400).send({
          error: 'Motif de rejet obligatoire', code: 'REJECTION_REASON_REQUIRED',
          details: [{ path: 'rejection_reason', message: 'Choisissez un motif de rejet dans la liste' }],
        })
      }
      if (rejectionReason === 'rejected_auto_screening') {
        return reply.status(400).send({
          error: 'Motif réservé au pré-tri automatique', code: 'REJECTION_REASON_RESERVED',
          details: [{ path: 'rejection_reason', message: 'Ce motif est posé uniquement par le pré-tri des CV' }],
        })
      }
      try {
        // Périmètre filiale : candidature d'une offre hors périmètre = introuvable.
        if (!(await applicationInHrScope(request, schema, id))) {
          return reply.status(404).send({ error: 'Candidature introuvable' })
        }
        // Embauche : la fiche employé (et son parcours d'intégration) est créée
        // AVANT le changement d'étape — si elle échoue, l'étape ne bouge pas.
        let hire: HireResult | null = null
        if (stage === 'hired') {
          try {
            hire = await hireApplication(schema, id, employee ?? {}, {
              userId: request.user.sub, ip: request.ip ?? null, scopeSql: await requestHrScope(request, 'e'),
            })
          } catch (err) {
            if (err instanceof HireError) {
              return reply.status(err.statusCode).send({ error: err.message, code: err.code })
            }
            throw err
          }
          if (!hire) return reply.status(404).send({ error: 'Candidature introuvable' })
        }

        // Changement d'étape + historique dans la MÊME instruction (CTE).
        const res = await pool.query(`
          WITH prev AS (
            SELECT id, stage FROM "${schema}".applications WHERE id = $3 FOR UPDATE
          ),
          upd AS (
            UPDATE "${schema}".applications a
               SET stage = $1::text, notes = COALESCE($2::text, a.notes),
                   hired_at = CASE WHEN $1::text = 'hired' THEN COALESCE(a.hired_at, now()) ELSE NULL END,
                   rejection_reason = CASE WHEN $1::text = 'rejected' THEN COALESCE($4::text, a.rejection_reason) ELSE NULL END,
                   rejection_note = CASE WHEN $1::text = 'rejected' THEN COALESCE($5::text, a.rejection_note) ELSE NULL END,
                   updated_at = now()
              FROM prev
             WHERE a.id = prev.id
            RETURNING a.*
          ),
          stage_hist AS (
            INSERT INTO "${schema}".application_stage_history (application_id, from_stage, to_stage, changed_by)
            SELECT upd.id, prev.stage, upd.stage, $6::uuid
              FROM upd JOIN prev ON prev.id = upd.id
             WHERE prev.stage IS DISTINCT FROM upd.stage
          )
          SELECT * FROM upd
        `, [
          stage, notes || null, id,
          rejectionReason ?? null, rejectionNote?.trim() || null,
          actorUuid(request.user.sub),
        ])
        const app = res.rows[0]

        // Feedback loop IA : on snapshot la décision pour alimenter le few-shot des
        // prochaines pré-sélections de ce tenant. Uniquement sur hired/rejected
        // (signaux forts). Non bloquant si la table n'existe pas encore.
        // OWASP A03 : on neutralise les sauts de ligne et caractères de contrôle
        // dans ai_summary pour limiter les vecteurs de prompt injection (le texte
        // sera réinjecté dans le prompt de la prochaine pré-sélection).
        if (app && (stage === 'hired' || stage === 'rejected')) {
          const summaryClean = (app.ai_summary ?? '')
            .toString()
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .trim()
            .slice(0, 200)
          const anchorParts = [
            `${app.first_name ?? ''} ${app.last_name ?? ''}`.trim(),
            summaryClean,
          ].filter(Boolean)
          pool.query(
            `INSERT INTO "${schema}".recruitment_decisions
               (job_id, application_id, decision, decided_by,
                prior_ai_score, prior_ai_recommendation, candidate_anchor)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              app.job_id, app.id, stage, request.user.sub,
              app.ai_score ?? null,
              app.ai_recommendation ?? null,
              anchorParts.join(' — ') || null,
            ],
          ).catch(() => { /* table absente : migration lazy au prochain preselect */ })

          // OWASP A09 : trace explicite de la décision (qui, sur qui, quand,
          // avec quel score IA prior). Hire/reject est un événement de sécurité
          // significatif au sens RGPD (décision impactant un candidat).
          auditTenant(schema, { userId: request.user.sub, action: stage === 'hired' ? 'recruitment.hired' : 'recruitment.rejected', entity: 'application', entityId: app.id, changes: {
                jobId: app.job_id,
                priorAiScore: app.ai_score ?? null,
                priorAiRecommendation: app.ai_recommendation ?? null,
              }, ip: request.ip ?? null })
        }

        return reply.send({ data: maskSensitive(app, await requestSensitiveCtx(request)), ...(hire ? { hire } : {}) })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── PRÉ-REMPLISSAGE DE LA FICHE EMPLOYÉ À L'EMBAUCHE ───────────────────────
  // Lu par la modale « Créer la fiche employé » avant le passage en `hired` :
  // valeurs issues de la candidature, de l'offre et du dernier contrat généré,
  // plus la fiche existante qui serait reliée (même email / candidat interne).
  // RBAC : celui de la création d'employé (admin / hr_manager / hr_officer).
  fastify.get('/applications/:id/hire-prefill', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      const { id } = request.params as { id: string }
      if (!UUID_PARAM_RE.test(id)) return reply.status(400).send({ error: 'application id invalide (UUID requis)' })
      try {
        await ensureRecruitmentSchemaMigrated(schema)
        if (!(await applicationInHrScope(request, schema, id))) {
          return reply.status(404).send({ error: 'Candidature introuvable' })
        }
        const prefill = await getHirePrefill(schema, id, await requestHrScope(request, 'e'))
        if (!prefill) return reply.status(404).send({ error: 'Candidature introuvable' })
        return reply.send({ data: maskSensitive(prefill, await requestSensitiveCtx(request)) })
      } catch (err) {
        fastify.log.error({ err }, 'hire-prefill failed')
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── GÉNÉRATION CONTRAT OHADA À L'EMBAUCHE (REC-007) ────────────────────────
  // POST /applications/:id/contract → PDF CDI/CDD conforme Code du Travail CI +
  // OHADA, à partir de la candidature recrutée et des infos employeur du tenant.
  // L'admin complète les informations contractuelles (salaire, dates, cadre, NNI)
  // au moment de l'embauche. RBAC : seuls admin/hr_manager/hr_officer.
  const contractBodySchema = z.object({
    type:      z.enum(['cdi_ci', 'cdd_ci']).default('cdi_ci'),
    salary:    z.number().int().positive().max(100_000_000).optional(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date début invalide (YYYY-MM-DD)').optional(),
    endDate:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date fin invalide (YYYY-MM-DD)').optional(),
    isCadre:   z.boolean().optional(),
    nni:       z.string().max(50).trim().optional(),
    category:  z.string().max(50).trim().optional(),
    jobTitle:  z.string().max(150).trim().optional(),
  })

  fastify.post('/applications/:id/contract', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await applicationInHrScope(request, schema, id))) {
        return reply.status(404).send({ error: 'Candidature introuvable' })
      }

      const parsed = contractBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Données invalides' })
      }
      const body = parsed.data
      // Le contrat contient le salaire : jamais produit sans la case données sensibles.
      if (await denyUnlessSensitive(request, reply)) return

      if (body.type === 'cdd_ci' && !body.endDate) {
        return reply.status(400).send({ error: 'Un CDD requiert une date de fin (endDate)' })
      }

      try {
        // Option tenant (admin) — fail-closed : désactivée → 403 explicite.
        if (!(await isContractGenerationEnabled(schema))) {
          return reply.status(403).send(CONTRACT_GENERATION_DISABLED)
        }

        // Candidature + offre liée (titre de poste, type de contrat, filiale)
        const appRes = await pool.query<{
          id: string; first_name: string; last_name: string; stage: string
          job_title: string | null; job_contract_type: string | null
          salary_min: number | null; salary_max: number | null; job_location: string | null
          job_legal_entity_id?: string | null
        }>(
          `SELECT a.id, a.first_name, a.last_name, a.stage,
                  rj.title AS job_title, rj.contract_type AS job_contract_type,
                  rj.salary_min, rj.salary_max, rj.location AS job_location,
                  rj.target_legal_entity_id AS job_legal_entity_id
             FROM "${schema}".applications a
             LEFT JOIN "${schema}".recruitment_jobs rj ON rj.id = a.job_id
            WHERE a.id = $1`,
          [id],
        )
        const app = appRes.rows[0]
        if (!app) {
          return reply.status(404).send({ error: 'Candidature introuvable' })
        }

        // Employeur : filiale de l'offre si renseignée, sinon le tenant
        // (mentions légales + logo + couleur principale pour l'habillage).
        const employer = await loadContractEmployer(schema, app.job_legal_entity_id ?? null)
        const legal = employer.legal

        const salary = body.salary
          ?? app.salary_max ?? app.salary_min ?? undefined
        const { title, markdown } = generateHRDocument({
          type: body.type as HrDocumentType,
          tenantName: legal.name,
          city: legal.city ?? app.job_location ?? undefined,
          employer: {
            cnpsNumber: legal.cnpsNumber ?? undefined,
            rccm: legal.rccm ?? undefined,
            address: legal.address ? [legal.address, legal.city].filter(Boolean).join(', ') : undefined,
          },
          employee: {
            firstName: app.first_name,
            lastName:  app.last_name,
            nni:       body.nni,
            jobTitle:  body.jobTitle ?? app.job_title ?? undefined,
            category:  body.category,
          },
          salary: typeof salary === 'number' ? salary : undefined,
          startDate: body.startDate,
          endDate:   body.endDate,
          isCadre:   body.isCadre,
        })

        const pdf = await renderHrDocumentPdf(markdown, employer.branding)

        // Conditions de l'offre mémorisées pour pré-remplir la fiche employé à
        // l'embauche (type, salaire, dates, catégorie). Le NNI n'est PAS stocké
        // ici (donnée sensible, chiffrée sur la fiche uniquement).
        const offerDetails = {
          type: body.type,
          ...(typeof salary === 'number' ? { salary } : {}),
          ...(body.startDate ? { startDate: body.startDate } : {}),
          ...(body.endDate ? { endDate: body.endDate } : {}),
          ...(body.isCadre !== undefined ? { isCadre: body.isCadre } : {}),
          ...(body.category ? { category: body.category } : {}),
          ...(body.jobTitle ? { jobTitle: body.jobTitle } : {}),
          generatedAt: new Date().toISOString(),
        }
        // Chaque génération = nouvelle VERSION de la proposition (historique
        // conservé). La version courante est aussi gardée sur la candidature
        // pour être versée au dossier salarié à l'embauche (contract_proposal).
        const fileName = proposalFileName(body.type, app.last_name)
        const pdfBuffer = Buffer.from(pdf)
        let version: number | null = null
        try {
          const saved = await saveContractProposal(schema, {
            applicationId: app.id, legalEntityId: employer.legalEntityId, contractType: body.type,
            offerDetails, markdown, pdf: pdfBuffer, fileName, createdBy: actorUuid(request.user.sub),
          })
          version = saved.version
          await fileProposalForHiredApplication(schema, app.id, { userId: request.user.sub, ip: request.ip ?? null })
            .catch((err: unknown) => { fastify.log.warn({ err }, 'proposition non versée au dossier salarié') })
        } catch (err) {
          // Rétro-compatibilité : le PDF reste renvoyé même si l'historique échoue.
          fastify.log.warn({ err }, 'proposition de contrat non mémorisée')
        }

        // OWASP A09 : trace la génération du contrat (acte RH significatif)
        auditTenant(schema, { userId: request.user.sub, action: 'recruitment.contract_generated', entity: 'application', entityId: app.id, changes: { type: body.type, title, version, legalEntityId: employer.legalEntityId }, ip: request.ip ?? null })

        if (version !== null) reply.header('X-Contract-Proposal-Version', String(version))
        return reply
          .header('Content-Type', 'application/pdf')
          .header('Content-Disposition', `inline; filename="${fileName}"`)
          .send(pdfBuffer)
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── UPLOAD CV (multipart) ──────────────────────────────────────────────────
  // OWASP A03 (content type spoofing) : allowlist stricte sur le MIME du fichier
  // et taille max 10 MB. Stocke à la fois le binaire (cv_blob pour viewer UI)
  // et le texte extrait (cv_text pour analyse IA — extraction PDF native dans
  // un sprint suivant).
  const CV_ALLOWED_MIMES = new Set([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain',
  ])
  const CV_MAX_BYTES = 10 * 1024 * 1024
  fastify.post('/applications/:id/upload-cv', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await applicationInHrScope(request, schema, id))) {
        return reply.status(404).send({ error: 'Candidature introuvable' })
      }
      try {
        if (!request.isMultipart()) return reply.status(400).send({ error: 'Aucun fichier reçu' })
        const file = await request.file()
        if (!file) return reply.status(400).send({ error: 'Aucun fichier reçu' })

        // OWASP A03 (content type spoofing) : allowlist stricte du MIME
        const mimetype = (file.mimetype || '').toLowerCase()
        if (!CV_ALLOWED_MIMES.has(mimetype)) {
          return reply.status(400).send({
            error: 'Format de fichier non autorisé. Accepté : PDF, DOC, DOCX, TXT.',
          })
        }

        const buf = await file.toBuffer()
        if (buf.byteLength > CV_MAX_BYTES) {
          return reply.status(400).send({
            error: `Fichier trop volumineux (max ${CV_MAX_BYTES / (1024 * 1024)} MB).`,
          })
        }
        // OWASP A03 — le MIME est DÉCLARÉ par le client : on vérifie que le
        // contenu réel porte bien la signature du format annoncé (un exécutable
        // renommé en .pdf est rejeté ici, pas stocké puis servi à un RH).
        if (!isMagicByteConsistent(buf, mimetype)) {
          return reply.status(400).send({
            error: 'Le contenu du fichier ne correspond pas au format annoncé.',
          })
        }
        // OWASP A08 — analyse antivirale (désactivée si CLAMAV_HOST absent).
        const av = await scanBuffer(buf)
        if (!av.clean) return reply.status(400).send({ error: scanRejectionMessage(av) })
        // Extraction texte : PDF natif via unpdf, sinon UTF-8 (TXT direct,
        // DOC/DOCX partiel — extraction native dans un sprint suivant).
        const cvText = await extractCvText(buf, mimetype)
        const filename = file.filename || 'cv.bin'
        const cvUrl = `local://${filename}`
        const res = await pool.query(`
          UPDATE "${schema}".applications
          SET cv_url = $1,
              cv_text = $2,
              cv_blob = $3,
              cv_mime_type = $4,
              cv_filename = $5,
              cv_size_bytes = $6,
              updated_at = now()
          WHERE id = $7 RETURNING id, cv_url, cv_filename, cv_mime_type, cv_size_bytes
        `, [cvUrl, cvText, buf, mimetype, filename, buf.byteLength, id])
        if (!res.rows[0]) return reply.status(404).send({ error: 'Candidature introuvable' })
        return reply.send({ data: res.rows[0] })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur upload CV' })
      }
    },
  })

  // ── DOWNLOAD CV BLOB (pour viewer UI) ──────────────────────────────────────
  // Streame le binaire du CV stocké en cv_blob avec le bon Content-Type pour
  // que le navigateur affiche le PDF inline ou propose un téléchargement.
  // OWASP A05 : X-Content-Type-Options: nosniff pour bloquer le MIME sniffing.
  fastify.get('/applications/:id/cv-file', {
    // OWASP A01 — le CV (PII candidat) n'est accessible qu'aux rôles qui recrutent
    // activement. 'readonly' (consultation passive) retiré : il ne doit pas tirer
    // les binaires CV.
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'manager')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await applicationInHrScope(request, schema, id))) {
        return reply.status(404).send({ error: 'Candidature introuvable' })
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return reply.status(400).send({ error: 'application id invalide (UUID requis)' })
      }
      try {
        const res = await pool.query<{
          cv_blob: Buffer | null
          cv_mime_type: string | null
          cv_filename: string | null
        }>(
          `SELECT cv_blob, cv_mime_type, cv_filename
             FROM "${schema}".applications WHERE id = $1`,
          [id],
        )
        const row = res.rows[0]
        if (!row || !row.cv_blob) {
          return reply.status(404).send({ error: 'Aucun CV binaire stocké pour cette candidature' })
        }
        const mime = row.cv_mime_type ?? 'application/octet-stream'
        const filename = row.cv_filename ?? 'cv.bin'
        const safeName = filename.replace(/[^\w.-]/g, '_')
        reply
          .header('Content-Type', mime)
          .header('Content-Disposition', `inline; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(filename)}`)
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'private, max-age=60')
        return reply.send(row.cv_blob)
      } catch (err) {
        fastify.log.error({ err }, 'cv-file fetch failed')
        return reply.status(500).send({ error: 'Erreur récupération CV' })
      }
    },
  })

  // ── ANALYSE IA d'un CV (choix du modèle dans la requête) ───────────────────
  // Rate limit dédié : l'appel IA est coûteux (~$0.01-0.05 par analyse).
  // 10 req/min/IP empêche les abus de quota et la facture surprise.
  fastify.post('/applications/:id/analyze-cv', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await applicationInHrScope(request, schema, id))) {
        return reply.status(404).send({ error: 'Candidature introuvable' })
      }
      const { model: rawModel, cv_text: overrideCv } =
        (request.body ?? {}) as { model?: string; cv_text?: string }
      const model: AiModelChoice = rawModel === 'mistral' ? 'mistral' : 'claude'

      try {
        const appRes = await pool.query<{
          id: string; job_id: string
          cv_text: string | null; cover_letter: string | null
          cv_blob: Buffer | null; cv_mime_type: string | null
        }>(
          `SELECT id, job_id, cv_text, cover_letter, cv_blob, cv_mime_type
             FROM "${schema}".applications WHERE id = $1`,
          [id],
        )
        const app = appRes.rows[0]
        if (!app) return reply.status(404).send({ error: 'Candidature introuvable' })

        const cvText = overrideCv ?? app.cv_text ?? app.cover_letter ?? ''
        if (!cvText || cvText.trim().length < 50) {
          return reply.status(400).send({
            error: 'CV trop court ou manquant. Téléversez un CV avant l\'analyse.',
          })
        }

        const jobRes = await pool.query<JobContext>(
          `SELECT title, description, requirements, contract_type, location,
                  salary_min::float AS "salaryMin", salary_max::float AS "salaryMax",
                  contract_type AS "contractType"
             FROM "${schema}".recruitment_jobs WHERE id = $1`,
          [app.job_id],
        )
        const job = jobRes.rows[0]
        if (!job) return reply.status(404).send({ error: 'Offre liée introuvable' })

        // Fallback Claude Vision : si le PDF est stocké, on le passe à analyzeCV
        // qui décidera (selon la qualité du texte extrait) s'il bascule sur le
        // mode document natif.
        const pdfFallback = app.cv_mime_type === 'application/pdf' ? app.cv_blob : null
        const result = await analyzeCV(model, job, cvText, undefined, pdfFallback, await resolveAiCreds(schema))

        const upd = await pool.query(`
          UPDATE "${schema}".applications
          SET ai_score = $1,
              ai_summary = $2,
              ai_recommendation = $3,
              ai_match_percentage = $4,
              ai_strengths = $5,
              ai_gaps = $6,
              ai_red_flags = $7,
              ai_interview_questions = $8,
              ai_model_used = $9,
              ai_signals_used = $10,
              ai_demographic_risk_note = $11,
              ai_analyzed_at = now(),
              updated_at = now()
          WHERE id = $12 RETURNING *
        `, [
          result.score, result.summary, result.recommendation,
          result.matchPercentage,
          JSON.stringify(result.strengths),
          JSON.stringify(result.gaps),
          JSON.stringify(result.redFlags),
          JSON.stringify(result.interviewQuestions),
          result.modelUsed,
          JSON.stringify(result.signalsUsed ?? []),
          result.demographicRiskNote ?? null,
          id,
        ])

        // OWASP A09 : trace de l'usage IA (qui, sur qui, avec quel modèle,
        // quel score). Non-bloquant si audit_log absent.
        auditTenant(schema, { userId: request.user.sub, action: 'recruitment.analyze_cv', entity: 'application', entityId: id, changes: { model: result.modelUsed, score: result.score, recommendation: result.recommendation }, ip: request.ip ?? null })

        return reply.send({ data: maskSensitive(upd.rows[0], await requestSensitiveCtx(request)), analysis: result })
      } catch (err) {
        // OWASP A10 : ne pas exposer les détails internes au client.
        // On loge le message complet côté serveur, on retourne un message
        // générique safe — sauf cas explicitement utiles à l'utilisateur
        // (clé manquante / CV trop court / modèle non configuré).
        const raw = err instanceof Error ? err.message : ''
        fastify.log.error({ err }, 'analyze-cv failed')
        const isUserActionable = /CV trop court|configuré|inconnu|stub/i.test(raw)
        return reply.status(/aucun modèle IA configuré/i.test(raw) ? 503 : 500).send({
          error: isUserActionable ? raw : 'Erreur lors de l\'analyse IA. Réessayez plus tard.',
        })
      }
    },
  })

  // ── PRÉ-SÉLECTION EN LOT (batch) ───────────────────────────────────────────
  // Analyse en série toutes les candidatures non encore traitées d'une offre
  // (par défaut stage='new'). Coût IA borné par maxCandidates (≤ 50/appel) et
  // par le rate-limit (3 req/min). Audit log par lot, pas par CV individuel.
  // Optionnel : `criteria.focus` injecté dans les requirements de l'offre pour
  // orienter le scoring IA selon les priorités du recruteur.
  fastify.post('/jobs/:id/preselect', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id: jobId } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, jobId))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const body = (request.body ?? {}) as {
        model?: string
        stages?: string[]
        force?: boolean
        maxCandidates?: number
        criteria?: { focus?: string }
      }

      const model: AiModelChoice = body.model === 'mistral' ? 'mistral' : 'claude'
      const requestedStages = Array.isArray(body.stages) && body.stages.length > 0
        ? body.stages : ['new']
      const invalidStage = requestedStages.find((s) => !(STAGES as readonly string[]).includes(s))
      if (invalidStage) {
        return reply.status(400).send({ error: `Stage invalide : ${invalidStage}` })
      }
      const force = body.force === true
      const maxCandidatesRaw = typeof body.maxCandidates === 'number' ? body.maxCandidates : 20
      const maxCandidates = Math.min(Math.max(Math.floor(maxCandidatesRaw), 1), 50)
      const criteriaFocus = body.criteria?.focus?.trim() || null

      try {
        const jobRes = await pool.query<JobContext & { ai_focus_text: string | null; screening_criteria: unknown }>(
          `SELECT title, description, requirements, contract_type, location,
                  salary_min::float AS "salaryMin", salary_max::float AS "salaryMax",
                  contract_type AS "contractType",
                  ai_focus_text, screening_criteria
             FROM "${schema}".recruitment_jobs WHERE id = $1`,
          [jobId],
        )
        const job = jobRes.rows[0]
        if (!job) return reply.status(404).send({ error: 'Offre introuvable' })

        // Critère effectif : si body.criteria.focus fourni → écrit ai_focus_text
        // dans le job (persistance). Sinon, fallback sur la valeur stockée.
        const effectiveFocus = criteriaFocus ?? job.ai_focus_text?.trim() ?? null
        if (criteriaFocus !== null && criteriaFocus !== job.ai_focus_text) {
          await pool.query(
            `UPDATE "${schema}".recruitment_jobs
                SET ai_focus_text = $1, updated_at = now()
              WHERE id = $2`,
            [criteriaFocus, jobId],
          )
        }

        const appsRes = await pool.query<{
          id: string
          cv_text: string | null
          cover_letter: string | null
          cv_blob: Buffer | null
          cv_mime_type: string | null
          first_name: string
          last_name: string
          expected_salary: number | null
        }>(
          `SELECT id, cv_text, cover_letter, cv_blob, cv_mime_type, first_name, last_name,
                  expected_salary
             FROM "${schema}".applications
            WHERE job_id = $1
              AND stage = ANY($2::text[])
              ${force ? '' : 'AND ai_analyzed_at IS NULL'}
            ORDER BY created_at ASC
            LIMIT $3`,
          [jobId, requestedStages, maxCandidates],
        )
        const candidates = appsRes.rows

        if (candidates.length === 0) {
          return reply.send({
            total: 0,
            analyzed: 0,
            skipped: 0,
            failed: 0,
            top: [],
            model,
            message: 'Aucune candidature à analyser pour ces stages.',
          })
        }

        const enrichedJob: JobContext = effectiveFocus
          ? {
              ...job,
              requirements: [job.requirements?.trim(), `Priorité du recruteur : ${effectiveFocus}`]
                .filter(Boolean).join('\n\n'),
            }
          : job

        // Feedback loop : on injecte les 8 dernières décisions du tenant pour
        // calibrer le scoring IA sur ses préférences réelles. Non bloquant si
        // la table n'existe pas encore (tenants pré-migration).
        const decisionExamples: RecruiterDecisionExample[] = await pool.query<{
          decision: string
          prior_ai_score: number | null
          candidate_anchor: string | null
        }>(
          `SELECT decision, prior_ai_score, candidate_anchor
             FROM "${schema}".recruitment_decisions
            WHERE candidate_anchor IS NOT NULL
            ORDER BY decided_at DESC
            LIMIT 8`,
        ).then((r) => r.rows
          .filter((row) => row.decision === 'hired' || row.decision === 'rejected')
          .map((row) => ({
            decision: row.decision as 'hired' | 'rejected',
            priorAiScore: row.prior_ai_score,
            anchor: row.candidate_anchor!,
          }))
        ).catch(() => [])

        let analyzed = 0
        let skipped = 0
        let failed = 0
        const results: Array<{
          id: string
          score: number
          recommendation: string
          firstName: string
          lastName: string
        }> = []

        // Credentials IA résolus une seule fois pour tout le batch (clé tenant ou
        // repli plateforme) — évite une lecture ai_settings par candidat.
        const creds = await resolveAiCreds(schema)

        // Critères de pré-tri de l'offre, lus UNE FOIS pour tout le lot.
        // Jusqu'ici ils étaient enregistrés par l'interface puis jamais relus :
        // `evaluateScreening` n'était appelé par aucun code de production.
        const criteria = sanitizeCriteria(job.screening_criteria ?? {})

        for (const c of candidates) {
          const cvText = c.cv_text ?? c.cover_letter ?? ''
          if (!cvText || cvText.trim().length < 50) {
            skipped++
            continue
          }
          try {
            const pdfFallback = c.cv_mime_type === 'application/pdf' ? c.cv_blob : null
            const result = await analyzeCV(model, enrichedJob, cvText, decisionExamples, pdfFallback, creds)

            // L'IA EXTRAIT (flou, subjectif) ; les règles DÉCIDENT (objectif,
            // reproductible, explicable). `CvExtractedData` a exactement la forme
            // de `CandidateExtracted`, au champ `expectedSalary` près — lequel
            // vient de la candidature, pas du modèle.
            const ex = result.extracted ?? null
            const extracted: CandidateExtracted = {
              ...(ex ?? {}),
              expectedSalary: c.expected_salary ?? null,
            }
            const cvVerdict = evaluateScreening(criteria, extracted, result.score)
            // Pas de questions ici : elles sont évaluées au dépôt. Le verdict
            // reste une PROPOSITION — aucune candidature n'est rejetée sans
            // décision humaine (cf. screening_decision).
            const combined = combineVerdicts({ failedRules: [] }, cvVerdict)

            await pool.query(`
              UPDATE "${schema}".applications
              SET ai_score = $1,
                  ai_summary = $2,
                  ai_recommendation = $3,
                  ai_match_percentage = $4,
                  ai_strengths = $5,
                  ai_gaps = $6,
                  ai_red_flags = $7,
                  ai_interview_questions = $8,
                  ai_model_used = $9,
                  ai_signals_used = $10,
                  ai_demographic_risk_note = $11,
                  ai_analyzed_at = now(),
                  ai_years_experience = $13,
                  ai_skills = $14,
                  ai_diploma = $15,
                  ai_location = $16,
                  ai_languages = $17,
                  screening_verdict = $18,
                  screening_failed_rules = $19,
                  screened_at = now(),
                  updated_at = now()
              WHERE id = $12
            `, [
              result.score, result.summary, result.recommendation,
              result.matchPercentage,
              JSON.stringify(result.strengths),
              JSON.stringify(result.gaps),
              JSON.stringify(result.redFlags),
              JSON.stringify(result.interviewQuestions),
              result.modelUsed,
              JSON.stringify(result.signalsUsed ?? []),
              result.demographicRiskNote ?? null,
              c.id,
              // Extraction structurée PERSISTÉE : ces colonnes existaient depuis
              // longtemps et n'étaient écrites par aucun code — l'IA extrayait
              // ces données puis on les jetait. Sans elles, le recalcul des
              // compteurs (screening/preview) n'aurait rien à évaluer et
              // déclarerait tout le monde conforme.
              ex?.yearsExperience ?? null,
              JSON.stringify(ex?.skills ?? []),
              ex?.highestDiploma ?? null,
              ex?.location ?? null,
              JSON.stringify(ex?.languages ?? []),
              combined.verdict,
              JSON.stringify(combined.failedRules),
            ])
            analyzed++
            results.push({
              id: c.id,
              score: result.score,
              recommendation: result.recommendation,
              firstName: c.first_name,
              lastName: c.last_name,
            })
          } catch (err) {
            fastify.log.error({ err, candidateId: c.id }, 'preselect: analyze failed for candidate')
            failed++
          }
        }

        auditTenant(schema, { userId: request.user.sub, action: 'recruitment.preselect_batch', entity: 'recruitment_job', entityId: jobId, changes: {
             model, stages: requestedStages, force,
             analyzed, skipped, failed,
             effectiveFocus,
             focusSource: criteriaFocus !== null ? 'request' : (job.ai_focus_text ? 'job-stored' : null),
             learningExamples: decisionExamples.length,
           }, ip: request.ip ?? null })

        const top = results.sort((a, b) => b.score - a.score).slice(0, 10)

        return reply.send({
          total: candidates.length,
          analyzed,
          skipped,
          failed,
          top,
          model,
          effectiveFocus,
          learningExamples: decisionExamples.length,
        })
      } catch (err) {
        fastify.log.error({ err }, 'preselect-batch failed')
        return reply.status(500).send({
          error: 'Erreur lors de la pré-sélection en lot. Réessayez plus tard.',
        })
      }
    },
  })

  // ── HISTORIQUE D'APPRENTISSAGE IA (decisions-history) ──────────────────────
  // Lecture seule des décisions hire/reject qui alimentent le feedback loop
  // few-shot du tenant. Sert à expliquer pourquoi un score IA est ce qu'il est :
  // « voici les 23 décisions de votre équipe qui ont calibré le scoring ».
  // RBAC : ouvert à toutes les vues recrutement (admin/hr/manager/readonly).
  // Renvoie [] proprement si la table n'a pas encore été créée pour le tenant.
  fastify.get('/jobs/:id/decisions-history', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer', 'manager', 'readonly')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id: jobId } = request.params as { id: string }
      // OWASP A03 : valider que jobId est bien un UUID (évite l'injection même si bindé)
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
        return reply.status(400).send({ error: 'jobId invalide (UUID requis)' })
      }
      if (!(await jobInHrScope(request, schema, jobId))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const { limit: limitRaw } = request.query as { limit?: string }
      const limit = Math.min(Math.max(parseInt(limitRaw ?? '50', 10) || 50, 1), 100)

      try {
        const res = await pool.query<{
          id: string
          decision: 'hired' | 'rejected'
          decided_at: Date
          decided_by: string | null
          prior_ai_score: number | null
          prior_ai_recommendation: string | null
          candidate_anchor: string | null
        }>(
          `SELECT id, decision, decided_at, decided_by,
                  prior_ai_score, prior_ai_recommendation, candidate_anchor
             FROM "${schema}".recruitment_decisions
            WHERE job_id = $1
            ORDER BY decided_at DESC
            LIMIT $2`,
          [jobId, limit],
        )
        const counts = res.rows.reduce(
          (acc, r) => {
            if (r.decision === 'hired') acc.hired++
            else if (r.decision === 'rejected') acc.rejected++
            return acc
          },
          { hired: 0, rejected: 0 },
        )
        return reply.send({
          data: res.rows,
          counts,
          total: res.rows.length,
        })
      } catch (err) {
        // Table absente (tenant pré-migration) → renvoyer une liste vide, pas 500
        const msg = err instanceof Error ? err.message : ''
        if (/recruitment_decisions/i.test(msg) && /does not exist|n'existe pas/i.test(msg)) {
          return reply.send({ data: [], counts: { hired: 0, rejected: 0 }, total: 0 })
        }
        fastify.log.error({ err }, 'decisions-history failed')
        return reply.status(500).send({
          error: 'Erreur lors du chargement de l\'historique. Réessayez plus tard.',
        })
      }
    },
  })

  // ── PAGE CARRIÈRES PUBLIQUE (sans auth) ────────────────────────────────────
  // Liste des offres externes/both d'un tenant. Tenant résolu par slug.
  // Retourne aussi le branding (logo, couleurs, ville) pour thématiser la page.
  fastify.get('/public/:tenantSlug/jobs', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    handler: async (request, reply) => {
      const { tenantSlug } = request.params as { tenantSlug: string }
      const tenant = await pool.query<{
        schema_name: string; name: string; slug: string
        primary_color: string | null; secondary_color: string | null
        logo_url: string | null; city: string | null; sector: string | null
        application_retention_months: number | null; recruitment_privacy_contact: string | null
      }>(
        `SELECT schema_name, name, slug, primary_color, secondary_color,
                logo_url, city, sector, application_retention_months, recruitment_privacy_contact
           FROM platform.tenants
          WHERE slug = $1 AND status IN ('active','trial')
          LIMIT 1`,
        [tenantSlug],
      )
      if (!tenant.rows[0]) return reply.status(404).send({ error: 'Entreprise introuvable' })
      const t = tenant.rows[0]
      await ensureRecruitmentSchemaMigrated(t.schema_name)
      const jobs = await pool.query(`
        SELECT id, title, location, contract_type, salary_min, salary_max,
               currency, description, requirements, public_slug,
               reference, experience_level, job_level, sector, required_education,
               benefits, work_mode, start_date, recruitment_process,
               created_at, published_at,
               (SELECT count(*)::int FROM "${t.schema_name}".applications a
                  WHERE a.job_id = rj.id) AS applications_count
          FROM "${t.schema_name}".recruitment_jobs rj
          WHERE status = 'open' AND visibility IN ('external','both')
          ORDER BY published_at DESC NULLS LAST, created_at DESC
      `)
      return reply.send({
        tenant: {
          name: t.name, slug: t.slug, city: t.city, sector: t.sector,
          primaryColor: t.primary_color ?? '#E85D04',
          secondaryColor: t.secondary_color ?? '#F48C06',
          logoUrl: t.logo_url,
        },
        privacyNotice: await buildPrivacyNotice(t),
        data: jobs.rows,
        count: jobs.rowCount ?? 0,
      })
    },
  })

  // GET /public/:tenantSlug/jobs/:jobId — détail offre (page dédiée)
  fastify.get('/public/:tenantSlug/jobs/:jobId', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    handler: async (request, reply) => {
      const { tenantSlug, jobId } = request.params as { tenantSlug: string; jobId: string }
      const tenant = await pool.query<{
        schema_name: string; name: string; slug: string
        primary_color: string | null; secondary_color: string | null
        logo_url: string | null; city: string | null
        application_retention_months: number | null; recruitment_privacy_contact: string | null
      }>(
        `SELECT schema_name, name, slug, primary_color, secondary_color,
                logo_url, city, application_retention_months, recruitment_privacy_contact
           FROM platform.tenants
          WHERE slug = $1 AND status IN ('active','trial')
          LIMIT 1`,
        [tenantSlug],
      )
      if (!tenant.rows[0]) return reply.status(404).send({ error: 'Entreprise introuvable' })
      const t = tenant.rows[0]
      await ensureRecruitmentSchemaMigrated(t.schema_name)
      const job = await pool.query(`
        SELECT id, title, location, contract_type, salary_min, salary_max,
               currency, description, requirements,
               reference, experience_level, job_level, sector, required_education,
               benefits, work_mode, start_date, recruitment_process,
               created_at, published_at, screening_questions
          FROM "${t.schema_name}".recruitment_jobs
          WHERE id = $1 AND status = 'open' AND visibility IN ('external','both')
          LIMIT 1
      `, [jobId])
      if (!job.rows[0]) return reply.status(404).send({ error: 'Offre introuvable ou fermée' })

      // Simulations d'entretien : jeton public éphémère si le module est activé
      // pour ce tenant (bouton « S'entraîner à l'entretien » côté carrières).
      let interviewSim: { enabled: boolean; token: string | null } = { enabled: false, token: null }
      try {
        const modules = await getModulesForSchema(pool, t.schema_name)
        if (modules.interview_sim) {
          const cfgRes = await pool.query<{ default_langue: 'fr' | 'en'; public_token_ttl_minutes: number }>(
            `SELECT default_langue, public_token_ttl_minutes FROM "${t.schema_name}".interview_sim_config WHERE id = 1`,
          ).catch(() => ({ rows: [] as Array<{ default_langue: 'fr' | 'en'; public_token_ttl_minutes: number }> }))
          const langue = cfgRes.rows[0]?.default_langue ?? 'fr'
          const ttl = cfgRes.rows[0]?.public_token_ttl_minutes ?? 60
          const token = mintPublicInterviewToken(
            fastify,
            { schema: t.schema_name, tenantSlug, jobId, title: job.rows[0].title, secteur: job.rows[0].sector ?? null, langue },
            ttl,
          )
          interviewSim = { enabled: true, token }
        }
      } catch { /* non bloquant : l'offre reste servie sans le bouton entraînement */ }

      // Le candidat voit les LIBELLÉS des questions, jamais les seuils : lire
      // `{ op: 'min', value: 5 }` lui dirait quoi répondre. On retire donc
      // `rule` et `knockout` de la projection publique.
      const { screening_questions: rawQuestions, ...jobPublic } = job.rows[0] as Record<string, unknown>
      const screeningQuestions = sanitizeQuestions(rawQuestions ?? [])
        .map(({ id, label, type, options, required }) => ({ id, label, type, options, required }))

      return reply.send({
        tenant: {
          name: t.name, slug: t.slug, city: t.city,
          primaryColor: t.primary_color ?? '#E85D04',
          secondaryColor: t.secondary_color ?? '#F48C06',
          logoUrl: t.logo_url,
        },
        privacyNotice: await buildPrivacyNotice(t),
        data: { ...jobPublic, screeningQuestions, interviewSim },
      })
    },
  })

  // POST candidature publique — OWASP A05 : rate-limit anti-spam (5/IP/h)
  fastify.post('/public/:tenantSlug/jobs/:jobId/apply', {
    config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
    handler: async (request, reply) => {
      const { tenantSlug, jobId } = request.params as { tenantSlug: string; jobId: string }

      // Entrée flexible : JSON (compat historique) OU multipart/form-data quand le
      // candidat joint un fichier CV. On normalise vers `fields` + un `cv` éventuel.
      const fields: Record<string, string> = {}
      let cvPart: { buf: Buffer; mime: string; filename: string } | null = null

      if (typeof request.isMultipart === 'function' && request.isMultipart()) {
        try {
          for await (const part of request.parts()) {
            if (part.type === 'file') {
              if (part.fieldname === 'cv') {
                // OWASP A03 (content-type spoofing) : allowlist stricte du MIME.
                const mime = (part.mimetype || '').toLowerCase()
                if (!CV_ALLOWED_MIMES.has(mime)) {
                  part.file.resume() // drainer le flux pour libérer la connexion
                  return reply.status(400).send({
                    error: 'Format de CV non autorisé. Accepté : PDF, DOC, DOCX, TXT.',
                  })
                }
                const buf = await part.toBuffer()
                if (buf.byteLength > PUBLIC_CV_MAX_BYTES) {
                  return reply.status(400).send({ error: 'CV trop volumineux (max 5 Mo).' })
                }
                // OWASP A03 — dépôt ANONYME : le MIME déclaré ne prouve rien.
                // On exige que la signature du contenu corresponde au format.
                if (!isMagicByteConsistent(buf, mime)) {
                  return reply.status(400).send({
                    error: 'Le contenu du fichier ne correspond pas au format annoncé.',
                  })
                }
                // OWASP A08 — analyse antivirale (désactivée si CLAMAV_HOST absent).
                const av = await scanBuffer(buf)
                if (!av.clean) return reply.status(400).send({ error: scanRejectionMessage(av) })
                cvPart = { buf, mime, filename: part.filename || 'cv.bin' }
              } else {
                part.file.resume() // ignorer tout autre fichier
              }
            } else if (typeof part.value === 'string') {
              fields[part.fieldname] = part.value
            }
          }
        } catch {
          // Dépassement de la limite globale (10 Mo) ou flux multipart invalide
          return reply.status(400).send({ error: 'CV invalide ou trop volumineux (max 5 Mo).' })
        }
      } else {
        Object.assign(fields, (request.body ?? {}) as Record<string, unknown>)
      }

      // Zod validation stricte (OWASP A03 Injection + A04 Insecure Design)
      const parsed = publicApplySchema.safeParse(fields)
      if (!parsed.success) {
        return reply.status(400).send({
          error: parsed.error.issues.some(i => i.path[0] === 'email') ? EMAIL_INVALID_MESSAGE : 'Validation échouée',
          issues: parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })),
        })
      }
      const body = parsed.data
      if (!body.privacy_consent) {
        return reply.status(400).send({
          error: PRIVACY_CONSENT_REQUIRED,
          issues: [{ field: 'privacy_consent', message: PRIVACY_CONSENT_REQUIRED }],
        })
      }

      // Prétention salariale optionnelle (string en multipart, number en JSON).
      let expectedSalary: number | null = null
      const rawSalary = (fields as Record<string, unknown>).expected_salary
      if (rawSalary != null && rawSalary !== '') {
        const n = Number(rawSalary)
        if (Number.isFinite(n) && n >= 0 && n <= 1_000_000_000) expectedSalary = Math.floor(n)
      }

      const tenant = await pool.query<{ schema_name: string; name: string }>(
        `SELECT schema_name, name FROM platform.tenants
          WHERE slug = $1 AND status IN ('active','trial') LIMIT 1`,
        [tenantSlug],
      )
      if (!tenant.rows[0]) return reply.status(404).send({ error: 'Entreprise introuvable' })
      const schema = tenant.rows[0].schema_name
      await ensureRecruitmentSchemaMigrated(schema)

      const job = await pool.query(
        `SELECT id, title, screening_questions FROM "${schema}".recruitment_jobs
          WHERE id = $1 AND status = 'open' AND visibility IN ('external','both')`,
        [jobId],
      )
      if (!job.rows[0]) return reply.status(404).send({ error: 'Offre introuvable ou fermée' })

      // Anti-doublon : si même email a déjà postulé à cette offre, refuser
      const dup = await pool.query(
        `SELECT id FROM "${schema}".applications
          WHERE job_id = $1 AND lower(email) = lower($2) LIMIT 1`,
        [jobId, body.email],
      )
      if (dup.rows[0]) {
        return reply.status(409).send({
          error: 'Vous avez déjà postulé à cette offre',
          applicationId: dup.rows[0].id,
        })
      }

      // Lecture du CV reçu : on stocke le binaire (consultation RH via /cv-file) ET
      // le texte extrait (analyse IA / pré-tri). Extraction PDF native via unpdf.
      let cvText: string | null = body.cv_text ?? null
      let cvBlob: Buffer | null = null
      let cvMime: string | null = null
      let cvFilename: string | null = null
      let cvSize: number | null = null
      let cvUrl: string | null = null
      if (cvPart) {
        cvBlob = cvPart.buf
        cvMime = cvPart.mime
        cvFilename = cvPart.filename
        cvSize = cvPart.buf.byteLength
        cvUrl = `local://${cvPart.filename}`
        try {
          cvText = await extractCvText(cvPart.buf, cvPart.mime)
        } catch {
          // Extraction non bloquante : le binaire reste consultable par le RH.
        }
      }

      // ── Questions éliminatoires : évaluées DÈS le dépôt ─────────────────────
      // Déterministe, instantané, sans aucun appel IA. C'est le filtre principal ;
      // les règles sur CV ne feront que le compléter, après analyse.
      const questions = sanitizeQuestions(job.rows[0].screening_questions ?? [])
      const answers = (body.answers ?? {}) as Record<string, unknown>
      const manquantes = questions.filter((q) => q.required
        && (answers[q.id] === undefined || answers[q.id] === null || answers[q.id] === ''))
      if (manquantes.length > 0) {
        return reply.status(400).send({
          error: 'Réponses obligatoires manquantes',
          details: manquantes.map((q) => ({ path: q.id, message: q.label })),
        })
      }
      // Le verdict est une PROPOSITION : le dossier part en file de revue
      // (stage 'new', screening_decision NULL). Il n'est jamais auto-rejeté.
      const screening = combineVerdicts(evaluateQuestions(questions, answers), null)

      // Candidature anonyme : entrée initiale de l'historique sans auteur.
      const res = await pool.query<{ id: string }>(withInitialStageHistory(schema, `
        INSERT INTO "${schema}".applications
          (job_id, first_name, last_name, email, phone, cover_letter, cv_text,
           cv_blob, cv_mime_type, cv_filename, cv_size_bytes, cv_url, expected_salary,
           stage, source,
           screening_answers, screening_verdict, screening_failed_rules, screened_at,
           privacy_consent_at, privacy_notice_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'new','careers_page',
                $14,$15,$16,now(),now(),$17)
        RETURNING id, stage
      `, 'NULL'), [
        jobId, body.first_name, body.last_name, body.email,
        body.phone ?? null, body.cover_letter ?? null, cvText,
        cvBlob, cvMime, cvFilename, cvSize, cvUrl, expectedSalary,
        JSON.stringify(answers),
        screening.verdict,
        JSON.stringify(screening.failedRules),
        PRIVACY_NOTICE_VERSION,
      ])

      // Audit log non-bloquant (OWASP A09). Candidature ANONYME : pas d'auteur
      // authentifié, d'où `userId: null` (la colonne était simplement omise
      // avant la mutualisation — même donnée écrite).
      auditTenant(schema, {
        userId: null,
        action: 'public.application_submitted',
        entity: 'application',
        entityId: res.rows[0]!.id,
        changes: { jobId, jobTitle: job.rows[0].title, source: 'careers_page', hasCv: !!cvPart },
        ip: request.ip ?? null,
      })

      return reply.status(201).send({
        data: { id: res.rows[0]!.id, jobTitle: job.rows[0].title, companyName: tenant.rows[0].name },
        message: 'Candidature envoyée — vous serez recontacté(e) si votre profil correspond.',
      })
    },
  })

  // ── SOURCING IA — génération de profils synthétiques pour une offre ────────
  // Génère N profils candidats réalistes + stratégie de sourcing pour le poste.
  // Calibré multi-pays africains (filiales / groupes panafricains). Rate-limité
  // car l'appel IA est coûteux (~$0.05–0.20 selon le nombre de profils).
  fastify.post('/jobs/:id/source', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const body = (request.body ?? {}) as {
        model?:        string
        platforms?:    string[]
        countries?:    string[]
        max_profiles?: number
      }
      const model: AiModelChoice = body.model === 'mistral' ? 'mistral' : 'claude'
      // OWASP A01 — pays imposés côté serveur : un tenant mono-pays ne peut
      // sourcer que dans SON pays (le `countries` du client est ignoré). Multi-
      // pays : sélection client validée.
      const { countries } = await resolveSourcingCountries(pool, schema, body.countries)
      const maxProfiles = Math.max(1, Math.min(Number(body.max_profiles) || 10, 20))

      try {
        const jobRes = await pool.query<SourcingContext>(
          `SELECT title, description, requirements, contract_type AS "contractType",
                  location,
                  salary_min::float AS "salaryMin", salary_max::float AS "salaryMax",
                  currency
             FROM "${schema}".recruitment_jobs WHERE id = $1`,
          [id],
        )
        const job = jobRes.rows[0]
        if (!job) return reply.status(404).send({ error: 'Offre introuvable' })

        // Plateformes de sourcing : le référentiel administré par le
        // super_admin (platform.sourcing_platforms) fait foi et filtre la
        // sélection du client. Cela remplace un tableau écrit EN DUR qui
        // contredisait la règle du produit — « sourcing 100 % paramétrable,
        // aucune valeur en dur » — et ferme au passage l'interpolation d'une
        // chaîne arbitraire du client dans le prompt du modèle.
        // Résolu APRÈS la garde 404 : inutile d'interroger la base pour une
        // offre qui n'existe pas.
        const platforms = await resolveSourcingPlatformNames(body.platforms)
        const result = await sourceProfiles(model, job, platforms, maxProfiles, countries, await resolveAiCreds(schema))

        // Persistance des profils générés dans le cache `sourced_profiles` afin que
        // GET /sourced-profiles et les transferts fonctionnent sur un sourcing live
        // (et pas seulement sur les données de seed). On remplace les profils encore
        // NON transférés de cette offre (re-sourcing) tout en préservant ceux déjà
        // transférés vers le pipeline. Non bloquant : un échec ne casse pas la réponse.
        const profiles = result.data?.profiles ?? []
        if (profiles.length > 0) {
          try {
          const client = await pool.connect()
          try {
            await client.query('BEGIN')
            await client.query(
              `DELETE FROM "${schema}".sourced_profiles
                WHERE job_id = $1 AND transferred_to_application_id IS NULL`,
              [id],
            )
            for (const p of profiles) {
              await client.query(
                `INSERT INTO "${schema}".sourced_profiles
                   (job_id, first_name, last_name, current_position, current_company,
                    location, experience_years, key_skills, match_score,
                    availability_estimate, suggested_platform, linkedin_search,
                    approach_strategy, estimated_salary, estimated_salary_currency,
                    email, phone, source_provider, source_model, countries)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,
                         $16,$17,$18,$19,$20::varchar(3)[])`,
                [
                  id, p.firstName, p.lastName, p.currentPosition, p.currentCompany,
                  p.location, p.experienceYears, JSON.stringify(p.keySkills), p.matchScore,
                  p.availabilityEstimate, p.suggestedPlatform, p.linkedinSearch,
                  p.approachStrategy, p.estimatedSalary, p.estimatedSalaryCurrency,
                  null, null, result.provider, result.model, countries,
                ],
              )
            }
            await client.query('COMMIT')
          } catch (persistErr) {
            await client.query('ROLLBACK').catch(() => { /* noop */ })
            fastify.log.error({ err: persistErr }, 'recruitment.source: persistance profils échouée')
          } finally {
            client.release()
          }
          } catch (connErr) {
            // Échec d'obtention d'un client (pool indisponible) : non bloquant,
            // le sourcing reste retourné au client même sans persistance du cache.
            fastify.log.error({ err: connErr }, 'recruitment.source: pool indisponible pour persistance')
          }
        }

        // OWASP A09 : trace de l'usage IA (qui, sur quelle offre, modèle, profils)
        auditTenant(schema, { userId: request.user.sub, action: 'recruitment.source_profiles', entity: 'recruitment_job', entityId: id, changes: {
             model:    result.model,
             provider: result.provider,
             profiles: result.profilesGenerated,
             cost:     result.estimatedCostEur,
             countries,
             platforms,
           }, ip: request.ip ?? null })

        const meta = {
          provider:         result.provider,
          model:            result.model,
          latencyMs:        result.latencyMs,
          inputTokens:      result.inputTokens,
          outputTokens:     result.outputTokens,
          estimatedCostEur: result.estimatedCostEur,
          richnessScore:    result.richnessScore,
          jsonValid:        result.jsonValid,
          truncated:        result.truncated,
          error:            result.error,
        }

        // Échec du fournisseur ou réponse inexploitable : `sourceWithProvider`
        // ne lève PAS, il renvoie data=null + error. Répondre 200 ici affichait
        // un écran totalement vide, sans message ni état « aucun résultat » —
        // c'est le bug remonté le 26/07/2026 (« j'ai lancé la recherche… rien »).
        if (!result.data) {
          return reply.status(502).send({
            error: result.truncated
              ? `Le modèle a été coupé avant la fin de sa réponse (limite de tokens atteinte). Relancez en demandant moins de profils, ou moins de plateformes à la fois.`
              : `Le sourcing IA n’a rien pu produire${result.error ? ` : ${result.error}` : '.'}`,
            meta,
            jobId: id,
          })
        }

        return reply.send({ data: result.data, meta, jobId: id })
      } catch (err) {
        const raw = err instanceof Error ? err.message : ''
        fastify.log.error({ err }, 'recruitment.source failed')
        const isUserActionable = /configuré|introuvable/i.test(raw)
        return reply.status(/aucun modèle IA configuré/i.test(raw) ? 503 : 500).send({
          error: isUserActionable ? raw : 'Erreur lors du sourcing IA. Réessayez plus tard.',
        })
      }
    },
  })

  // ── SOURCING IA — liste des profils en cache (pour visualisation) ──────────
  // Retourne tous les profils sourced stockés pour cette offre, transférés ou non.
  // Permet d'avoir un visuel immédiat sans devoir relancer l'IA.
  fastify.get('/jobs/:id/sourced-profiles', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      try {
        const res = await pool.query(
          `SELECT id, job_id, first_name, last_name, current_position, current_company,
                  location, experience_years, key_skills, match_score,
                  availability_estimate, suggested_platform, linkedin_search,
                  approach_strategy, estimated_salary, estimated_salary_currency,
                  email, phone, source_provider, source_model, countries,
                  transferred_to_application_id, transferred_at, created_at
             FROM "${schema}".sourced_profiles
            WHERE job_id = $1
            ORDER BY match_score DESC NULLS LAST, created_at DESC`,
          [id],
        )
        return reply.send({ data: res.rows })
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Erreur serveur' })
      }
    },
  })

  // ── SOURCING IA — transfert d'un profil vers le pipeline (Kanban) ──────────
  // Crée une candidature (applications) avec source='sourced_ai' stage='new'
  // et marque le profil sourced comme transféré. Idempotent : si déjà transféré,
  // retourne 409 avec le pointeur vers l'application existante.
  fastify.post('/jobs/:id/sourced-profiles/:profileId/transfer', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id, profileId } = request.params as { id: string; profileId: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const client = await pool.connect()
      try {
        await client.query('BEGIN')

        const sp = await client.query<{
          id: string; job_id: string; first_name: string; last_name: string
          email: string | null; phone: string | null
          match_score: number | null; current_position: string | null
          current_company: string | null; key_skills: unknown
          transferred_to_application_id: string | null
        }>(
          `SELECT id, job_id, first_name, last_name, email, phone, match_score,
                  current_position, current_company, key_skills,
                  transferred_to_application_id
             FROM "${schema}".sourced_profiles
            WHERE id = $1 AND job_id = $2
            FOR UPDATE`,
          [profileId, id],
        )
        const profile = sp.rows[0]
        if (!profile) {
          await client.query('ROLLBACK')
          return reply.status(404).send({ error: 'Profil introuvable pour cette offre' })
        }
        if (profile.transferred_to_application_id) {
          await client.query('ROLLBACK')
          return reply.status(409).send({
            error: 'Profil déjà transféré',
            applicationId: profile.transferred_to_application_id,
          })
        }

        // Email synthétique si absent (pour respecter applications.email NOT NULL)
        const email = profile.email ??
          `${profile.first_name}.${profile.last_name}.sourced@example.com`
            .toLowerCase().replace(/[^a-z0-9.@]/g, '')

        const summary = `Profil sourcé par IA · ${profile.current_position ?? 'poste actuel inconnu'}` +
          (profile.current_company ? ` chez ${profile.current_company}` : '')

        const appRes = await client.query<{ id: string }>(
          withInitialStageHistory(schema, `INSERT INTO "${schema}".applications
             (job_id, first_name, last_name, email, phone, stage, source,
              ai_score, ai_recommendation, ai_match_percentage, ai_summary,
              ai_strengths, ai_model_used, ai_analyzed_at)
           VALUES ($1, $2, $3, $4, $5, 'new', 'sourced_ai',
                   $6, $7, $6, $8,
                   $9, 'sourced', now())
           RETURNING id, stage`, '$10'),
          [
            profile.job_id, profile.first_name, profile.last_name, email, profile.phone,
            profile.match_score, scoreToRecommendation(profile.match_score), summary,
            JSON.stringify(Array.isArray(profile.key_skills) ? profile.key_skills : []),
            actorUuid(request.user.sub),
          ],
        )
        const applicationId = appRes.rows[0]!.id

        await client.query(
          `UPDATE "${schema}".sourced_profiles
              SET transferred_to_application_id = $1,
                  transferred_at = now(),
                  transferred_by = $2
            WHERE id = $3`,
          [applicationId, request.user.sub, profileId],
        )

        await client.query('COMMIT')

        // Audit log (non bloquant)
        auditTenant(schema, { userId: request.user.sub, action: 'recruitment.sourced_transfer', entity: 'application', entityId: applicationId, changes: { profileId, jobId: id, match: profile.match_score }, ip: request.ip ?? null })

        return reply.status(201).send({ data: { applicationId, profileId } })
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        fastify.log.error({ err }, 'recruitment.sourced.transfer failed')
        return reply.status(500).send({ error: 'Erreur lors du transfert' })
      } finally {
        client.release()
      }
    },
  })

  // ── SOURCING IA — transfert en masse des profils non encore transférés ────
  fastify.post('/jobs/:id/sourced-profiles/transfer-all', {
    preHandler: [fastify.authorize('admin', 'hr_manager', 'hr_officer')],
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const client = await pool.connect()
      try {
        await client.query('BEGIN')

        const pending = await client.query<{
          id: string; first_name: string; last_name: string
          email: string | null; phone: string | null; match_score: number | null
          current_position: string | null; current_company: string | null
          key_skills: unknown
        }>(
          `SELECT id, first_name, last_name, email, phone, match_score,
                  current_position, current_company, key_skills
             FROM "${schema}".sourced_profiles
            WHERE job_id = $1 AND transferred_to_application_id IS NULL
            ORDER BY match_score DESC NULLS LAST
            FOR UPDATE`,
          [id],
        )

        const transferred: Array<{ profileId: string; applicationId: string }> = []
        for (const profile of pending.rows) {
          const email = profile.email ??
            `${profile.first_name}.${profile.last_name}.sourced@example.com`
              .toLowerCase().replace(/[^a-z0-9.@]/g, '')
          const summary = `Profil sourcé par IA · ${profile.current_position ?? 'poste actuel inconnu'}` +
            (profile.current_company ? ` chez ${profile.current_company}` : '')

          const appRes = await client.query<{ id: string }>(
            withInitialStageHistory(schema, `INSERT INTO "${schema}".applications
               (job_id, first_name, last_name, email, phone, stage, source,
                ai_score, ai_recommendation, ai_match_percentage, ai_summary,
                ai_strengths, ai_model_used, ai_analyzed_at)
             VALUES ($1, $2, $3, $4, $5, 'new', 'sourced_ai',
                     $6, $7, $6, $8,
                     $9, 'sourced', now())
             RETURNING id, stage`, '$10'),
            [
              id, profile.first_name, profile.last_name, email, profile.phone,
              profile.match_score, scoreToRecommendation(profile.match_score), summary,
              JSON.stringify(Array.isArray(profile.key_skills) ? profile.key_skills : []),
              actorUuid(request.user.sub),
            ],
          )
          const applicationId = appRes.rows[0]!.id

          await client.query(
            `UPDATE "${schema}".sourced_profiles
                SET transferred_to_application_id = $1,
                    transferred_at = now(),
                    transferred_by = $2
              WHERE id = $3`,
            [applicationId, request.user.sub, profile.id],
          )

          transferred.push({ profileId: profile.id, applicationId })
        }

        await client.query('COMMIT')

        auditTenant(schema, { userId: request.user.sub, action: 'recruitment.sourced_transfer_all', entity: 'recruitment_job', entityId: id, changes: { count: transferred.length }, ip: request.ip ?? null })

        return reply.send({
          data: { transferred: transferred.length, items: transferred },
        })
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        fastify.log.error({ err }, 'recruitment.sourced.transfer_all failed')
        return reply.status(500).send({ error: 'Erreur lors du transfert en masse' })
      } finally {
        client.release()
      }
    },
  })

  // ── SOURCING IA — comparaison Claude vs Mistral (appels parallèles) ─────────
  // Lance les deux modèles en parallèle et retourne un rapport comparatif avec
  // métriques (latence, tokens, coût, richesse). Limité à 10 profils max.
  fastify.post('/jobs/:id/source/compare', {
    preHandler: [fastify.authorize('admin', 'hr_manager')],
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
    handler: async (request, reply) => {
      const schema = request.user.schemaName
      await ensureRecruitmentSchemaMigrated(schema)
      const { id } = request.params as { id: string }
      if (!(await jobInHrScope(request, schema, id))) return reply.status(404).send({ error: JOB_NOT_FOUND })
      const body = (request.body ?? {}) as {
        platforms?:    string[]
        countries?:    string[]
        max_profiles?: number
      }
      // OWASP A01 — pays imposés côté serveur : un tenant mono-pays ne peut
      // sourcer que dans SON pays (le `countries` du client est ignoré). Multi-
      // pays : sélection client validée.
      const { countries } = await resolveSourcingCountries(pool, schema, body.countries)
      const maxProfiles = Math.max(1, Math.min(Number(body.max_profiles) || 5, 10))

      try {
        const creds = await resolveAiCreds(schema)
        // La comparaison fonctionne dès qu'AU MOINS UNE clé IA est configurée :
        // deux fournisseurs (Claude vs Mistral) si les deux sont présents, sinon
        // deux paliers de modèles du fournisseur disponible (ex. Mistral Small vs
        // Mistral Large). 422 seulement si AUCUNE clé n'est configurée.
        if (!isModelAvailable('claude', creds) && !isModelAvailable('mistral', creds)) {
          return reply.status(422).send({
            error: 'Aucune clé IA configurée — comparaison impossible',
            hint:  'Configurez au moins une clé IA (MISTRAL_API_KEY ou ANTHROPIC_API_KEY) — au niveau plateforme ou du tenant.',
          })
        }

        const jobRes = await pool.query<SourcingContext>(
          `SELECT title, description, requirements, contract_type AS "contractType",
                  location,
                  salary_min::float AS "salaryMin", salary_max::float AS "salaryMax",
                  currency
             FROM "${schema}".recruitment_jobs WHERE id = $1`,
          [id],
        )
        const job = jobRes.rows[0]
        if (!job) return reply.status(404).send({ error: 'Offre introuvable' })

        // Plateformes de sourcing : le référentiel administré par le
        // super_admin (platform.sourcing_platforms) fait foi et filtre la
        // sélection du client. Cela remplace un tableau écrit EN DUR qui
        // contredisait la règle du produit — « sourcing 100 % paramétrable,
        // aucune valeur en dur » — et ferme au passage l'interpolation d'une
        // chaîne arbitraire du client dans le prompt du modèle.
        // Résolu APRÈS la garde 404 : inutile d'interroger la base pour une
        // offre qui n'existe pas.
        const platforms = await resolveSourcingPlatformNames(body.platforms)
        const result = await sourceProfilesCompare(job, platforms, maxProfiles, countries, creds)

        auditTenant(schema, { userId: request.user.sub, action: 'recruitment.source_compare', entity: 'recruitment_job', entityId: id, changes: {
             winner:         result.winner,
             claudeCost:     result.claude.estimatedCostEur,
             mistralCost:    result.mistral.estimatedCostEur,
             claudeRichness: result.claude.richnessScore,
             mistralRichness: result.mistral.richnessScore,
             countries,
             platforms,
           }, ip: request.ip ?? null })

        return reply.send({
          comparison: {
            winner:         result.winner,
            ratios:         result.ratios,
            recommendation: result.recommendation,
            summary: {
              claude: {
                label:             result.claude.label,
                model:             result.claude.model,
                latencyMs:         result.claude.latencyMs,
                inputTokens:       result.claude.inputTokens,
                outputTokens:      result.claude.outputTokens,
                estimatedCostEur:  result.claude.estimatedCostEur,
                profilesGenerated: result.claude.profilesGenerated,
                jsonValid:         result.claude.jsonValid,
                richnessScore:     result.claude.richnessScore,
                error:             result.claude.error,
              },
              mistral: {
                label:             result.mistral.label,
                model:             result.mistral.model,
                latencyMs:         result.mistral.latencyMs,
                inputTokens:       result.mistral.inputTokens,
                outputTokens:      result.mistral.outputTokens,
                estimatedCostEur:  result.mistral.estimatedCostEur,
                profilesGenerated: result.mistral.profilesGenerated,
                jsonValid:         result.mistral.jsonValid,
                richnessScore:     result.mistral.richnessScore,
                error:             result.mistral.error,
              },
            },
          },
          results: {
            claude:  result.claude.data,
            mistral: result.mistral.data,
          },
          jobId:             id,
          requestedProfiles: maxProfiles,
        })
      } catch (err) {
        const raw = err instanceof Error ? err.message : ''
        fastify.log.error({ err }, 'recruitment.source.compare failed')
        const isUserActionable = /configuré|introuvable/i.test(raw)
        return reply.status(/aucun modèle IA configuré/i.test(raw) ? 503 : 500).send({
          error: isUserActionable ? raw : 'Erreur lors de la comparaison IA. Réessayez plus tard.',
        })
      }
    },
  })

  // Pré-tri des candidatures — fichier séparé (ce module dépasse 2 000 lignes).
  // Le préfixe /recruitment est déjà appliqué par app.ts au plugin parent.
  await fastify.register(screeningRoutes)
  // Indicateurs d'entonnoir (agrégats) — fichier séparé, même préfixe.
  await fastify.register(funnelStatsRoutes)
  // Proposition de contrat (édition versionnée, PDF) — fichier séparé, même préfixe.
  await fastify.register(contractProposalRoutes)
}

export default recruitmentRoutes
