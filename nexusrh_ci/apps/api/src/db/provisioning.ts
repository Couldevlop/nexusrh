import { assertValidSchemaName } from '../utils/schema-name.js'
import { onboardingTableStatements } from './onboarding-tables.js'
import { attendanceQrTableStatements } from './attendance-qr-tables.js'
import { classificationTableStatements } from './classification-defaults.js'
import { payrollReminderTableStatements } from './payroll-reminders.js'
import { disaPerEntityStatements } from './disa-records.js'
import { cnpsDeclarationStatements } from './cnps-declarations.js'
import { employeeDocumentsTableStatements } from './employee-documents.js'
import { contractProposalsTableStatements } from './contract-proposals.js'
import { applicationPrivacyStatements } from './application-privacy.js'
import { habilitationTableStatements } from './habilitations.js'
import { interimTableStatements } from './interims.js'
import { auditChainStatements, auditPurgeFunctionStatements } from './audit-chain.js'
import { pool } from './pool.js'
import { employeeNumberSetupStatements } from './employee-number.js'
import { CI_OVERTIME_RULES, ciCmuEmployeeColumnMigrations } from './payroll-rules-ci-2023.js'

/**
 * Crée le schéma droit_ci — articles juridiques (source de vérité, séparé de la plateforme)
 * OWASP A01 : schéma dédié isolé des données opérationnelles
 */
export async function createDroitCiSchema(): Promise<void> {
  await pool.query(`CREATE SCHEMA IF NOT EXISTS droit_ci`)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS droit_ci.articles (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      article_id      varchar(50) NOT NULL UNIQUE,
      article_numero  varchar(50) NOT NULL,
      source          varchar(30) NOT NULL,
      convention_slug varchar(100),
      livre           varchar(200),
      titre           varchar(300),
      chapitre        varchar(300),
      section         varchar(300),
      titre_article   text NOT NULL,
      texte           text NOT NULL,
      keywords        text[] DEFAULT '{}',
      payroll_codes   text[] DEFAULT '{}',
      access_level    varchar(20) NOT NULL DEFAULT 'public',
      is_active       boolean NOT NULL DEFAULT true,
      checksum_sha256 varchar(64),
      last_verified_at timestamptz,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now()
    )
  `)
  // Extension multi-pays : country_code (CIV par défaut pour les articles existants)
  await pool.query(`ALTER TABLE droit_ci.articles ADD COLUMN IF NOT EXISTS country_code varchar(3) NOT NULL DEFAULT 'CIV'`)
  // Élargissement de `source` : les sources multi-pays dépassent 30 caractères
  // (convention_collective_ben_interprofessionnelle = 46). Sans cela l'upsert du
  // référentiel échoue, et aucun article n'est mis à jour. Idempotent.
  await pool.query(`ALTER TABLE droit_ci.articles ALTER COLUMN source TYPE varchar(60)`)
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_droit_ci_source ON droit_ci.articles(source)
  `)
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_droit_ci_payroll ON droit_ci.articles USING GIN(payroll_codes)
  `)
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_droit_ci_access ON droit_ci.articles(access_level, is_active)
  `)
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_droit_ci_country ON droit_ci.articles(country_code, source, is_active)
  `)

  // ── Veille réglementaire — propositions de mise à jour (review workflow) ──
  // OWASP A07 : workflow draft → pending → approved/rejected piloté par
  // super_admin uniquement. OWASP A09 : historique complet via articles_history.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS droit_ci.article_proposals (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      article_id      varchar(50),  -- FK lâche vers articles.article_id (peut être NULL si nouvel article)
      country_code    varchar(3) NOT NULL DEFAULT 'CIV',
      source          varchar(30) NOT NULL,           -- code_travail | convention_collective | jo | dgi | cnps
      source_url      text,                            -- URL d'origine (JO, DGI, etc.)
      source_type     varchar(30) NOT NULL DEFAULT 'manual',  -- manual | scraper | upload
      proposed_at     timestamptz NOT NULL DEFAULT now(),
      proposed_by     varchar(80),                     -- 'ai_watcher' | uuid super_admin | 'manual'
      current_text    text,                            -- texte actuel (NULL si nouvel article)
      proposed_text   text NOT NULL,                   -- texte proposé en remplacement
      diff_summary    text,                            -- résumé IA des changements clés
      ai_confidence   int CHECK (ai_confidence BETWEEN 0 AND 100),
      ai_reasoning    text,                            -- explication IA du changement
      ai_model        varchar(50),
      status          varchar(20) NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','approved','rejected','superseded')),
      reviewed_at     timestamptz,
      reviewed_by     uuid,                            -- uuid du super_admin qui a tranché
      review_notes    text,
      created_at      timestamptz NOT NULL DEFAULT now()
    )
  `)
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_proposals_status ON droit_ci.article_proposals(status, proposed_at DESC)
  `)
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_proposals_article ON droit_ci.article_proposals(article_id) WHERE article_id IS NOT NULL
  `)

  // Historique des versions d'articles (audit + reversibilité)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS droit_ci.articles_history (
      id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      article_id            varchar(50) NOT NULL,
      version               int NOT NULL,
      titre_article         text NOT NULL,
      texte                 text NOT NULL,
      keywords              text[] DEFAULT '{}',
      payroll_codes         text[] DEFAULT '{}',
      checksum_sha256       varchar(64),
      valid_from            timestamptz NOT NULL DEFAULT now(),
      valid_until           timestamptz,                -- NULL = version active
      replaced_by_proposal_id uuid,
      archived_at           timestamptz NOT NULL DEFAULT now(),
      archived_by           uuid,
      UNIQUE (article_id, version)
    )
  `)
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_history_article ON droit_ci.articles_history(article_id, version DESC)
  `)
}

/**
 * Crée le schéma platform avec ses tables (idempotent)
 */
export async function createPlatformSchema(): Promise<void> {
  await pool.query(`CREATE SCHEMA IF NOT EXISTS platform`)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.tenants (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      slug           varchar(63) NOT NULL UNIQUE,
      name           varchar(255) NOT NULL,
      schema_name    varchar(63) NOT NULL UNIQUE,
      plan_type      varchar(30) NOT NULL DEFAULT 'trial',
      status         varchar(20) NOT NULL DEFAULT 'trial',
      sector         varchar(50),
      city           varchar(100),
      cnps_number    varchar(50),
      dgi_number     varchar(50),
      rccm           varchar(100),
      at_rate        varchar(10) DEFAULT '0.020',
      max_users      int NOT NULL DEFAULT 10,
      max_employees  int NOT NULL DEFAULT 20,
      primary_color  varchar(7) DEFAULT '#E85D04',
      secondary_color varchar(7) DEFAULT '#F48C06',
      logo_url       text,
      favicon_url    text,
      custom_domain  varchar(255),
      trial_ends_at  timestamptz,
      created_at     timestamptz NOT NULL DEFAULT now(),
      updated_at     timestamptz NOT NULL DEFAULT now()
    )
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.platform_users (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email         varchar(255) NOT NULL UNIQUE,
      password_hash varchar(255) NOT NULL,
      first_name    varchar(100) NOT NULL,
      last_name     varchar(100) NOT NULL,
      role          varchar(20) NOT NULL DEFAULT 'super_admin',
      is_active     boolean NOT NULL DEFAULT true,
      mfa_enabled   boolean NOT NULL DEFAULT false,
      mfa_secret    varchar(255),
      password_changed_at timestamptz NOT NULL DEFAULT now(),
      created_at    timestamptz NOT NULL DEFAULT now(),
      updated_at    timestamptz NOT NULL DEFAULT now()
    )
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.tenant_invitations (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id   uuid NOT NULL REFERENCES platform.tenants(id) ON DELETE CASCADE,
      email       varchar(255) NOT NULL,
      role        varchar(20) NOT NULL DEFAULT 'admin',
      token       varchar(255) NOT NULL UNIQUE,
      expires_at  timestamptz NOT NULL,
      accepted_at timestamptz,
      created_at  timestamptz NOT NULL DEFAULT now()
    )
  `)

  // ── Option multi-pays / filiales (migration lazy idempotente) ────────────────
  // Par défaut : has_subsidiaries=false, payroll_mode='single_country', pays=CIV.
  // Comportement actuel inchangé tant que l'option n'est pas activée.
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS has_subsidiaries boolean NOT NULL DEFAULT false`)
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS payroll_mode varchar(30) NOT NULL DEFAULT 'single_country'`)
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS default_country_code varchar(3) NOT NULL DEFAULT 'CIV'`)

  // ── Modules activables par tenant (surcharges jsonb — '{}' = défauts) ────────
  // Indispensable ICI (et pas seulement dans ensurePlatformSchema au boot API) :
  // le seed tourne AVANT le premier boot sur une base vierge — sans cette
  // colonne, l'activation dg_view de la démo échouerait en silence.
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS enabled_modules jsonb NOT NULL DEFAULT '{}'`)
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS manager_scope varchar(20) NOT NULL DEFAULT 'direct' CHECK (manager_scope IN ('direct', 'hierarchy'))`)
  // Contrat signé consultable par l'employé + dépôt par le manager (admin tenant).
  // DEFAULT false : aucun changement pour les tenants existants ; les nouveaux
  // tenants sont créés avec employee_contract_access = true (tenant-provisioning).
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS employee_contract_access boolean NOT NULL DEFAULT false`)
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS manager_contract_upload boolean NOT NULL DEFAULT false`)
  // Date d'affiliation de l'employeur à la CNPS (RNS EN-GDAV-06) : NULL = non
  // renseignée, imprimée vide (jamais la date de création du tenant).
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS cnps_affiliation_date date`)
  // Seuil d'anonymat des enquêtes climat (NULL = défaut applicatif, cf. climate.service).
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS climate_min_responses int CHECK (climate_min_responses IS NULL OR climate_min_responses BETWEEN 2 AND 100)`)
  // Génération de PROPOSITION de contrat au recrutement (admin tenant, opt-in).
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS contract_generation_enabled boolean NOT NULL DEFAULT false`)
  // Habilitations RH : contrôle par la grille actif seulement si true (existants : false).
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS habilitations_enforced boolean NOT NULL DEFAULT false`)
  // Marqueur de la reprise d'office des habilitations (NULL = jamais reprise).
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS hab_bootstrapped_at timestamptz`)

  // ── Sourcing IA — tables de configuration (100% paramétrable) ────────────────
  // Modèles IA disponibles (Claude/Mistral/autres) avec tarifs paramétrables.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.ai_models (
      id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      provider                 varchar(30)  NOT NULL,
      model_id                 varchar(100) NOT NULL,
      display_name             varchar(150) NOT NULL,
      max_tokens               int          NOT NULL DEFAULT 4000,
      input_cost_per_1m_eur    numeric(10,4) NOT NULL DEFAULT 0,
      output_cost_per_1m_eur   numeric(10,4) NOT NULL DEFAULT 0,
      is_active                boolean      NOT NULL DEFAULT true,
      sort_order               int          NOT NULL DEFAULT 0,
      created_at               timestamptz  NOT NULL DEFAULT now(),
      updated_at               timestamptz  NOT NULL DEFAULT now(),
      UNIQUE (provider, model_id)
    )
  `)

  // Plateformes de sourcing (LinkedIn, Africawork, Emploi.ci, etc.) avec
  // rattachement optionnel à un pays (FK lâche sur country_code).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.sourcing_platforms (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code            varchar(50)  NOT NULL UNIQUE,
      name            varchar(150) NOT NULL,
      country_code    varchar(5),
      url             text,
      est_pool        int,
      is_active       boolean      NOT NULL DEFAULT true,
      is_panafrican   boolean      NOT NULL DEFAULT false,
      sort_order      int          NOT NULL DEFAULT 0,
      created_at      timestamptz  NOT NULL DEFAULT now(),
      updated_at      timestamptz  NOT NULL DEFAULT now()
    )
  `)
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_sourcing_platforms_country
      ON platform.sourcing_platforms(country_code, is_active)
  `)

  // Settings clé/valeur (JSONB) pour : prompts système, slider, budget,
  // pondérations richesse, templates email, etc.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.sourcing_settings (
      key         varchar(80) PRIMARY KEY,
      value       jsonb       NOT NULL DEFAULT '{}',
      description text,
      updated_at  timestamptz NOT NULL DEFAULT now(),
      updated_by  uuid
    )
  `)

  // ── Cabinets de recrutement (acteur multi-tenant, CI uniquement) ─────────────
  // Organisation multi-utilisateurs gérant plusieurs tenants clients. Tables
  // isolées dans le schema platform : aucun schema tenant n'est touché.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.agencies (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      slug          varchar(63) NOT NULL UNIQUE,
      name          varchar(255) NOT NULL,
      status        varchar(20) NOT NULL DEFAULT 'active',
      country_code  varchar(3) NOT NULL DEFAULT 'CIV',
      city          varchar(100),
      contact_email varchar(255),
      contact_phone varchar(30),
      primary_color varchar(7) DEFAULT '#1D4ED8',
      logo_url      text,
      created_by    uuid,
      created_at    timestamptz NOT NULL DEFAULT now(),
      updated_at    timestamptz NOT NULL DEFAULT now()
    )
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.agency_users (
      id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      agency_id           uuid NOT NULL REFERENCES platform.agencies(id) ON DELETE CASCADE,
      email               varchar(255) NOT NULL UNIQUE,
      password_hash       varchar(255) NOT NULL,
      first_name          varchar(100) NOT NULL,
      last_name           varchar(100) NOT NULL,
      role                varchar(20) NOT NULL DEFAULT 'agency_member',
      is_active           boolean NOT NULL DEFAULT true,
      mfa_enabled         boolean NOT NULL DEFAULT false,
      mfa_secret          varchar(255),
      password_changed_at timestamptz NOT NULL DEFAULT now(),
      last_login_at       timestamptz,
      created_at          timestamptz NOT NULL DEFAULT now(),
      updated_at          timestamptz NOT NULL DEFAULT now()
    )
  `)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_agency_users_agency ON platform.agency_users(agency_id)`)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.agency_tenants (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      agency_id   uuid NOT NULL REFERENCES platform.agencies(id) ON DELETE CASCADE,
      tenant_id   uuid NOT NULL REFERENCES platform.tenants(id) ON DELETE CASCADE,
      assigned_by uuid,
      assigned_at timestamptz NOT NULL DEFAULT now(),
      detached_at timestamptz,
      UNIQUE (agency_id, tenant_id)
    )
  `)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_agency_tenants_agency ON platform.agency_tenants(agency_id) WHERE detached_at IS NULL`)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_agency_tenants_tenant ON platform.agency_tenants(tenant_id) WHERE detached_at IS NULL`)

  // Expéditeur email fourni par le cabinet (From/Reply-To) pour les invitations
  // de SES tenants. Cabinets + tenants super_admin → expéditeur OpenLab par défaut.
  await pool.query(`ALTER TABLE platform.agencies ADD COLUMN IF NOT EXISTS sender_email varchar(255)`)
  await pool.query(`ALTER TABLE platform.agencies ADD COLUMN IF NOT EXISTS sender_name varchar(150)`)

  // ── Logos (tenants + cabinets) stockés en base, servis par un endpoint public ─
  // Même pattern que les CV recrutement (bytea). logo_url pointe vers /public/brand/{id}.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.brand_assets (
      id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      mime       varchar(100) NOT NULL,
      bytes      bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `)

  // Gouvernance des packs législatifs (hybride code↔DB). Le code reste la
  // référence versionnée ; ces tables portent les SURCHARGES validées par le
  // super_admin et les PROPOSITIONS de la tâche planifiée (validation humaine).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.legislation_pack_overrides (
      country_code     varchar(3) PRIMARY KEY,
      overrides        jsonb NOT NULL DEFAULT '{}',
      status_override  varchar(10),                 -- null=statut du code, sinon 'active'/'stub'
      last_verified_at timestamptz,
      verified_by      varchar(255),
      notes            text,
      updated_at       timestamptz NOT NULL DEFAULT now()
    )
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.legislation_proposals (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      country_code varchar(3) NOT NULL,
      summary      text NOT NULL,                   -- résumé lisible du changement proposé
      changes      jsonb NOT NULL DEFAULT '{}',     -- { champ: { from, to } }
      source       text,                            -- URL/source de la proposition
      status       varchar(12) NOT NULL DEFAULT 'pending',  -- pending|approved|rejected
      created_at   timestamptz NOT NULL DEFAULT now(),
      reviewed_by  varchar(255),
      reviewed_at  timestamptz
    )
  `)
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_legis_proposals_status
                    ON platform.legislation_proposals(status, created_at DESC)`)

  // ── IA : autorisation d'usage de la clé plateforme par tenant (migration lazy) ─
  // true par défaut = comportement actuel (le tenant sans sa propre clé bénéficie
  // du repli sur la clé générale du super_admin). false = ce tenant n'a accès à
  // l'IA QUE s'il configure sa propre clé. Priorité : clé tenant > clé plateforme.
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS ai_platform_key_enabled boolean NOT NULL DEFAULT true`)
  // Double validation des paiements (défaut actif) — services/payment-release.service.ts.
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS payment_dual_approval boolean NOT NULL DEFAULT true`)

  // Bulletin de paie personnalisable par tenant (logo, colonnes, couleur, sections).
  await pool.query(`ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS payslip_config jsonb NOT NULL DEFAULT '{}'`)

  // ── IA : consommation de tokens par tenant SUR LA CLÉ PLATEFORME ──────────────
  // Agrégat (tenant × provider × mois). Alimenté UNIQUEMENT quand un appel chat a
  // utilisé la clé générale du super_admin (key_source='platform') — jamais quand
  // le tenant utilise sa propre clé (il la paie déjà directement). Permet au
  // super_admin de connaître le coût refacturable par tenant.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.ai_usage (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id     uuid REFERENCES platform.tenants(id) ON DELETE CASCADE,
      schema_name   varchar(63) NOT NULL,
      provider      varchar(30) NOT NULL,
      model         varchar(100) NOT NULL,
      period_month  date NOT NULL,
      input_tokens  bigint NOT NULL DEFAULT 0,
      output_tokens bigint NOT NULL DEFAULT 0,
      calls         int    NOT NULL DEFAULT 0,
      created_at    timestamptz NOT NULL DEFAULT now(),
      updated_at    timestamptz NOT NULL DEFAULT now(),
      UNIQUE (schema_name, provider, model, period_month)
    )
  `)

  // ── Simulations d'entretien : banque de questions GLOBALE partagée + usage ──
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.interview_sim_question_banks (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      role_key     varchar(120) NOT NULL,
      secteur      varchar(120),
      langue       varchar(2) NOT NULL DEFAULT 'fr',
      questions    jsonb NOT NULL DEFAULT '[]',
      source_model varchar(100),
      created_at   timestamptz NOT NULL DEFAULT now()
    )
  `)
  await pool.query(`CREATE INDEX IF NOT EXISTS platform_interview_bank_role_idx
                    ON platform.interview_sim_question_banks(role_key, langue, created_at DESC)`)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform.interview_sim_usage (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      role_key       varchar(120) NOT NULL,
      langue         varchar(2) NOT NULL DEFAULT 'fr',
      attempts_count bigint NOT NULL DEFAULT 0,
      updated_at     timestamptz NOT NULL DEFAULT now(),
      UNIQUE (role_key, langue)
    )
  `)
}

/**
 * Provisionne un nouveau schéma tenant avec toutes les tables CI
 */
export async function provisionTenantSchema(schemaName: string): Promise<void> {
  // OWASP A03 — schemaName interpolé dans CREATE SCHEMA/TABLE (50+ DDL) : valider
  // avant toute exécution, même si le slug est déjà contrôlé en amont.
  assertValidSchemaName(schemaName)
  // Atomicité : le DDL PostgreSQL est transactionnel. On exécute tout le
  // provisionnement (CREATE SCHEMA + ~50 CREATE TABLE) sur UNE connexion dédiée
  // dans une transaction → en cas d'échec à mi-parcours, rollback complet
  // (jamais de tenant à moitié créé). Voir ARCH-2.
  const client = await pool.connect()
  const q = (sql: string) => client.query(sql)
  const s = `"${schemaName}"`
  try {
    await client.query('BEGIN')

  await q(`CREATE SCHEMA IF NOT EXISTS ${s}`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.users (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email          varchar(255) NOT NULL UNIQUE,
    password_hash  varchar(255) NOT NULL,
    first_name     varchar(100) NOT NULL,
    last_name      varchar(100) NOT NULL,
    role           varchar(20) NOT NULL DEFAULT 'employee',
    employee_id    uuid,
    is_active      boolean NOT NULL DEFAULT true,
    mfa_enabled    boolean NOT NULL DEFAULT false,
    mfa_secret     varchar(255),
    last_login_at  timestamptz,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.departments (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name       varchar(100) NOT NULL,
    code       varchar(20),
    manager_id uuid,
    parent_id  uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.employees (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               uuid,
    employee_number       varchar(50),
    first_name            varchar(100) NOT NULL,
    last_name             varchar(100) NOT NULL,
    email                 varchar(255),
    phone                 varchar(30),
    birth_date            date,
    birth_place           varchar(100),
    nationality           varchar(100) DEFAULT 'Ivoirienne',
    gender                varchar(10),
    nni                   varchar(255),
    cnps_number           varchar(50),
    mobile_money_provider varchar(20),
    mobile_money_phone    varchar(20),
    department_id         uuid,
    manager_id            uuid,
    job_title             varchar(100),
    job_level             varchar(50),
    contract_type         varchar(30) DEFAULT 'cdi',
    hire_date             date,
    trial_end_date        date,
    exit_date             date,
    exit_reason           varchar(100),
    base_salary           numeric(12,0) NOT NULL DEFAULT 0,
    currency              varchar(3) DEFAULT 'XOF',
    weekly_hours          numeric(4,1) DEFAULT 40,
    professional_category varchar(50),
    address               jsonb DEFAULT '{}',
    city                  varchar(100) DEFAULT 'Abidjan',
    iban                  varchar(255),
    bank_name             varchar(100),
    payment_method        varchar(20) DEFAULT 'mobile_money',  -- mobile_money | bank_transfer
    retention_score       numeric(3,2),
    burnout_risk          varchar(10),
    ai_score_updated_at   timestamptz,
    ai_score_factors      jsonb DEFAULT '[]',
    marital_status        varchar(20),
    children_count        int DEFAULT 0,
    -- CMU (loi n° 2014-131) : conjoint sans emploi couvert ; enfants couverts (NULL = enfants à charge)
    cmu_spouse_covered    boolean,
    cmu_children_covered  integer,
    custom_fields         jsonb DEFAULT '{}',
    profile_photo_url     text,
    is_active             boolean NOT NULL DEFAULT true,
    deleted_at            timestamptz,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (email)
  )`)
  // Matricule généré automatiquement (séquence par schéma + trigger) et unique.
  for (const stmt of employeeNumberSetupStatements(schemaName)) {
    await q(stmt)
  }

  // A08-2 — Photos de profil (PII) : TENANT-SCOPÉES, jamais dans le bucket
  // public cross-tenant platform.brand_assets (réservé aux logos publics).
  // Servies uniquement par GET /employees/:id/photo (authentifié).
  // Unicité sur employee_id : un ré-upload écrase l'ancienne image (A08-6).
  await q(`CREATE TABLE IF NOT EXISTS ${s}.employee_photos (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id uuid NOT NULL UNIQUE REFERENCES ${s}.employees(id) ON DELETE CASCADE,
    mime        varchar(100) NOT NULL,
    bytes       bytea NOT NULL,
    size_bytes  integer NOT NULL DEFAULT 0,
    uploaded_by uuid,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
  )`)

  // Documents du dossier salarié (contrat signé…) — cf. db/employee-documents.ts
  for (const stmt of employeeDocumentsTableStatements(schemaName)) {
    await q(stmt)
  }
  // Propositions de contrat versionnées (recrutement) — cf. db/contract-proposals.ts
  for (const stmt of contractProposalsTableStatements(schemaName)) {
    await q(stmt)
  }

  await q(`CREATE TABLE IF NOT EXISTS ${s}.contracts (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id           uuid NOT NULL,
    type                  varchar(30) NOT NULL DEFAULT 'cdi',
    start_date            date NOT NULL,
    end_date              date,
    trial_end_date        date,
    base_salary           numeric(12,0) NOT NULL,
    currency              varchar(3) DEFAULT 'XOF',
    working_hours         numeric(4,1) DEFAULT 40,
    convention            varchar(100),
    job_title             varchar(100),
    job_level             varchar(50),
    cnps_affiliation      boolean DEFAULT true,
    ohada_clause          boolean DEFAULT true,
    non_competition_clause boolean DEFAULT false,
    telecommuting_days    int DEFAULT 0,
    -- Renouvellements déjà consommés (CDD) : la borne légale du pays
    -- (pack.fixedTermContract) est inapplicable sans compteur.
    renewal_count         int NOT NULL DEFAULT 0,
    status                varchar(20) DEFAULT 'active',
    signature_status      varchar(30),
    file_url              text,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.payroll_rules (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code       varchar(10) NOT NULL,
    label      varchar(200) NOT NULL,
    type       varchar(30) NOT NULL,
    formula    varchar(500) NOT NULL,
    "order"    int NOT NULL DEFAULT 0,
    is_active  boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
  )`)
  // Assujettissement CNPS / ITS paramétrable par rubrique (NULL = règle du pack)
  await q(`ALTER TABLE ${s}.payroll_rules ADD COLUMN IF NOT EXISTS subject_social boolean`)
  await q(`ALTER TABLE ${s}.payroll_rules ADD COLUMN IF NOT EXISTS subject_tax boolean`)

  // NB : pas de contrainte UNIQUE(month) inline. L'unicité réelle est portée par
  // un index (month, legal_entity_id) NULLS NOT DISTINCT créé plus bas, qui
  // supporte la paie multi-filiales (parent + déclinaisons site même mois).
  await q(`CREATE TABLE IF NOT EXISTS ${s}.pay_periods (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    month       varchar(7) NOT NULL,
    status      varchar(20) NOT NULL DEFAULT 'open',
    closed_at   timestamptz,
    closed_by   varchar(100),
    total_gross numeric(14,0),
    total_net   numeric(14,0),
    total_cnps  numeric(14,0),
    total_its   numeric(14,0),
    created_at  timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.pay_slips (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id           uuid NOT NULL,
    period_id             uuid NOT NULL,
    month                 varchar(7) NOT NULL,
    base_salary           numeric(12,0) NOT NULL,
    gross_salary          numeric(12,0) NOT NULL,
    cnps_retraite_sal     numeric(10,0) DEFAULT 0,
    cnps_retraite_pat     numeric(10,0) DEFAULT 0,
    cnps_pf_pat           numeric(10,0) DEFAULT 0,
    cnps_at_pat           numeric(10,0) DEFAULT 0,
    total_cnps_sal        numeric(10,0) DEFAULT 0,
    total_cnps_pat        numeric(10,0) DEFAULT 0,
    its                   numeric(10,0) DEFAULT 0,
    total_deductions      numeric(12,0) DEFAULT 0,
    net_payable           numeric(12,0) NOT NULL,
    employer_cost         numeric(12,0) NOT NULL,
    currency              varchar(3) DEFAULT 'XOF',
    payment_method        varchar(30) DEFAULT 'mobile_money',
    payment_status        varchar(20) DEFAULT 'pending',
    payment_reference     varchar(100),
    paid_at               timestamptz,
    lines                 jsonb DEFAULT '[]',
    status                varchar(20) NOT NULL DEFAULT 'draft',
    generated_at          timestamptz,
    viewed_by_employee_at timestamptz,
    file_url              text,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.variable_elements (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id uuid NOT NULL,
    period_id   uuid NOT NULL,
    rule_code   varchar(30) NOT NULL,
    label       varchar(200),
    amount      numeric(12,0) NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.cnps_declarations (
    id                            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    year                          int NOT NULL,
    quarter                       int NOT NULL,
    period_type                   varchar(10) NOT NULL DEFAULT 'quarterly',  -- 'monthly' | 'quarterly'
    period_month                  varchar(7),                                -- AAAA-MM si mensuel, NULL si trimestriel
    months                        jsonb DEFAULT '[]',
    status                        varchar(20) DEFAULT 'draft',
    total_cotisations_salariales  numeric(14,0) DEFAULT 0,
    total_cotisations_patronales  numeric(14,0) DEFAULT 0,
    total_cotisations             numeric(14,0) DEFAULT 0,
    masse_salariale               numeric(14,0) DEFAULT 0,
    employees_count               int DEFAULT 0,
    data                          jsonb DEFAULT '[]',
    export_url                    text,
    submitted_at                  timestamptz,
    submitted_by                  uuid,
    due_date                      date,
    created_at                    timestamptz NOT NULL DEFAULT now(),
    updated_at                    timestamptz NOT NULL DEFAULT now(),
    -- Unicité par période : trimestre (period_month NULL) OU mois (NULLS NOT DISTINCT, PG15+)
    UNIQUE NULLS NOT DISTINCT (year, quarter, period_month)
  )`)
  // Migration lazy (schémas déjà provisionnés avant l'ajout du mode mensuel)
  await q(`ALTER TABLE ${s}.cnps_declarations ADD COLUMN IF NOT EXISTS period_type varchar(10) NOT NULL DEFAULT 'quarterly'`)
  await q(`ALTER TABLE ${s}.cnps_declarations ADD COLUMN IF NOT EXISTS period_month varchar(7)`)
  await q(`ALTER TABLE ${s}.cnps_declarations DROP CONSTRAINT IF EXISTS cnps_declarations_year_quarter_key`)

  // Unicité = (year, legal_entity_id) — cf. disaPerEntityStatements (plus bas).
  await q(`CREATE TABLE IF NOT EXISTS ${s}.disa_records (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    year             int NOT NULL,
    legal_entity_id  uuid,
    employees_count  int DEFAULT 0,
    masse_salariale  numeric(14,0) DEFAULT 0,
    total_cnps       numeric(14,0) DEFAULT 0,
    total_its        numeric(14,0) DEFAULT 0,
    data             jsonb DEFAULT '[]',
    status           varchar(20) DEFAULT 'draft',
    export_url       text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.mobile_money_payments (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    pay_slip_id   uuid,
    employee_id   uuid NOT NULL,
    amount        numeric(12,0) NOT NULL,
    currency      varchar(3) DEFAULT 'XOF',
    provider      varchar(20) NOT NULL,
    phone_number  varchar(20) NOT NULL,
    reference     varchar(100),
    external_ref  varchar(200),
    status        varchar(20) DEFAULT 'pending',
    error_message text,
    initiated_at  timestamptz,
    confirmed_at  timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
  )`)

  // Identifiants Mobile Money par TENANT (secrets chiffrés AES). Priorité sur
  // l'env plateforme. 1 ligne par provider (wave | mtn_momo | orange_money).
  await q(`CREATE TABLE IF NOT EXISTS ${s}.mobile_money_config (
    provider              varchar(20) PRIMARY KEY,
    enabled               boolean NOT NULL DEFAULT false,
    api_url               text,
    api_key_enc           text,
    webhook_secret_enc    text,
    subscription_key_enc  text,
    merchant_key_enc      text,
    env                   varchar(20) DEFAULT 'sandbox',
    updated_at            timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.absence_types (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code              varchar(20) NOT NULL UNIQUE,
    label             varchar(100) NOT NULL,
    is_paid           boolean DEFAULT true,
    affects_salary    boolean DEFAULT false,
    calculation_mode  varchar(20) DEFAULT 'working_days',
    requires_approval boolean DEFAULT true,
    max_days_per_year int,
    color             varchar(7) DEFAULT '#4F46E5',
    is_active         boolean DEFAULT true,
    created_at        timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.absence_balances (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id     uuid NOT NULL,
    absence_type_id uuid NOT NULL,
    year            int NOT NULL,
    acquired        numeric(6,1) DEFAULT 0,
    taken           numeric(6,1) DEFAULT 0,
    pending         numeric(6,1) DEFAULT 0,
    remaining       numeric(6,1) DEFAULT 0,
    updated_at      timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.absences (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id      uuid NOT NULL,
    absence_type_id  uuid NOT NULL,
    start_date       date NOT NULL,
    end_date         date NOT NULL,
    days             numeric(4,1) NOT NULL,
    half_day         boolean DEFAULT false,
    reason           text,
    status           varchar(20) NOT NULL DEFAULT 'pending',
    validation_level int NOT NULL DEFAULT 0,
    approval_trail   jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_by       uuid,
    approved_by      uuid,
    approved_at      timestamptz,
    rejected_by      uuid,
    rejection_reason text,
    attachment_url   text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.expense_reports (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id      uuid NOT NULL,
    title            varchar(200) NOT NULL,
    month            varchar(7) NOT NULL,
    total_amount     numeric(12,0) DEFAULT 0,
    currency         varchar(3) DEFAULT 'XOF',
    status           varchar(20) NOT NULL DEFAULT 'draft',
    validation_level int NOT NULL DEFAULT 0,
    approval_trail   jsonb NOT NULL DEFAULT '[]'::jsonb,
    submitted_at     timestamptz,
    approved_by      uuid,
    approved_at      timestamptz,
    rejection_reason text,
    payment_method   varchar(20) DEFAULT 'mobile_money',
    payment_reference varchar(100),
    paid_at          timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.expense_lines (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    report_id   uuid NOT NULL,
    description varchar(300) NOT NULL,
    category    varchar(50) NOT NULL,
    date        date NOT NULL,
    amount      numeric(10,0) NOT NULL,
    currency    varchar(3) DEFAULT 'XOF',
    receipt_url text,
    created_at  timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.recruitment_jobs (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title         varchar(200) NOT NULL,
    department_id uuid,
    location      varchar(100) DEFAULT 'Abidjan',
    contract_type varchar(30) DEFAULT 'cdi',
    salary_min    numeric(12,0),
    salary_max    numeric(12,0),
    currency      varchar(3) DEFAULT 'XOF',
    description   text,
    requirements  text,
    status        varchar(20) DEFAULT 'open',
    published_at  timestamptz,
    closed_at     timestamptz,
    created_by    uuid,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.applications (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id       uuid NOT NULL,
    first_name   varchar(100) NOT NULL,
    last_name    varchar(100) NOT NULL,
    email        varchar(255) NOT NULL,
    phone        varchar(30),
    cv_url       text,
    cover_letter text,
    stage        varchar(30) DEFAULT 'new',
    ai_score     int,
    ai_summary   text,
    notes        text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.trainings (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title            varchar(200) NOT NULL,
    description      text,
    duration         int,
    duration_unit    varchar(10) DEFAULT 'hours',
    format           varchar(30) DEFAULT 'presentiel',
    category         varchar(50),
    is_fdfp_eligible boolean DEFAULT false,
    fdfp_code        varchar(50),
    max_participants int,
    is_active        boolean DEFAULT true,
    created_at       timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.training_sessions (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    training_id  uuid NOT NULL,
    start_date   date NOT NULL,
    end_date     date,
    location     varchar(200),
    trainer      varchar(100),
    status       varchar(20) DEFAULT 'planned',
    max_places   int DEFAULT 20,
    created_at   timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.training_enrollments (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id      uuid NOT NULL,
    employee_id     uuid NOT NULL,
    status          varchar(20) DEFAULT 'enrolled',
    completed_at    timestamptz,
    certificate_url text,
    created_at      timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.career_skills (
    id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name     varchar(100) NOT NULL,
    category varchar(50),
    is_active boolean DEFAULT true
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.employee_skills (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id  uuid NOT NULL,
    skill_id     uuid NOT NULL,
    level        int NOT NULL DEFAULT 1,
    target_level int,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (employee_id, skill_id)
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.evaluations (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id       uuid NOT NULL,
    evaluator_id      uuid,
    type              varchar(30) DEFAULT 'annual',
    year              int NOT NULL,
    period            varchar(20),
    global_score      numeric(3,1),
    performance_score numeric(3,1),
    goals_score       numeric(3,1),
    skills_score      numeric(3,1),
    comments          text,
    manager_comments  text,
    employee_comments text,
    goals             jsonb DEFAULT '[]',
    strengths         jsonb DEFAULT '[]',
    improvements      jsonb DEFAULT '[]',
    training_needs    jsonb DEFAULT '[]',
    status            varchar(20) DEFAULT 'draft',
    signed_by_employee boolean DEFAULT false,
    signed_by_manager  boolean DEFAULT false,
    completed_at      timestamptz,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.hr_events (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- nullable : certains événements sont au niveau ENTREPRISE (ex. demande de
    -- remboursement FDFP) et ne sont rattachés à aucun employé.
    employee_id uuid,
    type        varchar(50) NOT NULL,
    title       varchar(200) NOT NULL,
    description text,
    date        date NOT NULL,
    metadata    jsonb DEFAULT '{}',
    created_by  uuid,
    created_at  timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.notifications (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid NOT NULL,
    type       varchar(50) NOT NULL,
    title      varchar(200) NOT NULL,
    message    text NOT NULL,
    is_read    boolean DEFAULT false,
    data       jsonb DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now()
  )`)

  // Parcours d'intégration (onboarding) — DDL partagé avec la migration lazy
  for (const stmt of onboardingTableStatements(schemaName)) {
    await q(stmt)
  }

  // Badgeuse par QR code (bornes + badges) — DDL partagé avec la migration lazy
  for (const stmt of attendanceQrTableStatements(schemaName)) {
    await q(stmt)
  }

  // Gestion disciplinaire / sanctions (donnée niveau 4 — accès restreint)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.disciplinary_actions (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id  uuid NOT NULL,
    type         varchar(30) NOT NULL,
    reason       text NOT NULL,
    description  text,
    action_date  date NOT NULL,
    status       varchar(20) NOT NULL DEFAULT 'draft',
    document_url text,
    issued_by    uuid,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_disciplinary_emp_idx" ON ${s}.disciplinary_actions(employee_id, action_date DESC)`)

  // Processus de sortie (offboarding) + solde de tout compte
  await q(`CREATE TABLE IF NOT EXISTS ${s}.offboarding_cases (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id    uuid NOT NULL,
    departure_type varchar(30) NOT NULL,
    departure_date date NOT NULL,
    reason         text,
    status         varchar(20) NOT NULL DEFAULT 'open',
    checklist      jsonb NOT NULL DEFAULT '[]',
    settlement     jsonb,
    notice_served  boolean NOT NULL DEFAULT true,
    created_by     uuid,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_offboarding_emp_idx" ON ${s}.offboarding_cases(employee_id, departure_date DESC)`)
  // Motif de départ structuré (liste paramétrable du tenant) — aligné avec ensureTenantSchema.
  await q(`ALTER TABLE ${s}.offboarding_cases ADD COLUMN IF NOT EXISTS reason_category varchar(40)`)

  // Enquêtes climat social (engagement) — réponses confidentielles, résultats agrégés
  await q(`CREATE TABLE IF NOT EXISTS ${s}.climate_surveys (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title       varchar(200) NOT NULL,
    description text,
    status      varchar(20) NOT NULL DEFAULT 'draft',
    anonymous   boolean NOT NULL DEFAULT true,
    questions   jsonb NOT NULL DEFAULT '[]',
    start_date  date,
    end_date    date,
    created_by  uuid,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.climate_responses (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    survey_id    uuid NOT NULL,
    employee_id  uuid NOT NULL,
    answers      jsonb NOT NULL DEFAULT '{}',
    submitted_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(survey_id, employee_id)
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_climate_resp_survey_idx" ON ${s}.climate_responses(survey_id)`)

  // Plans de succession & viviers de talents
  await q(`CREATE TABLE IF NOT EXISTS ${s}.succession_plans (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    position_title      varchar(200) NOT NULL,
    incumbent_employee_id uuid,
    criticality         varchar(20) NOT NULL DEFAULT 'medium',
    status              varchar(20) NOT NULL DEFAULT 'active',
    notes               text,
    created_by          uuid,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.succession_candidates (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id     uuid NOT NULL,
    employee_id uuid NOT NULL,
    readiness   varchar(20) NOT NULL DEFAULT 'medium_term',
    notes       text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE(plan_id, employee_id)
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_succession_cand_plan_idx" ON ${s}.succession_candidates(plan_id)`)

  // Référentiel des postes & des compétences (taxonomie de Bloom)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.job_profiles (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title         varchar(200) NOT NULL,
    mission       text,
    activities    text,
    category      varchar(100),
    level         varchar(50),
    department_id uuid,
    created_by    uuid,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.competency_framework (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    label       varchar(200) NOT NULL,
    category    varchar(100),
    description text,
    bloom_level int NOT NULL DEFAULT 1,
    created_by  uuid,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.job_profile_competencies (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_profile_id uuid NOT NULL,
    competency_id  uuid NOT NULL,
    required_level int NOT NULL DEFAULT 1,
    UNIQUE(job_profile_id, competency_id)
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_jpc_profile_idx" ON ${s}.job_profile_competencies(job_profile_id)`)

  // Calibrage (sessions 9-box : performance × potentiel, avant/après)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.calibration_sessions (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title        varchar(200) NOT NULL,
    session_date date,
    scope        varchar(150),
    status       varchar(20) NOT NULL DEFAULT 'draft',
    notes        text,
    created_by   uuid,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.calibration_entries (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id         uuid NOT NULL,
    employee_id        uuid NOT NULL,
    performance_before int,
    potential_before   int,
    performance_after  int,
    potential_after    int,
    qualities          text,
    gaps               text,
    corrective_actions text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    UNIQUE(session_id, employee_id)
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_calib_entries_session_idx" ON ${s}.calibration_entries(session_id)`)

  // Mobilités : compétences évaluées par salarié + passerelles vers un poste cible
  await q(`CREATE TABLE IF NOT EXISTS ${s}.employee_competencies (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id   uuid NOT NULL,
    competency_id uuid NOT NULL,
    level         int NOT NULL DEFAULT 1,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE(employee_id, competency_id)
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_emp_comp_emp_idx" ON ${s}.employee_competencies(employee_id)`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.mobility_requests (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id           uuid NOT NULL,
    target_job_profile_id uuid NOT NULL,
    status                varchar(20) NOT NULL DEFAULT 'proposed',
    reason                text,
    notes                 text,
    corrective_actions    text,
    requested_by          uuid,
    decided_by            uuid,
    decided_at            timestamptz,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_mobility_emp_idx" ON ${s}.mobility_requests(employee_id)`)
  // Service/responsable d'arrivée et date d'application à la fiche (approbation).
  await q(`ALTER TABLE ${s}.mobility_requests ADD COLUMN IF NOT EXISTS target_department_id uuid`)
  await q(`ALTER TABLE ${s}.mobility_requests ADD COLUMN IF NOT EXISTS target_manager_id uuid`)
  await q(`ALTER TABLE ${s}.mobility_requests ADD COLUMN IF NOT EXISTS applied_at timestamptz`)

  // Signature électronique (demandes + signataires + piste d'audit)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.signature_requests (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title         varchar(200) NOT NULL,
    document_type varchar(40) NOT NULL DEFAULT 'other',
    document_id   uuid,
    document_url  text,
    message       text,
    status        varchar(20) NOT NULL DEFAULT 'draft',
    sequential    boolean NOT NULL DEFAULT false,
    created_by    uuid,
    expires_at    timestamptz,
    completed_at  timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.signature_signatories (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id     uuid NOT NULL,
    employee_id    uuid,
    name           varchar(150) NOT NULL,
    email          varchar(180),
    order_index    int NOT NULL DEFAULT 0,
    status         varchar(20) NOT NULL DEFAULT 'pending',
    signed_at      timestamptz,
    signature_text varchar(200),
    decline_reason text,
    ip_address     varchar(64),
    created_at     timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_sig_req_status_idx" ON ${s}.signature_requests(status, created_at DESC)`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_sig_signatory_req_idx" ON ${s}.signature_signatories(request_id)`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_sig_signatory_emp_idx" ON ${s}.signature_signatories(employee_id)`)
  // Empreinte SHA-256 du document (loi CI n° 2013-546, art. 23 et 36) : figée à
  // l'envoi sur la demande, recopiée sur chaque signature.
  await q(`ALTER TABLE ${s}.signature_requests ADD COLUMN IF NOT EXISTS document_sha256 varchar(64)`)
  await q(`ALTER TABLE ${s}.signature_requests ADD COLUMN IF NOT EXISTS document_hashed_at timestamptz`)
  await q(`ALTER TABLE ${s}.signature_requests ADD COLUMN IF NOT EXISTS document_hash_source varchar(12)`)
  await q(`ALTER TABLE ${s}.signature_signatories ADD COLUMN IF NOT EXISTS document_sha256 varchar(64)`)

  // Sécurité & conformité : SSO/AD + SIEM (config singleton par tenant)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.sso_config (
    id                int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    enabled           boolean NOT NULL DEFAULT false,
    provider          varchar(20) NOT NULL DEFAULT 'oidc',
    issuer            text,
    client_id         text,
    client_secret_enc text,
    domains           text[] NOT NULL DEFAULT '{}',
    default_role      varchar(20) NOT NULL DEFAULT 'employee',
    jit_provisioning  boolean NOT NULL DEFAULT false,
    group_mappings    jsonb NOT NULL DEFAULT '[]',
    updated_at        timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.siem_config (
    id          int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    enabled     boolean NOT NULL DEFAULT false,
    transport   varchar(20) NOT NULL DEFAULT 'webhook',
    endpoint    text,
    format      varchar(10) NOT NULL DEFAULT 'json',
    secret_enc  text,
    categories  text[] NOT NULL DEFAULT '{auth,rbac,data_access,export,admin,config}',
    updated_at  timestamptz NOT NULL DEFAULT now()
  )`)

  // Interface SAGE (config d'export amont-paie, singleton par tenant)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.sage_config (
    id               int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    enabled          boolean NOT NULL DEFAULT false,
    separator        varchar(20) NOT NULL DEFAULT 'semicolon',
    include_header   boolean NOT NULL DEFAULT true,
    matricule_source varchar(20) NOT NULL DEFAULT 'employee_number',
    updated_at       timestamptz NOT NULL DEFAULT now()
  )`)

  // Classification des données à 4 niveaux (réf. + règles d'accès par défaut)
  for (const stmt of classificationTableStatements(schemaName)) {
    await q(stmt)
  }

  // Simulations d'entretien : config tenant (singleton). L'historique privé
  // interview_sim_attempts n'est plus provisionné : le flux est désormais
  // offre-scopé et ÉPHÉMÈRE (rien n'est persisté par salarié) ; la table
  // (transcriptions + évaluation IA, sans chemin d'effacement) est purgée
  // par la migration lazy au titre de la limitation de conservation (RGPD).
  await q(`CREATE TABLE IF NOT EXISTS ${s}.interview_sim_config (
    id                      int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    default_langue          varchar(2) NOT NULL DEFAULT 'fr',
    questions_count         int NOT NULL DEFAULT 5,
    public_token_ttl_minutes int NOT NULL DEFAULT 60,
    consent_text            text,
    updated_at              timestamptz NOT NULL DEFAULT now()
  )`)

  // ── Preuve de consentement RGPD (art. 7-1) avant simulation d'entretien ────
  // Le responsable de traitement doit pouvoir DÉMONTRER le consentement.
  // consent_text est un SNAPSHOT EXACT du texte affiché/accepté au moment du
  // consentement (jamais une référence à un texte modifiable a posteriori).
  // scope='internal' : employee_id renseigné (personne identifiée).
  // scope='public'   : trace STRICTEMENT ANONYME — employee_id NULL, aucune
  // adresse IP ni autre donnée personnelle collectée (décision produit).
  // Les réponses d'entretien elles-mêmes restent ÉPHÉMÈRES (jamais persistées) ;
  // seule la preuve de consentement est conservée, pour une durée paramétrable
  // (cf. interview_sim_config.consent_retention_months) purgée périodiquement.
  await q(`CREATE TABLE IF NOT EXISTS ${s}.interview_sim_consents (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope         varchar(10) NOT NULL CHECK (scope IN ('internal','public')),
    employee_id   uuid,
    job_id        uuid NOT NULL,
    session_id    varchar(64) NOT NULL,
    consent_text  text NOT NULL,
    accepted_at   timestamptz NOT NULL DEFAULT now()
  )`)
  // Sert la purge périodique par rétention (consent_retention_months).
  await q(`CREATE INDEX IF NOT EXISTS idx_interview_sim_consents_accepted_at ON ${s}.interview_sim_consents (accepted_at)`)
  // Durée de conservation de la preuve de consentement, paramétrable par tenant
  // (RGPD — limitation de la conservation). 36 mois par défaut.
  await q(`ALTER TABLE ${s}.interview_sim_config ADD COLUMN IF NOT EXISTS consent_retention_months int NOT NULL DEFAULT 36`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.audit_log (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid,
    action     varchar(100) NOT NULL,
    entity     varchar(50) NOT NULL,
    entity_id  uuid,
    changes    jsonb DEFAULT '{}',
    ip_address varchar(45),
    user_agent text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`)

  // Piste d'audit opposable : chaînage cryptographique + ajout seul + purge
  // de rétention. Posé juste après la table, avant toute écriture possible.
  for (const stmt of auditChainStatements(schemaName)) await q(stmt)
  for (const stmt of auditPurgeFunctionStatements(schemaName)) await q(stmt)

  // Habilitations RH (groupes, fiches, délégations, règles SoD)
  for (const stmt of habilitationTableStatements(schemaName)) await q(stmt)

  // Intérims de validation (continuité du circuit pendant les congés)
  for (const stmt of interimTableStatements(schemaName)) await q(stmt)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.refresh_tokens (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid NOT NULL,
    token      varchar(500) NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  )`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.workflow_configs (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    module       varchar(30) NOT NULL UNIQUE,
    levels_count int NOT NULL DEFAULT 1,
    config       jsonb DEFAULT '{}',
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
  )`)

  // Workflow configs par défaut
  await q(`
    INSERT INTO ${s}.workflow_configs (module, levels_count)
    VALUES ('absences', 1), ('expenses', 1)
    ON CONFLICT (module) DO NOTHING
  `)

  // Entités juridiques OHADA
  await q(`CREATE TABLE IF NOT EXISTS ${s}.legal_entities (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name                 varchar(200) NOT NULL,
    rccm                 varchar(100),
    cnps_number          varchar(50),
    dgi_number           varchar(50),
    address              text,
    city                 varchar(100) DEFAULT 'Abidjan',
    legal_form           varchar(50) DEFAULT 'SARL',
    collective_agreement varchar(200),
    at_rate              numeric(5,4) DEFAULT 0.02,
    is_active            boolean DEFAULT true,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now()
  )`)
  // Pays + pack législatif de la filiale (multi-pays — Palier 3)
  await q(`ALTER TABLE ${s}.legal_entities ADD COLUMN IF NOT EXISTS country_code varchar(3) NOT NULL DEFAULT 'CIV'`)
  await q(`ALTER TABLE ${s}.legal_entities ADD COLUMN IF NOT EXISTS legislation_pack_code varchar(20)`)
  // RAF (Responsable Administratif Filiale) — aligné sur ensureTenantSchema :
  // sans cette colonne, le seed des filiales SOTRA (raf_user_id) échoue sur une
  // base neuve provisionnée sans passer par la migration lazy.
  await q(`ALTER TABLE ${s}.legal_entities ADD COLUMN IF NOT EXISTS raf_user_id uuid`)
  // Filiale « siège social » (habilitations RH : couverte par le sous-groupe RH Siège).
  await q(`ALTER TABLE ${s}.legal_entities ADD COLUMN IF NOT EXISTS is_head_office boolean NOT NULL DEFAULT false`)

  // Colonne month sur variable_elements (migration lazy)
  await q(`ALTER TABLE ${s}.variable_elements ADD COLUMN IF NOT EXISTS month varchar(7)`)
  await q(`ALTER TABLE ${s}.variable_elements ADD COLUMN IF NOT EXISTS description text`)
  // UNIQUE pour upsert month
  await q(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'variable_elements_emp_code_month_unique'
          AND connamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${schemaName}')
      ) THEN
        ALTER TABLE ${s}.variable_elements
          ADD CONSTRAINT variable_elements_emp_code_month_unique
          UNIQUE (employee_id, rule_code, month);
      END IF;
    END $$
  `)
  // Clés du moteur de paie (HEURES_SUPP_FERIE = 17 car.) : varchar(10) trop court.
  await q(`ALTER TABLE ${s}.variable_elements ALTER COLUMN rule_code TYPE varchar(30)`)
  // Feuille de variables RAF : validation explicite par salarié et par période-
  // filiale ; variables_hash = empreinte des variables au moment de la validation
  // (toute modification ultérieure l'invalide). Aligné sur ensureTenantSchema.
  await q(`CREATE TABLE IF NOT EXISTS ${s}.payroll_variable_validations (
    period_id      uuid NOT NULL,
    employee_id    uuid NOT NULL,
    mode           varchar(10) NOT NULL CHECK (mode IN ('entered','none')),
    variables_hash varchar(64) NOT NULL,
    validated_by   uuid,
    validated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (period_id, employee_id)
  )`)
  // Colonne legal_entity_id sur employees (migration lazy)
  await q(`ALTER TABLE ${s}.employees ADD COLUMN IF NOT EXISTS legal_entity_id uuid`)
  for (const stmt of ciCmuEmployeeColumnMigrations(schemaName)) await q(stmt)

  // Scope filiale sur les artefacts de paie / déclarations (Palier 3).
  // ⚠️ Doit rester aligné avec ensureTenantSchema (utils/schema-migrations.ts) :
  // sans ces colonnes ici, un tenant migré via le runner explicite
  // `migrate-tenants.ts` (qui n'appelle QUE provisionTenantSchema) resterait
  // dépendant du fallback lazy (qui avale les erreurs) pour pay_slips / CNPS /
  // DISA. Backward compat : NULL = mono-filiale (lignes existantes inchangées).
  await q(`ALTER TABLE ${s}.pay_slips         ADD COLUMN IF NOT EXISTS legal_entity_id uuid`)
  await q(`ALTER TABLE ${s}.cnps_declarations ADD COLUMN IF NOT EXISTS legal_entity_id uuid`)
  await q(`ALTER TABLE ${s}.disa_records      ADD COLUMN IF NOT EXISTS legal_entity_id uuid`)
  // Indemnité d'absence + bordereau CNPS — référencés par le moteur de paie
  // (INSERT) et le self-service /payroll/my-payslips (SELECT). Absents du CREATE
  // initial → sans ces ALTER, calculate et « Mes bulletins » échouent (500).
  await q(`ALTER TABLE ${s}.pay_slips ADD COLUMN IF NOT EXISTS indemnite_absence numeric(12,0) DEFAULT 0`)
  await q(`ALTER TABLE ${s}.pay_slips ADD COLUMN IF NOT EXISTS bordereau_cnps jsonb`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_pay_slips_le_idx"    ON ${s}.pay_slips(legal_entity_id)`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_cnps_decl_le_idx"    ON ${s}.cnps_declarations(legal_entity_id)`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_disa_records_le_idx" ON ${s}.disa_records(legal_entity_id)`)
  // DISA par filiale : UNIQUE(year) → (year, legal_entity_id) + FK legal_entities.
  for (const stmt of disaPerEntityStatements(schemaName)) await q(stmt)
  // Déclarations CNPS : purge du NNI en clair, cycle de vie DISA, cumuls mensuels.
  for (const stmt of cnpsDeclarationStatements(schemaName)) await q(stmt)

  // ── Workflow paie centralisé multi-sites (Palier 3) ──────────────────────────
  // Étend pay_periods pour supporter le cycle draft_central → sent_to_sites →
  // completed_by_sites → validated_central → closed. Une période globale
  // (parent_period_id NULL) peut être déclinée en sous-périodes par filiale
  // (parent_period_id = id de la période parente).
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS parent_period_id uuid`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS legal_entity_id uuid`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS legislation_pack_code varchar(20)`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS raf_user_id uuid`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS sent_to_sites_at timestamptz`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS completed_by_site_at timestamptz`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS validated_central_at timestamptz`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS validated_by uuid`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_pp_parent ON ${s}.pay_periods(parent_period_id) WHERE parent_period_id IS NOT NULL`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_pp_le_status ON ${s}.pay_periods(legal_entity_id, status) WHERE legal_entity_id IS NOT NULL`)

  // ── Clé d'unicité paie (month, legal_entity_id) ──────────────────────────────
  // Remplace l'ancienne contrainte pleine UNIQUE(month) (incompatible avec le
  // multi-filiales : un parent + N déclinaisons site partagent le même mois).
  // NULLS NOT DISTINCT (PG15+) garantit qu'une période mono-pays (legal_entity_id
  // NULL) reste unique par mois, tout en autorisant une période par filiale.
  // Idempotent : la migration tourne aussi sur les anciens schémas (DROP IF EXISTS).
  await q(`ALTER TABLE ${s}.pay_periods DROP CONSTRAINT IF EXISTS pay_periods_month_key`)
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${schemaName}_pp_month_le ON ${s}.pay_periods (month, legal_entity_id) NULLS NOT DISTINCT`)

  // ── Workflow paie paramétrable (OWASP A04 — Segregation of Duties) ───────
  // workflow_configs.levels_count (module='payroll') pilote le nombre de
  // validations requises. Chaque validation = 1 row dans pay_period_approvals.
  // Quand count(approvals) >= levels_count → status = 'closed'.
  // Garde-fous : approver ≠ initiateur, et chaque approver différent.
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS initiated_at  timestamptz`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS initiated_by  uuid`)
  await q(`ALTER TABLE ${s}.pay_periods ADD COLUMN IF NOT EXISTS rejection_reason text`)

  await q(`CREATE TABLE IF NOT EXISTS ${s}.pay_period_approvals (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    period_id     uuid NOT NULL REFERENCES ${s}.pay_periods(id) ON DELETE CASCADE,
    level         int NOT NULL,
    approver_id   uuid NOT NULL,
    approver_role varchar(30),
    approved_at   timestamptz NOT NULL DEFAULT now(),
    notes         text,
    UNIQUE (period_id, level),
    UNIQUE (period_id, approver_id)  -- même approver ne peut pas valider 2 niveaux
  )`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_ppa_period ON ${s}.pay_period_approvals(period_id, level)`)
  // Relances des valideurs (une par période × niveau × entrée dans le niveau)
  for (const stmt of payrollReminderTableStatements(schemaName)) {
    await q(stmt)
  }

  // Workflow par défaut pour 'payroll' : 2 niveaux (initiateur + N+1)
  await q(`
    INSERT INTO ${s}.workflow_configs (module, levels_count)
    VALUES ('payroll', 2)
    ON CONFLICT (module) DO NOTHING
  `)

  // Ajout du nouveau rôle raf_site dans la table users : c'est porté par
  // une simple chaîne dans users.role — pas de schema à changer. Le RBAC
  // côté API doit accepter ce rôle pour les opérations de site.

  // ── Recrutement : colonnes additives (migration lazy idempotente) ────────────
  // Offres : visibilité (interne/externe) + critères de ciblage interne
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS visibility varchar(20) DEFAULT 'external'`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS target_departments uuid[] DEFAULT '{}'`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS target_job_levels varchar(30)[] DEFAULT '{}'`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS target_min_seniority_months int`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS target_legal_entity_id uuid`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS hiring_manager_id uuid`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS public_slug varchar(120)`)

  // Candidatures : enrichissement scoring IA + source + lien employé interne
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS source varchar(30) DEFAULT 'manual'`)
  // Candidature saisie par la RH avec un téléphone seul : l'email est facultatif
  // (contrôle « email ou téléphone » côté API). Idempotent.
  await q(`ALTER TABLE ${s}.applications ALTER COLUMN email DROP NOT NULL`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS internal_employee_id uuid`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_recommendation varchar(20)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_match_percentage int`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_strengths jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_gaps jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_red_flags jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_interview_questions jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_model_used varchar(30)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_analyzed_at timestamptz`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_text text`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_signals_used jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_demographic_risk_note text`)
  // Stockage binaire du CV (PDF/DOC/DOCX/TXT) pour viewer intégré côté UI
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_blob bytea`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_mime_type varchar(100)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_filename varchar(255)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_size_bytes integer`)
  // Extraction structurée IA (alimente le moteur de pré-tri par règles dures)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_years_experience int`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_skills jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_diploma varchar(120)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_location varchar(120)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_languages jsonb DEFAULT '[]'`)
  // Verdict de pré-tri automatique (auto_reject | review) + règles échouées
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_decision varchar(20)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_failed_rules jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screened_at timestamptz`)
  // Prétention salariale candidat (entrée du critère maxExpectedSalary)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS expected_salary bigint`)
  await applyScreeningColumns(s, q)

  // Index utiles pour le filtrage interne et la consultation pipeline
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_jobs_visibility ON ${s}.recruitment_jobs(visibility, status)`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_apps_internal_emp ON ${s}.applications(internal_employee_id)`)

  // Sourcing IA — cache des profils générés (visualisation + transfert vers pipeline)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.sourced_profiles (
    id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id                      uuid NOT NULL,
    first_name                  varchar(100) NOT NULL,
    last_name                   varchar(100) NOT NULL,
    current_position            varchar(200),
    current_company             varchar(200),
    location                    varchar(150),
    experience_years            int,
    key_skills                  jsonb DEFAULT '[]',
    match_score                 int,
    availability_estimate       varchar(20),
    suggested_platform          varchar(100),
    linkedin_search             text,
    approach_strategy           text,
    estimated_salary            bigint,
    estimated_salary_currency   varchar(3) DEFAULT 'XOF',
    email                       varchar(255),
    phone                       varchar(30),
    source_provider             varchar(30),
    source_model                varchar(50),
    countries                   varchar(3)[] DEFAULT '{}',
    transferred_to_application_id uuid,
    transferred_at              timestamptz,
    transferred_by              uuid,
    created_at                  timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_sourced_job ON ${s}.sourced_profiles(job_id, transferred_at)`)

  // Feedback loop IA — historique des décisions du recruteur pour few-shot learning
  await q(`CREATE TABLE IF NOT EXISTS ${s}.recruitment_decisions (
    id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id                      uuid NOT NULL,
    application_id              uuid NOT NULL,
    decision                    varchar(20) NOT NULL,
    decided_by                  uuid,
    decided_at                  timestamptz NOT NULL DEFAULT now(),
    prior_ai_score              int,
    prior_ai_recommendation     varchar(20),
    candidate_anchor            text
  )`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_decisions_recent ON ${s}.recruitment_decisions(decided_at DESC)`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_decisions_job ON ${s}.recruitment_decisions(job_id, decided_at DESC)`)
  await applyFunnelColumns(s, schemaName, q)
  // Candidatures : consentement horodaté + clé étrangère vers l'offre (loi 2013-450)
  for (const stmt of applicationPrivacyStatements(schemaName)) await q(stmt)

  // ── Cycle de vie du mot de passe (OWASP A07) ─────────────────────────────────
  // ⚠️ Doit rester aligné avec ensureTenantSchema (utils/schema-migrations.ts).
  // CRITIQUE : la route /auth/login lit users.password_changed_at MAIS ne déclenche
  // PAS ensureTenantSchema (préfixe /auth/*, pas une route module tenant). Sans
  // cette colonne ici, un tenant fraîchement seedé renverrait un 503 au login.
  // password_changed_at backfill = now() (NOT NULL DEFAULT) → pas d'expiration
  // immédiate des comptes hérités. password_history = blacklist anti-réutilisation.
  await q(`ALTER TABLE ${s}.users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz NOT NULL DEFAULT now()`)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.password_history (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       uuid NOT NULL,
    password_hash varchar(255) NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_pwd_hist_user_idx" ON ${s}.password_history(user_id, created_at DESC)`)

  // ── Config IA par tenant (clé API chiffrée + modèle, OWASP A02) ──────────────
  // Aligné avec ensureTenantSchema. NULL → repli sur la clé plateforme (env).
  await q(`CREATE TABLE IF NOT EXISTS ${s}.ai_settings (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    claude_api_key_enc  text,
    claude_model        varchar(100),
    mistral_api_key_enc text,
    mistral_model       varchar(100),
    preferred_provider  varchar(20) NOT NULL DEFAULT 'claude',
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now()
  )`)

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

/**
 * Migration lazy idempotente du module recrutement.
 * À appeler en début de handler pour les tenants seedés avant l'ajout
 * de la visibilité interne/externe et du scoring IA enrichi.
 */
/**
 * Colonnes de pré-tri : verdict MACHINE et décision HUMAINE, séparés.
 *
 * `screening_decision` portait le verdict machine ('auto_reject' | 'review') dans
 * l'intention d'origine, mais n'a JAMAIS été écrite (le moteur de règles n'était
 * pas branché : aucune ligne en production). Elle est donc redéfinie ici en
 * DÉCISION HUMAINE — 'kept' | 'dismissed' | NULL — et le verdict machine migre
 * vers `screening_verdict`, colonne neuve.
 *
 * Cette séparation n'est pas cosmétique : elle traduit en schéma l'article 22 du
 * RGPD (aucune décision individuelle purement automatisée) et le contrôle humain
 * qu'exige l'AI Act pour le recrutement, classé à haut risque.
 *
 * Partagé par `provisionTenantSchema` et `ensureRecruitmentSchemaMigrated` : une
 * seule définition, pour que les deux chemins ne puissent pas diverger.
 */
async function applyScreeningColumns(
  s: string,
  q: (sql: string) => Promise<unknown>,
): Promise<void> {
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_answers    jsonb DEFAULT '{}'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_verdict    varchar(10)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_decided_by uuid`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_decided_at timestamptz`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_reason     text`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS screening_questions jsonb DEFAULT '[]'`)

  // Rattrapage : une candidature SANS verdict est nécessairement antérieure à
  // cette migration. Sans elle, la règle « rien n'entre dans le pipeline sans
  // décision humaine » ferait disparaître tout l'historique des candidatures.
  // Les COALESCE garantissent qu'une décision déjà prise n'est jamais écrasée.
  await q(`
    UPDATE ${s}.applications
       SET screening_decision = COALESCE(screening_decision, 'kept'),
           screening_verdict  = 'pass',
           screening_reason   = COALESCE(screening_reason,
             'Antériorité : candidature reçue avant la mise en place du pré-tri')
     WHERE screening_verdict IS NULL`)

  // ATTENTION — ces deux instructions sont ce qui rend le rattrapage ci-dessus
  // NON REJOUABLE. `ensureRecruitmentSchemaMigrated` n'est pas mémoïsée et le
  // dépôt n'a aucune table de suivi des migrations : elle rejoue tout à chaque
  // appel. Une fois `screening_verdict` en NOT NULL, plus aucune ligne ne peut
  // satisfaire `WHERE screening_verdict IS NULL` — l'UPDATE devient
  // définitivement inopérant. Sans cela, chaque requête trancherait
  // automatiquement les dossiers en attente de revue.
  //
  // Le DEFAULT 'pass' joue un second rôle : si un chemin d'insertion oubliait de
  // poser le verdict, la candidature serait marquée conforme et partirait TOUT DE
  // MÊME en file de revue (screening_decision restant NULL). L'oubli est donc
  // permissif et visible, jamais silencieusement décidé.
  await q(`ALTER TABLE ${s}.applications ALTER COLUMN screening_verdict SET DEFAULT 'pass'`)
  await q(`ALTER TABLE ${s}.applications ALTER COLUMN screening_verdict SET NOT NULL`)
}

export async function ensureRecruitmentSchemaMigrated(schemaName: string): Promise<void> {
  const s = `"${schemaName}"`
  const q = (sql: string) => pool.query(sql)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS visibility varchar(20) DEFAULT 'external'`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS target_departments uuid[] DEFAULT '{}'`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS target_job_levels varchar(30)[] DEFAULT '{}'`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS target_min_seniority_months int`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS target_legal_entity_id uuid`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS hiring_manager_id uuid`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS public_slug varchar(120)`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS ai_focus_text text`)
  // Critères de pré-tri paramétrables par offre (règles dures) — éditables depuis
  // l'interface admin du tenant. JSONB validé/borné applicativement (sanitizeCriteria).
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS screening_criteria jsonb`)
  // Profil technique structuré (technologies+années, outils, méthodologies,
  // langues CECRL) pour calibrer la génération de questions d'entretien sur
  // cette offre. Isolé de screening_criteria. Optionnel — NULL = non renseigné.
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS interview_focus jsonb`)
  // ── Structure d'offre APEC (tous NULL-ables : zéro régression) ──────────────
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS reference varchar(60)`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS experience_level varchar(30)`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS job_level varchar(30)`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS sector varchar(30)`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS required_education varchar(30)`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS benefits text`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS work_mode varchar(20)`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS start_date date`)
  await q(`ALTER TABLE ${s}.recruitment_jobs ADD COLUMN IF NOT EXISTS recruitment_process text`)
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${schemaName}_jobs_reference ON ${s}.recruitment_jobs(reference) WHERE reference IS NOT NULL`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS source varchar(30) DEFAULT 'manual'`)
  // Candidature saisie par la RH avec un téléphone seul : l'email est facultatif
  // (contrôle « email ou téléphone » côté API). Idempotent.
  await q(`ALTER TABLE ${s}.applications ALTER COLUMN email DROP NOT NULL`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS internal_employee_id uuid`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_recommendation varchar(20)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_match_percentage int`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_strengths jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_gaps jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_red_flags jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_interview_questions jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_model_used varchar(30)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_analyzed_at timestamptz`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_text text`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_signals_used jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_demographic_risk_note text`)
  // Stockage binaire du CV (PDF/DOC/DOCX/TXT) pour viewer intégré côté UI
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_blob bytea`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_mime_type varchar(100)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_filename varchar(255)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS cv_size_bytes integer`)
  // Extraction structurée IA (alimente le moteur de pré-tri par règles dures)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_years_experience int`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_skills jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_diploma varchar(120)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_location varchar(120)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS ai_languages jsonb DEFAULT '[]'`)
  // Verdict de pré-tri automatique (auto_reject | review) + règles échouées
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_decision varchar(20)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screening_failed_rules jsonb DEFAULT '[]'`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS screened_at timestamptz`)
  // Prétention salariale candidat (entrée du critère maxExpectedSalary)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS expected_salary bigint`)
  await applyScreeningColumns(s, q)

  // Sourcing IA — table cache des profils générés (migration lazy idempotente)
  await q(`CREATE TABLE IF NOT EXISTS ${s}.sourced_profiles (
    id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id                      uuid NOT NULL,
    first_name                  varchar(100) NOT NULL,
    last_name                   varchar(100) NOT NULL,
    current_position            varchar(200),
    current_company             varchar(200),
    location                    varchar(150),
    experience_years            int,
    key_skills                  jsonb DEFAULT '[]',
    match_score                 int,
    availability_estimate       varchar(20),
    suggested_platform          varchar(100),
    linkedin_search             text,
    approach_strategy           text,
    estimated_salary            bigint,
    estimated_salary_currency   varchar(3) DEFAULT 'XOF',
    email                       varchar(255),
    phone                       varchar(30),
    source_provider             varchar(30),
    source_model                varchar(50),
    countries                   varchar(3)[] DEFAULT '{}',
    transferred_to_application_id uuid,
    transferred_at              timestamptz,
    transferred_by              uuid,
    created_at                  timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_sourced_job ON ${s}.sourced_profiles(job_id, transferred_at)`)

  // Feedback loop IA — historique des décisions du recruteur pour few-shot learning
  await q(`CREATE TABLE IF NOT EXISTS ${s}.recruitment_decisions (
    id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id                      uuid NOT NULL,
    application_id              uuid NOT NULL,
    decision                    varchar(20) NOT NULL,
    decided_by                  uuid,
    decided_at                  timestamptz NOT NULL DEFAULT now(),
    prior_ai_score              int,
    prior_ai_recommendation     varchar(20),
    candidate_anchor            text
  )`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_decisions_recent ON ${s}.recruitment_decisions(decided_at DESC)`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_decisions_job ON ${s}.recruitment_decisions(job_id, decided_at DESC)`)
  await applyFunnelColumns(s, schemaName, q)
  // Propositions de contrat versionnées (POST/PUT /applications/:id/contract…)
  for (const stmt of contractProposalsTableStatements(schemaName)) await q(stmt)
  // Candidatures : consentement horodaté + clé étrangère vers l'offre (loi 2013-450).
  // APRÈS contract_proposals : le nettoyage des orphelins y efface les PDF liés.
  for (const stmt of applicationPrivacyStatements(schemaName)) await q(stmt)
}

/**
 * Entonnoir de recrutement fiable (marque employeur, lot 2) : historique des
 * étapes, date d'embauche réelle, motif de rejet (liste fermée), conditions de
 * l'offre et lien vers la fiche employée créée à l'embauche.
 *
 * Partagé par `provisionTenantSchema` et `ensureRecruitmentSchemaMigrated`. Les
 * rattrapages sont rejouables sans effet : ils ne ciblent que des lignes non
 * encore traitées et les index uniques absorbent une exécution concurrente.
 */
async function applyFunnelColumns(
  s: string,
  schemaName: string,
  q: (sql: string) => Promise<unknown>,
): Promise<void> {
  await q(`CREATE TABLE IF NOT EXISTS ${s}.application_stage_history (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    application_id uuid NOT NULL REFERENCES ${s}.applications(id) ON DELETE CASCADE,
    from_stage     varchar(30),
    to_stage       varchar(30) NOT NULL,
    changed_by     uuid,
    changed_at     timestamptz NOT NULL DEFAULT now()
  )`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_stage_hist_app ON ${s}.application_stage_history(application_id, changed_at)`)
  // Une seule entrée initiale par candidature, et jamais deux fois la même
  // transition au même instant (rattrapage rejoué en parallèle).
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS uq_${schemaName}_stage_hist_initial ON ${s}.application_stage_history(application_id) WHERE from_stage IS NULL`)
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS uq_${schemaName}_stage_hist_step ON ${s}.application_stage_history(application_id, to_stage, changed_at)`)

  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS hired_at timestamptz`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS rejection_reason varchar(50)
    CHECK (rejection_reason IS NULL OR rejection_reason IN (
      'declined_by_candidate_salary', 'declined_by_candidate_other_offer',
      'declined_by_candidate_delay', 'declined_by_candidate_other',
      'rejected_profile', 'rejected_after_interview', 'rejected_auto_screening',
      'position_closed', 'other'))`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS rejection_note varchar(500)`)
  // Conditions saisies à la génération du contrat (type, salaire, dates,
  // catégorie) — réutilisées pour pré-remplir la fiche employé à l'embauche.
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS offer_details jsonb`)
  // Dernier contrat PDF généré pour la candidature : recopié dans le dossier
  // salarié (employee_documents) à l'embauche.
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS contract_pdf bytea`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS contract_pdf_name varchar(255)`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS contract_pdf_at timestamptz`)
  await q(`ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS employee_id uuid REFERENCES ${s}.employees(id) ON DELETE SET NULL`)
  await q(`CREATE INDEX IF NOT EXISTS idx_${schemaName}_apps_employee ON ${s}.applications(employee_id)`)

  // Rattrapage : date d'embauche des candidatures déjà recrutées — décision
  // tracée par la boucle de feedback IA, sinon dernière mise à jour.
  await q(`
    UPDATE ${s}.applications a
       SET hired_at = COALESCE(
             (SELECT max(d.decided_at) FROM ${s}.recruitment_decisions d
               WHERE d.application_id = a.id AND d.decision = 'hired'),
             a.updated_at)
     WHERE a.stage = 'hired' AND a.hired_at IS NULL`)

  // Rattrapage : historique minimal des candidatures antérieures — entrée
  // initiale à la date de dépôt, puis l'étape courante (si différente).
  await q(`
    WITH legacy AS (
      SELECT a.id, a.stage, a.created_at,
             GREATEST(COALESCE(a.hired_at, a.updated_at), a.created_at) AS moved_at
        FROM ${s}.applications a
       WHERE NOT EXISTS (SELECT 1 FROM ${s}.application_stage_history h WHERE h.application_id = a.id)
    ),
    initial AS (
      INSERT INTO ${s}.application_stage_history (application_id, from_stage, to_stage, changed_by, changed_at)
      SELECT id, NULL, 'new', NULL, created_at FROM legacy
      ON CONFLICT DO NOTHING
    )
    INSERT INTO ${s}.application_stage_history (application_id, from_stage, to_stage, changed_by, changed_at)
    SELECT id, 'new', stage, NULL, moved_at FROM legacy
     WHERE stage IS NOT NULL AND stage <> 'new'
    ON CONFLICT DO NOTHING`)
}

/**
 * Seed des rubriques de paie CI pour un tenant
 */
export async function seedPayrollRulesCI(schemaName: string, atRate: number = 0.02): Promise<void> {
  const s = `"${schemaName}"`
  const rules = [
    { code: '1000', label: 'Salaire de base', type: 'earning', formula: 'BRUT_PRORATA', order: 10 },
    { code: '1100', label: "Prime d'ancienneté", type: 'earning', formula: 'VAR:PRIME_ANCIENNETE', order: 20 },
    { code: '1200', label: 'Prime de rendement', type: 'earning', formula: 'VAR:PRIME_RENDEMENT', order: 30 },
    { code: '1250', label: 'Gratification', type: 'earning', formula: 'VAR:GRATIFICATION', order: 32 },
    { code: '1260', label: 'Avantage en nature', type: 'earning', formula: 'VAR:AVANTAGE_NATURE', order: 34 },
    { code: '1300', label: 'Prime de transport', type: 'earning', formula: 'VAR:PRIME_TRANSPORT', order: 40 },
    // Heures supplémentaires : décret n° 2024-898, art. 25 (5 rubriques)
    ...CI_OVERTIME_RULES,
    { code: '1600', label: 'Indemnité de congés payés', type: 'earning', formula: 'VAR:ICP', order: 70 },
    { code: '2000', label: 'CNPS Retraite salarié (6,3%)', type: 'employee_contribution', formula: 'BASE_RETRAITE * 0.063', order: 100 },
    { code: '2100', label: 'ITS - Impôt sur Traitements et Salaires', type: 'employee_contribution', formula: 'ITS', order: 110 },
    { code: '3000', label: 'CNPS Retraite patronal (7,7%)', type: 'employer_contribution', formula: 'BASE_RETRAITE * 0.077', order: 200 },
    { code: '3100', label: 'CNPS Prestations familiales (5%)', type: 'employer_contribution', formula: 'BASE_AT_PF * 0.050', order: 210 },
    { code: '3200', label: 'CNPS Assurance maternité (0,75%)', type: 'employer_contribution', formula: 'BASE_AT_PF * 0.0075', order: 220 },
    { code: '3300', label: `CNPS Accidents du travail (${(atRate * 100).toFixed(2)}%)`, type: 'employer_contribution', formula: `BASE_AT_PF * ${atRate}`, order: 230 },
    { code: '4000', label: 'Mutuelle santé salarié', type: 'employee_contribution', formula: 'VAR:MUTUELLE_SAL', order: 300 },
    { code: '4100', label: 'Mutuelle santé patronal', type: 'employer_contribution', formula: 'VAR:MUTUELLE_PAT', order: 310 },
    { code: '5000', label: 'Avance sur salaire', type: 'deduction', formula: 'VAR:AVANCE', order: 400 },
    { code: '5100', label: 'Retenue absence non justifiée', type: 'deduction', formula: 'VAR:RETENUE_ABSENCE', order: 410 },
    { code: '5200', label: 'Avantage en nature (fourni en nature)', type: 'deduction', formula: 'VAR:AVANTAGE_NATURE', order: 420 },
  ]

  for (const r of rules) {
    await pool.query(
      `INSERT INTO ${s}.payroll_rules (code, label, type, formula, "order")
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [r.code, r.label, r.type, r.formula, r.order]
    )
  }
}

/**
 * Seed des types d'absences CI
 */
export async function seedAbsenceTypesCI(schemaName: string): Promise<void> {
  const s = `"${schemaName}"`
  const types = [
    { code: 'CP', label: 'Congés payés', isPaid: true, color: '#4F46E5', calculationMode: 'working_days' },
    { code: 'MALADIE', label: 'Congé maladie', isPaid: true, color: '#EF4444', calculationMode: 'calendar_days' },
    { code: 'MATERNITE', label: 'Congé maternité (14 semaines)', isPaid: true, color: '#EC4899', calculationMode: 'calendar_days' },
    { code: 'PATERNITE', label: 'Congé paternité (10 jours)', isPaid: true, color: '#3B82F6', calculationMode: 'working_days', maxDays: 10 },
    { code: 'DEUIL', label: 'Congé deuil familial (3 jours)', isPaid: true, color: '#6B7280', calculationMode: 'calendar_days', maxDays: 3 },
    { code: 'SANS_SOLDE', label: 'Congé sans solde', isPaid: false, color: '#F59E0B', calculationMode: 'calendar_days' },
    { code: 'FORMATION', label: 'Formation professionnelle', isPaid: true, color: '#10B981', calculationMode: 'working_days' },
    { code: 'EVENEMENT', label: 'Événement familial', isPaid: true, color: '#8B5CF6', calculationMode: 'calendar_days' },
  ]

  for (const t of types) {
    await pool.query(
      `INSERT INTO ${s}.absence_types (code, label, is_paid, color, calculation_mode, max_days_per_year)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (code) DO NOTHING`,
      [t.code, t.label, t.isPaid, t.color, t.calculationMode, t.maxDays ?? null]
    )
  }
}
