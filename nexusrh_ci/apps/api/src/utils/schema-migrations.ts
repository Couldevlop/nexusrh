import { platformClaudeModelStatements, tenantClaudeModelStatements } from '../db/claude-model-retirement.js'
import { assertValidSchemaName } from './schema-name.js'
import { onboardingTableStatements } from '../db/onboarding-tables.js'
import { attendanceQrTableStatements } from '../db/attendance-qr-tables.js'
import { jobLevelBackfillSql } from '../db/job-level.js'
import { classificationTableStatements } from '../db/classification-defaults.js'
import { pool } from '../db/pool.js'
import { adminEmployeeLinkStatements } from '../db/admin-employee.js'
import { employeeNumberStatements } from '../db/employee-number.js'
import { payrollReminderTableStatements } from '../db/payroll-reminders.js'
import { ciCmuEmployeeColumnMigrations, ciOvertimeRuleMigrations } from '../db/payroll-rules-ci-2023.js'
import { disaPerEntityStatements } from '../db/disa-records.js'
import { cnpsDeclarationStatements } from '../db/cnps-declarations.js'
import { payslipLegalEntityBackfillSql } from '../db/payslip-legal-entity.js'
import { employeeDocumentsTableStatements } from '../db/employee-documents.js'
import { platformRenameStatements } from '../db/platform-rename.js'
import { contractProposalsTableStatements, contractProposalRecategorizeStatements } from '../db/contract-proposals.js'
import { habilitationTableStatements } from '../db/habilitations.js'
import { interimTableStatements } from '../db/interims.js'
import { auditChainStatements, auditPurgeFunctionStatements } from '../db/audit-chain.js'
import { runHabilitationBootstrap } from '../db/habilitations-bootstrap.js'

const migratedSchemas = new Set<string>()

/**
 * Applique les migrations lazy sur un schéma tenant (idempotent)
 * Appelé en preHandler de chaque route pour garantir les colonnes CI
 */
export async function ensureTenantSchema(schemaName: string): Promise<void> {
  if (!schemaName || migratedSchemas.has(schemaName)) return
  // OWASP A03 — schemaName interpolé dans 170+ ALTER TABLE : valider avant la boucle.
  assertValidSchemaName(schemaName)

  const alters = [
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS nni varchar(255)`,
    // EMP-101 — le NNI est chiffré AES (base64 ~100+ chars) : varchar(50) était trop
    // petit (22001 à la création). Élargi à 255 (élargissement varchar = catalogue,
    // sans réécriture de table) ; no-op si déjà 255.
    `ALTER TABLE "${schemaName}".employees ALTER COLUMN nni TYPE varchar(255)`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS cnps_number varchar(50)`,
    // Compteur de renouvellements des CDD : sans lui, la borne légale du pays
    // (2 renouvellements en CI) ne peut pas être appliquée.
    `ALTER TABLE "${schemaName}".contracts ADD COLUMN IF NOT EXISTS renewal_count int NOT NULL DEFAULT 0`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS mobile_money_provider varchar(20)`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS mobile_money_phone varchar(20)`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS marital_status varchar(20)`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS children_count int DEFAULT 0`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS city varchar(100) DEFAULT 'Abidjan'`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS user_id uuid`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS profile_photo_url text`,
    // ── A08-2 — Photos de profil (PII) TENANT-SCOPÉES ────────────────────────
    // Historiquement stockées dans platform.brand_assets (table GLOBALE
    // cross-tenant servie SANS auth par /public/brand/:id, prévue pour les
    // logos publics) : toute fuite d'URL donnait un accès permanent, non
    // révocable et inter-tenant à la photo d'un salarié. Les photos vivent
    // désormais ici et ne sont lisibles que via GET /employees/:id/photo.
    // Unicité employee_id → un ré-upload écrase l'ancienne image (A08-6).
    `CREATE TABLE IF NOT EXISTS "${schemaName}".employee_photos (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id uuid NOT NULL UNIQUE,
      mime        varchar(100) NOT NULL,
      bytes       bytea NOT NULL,
      size_bytes  integer NOT NULL DEFAULT 0,
      uploaded_by uuid,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now()
    )`,
    // Filet si la table préexistait sans la contrainte (ON CONFLICT en dépend).
    `CREATE UNIQUE INDEX IF NOT EXISTS "${schemaName}_employee_photos_emp_idx"
       ON "${schemaName}".employee_photos(employee_id)`,
    // ── Documents du dossier salarié (contrat signé, …) — TENANT-SCOPÉS ──────
    // Même stockage que les photos/CV (bytea dans le schéma du tenant, jamais
    // dans un bucket public). Une nouvelle version n'écrase rien : l'ancienne
    // passe is_current = false (historique conservé).
    ...employeeDocumentsTableStatements(schemaName),
    // ── Propositions de contrat (recrutement), versionnées ──────────────────
    ...contractProposalsTableStatements(schemaName),
    // ── Habilitations RH (groupes, fiches, délégations, règles SoD) ────────
    ...habilitationTableStatements(schemaName),
    // ── Intérims de validation : qui remplace qui pendant un congé ─────────
    ...interimTableStatements(schemaName),
    // Piste d'audit opposable (chaînage, ajout seul, purge de rétention) :
    // rejouable, et sans effet sur les entrées écrites avant le chaînage —
    // elles restent lisibles, simplement non chaînées.
    ...auditChainStatements(schemaName),
    ...auditPurgeFunctionStatements(schemaName),
    // Reprise : la proposition générée au recrutement avait été versée en
    // `signed_contract` → re-catégorisée `contract_proposal` (idempotent).
    ...contractProposalRecategorizeStatements(schemaName),
    // Rétro-compat : RAPATRIEMENT des photos déjà publiées dans le bucket public.
    // 1) copie des octets depuis platform.brand_assets vers le schéma du tenant.
    `INSERT INTO "${schemaName}".employee_photos (employee_id, mime, bytes, size_bytes)
     SELECT e.id, b.mime, b.bytes, octet_length(b.bytes)
       FROM "${schemaName}".employees e
       JOIN platform.brand_assets b
         ON b.id = substring(e.profile_photo_url from '/public/brand/([0-9a-fA-F-]{36})$')::uuid
      WHERE e.profile_photo_url ~ '/public/brand/[0-9a-fA-F-]{36}$'
     ON CONFLICT (employee_id) DO NOTHING`,
    // 2) suppression de la copie PUBLIQUE — uniquement si la copie tenant existe
    //    (sinon on perdrait l'image). Les logos ne sont jamais visés : ils sont
    //    référencés par tenants.logo_url / agencies.logo_url, pas par un employé.
    `DELETE FROM platform.brand_assets b
      USING "${schemaName}".employees e
       JOIN "${schemaName}".employee_photos p ON p.employee_id = e.id
      WHERE e.profile_photo_url ~ '/public/brand/[0-9a-fA-F-]{36}$'
        AND b.id = substring(e.profile_photo_url from '/public/brand/([0-9a-fA-F-]{36})$')::uuid`,
    // 3) bascule des URL vers l'endpoint authentifié.
    `UPDATE "${schemaName}".employees e
        SET profile_photo_url = '/employees/' || e.id || '/photo'
       FROM "${schemaName}".employee_photos p
      WHERE p.employee_id = e.id
        AND e.profile_photo_url ~ '/public/brand/[0-9a-fA-F-]{36}$'`,
    // Dossier salarié complet : temps de travail, catégorie conventionnelle, RIB
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS weekly_hours numeric(4,1) DEFAULT 40`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS professional_category varchar(50)`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS iban varchar(255)`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS bank_name varchar(100)`,
    // Mode de réception du salaire : mobile_money (numéro) | bank_transfer (RIB)
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS payment_method varchar(20) DEFAULT 'mobile_money'`,
    // Annuaire des banques (destinataires des fichiers de virement)
    `CREATE TABLE IF NOT EXISTS "${schemaName}".bank_directory (
      bank_name varchar(100) PRIMARY KEY,
      email varchar(255),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
    // Coordonnées du DONNEUR D'ORDRE, exigées par la plupart des formats
    // bancaires (en-tête de l'ordre de virement). Le compte est un RIB
    // d'entreprise : chiffré au repos, comme les IBAN salariés.
    `ALTER TABLE "${schemaName}".bank_directory ADD COLUMN IF NOT EXISTS ordering_account varchar(255)`,
    `ALTER TABLE "${schemaName}".bank_directory ADD COLUMN IF NOT EXISTS ordering_label varchar(140)`,
    // ── Formats de fichier bancaire PARAMÉTRABLES PAR TENANT ─────────────────
    // Chaque banque impose son propre gabarit (tableur à colonnes variables ou
    // texte à positions fixes). Le format est une DONNÉE propre au tenant, pas
    // une migration : cette table est créée une fois, chaque changement de
    // format de la banque devient une VERSION de plus.
    // Statuts : draft (en préparation) · active (utilisée pour les envois) ·
    // archived (conservée pour savoir quel format a produit les fichiers passés).
    `CREATE TABLE IF NOT EXISTS "${schemaName}".bank_file_templates (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bank_name     varchar(100) NOT NULL,
      version       integer NOT NULL,
      status        varchar(10) NOT NULL DEFAULT 'draft',
      label         varchar(140),
      output_kind   varchar(10) NOT NULL DEFAULT 'csv',
      spec          jsonb NOT NULL,
      sample_filename   varchar(160),
      sample_structure  jsonb,
      created_by    uuid,
      created_at    timestamptz NOT NULL DEFAULT now(),
      updated_at    timestamptz NOT NULL DEFAULT now(),
      activated_at  timestamptz,
      archived_at   timestamptz
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "${schemaName}_bank_tpl_version_idx"
       ON "${schemaName}".bank_file_templates(bank_name, version)`,
    // Une seule version active par banque : c'est l'invariant du module
    // (la résolution du format à l'envoi doit être sans ambiguïté).
    `CREATE UNIQUE INDEX IF NOT EXISTS "${schemaName}_bank_tpl_active_idx"
       ON "${schemaName}".bank_file_templates(bank_name) WHERE status = 'active'`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS retention_score numeric(3,2)`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS burnout_risk varchar(10)`,
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS ai_score_factors jsonb DEFAULT '[]'`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS cnps_retraite_sal numeric(10,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS cnps_retraite_pat numeric(10,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS cnps_pf_pat numeric(10,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS cnps_at_pat numeric(10,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS total_cnps_sal numeric(10,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS total_cnps_pat numeric(10,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS its numeric(10,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS payment_method varchar(30) DEFAULT 'mobile_money'`,
    // Assujettissement CNPS / ITS paramétrable par rubrique (NULL = règle du pack)
    `ALTER TABLE "${schemaName}".payroll_rules ADD COLUMN IF NOT EXISTS subject_social boolean`,
    `ALTER TABLE "${schemaName}".payroll_rules ADD COLUMN IF NOT EXISTS subject_tax boolean`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS payment_status varchar(20) DEFAULT 'pending'`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS payment_reference varchar(100)`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS indemnite_absence numeric(12,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS bordereau_cnps jsonb`,
    `ALTER TABLE "${schemaName}".absences ADD COLUMN IF NOT EXISTS validation_level int NOT NULL DEFAULT 0`,
    `ALTER TABLE "${schemaName}".expense_reports ADD COLUMN IF NOT EXISTS validation_level int NOT NULL DEFAULT 0`,
    // Circuit N+1 … N+n → RH : piste des visas (qui, quand, escalade) et auteur
    // de la saisie (salarié, son responsable ou la RH).
    `ALTER TABLE "${schemaName}".absences ADD COLUMN IF NOT EXISTS approval_trail jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "${schemaName}".absences ADD COLUMN IF NOT EXISTS created_by uuid`,
    `ALTER TABLE "${schemaName}".expense_reports ADD COLUMN IF NOT EXISTS approval_trail jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE "${schemaName}".evaluations ADD COLUMN IF NOT EXISTS evaluator_id uuid`,
    `ALTER TABLE "${schemaName}".evaluations ADD COLUMN IF NOT EXISTS signed_by_employee boolean DEFAULT false`,
    `ALTER TABLE "${schemaName}".evaluations ADD COLUMN IF NOT EXISTS signed_by_manager boolean DEFAULT false`,
    // hr_events : certains événements sont AU NIVEAU ENTREPRISE (demande de
    // remboursement FDFP, etc.) et n'ont pas d'employé rattaché. Sans ce DROP
    // NOT NULL, l'INSERT FDFP plantait en 500 (not_null_violation). Idempotent.
    `ALTER TABLE "${schemaName}".hr_events ALTER COLUMN employee_id DROP NOT NULL`,
    // Carrières (module careers) : colonnes ajoutées tardivement — sans ces ALTER,
    // un ancien tenant renvoyait des 500 sur l'entretien (commentaires, niveau cible).
    `ALTER TABLE "${schemaName}".evaluations ADD COLUMN IF NOT EXISTS comments text`,
    `ALTER TABLE "${schemaName}".evaluations ADD COLUMN IF NOT EXISTS manager_comments text`,
    `ALTER TABLE "${schemaName}".evaluations ADD COLUMN IF NOT EXISTS employee_comments text`,
    `ALTER TABLE "${schemaName}".employee_skills ADD COLUMN IF NOT EXISTS target_level int`,
    // Notes de frais : justificatif (upload) par ligne — colonne déjà créée au
    // provisionnement, ajoutée ici pour les tenants antérieurs (idempotent).
    `ALTER TABLE "${schemaName}".expense_lines ADD COLUMN IF NOT EXISTS receipt_url text`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".workflow_configs (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      module       varchar(30) NOT NULL UNIQUE,
      levels_count int NOT NULL DEFAULT 1,
      config       jsonb DEFAULT '{}',
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now()
    )`,
    `INSERT INTO "${schemaName}".workflow_configs (module, levels_count)
     VALUES ('absences', 1), ('expenses', 1)
     ON CONFLICT (module) DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".mobile_money_payments (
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
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".cnps_declarations (
      id                           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      month                        varchar(7),
      year                         int,
      quarter                      int,
      months                       jsonb DEFAULT '[]',
      status                       varchar(20) DEFAULT 'draft',
      total_salaries               numeric(14,0) DEFAULT 0,
      total_cnps_sal               numeric(12,0) DEFAULT 0,
      total_cnps_pat               numeric(12,0) DEFAULT 0,
      total_cotisations_salariales numeric(12,0) DEFAULT 0,
      total_cotisations_patronales numeric(12,0) DEFAULT 0,
      total_cotisations            numeric(12,0) DEFAULT 0,
      masse_salariale              numeric(14,0) DEFAULT 0,
      employee_count               int DEFAULT 0,
      employees_count              int DEFAULT 0,
      data                         jsonb DEFAULT '[]',
      export_url                   text,
      submitted_at                 timestamptz,
      submitted_by                 uuid,
      due_date                     date,
      created_at                   timestamptz NOT NULL DEFAULT now(),
      updated_at                   timestamptz NOT NULL DEFAULT now()
    )`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS year int`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS quarter int`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS months jsonb DEFAULT '[]'`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS total_cotisations_salariales numeric(12,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS total_cotisations_patronales numeric(12,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS total_cotisations numeric(12,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS masse_salariale numeric(14,0) DEFAULT 0`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS employees_count int DEFAULT 0`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS data jsonb DEFAULT '[]'`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS submitted_by uuid`,
    `ALTER TABLE "${schemaName}".pay_slips ADD COLUMN IF NOT EXISTS paid_at timestamptz`,
    // DISA : shape AGRÉGÉE (1 ligne / année), identique à provisioning.ts et aux
    // handlers cnps (INSERT employees_count/masse_salariale/total_cnps/total_its
    // + ON CONFLICT (year)). NE PAS revenir à une shape par-employé : la
    // divergence cassait generate (42703) et l'export DISA (CSV vide) sur tout
    // tenant dont la table aurait été matérialisée par cette migration.
    // Unicité = (year, legal_entity_id) — index créé plus bas (multi-filiales).
    `CREATE TABLE IF NOT EXISTS "${schemaName}".disa_records (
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
    )`,
    // ── Multi-filiales (Palier 3) : scope par legal_entity_id ──
    // Permet la clôture paie / déclarations CNPS / DISA scopées à une filiale
    // pour les tenants has_subsidiaries=true. Backward compat : NULL = mono-filiale.
    `ALTER TABLE "${schemaName}".legal_entities    ADD COLUMN IF NOT EXISTS raf_user_id uuid`,
    `ALTER TABLE "${schemaName}".legal_entities    ADD COLUMN IF NOT EXISTS country_code varchar(3) NOT NULL DEFAULT 'CIV'`,
    `ALTER TABLE "${schemaName}".legal_entities    ADD COLUMN IF NOT EXISTS legislation_pack_code varchar(20)`,
    // Filiale « siège social » : couverte par le sous-groupe RH Siège (habilitations).
    `ALTER TABLE "${schemaName}".legal_entities    ADD COLUMN IF NOT EXISTS is_head_office boolean NOT NULL DEFAULT false`,
    `ALTER TABLE "${schemaName}".employees         ADD COLUMN IF NOT EXISTS legal_entity_id uuid`,
    `ALTER TABLE "${schemaName}".pay_slips         ADD COLUMN IF NOT EXISTS legal_entity_id uuid`,
    `ALTER TABLE "${schemaName}".cnps_declarations ADD COLUMN IF NOT EXISTS legal_entity_id uuid`,
    `ALTER TABLE "${schemaName}".disa_records      ADD COLUMN IF NOT EXISTS legal_entity_id uuid`,
    // Workflow paie centralisé multi-sites (draft_central → … → closed).
    // Ces colonnes étaient seulement créées au provisionnement : sans elles, un
    // ancien tenant basculé en multi-pays renvoyait des 500 (colonnes absentes).
    `ALTER TABLE "${schemaName}".pay_periods       ADD COLUMN IF NOT EXISTS parent_period_id uuid`,
    `ALTER TABLE "${schemaName}".pay_periods       ADD COLUMN IF NOT EXISTS legal_entity_id uuid`,
    `ALTER TABLE "${schemaName}".pay_periods       ADD COLUMN IF NOT EXISTS legislation_pack_code varchar(20)`,
    `ALTER TABLE "${schemaName}".pay_periods       ADD COLUMN IF NOT EXISTS raf_user_id uuid`,
    `ALTER TABLE "${schemaName}".pay_periods       ADD COLUMN IF NOT EXISTS sent_to_sites_at timestamptz`,
    `ALTER TABLE "${schemaName}".pay_periods       ADD COLUMN IF NOT EXISTS completed_by_site_at timestamptz`,
    `ALTER TABLE "${schemaName}".pay_periods       ADD COLUMN IF NOT EXISTS validated_central_at timestamptz`,
    `ALTER TABLE "${schemaName}".pay_periods       ADD COLUMN IF NOT EXISTS validated_by uuid`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_pay_slips_le_idx"    ON "${schemaName}".pay_slips(legal_entity_id)`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_cnps_decl_le_idx"    ON "${schemaName}".cnps_declarations(legal_entity_id)`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_disa_records_le_idx" ON "${schemaName}".disa_records(legal_entity_id)`,
    ...disaPerEntityStatements(schemaName),
    ...cnpsDeclarationStatements(schemaName),
    `CREATE INDEX IF NOT EXISTS idx_${schemaName}_pp_parent ON "${schemaName}".pay_periods(parent_period_id) WHERE parent_period_id IS NOT NULL`,
    // Bascule de la clé d'unicité paie : UNIQUE(month) plein → (month, legal_entity_id)
    // NULLS NOT DISTINCT. Indispensable pour insérer parent + déclinaisons site
    // (même mois). Mono-pays : comportement inchangé (legal_entity_id NULL unique/mois).
    `ALTER TABLE "${schemaName}".pay_periods DROP CONSTRAINT IF EXISTS pay_periods_month_key`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_${schemaName}_pp_month_le ON "${schemaName}".pay_periods (month, legal_entity_id) NULLS NOT DISTINCT`,
    // ── Feuille de variables RAF (soumission contrôlée d'une période-filiale) ──
    // rule_code porte les clés du moteur (HEURES_SUPP_FERIE = 17 car.) : varchar(10)
    // les tronquait. Élargissement varchar = catalogue seul, no-op si déjà fait.
    `ALTER TABLE "${schemaName}".variable_elements ADD COLUMN IF NOT EXISTS month varchar(7)`,
    `ALTER TABLE "${schemaName}".variable_elements ADD COLUMN IF NOT EXISTS description text`,
    `ALTER TABLE "${schemaName}".variable_elements ALTER COLUMN rule_code TYPE varchar(30)`,
    `DO $$ BEGIN
       IF NOT EXISTS (
         SELECT 1 FROM pg_constraint
          WHERE conname = 'variable_elements_emp_code_month_unique'
            AND connamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${schemaName}')
       ) THEN
         ALTER TABLE "${schemaName}".variable_elements
           ADD CONSTRAINT variable_elements_emp_code_month_unique UNIQUE (employee_id, rule_code, month);
       END IF;
     END $$`,
    // Validation explicite des variables du mois par salarié (« variables saisies »
    // ou « aucune variable ») ; variables_hash = empreinte au moment de la
    // validation → toute modification ultérieure l'invalide.
    `CREATE TABLE IF NOT EXISTS "${schemaName}".payroll_variable_validations (
      period_id      uuid NOT NULL,
      employee_id    uuid NOT NULL,
      mode           varchar(10) NOT NULL CHECK (mode IN ('entered','none')),
      variables_hash varchar(64) NOT NULL,
      validated_by   uuid,
      validated_at   timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (period_id, employee_id)
    )`,

    // ── Auth : reset password tokens (TTL 15 min, usage unique) ──
    `CREATE TABLE IF NOT EXISTS "${schemaName}".password_reset_tokens (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id      uuid NOT NULL,
      token_hash   varchar(128) NOT NULL UNIQUE,
      expires_at   timestamptz NOT NULL,
      used_at      timestamptz,
      requested_ip varchar(45),
      created_at   timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_prt_user_idx" ON "${schemaName}".password_reset_tokens(user_id)`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_prt_expires_idx" ON "${schemaName}".password_reset_tokens(expires_at)`,

    // ── Auth : MFA backup codes (10 codes hashés bcrypt, usage unique) ──
    `CREATE TABLE IF NOT EXISTS "${schemaName}".mfa_backup_codes (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     uuid NOT NULL,
      code_hash   varchar(128) NOT NULL,
      used_at     timestamptz,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_mbc_user_idx" ON "${schemaName}".mfa_backup_codes(user_id)`,

    // ── Cycle de vie du mot de passe (durée de vie + historique anti-réutilisation) ──
    // password_changed_at : backfill = now() sur les lignes existantes (NOT NULL
    // DEFAULT now()) pour ne PAS expirer immédiatement les comptes hérités.
    `ALTER TABLE "${schemaName}".users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz NOT NULL DEFAULT now()`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".password_history (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id       uuid NOT NULL,
      password_hash varchar(255) NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_pwd_hist_user_idx" ON "${schemaName}".password_history(user_id, created_at DESC)`,

    // ── Config IA par tenant (clé API chiffrée + modèle, OWASP A02) ──────────
    // Clés stockées chiffrées (AES-256-GCM). NULL → repli sur la clé plateforme (env).
    `CREATE TABLE IF NOT EXISTS "${schemaName}".ai_settings (
      id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      claude_api_key_enc  text,
      claude_model        varchar(100),
      mistral_api_key_enc text,
      mistral_model       varchar(100),
      preferred_provider  varchar(20) NOT NULL DEFAULT 'claude',
      created_at          timestamptz NOT NULL DEFAULT now(),
      updated_at          timestamptz NOT NULL DEFAULT now()
    )`,

    // ── Connectivité : intégrations tenant (webhooks / clés API / connecteurs) ──
    `CREATE TABLE IF NOT EXISTS "${schemaName}".integration_webhooks (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name         varchar(150) NOT NULL,
      target_url   text NOT NULL,
      secret_enc   text NOT NULL,
      events       text[] NOT NULL DEFAULT '{}',
      headers      jsonb NOT NULL DEFAULT '{}',
      headers_enc  text,
      is_active    boolean NOT NULL DEFAULT true,
      created_by   uuid,
      last_delivery_at timestamptz,
      last_status  int,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now()
    )`,
    // OWASP A09-3 — les en-têtes de webhook portent typiquement un
    // `Authorization: Bearer <token>` du système destinataire : ils sont
    // désormais chiffrés (AES-256-GCM) comme `auth_secret_enc`. La colonne
    // `headers` en clair est conservée pour la LECTURE rétro-compatible des
    // lignes antérieures ; plus rien n'y est écrit (cf. integrations.routes.ts).
    `ALTER TABLE "${schemaName}".integration_webhooks ADD COLUMN IF NOT EXISTS headers_enc text`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".integration_api_keys (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name         varchar(150) NOT NULL,
      key_prefix   varchar(40) NOT NULL,
      key_hash     varchar(128) NOT NULL UNIQUE,
      scopes       text[] NOT NULL DEFAULT '{}',
      is_active    boolean NOT NULL DEFAULT true,
      created_by   uuid,
      last_used_at timestamptz,
      expires_at   timestamptz,
      created_at   timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_api_keys_hash_idx" ON "${schemaName}".integration_api_keys(key_hash) WHERE is_active`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".integration_connectors (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name         varchar(150) NOT NULL,
      base_url     text NOT NULL,
      auth_type    varchar(20) NOT NULL DEFAULT 'none',
      auth_secret_enc text,
      auth_header_name varchar(80),
      default_headers  jsonb NOT NULL DEFAULT '{}',
      is_active    boolean NOT NULL DEFAULT true,
      created_by   uuid,
      last_test_at timestamptz,
      last_test_status int,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".webhook_deliveries (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      webhook_id  uuid NOT NULL,
      event       varchar(80) NOT NULL,
      status      int,
      ok          boolean NOT NULL DEFAULT false,
      attempt     int NOT NULL DEFAULT 1,
      response_excerpt text,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_wh_deliveries_idx" ON "${schemaName}".webhook_deliveries(webhook_id, created_at DESC)`,

    // ── Gestion disciplinaire / sanctions (donnée niveau 4 — accès restreint) ──
    // Historisée par dossier salarié ; jamais de suppression silencieuse (le
    // cycle de vie passe par status, l'annulation est tracée). Accès limité aux
    // profils RH habilités côté routes (OWASP A01) + journalisation (A09).
    `CREATE TABLE IF NOT EXISTS "${schemaName}".disciplinary_actions (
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
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_disciplinary_emp_idx" ON "${schemaName}".disciplinary_actions(employee_id, action_date DESC)`,

    // ── Badgeuse / Pointage (attendance) — additif, idempotent ─────────────────
    // Colonne de rapprochement badgeuse (employeeMatchBy: 'badge_id') — cf.
    // attendance.repo.ts EMPLOYEE_MATCH_COLUMNS. Nullable, sans défaut : simple
    // identifiant externe optionnel, renseigné par l'admin lors du mapping.
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS badge_id varchar(100)`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_emp_badge_idx" ON "${schemaName}".employees(badge_id)`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".attendance_devices (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(150) NOT NULL,
      base_url text NOT NULL,
      auth_type varchar(20) NOT NULL DEFAULT 'none',
      auth_secret_enc text,
      auth_header_name varchar(100),
      default_headers jsonb NOT NULL DEFAULT '{}',
      field_mapping jsonb NOT NULL DEFAULT '{}',
      poll_enabled boolean NOT NULL DEFAULT true,
      poll_interval_min integer NOT NULL DEFAULT 15,
      sync_cursor text,
      last_sync_at timestamptz,
      last_sync_status varchar(20),
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".attendance_punches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id uuid,
      raw_employee_ref text,
      device_id uuid,
      punched_at timestamptz NOT NULL,
      direction varchar(10) NOT NULL DEFAULT 'unknown',
      source varchar(10) NOT NULL DEFAULT 'device',
      raw jsonb,
      dedup_key text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (device_id, dedup_key)
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_att_punch_emp_idx" ON "${schemaName}".attendance_punches(employee_id, punched_at DESC)`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".attendance_schedules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope varchar(12) NOT NULL,
      scope_id uuid,
      expected_start time NOT NULL,
      tolerance_min integer NOT NULL DEFAULT 10,
      expected_end time,
      workdays integer[] NOT NULL DEFAULT '{1,2,3,4,5}',
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".attendance_days (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id uuid NOT NULL,
      work_date date NOT NULL,
      first_in timestamptz,
      last_out timestamptz,
      expected_start time,
      late_minutes integer NOT NULL DEFAULT 0,
      status varchar(20) NOT NULL,
      justified_by uuid,
      computed_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (employee_id, work_date)
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".attendance_warnings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id uuid NOT NULL,
      tier varchar(20) NOT NULL,
      trigger_reason varchar(40) NOT NULL,
      occurrence_dates date[] NOT NULL DEFAULT '{}',
      threshold_snapshot jsonb,
      status varchar(12) NOT NULL DEFAULT 'active',
      employee_response text,
      responded_at timestamptz,
      disciplinary_action_id uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_att_warn_emp_idx" ON "${schemaName}".attendance_warnings(employee_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".attendance_config (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      late_minutes_tier1 integer NOT NULL DEFAULT 30,
      occurrences_tier1 integer NOT NULL DEFAULT 3,
      late_minutes_tier2 integer NOT NULL DEFAULT 60,
      occurrences_tier2 integer NOT NULL DEFAULT 3,
      unjustified_absence_occurrences integer NOT NULL DEFAULT 1,
      warnings_before_sanction integer NOT NULL DEFAULT 2,
      window_mode varchar(24) NOT NULL DEFAULT 'consecutive_or_month',
      default_expected_start time NOT NULL DEFAULT '08:00',
      default_tolerance_min integer NOT NULL DEFAULT 10,
      default_workdays integer[] NOT NULL DEFAULT '{1,2,3,4,5}',
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
    // Lien badgeuse -> paie (attendance-payroll.service) : paramétrage jsonb,
    // vide = désactivé. Lu de façon tolérante, jamais d'erreur de paie.
    `ALTER TABLE "${schemaName}".attendance_config ADD COLUMN IF NOT EXISTS payroll_link jsonb NOT NULL DEFAULT '{}'`,
    // Badgeuse QR : durée maximale d'un poste (h) ; au-delà, une entrée restée
    // ouverte est une « sortie manquante » et le pointage suivant est une entrée.
    `ALTER TABLE "${schemaName}".attendance_config ADD COLUMN IF NOT EXISTS qr_max_shift_hours integer NOT NULL DEFAULT 16`,
    // Badgeuse par QR code (bornes + badges) — DDL partagé avec provisioning.
    ...attendanceQrTableStatements(schemaName),

    // ── Processus de sortie (offboarding) + solde de tout compte ──────────────
    // Motif de départ, checklist de restitution, calcul du solde (Code du travail
    // CI) historisé en jsonb. Additif, idempotent.
    `CREATE TABLE IF NOT EXISTS "${schemaName}".offboarding_cases (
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
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_offboarding_emp_idx" ON "${schemaName}".offboarding_cases(employee_id, departure_date DESC)`,
    // Motif de départ STRUCTURÉ (clé de la liste paramétrable du tenant,
    // platform.tenants.departure_reason_categories) ; `reason` reste le texte libre.
    `ALTER TABLE "${schemaName}".offboarding_cases ADD COLUMN IF NOT EXISTS reason_category varchar(40)`,

    // ── Enquêtes climat social (engagement) — réponses confidentielles ────────
    // Résultats agrégés uniquement (jamais de réponse nominative exposée).
    // employee_id sert au dédoublonnage + taux de participation, jamais restitué.
    `CREATE TABLE IF NOT EXISTS "${schemaName}".climate_surveys (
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
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".climate_responses (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      survey_id    uuid NOT NULL,
      employee_id  uuid NOT NULL,
      answers      jsonb NOT NULL DEFAULT '{}',
      submitted_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(survey_id, employee_id)
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_climate_resp_survey_idx" ON "${schemaName}".climate_responses(survey_id)`,

    // ── Plans de succession & viviers de talents ──────────────────────────────
    // Postes clés à couvrir + candidats successeurs avec niveau de préparation.
    `CREATE TABLE IF NOT EXISTS "${schemaName}".succession_plans (
      id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      position_title      varchar(200) NOT NULL,
      incumbent_employee_id uuid,
      criticality         varchar(20) NOT NULL DEFAULT 'medium',
      status              varchar(20) NOT NULL DEFAULT 'active',
      notes               text,
      created_by          uuid,
      created_at          timestamptz NOT NULL DEFAULT now(),
      updated_at          timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".succession_candidates (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      plan_id     uuid NOT NULL,
      employee_id uuid NOT NULL,
      readiness   varchar(20) NOT NULL DEFAULT 'medium_term',
      notes       text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      UNIQUE(plan_id, employee_id)
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_succession_cand_plan_idx" ON "${schemaName}".succession_candidates(plan_id)`,

    // ── Référentiel des postes & des compétences (taxonomie de Bloom) ─────────
    // Fiches de poste + référentiel de compétences (niveau de maîtrise Bloom 1–6)
    // + compétences requises par poste. Base de l'outil comparatif.
    `CREATE TABLE IF NOT EXISTS "${schemaName}".job_profiles (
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
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".competency_framework (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      label       varchar(200) NOT NULL,
      category    varchar(100),
      description text,
      bloom_level int NOT NULL DEFAULT 1,
      created_by  uuid,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".job_profile_competencies (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      job_profile_id uuid NOT NULL,
      competency_id  uuid NOT NULL,
      required_level int NOT NULL DEFAULT 1,
      UNIQUE(job_profile_id, competency_id)
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_jpc_profile_idx" ON "${schemaName}".job_profile_competencies(job_profile_id)`,

    // ── Calibrage (sessions 9-box : performance × potentiel, avant/après) ─────
    `CREATE TABLE IF NOT EXISTS "${schemaName}".calibration_sessions (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      title        varchar(200) NOT NULL,
      session_date date,
      scope        varchar(150),
      status       varchar(20) NOT NULL DEFAULT 'draft',
      notes        text,
      created_by   uuid,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".calibration_entries (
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
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_calib_entries_session_idx" ON "${schemaName}".calibration_entries(session_id)`,

    // ── Mobilités : compétences évaluées par salarié + passerelles vers un poste ──
    `CREATE TABLE IF NOT EXISTS "${schemaName}".employee_competencies (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id   uuid NOT NULL,
      competency_id uuid NOT NULL,
      level         int NOT NULL DEFAULT 1,
      updated_at    timestamptz NOT NULL DEFAULT now(),
      UNIQUE(employee_id, competency_id)
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_emp_comp_emp_idx" ON "${schemaName}".employee_competencies(employee_id)`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".mobility_requests (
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
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_mobility_emp_idx" ON "${schemaName}".mobility_requests(employee_id)`,
    // Service/responsable d'arrivée et date d'application à la fiche (approbation).
    `ALTER TABLE "${schemaName}".mobility_requests ADD COLUMN IF NOT EXISTS target_department_id uuid`,
    `ALTER TABLE "${schemaName}".mobility_requests ADD COLUMN IF NOT EXISTS target_manager_id uuid`,
    `ALTER TABLE "${schemaName}".mobility_requests ADD COLUMN IF NOT EXISTS applied_at timestamptz`,

    // ── Signature électronique (demandes + signataires + piste d'audit) ───────
    `CREATE TABLE IF NOT EXISTS "${schemaName}".signature_requests (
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
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".signature_signatories (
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
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_sig_req_status_idx" ON "${schemaName}".signature_requests(status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_sig_signatory_req_idx" ON "${schemaName}".signature_signatories(request_id)`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_sig_signatory_emp_idx" ON "${schemaName}".signature_signatories(employee_id)`,
    // Empreinte SHA-256 du document signé (loi CI n° 2013-546, art. 23 et 36).
    `ALTER TABLE "${schemaName}".signature_requests ADD COLUMN IF NOT EXISTS document_sha256 varchar(64)`,
    `ALTER TABLE "${schemaName}".signature_requests ADD COLUMN IF NOT EXISTS document_hashed_at timestamptz`,
    `ALTER TABLE "${schemaName}".signature_requests ADD COLUMN IF NOT EXISTS document_hash_source varchar(12)`,
    `ALTER TABLE "${schemaName}".signature_signatories ADD COLUMN IF NOT EXISTS document_sha256 varchar(64)`,

    // ── Sécurité & conformité : SSO/AD + SIEM (config singleton par tenant) ───
    `CREATE TABLE IF NOT EXISTS "${schemaName}".sso_config (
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
    )`,
    `CREATE TABLE IF NOT EXISTS "${schemaName}".siem_config (
      id          int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      enabled     boolean NOT NULL DEFAULT false,
      transport   varchar(20) NOT NULL DEFAULT 'webhook',
      endpoint    text,
      format      varchar(10) NOT NULL DEFAULT 'json',
      secret_enc  text,
      categories  text[] NOT NULL DEFAULT '{auth,rbac,data_access,export,admin,config}',
      updated_at  timestamptz NOT NULL DEFAULT now()
    )`,

    // ── Interface SAGE (config d'export amont-paie, singleton par tenant) ─────
    `CREATE TABLE IF NOT EXISTS "${schemaName}".sage_config (
      id               int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      enabled          boolean NOT NULL DEFAULT false,
      separator        varchar(20) NOT NULL DEFAULT 'semicolon',
      include_header   boolean NOT NULL DEFAULT true,
      matricule_source varchar(20) NOT NULL DEFAULT 'employee_number',
      updated_at       timestamptz NOT NULL DEFAULT now()
    )`,

    // ── Classification des données à 4 niveaux (réf. + règles d'accès) ────────
    ...classificationTableStatements(schemaName),

    // ── Simulations d'entretien : historique privé SUPPRIMÉ (RGPD) ────────────
    // L'ancien flux self-service (qui écrivait ici) a été retiré : le flux
    // actuel est désormais offre-scopé et ÉPHÉMÈRE (rien n'est persisté par
    // salarié). Cette table contenait des données personnelles sensibles
    // (transcriptions d'entretien verbatim + évaluation IA du salarié) dont
    // la finalité a disparu et pour lesquelles il n'existait aucun chemin
    // d'effacement (pas de FK/CASCADE sur employees, suppression employé en
    // soft delete) → suppression au titre du principe de limitation de la
    // conservation (RGPD). Statement idempotent, conservé pour purger les
    // schémas déjà provisionnés avant ce correctif.
    `DROP TABLE IF EXISTS "${schemaName}".interview_sim_attempts`,
    // Config tenant (singleton) : langue par défaut, nb de questions, expiration
    // des jetons publics (minutes), texte de consentement personnalisable.
    `CREATE TABLE IF NOT EXISTS "${schemaName}".interview_sim_config (
      id                      int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      default_langue          varchar(2) NOT NULL DEFAULT 'fr',
      questions_count         int NOT NULL DEFAULT 5,
      public_token_ttl_minutes int NOT NULL DEFAULT 60,
      consent_text            text,
      updated_at              timestamptz NOT NULL DEFAULT now()
    )`,
    // Profil technique structuré (technologies+années, outils, méthodologies,
    // langues CECRL) pour calibrer la génération de questions d'entretien sur
    // le poste de l'employé. Optionnel — NULL = non renseigné (repli générique).
    `ALTER TABLE "${schemaName}".employees ADD COLUMN IF NOT EXISTS interview_focus jsonb`,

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
    `CREATE TABLE IF NOT EXISTS "${schemaName}".interview_sim_consents (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope         varchar(10) NOT NULL CHECK (scope IN ('internal','public')),
      employee_id   uuid,
      job_id        uuid NOT NULL,
      session_id    varchar(64) NOT NULL,
      consent_text  text NOT NULL,
      accepted_at   timestamptz NOT NULL DEFAULT now()
    )`,
    // Sert la purge périodique par rétention (consent_retention_months).
    `CREATE INDEX IF NOT EXISTS idx_interview_sim_consents_accepted_at ON "${schemaName}".interview_sim_consents (accepted_at)`,
    // Durée de conservation de la preuve de consentement, paramétrable par tenant
    // (RGPD — limitation de la conservation). 36 mois par défaut.
    `ALTER TABLE "${schemaName}".interview_sim_config ADD COLUMN IF NOT EXISTS consent_retention_months int NOT NULL DEFAULT 36`,

    // ── Parcours d'intégration (onboarding) — DDL partagé avec provisioning ──
    ...onboardingTableStatements(schemaName),
    // ── Reprise de données : niveau de poste des employés ────────────────────
    // Seul statement DML de cette liste. Les offres internes se ciblent par
    // `target_job_levels` et `job_level = ANY(...)` ne matche jamais NULL : un
    // tenant dont l'effectif n'a aucun niveau ne voit AUCUNE offre interne
    // ciblée (donc pas non plus l'entraînement à l'entretien). Le seed ne peut
    // pas réparer ces tenants — il s'arrête en mode préservation. Portée bornée
    // aux tenants dont personne n'a de niveau ; no-op définitif ensuite.
    jobLevelBackfillSql(schemaName),
    // ── Reprise : opérateur Mobile Money sous forme CANONIQUE ────────────────
    // Le formulaire RH écrit wave|mtn|orange|cofina ; le seed, l'import CSV et
    // l'ancien self-service écrivaient mtn_momo/orange_money → le select de
    // la fiche ne se pré-remplissait pas. Idempotent : ne vise que les formes
    // historiques, no-op une fois converties.
    `UPDATE "${schemaName}".employees
        SET mobile_money_provider = CASE lower(mobile_money_provider)
              WHEN 'mtn_momo' THEN 'mtn' WHEN 'momo' THEN 'mtn'
              WHEN 'orange_money' THEN 'orange' WHEN 'om' THEN 'orange'
              ELSE lower(mobile_money_provider) END
      WHERE mobile_money_provider IS NOT NULL
        AND (mobile_money_provider <> lower(mobile_money_provider)
             OR lower(mobile_money_provider) IN ('mtn_momo', 'momo', 'orange_money', 'om'))`,
    // ── Lien EXPLICITE compte utilisateur ↔ fiche employé ────────────────────
    // users.employee_id existait mais restait NULL : la résolution passait par
    // l'égalité d'email. Reprise : on renseigne le lien quand l'email désigne
    // UNE SEULE fiche et que cette fiche n'est pas déjà liée à un autre compte.
    // Idempotent (ne touche que employee_id IS NULL).
    `ALTER TABLE "${schemaName}".users ADD COLUMN IF NOT EXISTS employee_id uuid`,
    `UPDATE "${schemaName}".users u
        SET employee_id = e.id
       FROM "${schemaName}".employees e
      WHERE u.employee_id IS NULL
        AND e.email IS NOT NULL
        AND lower(e.email) = lower(u.email)
        AND (SELECT count(*) FROM "${schemaName}".employees e2
              WHERE lower(e2.email) = lower(u.email)) = 1
        AND NOT EXISTS (SELECT 1 FROM "${schemaName}".users u2 WHERE u2.employee_id = e.id)`,
    // Unicité 1 compte ↔ 1 fiche (après la reprise ; filet en plus du contrôle applicatif).
    `CREATE UNIQUE INDEX IF NOT EXISTS "${schemaName}_users_employee_id_uniq"
       ON "${schemaName}".users(employee_id) WHERE employee_id IS NOT NULL`,
    // ── Matricule salarié généré automatiquement ─────────────────────────────
    // employee_number restait NULL pour toutes les fiches (l'export SAGE sortait
    // l'UUID). Séquence par schéma + trigger (toutes les voies d'insertion) +
    // index UNIQUE partiel, puis reprise des fiches sans matricule par ordre
    // d'embauche. Idempotent (ne vise que les matricules NULL/vides). Placé
    // AVANT la fiche admin ci-dessous pour qu'elle reçoive aussi un matricule.
    ...employeeNumberStatements(schemaName),
    // ── Reprise : fiche employé de l'ADMIN du tenant ─────────────────────────
    // Les tenants créés avant ce correctif ont un admin sans fiche employees
    // (absent de la liste, pas de bulletin ni de soldes, Mon espace vide).
    // Pour chaque admin non lié : lien vers la fiche non supprimée de même
    // email, sinon création d'une fiche « à compléter » (salaire 0 → hors
    // paie). Idempotent : ne vise que role='admin' AND employee_id IS NULL.
    ...adminEmployeeLinkStatements(schemaName),
    // ── Relances des valideurs de la paie (idempotence par niveau / fenêtre) ──
    ...payrollReminderTableStatements(schemaName),
    // ── Paie CI : valeurs en vigueur depuis le 01/01/2023 ─────────────────────
    // CMU (loi n° 2014-131) : conjoint sans emploi (nullable, NULL = à
    // renseigner) ; enfants de moins de 21 ans couverts (NULL = enfants à charge).
    ...ciCmuEmployeeColumnMigrations(schemaName),
    // Heures supplémentaires (décret n° 2024-898, art. 25) : libellés d'origine
    // des rubriques 1400 / 1500 / 1550 mis à jour, rubriques 1450 / 1520 ajoutées.
    ...ciOvertimeRuleMigrations(schemaName),
    // ── Reprise : filiale des bulletins d'un tenant à filiales ───────────────
    // DISA / déclarations CNPS d'une filiale ne lisent que les bulletins
    // `legal_entity_id = <filiale>` : un bulletin sans filiale y est invisible
    // (SOTRA : 0 salarié déclaré malgré six mois clôturés). UPDATE seul, borné
    // aux tenants has_subsidiaries, jamais d'écrasement ni d'arbitrage d'un
    // conflit employé/période. Placé après les ADD COLUMN legal_entity_id.
    payslipLegalEntityBackfillSql(schemaName),
    // Modèle Claude retiré choisi par le tenant → successeur (après ai_settings).
    ...tenantClaudeModelStatements(schemaName),
  ]

  for (const sql of alters) {
    await pool.query(sql).catch(() => undefined)
  }

  // Habilitations RH : structure par défaut + reprise d'office des tenants existants
  // (une seule fois, marqueur platform.tenants.hab_bootstrapped_at). Ne lève jamais.
  await runHabilitationBootstrap(schemaName)

  migratedSchemas.add(schemaName)
}

let platformMigrated = false

/**
 * Migrations lazy spécifiques au schéma platform (super_admin / multi-tenant).
 * Idempotent. Appelé au boot ou en lazy depuis les routes auth.
 */
export async function ensurePlatformSchema(): Promise<void> {
  if (platformMigrated) return

  const alters = [
    `CREATE TABLE IF NOT EXISTS platform.password_reset_tokens (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id      uuid NOT NULL,
      token_hash   varchar(128) NOT NULL UNIQUE,
      expires_at   timestamptz NOT NULL,
      used_at      timestamptz,
      requested_ip varchar(45),
      created_at   timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS platform_prt_user_idx ON platform.password_reset_tokens(user_id)`,
    `CREATE INDEX IF NOT EXISTS platform_prt_expires_idx ON platform.password_reset_tokens(expires_at)`,
    // Demandes de démonstration venues de la page publique. Données à
    // caractère personnel : purge à prévoir (rétention commerciale), d'où
    // l'horodatage systématique.
    `CREATE TABLE IF NOT EXISTS platform.demo_requests (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      full_name   varchar(120) NOT NULL,
      company     varchar(160) NOT NULL,
      email       varchar(254) NOT NULL,
      phone       varchar(40),
      headcount   varchar(20),
      message     text,
      ip_address  varchar(45),
      user_agent  varchar(500),
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `ALTER TABLE platform.demo_requests ADD COLUMN IF NOT EXISTS plan varchar(20)`,
    `CREATE INDEX IF NOT EXISTS platform_demo_requests_created_idx ON platform.demo_requests(created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS platform.mfa_backup_codes (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     uuid NOT NULL,
      code_hash   varchar(128) NOT NULL,
      used_at     timestamptz,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS platform_mbc_user_idx ON platform.mfa_backup_codes(user_id)`,
    // ── Offres commerciales publiques (page d'accueil) — prix éditables par le super_admin ──
    `CREATE TABLE IF NOT EXISTS platform.plan_offers (
      plan_type    varchar(20) PRIMARY KEY CHECK (plan_type IN ('starter','business','enterprise','public_sector')),
      price_fcfa   integer NULL CHECK (price_fcfa IS NULL OR price_fcfa >= 0),
      price_unit   varchar(24) NOT NULL DEFAULT 'per_year',
      is_published boolean NOT NULL DEFAULT true,
      is_featured  boolean NOT NULL DEFAULT false,
      updated_at   timestamptz,
      updated_by   uuid
    )`,
    `INSERT INTO platform.plan_offers (plan_type, is_featured) VALUES
      ('starter', false), ('business', true), ('enterprise', false), ('public_sector', false)
      ON CONFLICT (plan_type) DO NOTHING`,
    // ── Facturation des abonnements : tarif annuel (par an) ───────────────────
    // L'ancien CHECK (per_month / per_employee_month) est retiré, les lignes
    // existantes passent à 'per_year' (prix conservés : nuls en production), puis
    // la nouvelle contrainte est posée une seule fois.
    `DO $$ BEGIN
       IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plan_offers_price_unit_check'
                    AND pg_get_constraintdef(oid) LIKE '%per_month%') THEN
         ALTER TABLE platform.plan_offers DROP CONSTRAINT IF EXISTS plan_offers_price_unit_check;
       END IF;
     END $$`,
    `UPDATE platform.plan_offers SET price_unit = 'per_year' WHERE price_unit <> 'per_year'`,
    `ALTER TABLE platform.plan_offers ALTER COLUMN price_unit SET DEFAULT 'per_year'`,
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plan_offers_price_unit_check') THEN
         ALTER TABLE platform.plan_offers ADD CONSTRAINT plan_offers_price_unit_check CHECK (price_unit IN ('per_year'));
       END IF;
     END $$`,
    `CREATE TABLE IF NOT EXISTS platform.enterprise_tiers (
      position      int PRIMARY KEY,
      min_employees int NOT NULL,
      max_employees int NULL,
      price_fcfa    int NULL CHECK (price_fcfa IS NULL OR price_fcfa >= 0),
      updated_at    timestamptz
    )`,
    `INSERT INTO platform.enterprise_tiers (position, min_employees, max_employees)
       SELECT v.position, v.min_employees, v.max_employees
         FROM (VALUES (0, 151, 500), (1, 501, 1000), (2, 1001, NULL::int)) AS v(position, min_employees, max_employees)
        WHERE NOT EXISTS (SELECT 1 FROM platform.enterprise_tiers)`,

    // ── Politique de sécurité paramétrable (super_admin) ──────────────────────
    // La table platform_settings peut déjà exister (créée en lazy par les routes
    // platform). On garantit ici la présence des colonnes de politique sécurité.
    `CREATE TABLE IF NOT EXISTS platform.platform_settings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS mfa_required_super_admin boolean NOT NULL DEFAULT false`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS mfa_required_tenant_users boolean NOT NULL DEFAULT false`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS password_max_age_days int NOT NULL DEFAULT 30`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS password_history_count int NOT NULL DEFAULT 5`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS breach_check_enabled boolean NOT NULL DEFAULT true`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS lockout_enabled boolean NOT NULL DEFAULT true`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS lockout_max_attempts int NOT NULL DEFAULT 5`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS lockout_window_minutes int NOT NULL DEFAULT 15`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS lockout_duration_minutes int NOT NULL DEFAULT 15`,

    // ── Mise hors ligne (tenant / cabinet) avec message configurable ──────────
    // Variable système : message hors-ligne par défaut + caractère obligatoire.
    // Le message effectif est stocké sur le tenant/cabinet au moment de la
    // suspension (offline_message) et affiché aux utilisateurs bloqués.
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS offline_message_default text NOT NULL DEFAULT 'Ce site est temporairement hors service. Veuillez contacter votre administrateur.'`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS offline_message_required boolean NOT NULL DEFAULT true`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS offline_message text`,

    // ── Modèle IA auto-hébergé (dernier recours de l'assistante) ──────────────
    // Une API OpenAI-compatible du cluster : Lucie 7B aujourd'hui, Qwen ou
    // autre demain — le protocole ne change pas, seuls l'adresse, le nom du
    // modèle et le libellé affiché bougent. D'où trois colonnes et zéro code à
    // reprendre le jour où le modèle change.
    // Réglé par le super_admin (jamais par un tenant : ce serait un canal
    // d'exfiltration des données RH envoyées au modèle — A10/SSRF).
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS ai_local_api_url text`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS ai_local_model varchar(100)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS ai_local_label varchar(60)`,

    // ── Rétention de la piste d'audit ────────────────────────────────────────
    // 0 = conservation sans limite (défaut) : la durée de conservation est une
    // décision juridique du client, jamais un réglage que l'éditeur impose.
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS audit_retention_days int NOT NULL DEFAULT 0`,

    // ── Singleton : une SEULE ligne de configuration plateforme ───────────────
    // Corrige un bug historique : les routes faisaient `INSERT ... DEFAULT VALUES
    // ON CONFLICT DO NOTHING` sans contrainte d'unicité → une nouvelle ligne à
    // chaque PATCH, et `SELECT ... LIMIT 1` (sans ORDER BY) lisait la politique de
    // sécurité (MFA, lockout, mdp) de façon non déterministe.
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS singleton boolean NOT NULL DEFAULT true`,
    // Dédoublonnage : ne conserver que la ligne la plus ancienne (avant l'index unique).
    `DELETE FROM platform.platform_settings WHERE id NOT IN (
       SELECT id FROM platform.platform_settings ORDER BY created_at ASC, id ASC LIMIT 1)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS platform_settings_singleton_idx ON platform.platform_settings(singleton)`,
    // Garantir la présence de l'unique ligne (défauts de politique).
    `INSERT INTO platform.platform_settings (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING`,

    // ── Surcharge MFA durcissante par tenant (ne peut qu'imposer le MFA) ──────
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS mfa_required boolean NOT NULL DEFAULT false`,

    // ── Modules activables par tenant (super_admin) ───────────────────────────
    // jsonb de surcharges { module: boolean } — '{}' = défauts (tout actif sauf
    // la vue DG 360°, opt-in). Cf. services/tenant-modules.service.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS enabled_modules jsonb NOT NULL DEFAULT '{}'`,

    // ── Périmètre des managers (admin tenant) ─────────────────────────────────
    // 'direct' (défaut, comportement historique) = subordonnés directs ;
    // 'hierarchy' = toute la branche. Cf. services/manager-scope.service.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS manager_scope varchar(20) NOT NULL DEFAULT 'direct' CHECK (manager_scope IN ('direct', 'hierarchy'))`,

    // ── Contrat signé dans l'espace employé (admin tenant) ──────────────────
    // employee_contract_access : l'employé consulte son contrat signé dans
    // /mon-espace. manager_contract_upload : le manager peut déposer le contrat
    // signé d'un membre de son périmètre. DEFAULT false = comportement inchangé
    // pour les tenants existants. Cf. modules/contracts/signed-contracts.routes.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS employee_contract_access boolean NOT NULL DEFAULT false`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS manager_contract_upload boolean NOT NULL DEFAULT false`,
    // Génération de PROPOSITION de contrat au recrutement (opt-in, admin tenant).
    // DEFAULT false + lecture fail-closed : cf. contract-proposal.service.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS contract_generation_enabled boolean NOT NULL DEFAULT false`,
    // Habilitations RH : contrôle par la grille actif seulement si true (tenants existants : false).
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS habilitations_enforced boolean NOT NULL DEFAULT false`,
    // Marqueur de la reprise d'office des habilitations (NULL = jamais reprise).
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS hab_bootstrapped_at timestamptz`,

    // ── Bulletin de paie personnalisable par tenant (logo, colonnes, couleur) ──
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS payslip_config jsonb NOT NULL DEFAULT '{}'`,

    // ── Champs personnalisés du dossier employé (admin tenant) ───────────────
    // Définitions [{ key, label, type, required, options, sensitive }] ; les
    // valeurs vivent dans <tenant>.employees.custom_fields. Cf.
    // services/employee-custom-fields.service.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS employee_custom_fields jsonb NOT NULL DEFAULT '[]'`,

    // ── Catégories de motifs de départ (admin tenant) ─────────────────────────
    // [{ key, label }] ; NULL = liste par défaut. Cf.
    // services/departure-reasons.service.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS departure_reason_categories jsonb`,

    // ── Grille de classification professionnelle (admin tenant) ──────────────
    // [{ key, label, minimum, countryCode }] ; NULL = aucune grille, les écrans
    // retombent sur la saisie libre. Vient de la convention collective du
    // client : AUCUNE valeur par défaut. Cf. services/professional-categories.service.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS professional_categories jsonb`,
    // Minimum catégoriel BLOQUANT (409 à la saisie d'un salaire sous le minimum
    // de la catégorie, dossier non prêt en préparation RAF). Défaut : simple
    // avertissement. Cf. services/category-minimum.service.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS category_minimum_blocking boolean NOT NULL DEFAULT false`,

    // ── Règles de rupture propres au tenant (convention collective) ──────────
    // NULL = règles du pack législatif du pays de l'employé. Cf. offboarding.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS termination_rules jsonb`,
    // Politique de congés payés du tenant (paid-leave.service) : null = règles du pays
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS leave_policy jsonb`,
    // Date d'affiliation de l'employeur à la CNPS (RNS) : NULL = non renseignée.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS cnps_affiliation_date date`,
    // Seuil d'anonymat des enquêtes climat social (nb minimal de réponses avant
    // restitution des résultats). NULL = défaut applicatif (5, climate.service).
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS climate_min_responses int CHECK (climate_min_responses IS NULL OR climate_min_responses BETWEEN 2 AND 100)`,
    // Candidatures (loi CI 2013-450, art. 16, 28, 43) : durée de conservation des
    // candidatures non retenues, NULL = 24 mois (packages/shared/application-retention),
    // purgées chaque jour par le worker ; contact affiché au candidat pour ses droits.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS application_retention_months int CHECK (application_retention_months IS NULL OR application_retention_months BETWEEN 1 AND 120)`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS recruitment_privacy_contact varchar(180)`,

    // ── IA : autorisation d'usage de la clé plateforme par tenant ─────────────
    // true (défaut) = le tenant sans sa propre clé bénéficie du repli sur la clé
    // générale du super_admin. false = ce tenant n'a l'IA que s'il configure sa
    // propre clé. La clé du tenant reste TOUJOURS prioritaire sur la clé plateforme.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS ai_platform_key_enabled boolean NOT NULL DEFAULT true`,

    // ── Double validation des paiements (Mobile Money, virements) ─────────────
    // true (défaut, tenants existants compris) = l'exécution d'un paiement exige
    // une personne distincte de l'initiateur de la paie. false = réglage du
    // super_admin pour un client à administrateur unique ; la période clôturée
    // reste exigée dans tous les cas (services/payment-release.service.ts).
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS payment_dual_approval boolean NOT NULL DEFAULT true`,

    // ── Refresh tokens rotatifs (renouvellement silencieux du JWT) ────────────
    // Centralisé au schéma platform : le endpoint /auth/refresh-token valide le
    // token sans connaître le tenant. token_hash = SHA-256 (jamais en clair).
    `CREATE TABLE IF NOT EXISTS platform.refresh_tokens (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      token_hash  varchar(64) NOT NULL UNIQUE,
      user_id     uuid NOT NULL,
      schema_name varchar(63) NOT NULL,
      claims      jsonb NOT NULL,
      expires_at  timestamptz NOT NULL,
      revoked_at  timestamptz,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS platform_refresh_tokens_user_idx ON platform.refresh_tokens(user_id)`,
    `CREATE INDEX IF NOT EXISTS platform_refresh_tokens_exp_idx ON platform.refresh_tokens(expires_at)`,

    // ── Audit plateforme (actions super_admin cross-tenant — OWASP A09) ────────
    // Journalise création/suspension/suppression de tenant, reset-admin,
    // suspension d'utilisateur, etc. (cf. auditLogPlatform). Sans cette table,
    // l'audit plateforme était silencieusement perdu (.catch()).
    `CREATE TABLE IF NOT EXISTS platform.audit_log (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     uuid,
      action      varchar(100) NOT NULL,
      entity      varchar(60),
      entity_id   uuid,
      changes     jsonb,
      ip_address  varchar(64),
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS platform_audit_log_created_idx ON platform.audit_log(created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS platform_audit_log_entity_idx ON platform.audit_log(entity_id)`,

    // ── IA : consommation de tokens par tenant sur la CLÉ PLATEFORME ──────────
    // Agrégat (tenant × provider × modèle × mois). Alimenté uniquement quand un
    // appel chat utilise la clé générale du super_admin (key_source='platform').
    `CREATE TABLE IF NOT EXISTS platform.ai_usage (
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
    )`,

    // ── Expéditeur email configurable par tenant ─────────────────────────────
    // Adresse "From" utilisée pour les emails envoyés aux MEMBRES du tenant
    // (création d'accès, réinitialisation). NULL → repli sur l'expéditeur
    // plateforme (config.smtp.from). L'email de bienvenue à la CRÉATION du tenant
    // reste envoyé par l'expéditeur plateforme (le tenant n'a pas encore configuré
    // le sien). Cf. modules/settings/settings.routes.ts.
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS sender_email varchar(255)`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS sender_name varchar(150)`,

    // ── Serveur SMTP propre au tenant (option C) ─────────────────────────────
    // Si renseigné, les emails aux MEMBRES du tenant sont envoyés via CE serveur
    // (From aligné au domaine du tenant → délivrabilité propre). Sinon, repli sur
    // le SMTP plateforme. Mot de passe chiffré AES-256-GCM (jamais en clair).
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS smtp_host varchar(255)`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS smtp_port int`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS smtp_secure boolean NOT NULL DEFAULT false`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS smtp_user varchar(255)`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS smtp_pass_enc text`,

    // ── Cycle de vie du mot de passe côté super_admin ─────────────────────────
    `ALTER TABLE platform.platform_users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz NOT NULL DEFAULT now()`,
    `CREATE TABLE IF NOT EXISTS platform.password_history (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id       uuid NOT NULL,
      password_hash varchar(255) NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS platform_pwd_hist_user_idx ON platform.password_history(user_id, created_at DESC)`,

    // ── Cabinets de recrutement (acteur multi-tenant, CI uniquement) ──────────
    // Tables isolées dans le schema platform — aucun schema tenant n'est touché.
    // Idempotent : exécuté au boot pour les bases déjà provisionnées.
    `CREATE TABLE IF NOT EXISTS platform.agencies (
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
    )`,
    // Expéditeur email fourni par le cabinet : utilisé pour les invitations des
    // tenants/utilisateurs créés par CE cabinet. (Cabinets + tenants créés par le
    // super_admin utilisent l'expéditeur OpenLab par défaut.)
    `ALTER TABLE platform.agencies ADD COLUMN IF NOT EXISTS sender_email varchar(255)`,
    `ALTER TABLE platform.agencies ADD COLUMN IF NOT EXISTS sender_name varchar(150)`,
    // Message affiché aux utilisateurs d'un cabinet mis hors ligne.
    `ALTER TABLE platform.agencies ADD COLUMN IF NOT EXISTS offline_message text`,
    `CREATE TABLE IF NOT EXISTS platform.agency_users (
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
    )`,
    `CREATE INDEX IF NOT EXISTS idx_agency_users_agency ON platform.agency_users(agency_id)`,
    `CREATE TABLE IF NOT EXISTS platform.agency_tenants (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      agency_id   uuid NOT NULL REFERENCES platform.agencies(id) ON DELETE CASCADE,
      tenant_id   uuid NOT NULL REFERENCES platform.tenants(id) ON DELETE CASCADE,
      assigned_by uuid,
      assigned_at timestamptz NOT NULL DEFAULT now(),
      detached_at timestamptz,
      UNIQUE (agency_id, tenant_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_agency_tenants_agency ON platform.agency_tenants(agency_id) WHERE detached_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_agency_tenants_tenant ON platform.agency_tenants(tenant_id) WHERE detached_at IS NULL`,

    // ── Codes partenaires ─────────────────────────────────────────────────────
    // APRÈS platform.agencies (clé étrangère). Un code partenaire n'est qu'une
    // ATTRIBUTION commerciale, posée par le super_admin sur un tenant : il ne
    // donne aucun accès au tenant (jamais d'écriture dans agency_tenants).
    `CREATE TABLE IF NOT EXISTS platform.partner_codes (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code           varchar(32) NOT NULL UNIQUE,
      label          varchar(160) NOT NULL,
      agency_id      uuid REFERENCES platform.agencies(id) ON DELETE SET NULL,
      referrer_name  varchar(160),
      referrer_email varchar(254),
      is_active      boolean NOT NULL DEFAULT true,
      created_by     uuid,
      created_at     timestamptz NOT NULL DEFAULT now(),
      updated_at     timestamptz NOT NULL DEFAULT now()
    )`,
    `ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS partner_code_id uuid REFERENCES platform.partner_codes(id) ON DELETE SET NULL`,
    `ALTER TABLE platform.demo_requests ADD COLUMN IF NOT EXISTS contacted_at timestamptz`,
    `ALTER TABLE platform.demo_requests ADD COLUMN IF NOT EXISTS contacted_by uuid`,

    // ── Logos (tenants + cabinets) en base, servis par endpoint public ────────
    // Pattern CV recrutement (bytea). logo_url pointe vers /public/brand/{id}.
    `CREATE TABLE IF NOT EXISTS platform.brand_assets (
      id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      mime       varchar(100) NOT NULL,
      bytes      bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,

    // ── Simulations d'entretien : banque de questions GLOBALE partagée ────────
    // Partagée par TOUS les tenants sans restriction (même patron que le
    // référentiel légal). Clé par métier NORMALISÉ (role_key) — jamais par
    // tenant/entreprise. Rôles : repli (dernier jeu si IA absente), nourrissage
    // (questions passées injectées au prompt) et réutilisation inter-tenant.
    // Garde-fou §4 : uniquement des questions génériques, aucune donnée perso.
    `CREATE TABLE IF NOT EXISTS platform.interview_sim_question_banks (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      role_key     varchar(120) NOT NULL,
      secteur      varchar(120),
      langue       varchar(2) NOT NULL DEFAULT 'fr',
      questions    jsonb NOT NULL DEFAULT '[]',
      source_model varchar(100),
      created_at   timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS platform_interview_bank_role_idx
       ON platform.interview_sim_question_banks(role_key, langue, created_at DESC)`,
    // Compteur d'usage ANONYME et agrégé (par métier × langue). Aucune identité,
    // aucun transcript — juste un volume pour le pilotage (RGPD, §4/§8).
    `CREATE TABLE IF NOT EXISTS platform.interview_sim_usage (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      role_key       varchar(120) NOT NULL,
      langue         varchar(2) NOT NULL DEFAULT 'fr',
      attempts_count bigint NOT NULL DEFAULT 0,
      updated_at     timestamptz NOT NULL DEFAULT now(),
      UNIQUE (role_key, langue)
    )`,

    // ── Facturation : coordonnées vendeur, banque et délais (platform_settings) ──
    // Identité du vendeur : réutilise legal_name / legal_address (mêmes définitions que platform.routes).
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS legal_name varchar(255) DEFAULT 'OpenLab Consulting'`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS legal_address text DEFAULT 'Cocody, Rivièra Faya Lauriers 8, Abidjan'`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_rccm varchar(100)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_ncc varchar(50)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_bank_name varchar(120)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_account_holder varchar(160)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_rib varchar(64)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_iban varchar(64)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_swift varchar(20)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_tax_mention text DEFAULT 'TVA non applicable'`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_certification_note text`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_quarterly_surcharge_pct int DEFAULT 5 CHECK (billing_quarterly_surcharge_pct BETWEEN 0 AND 50)`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_issue_days_before int DEFAULT 30`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_trial_issue_days_before int DEFAULT 15`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_reminder_before_days int DEFAULT 7`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_reminder_after_days int DEFAULT 7`,
    `ALTER TABLE platform.platform_settings ADD COLUMN IF NOT EXISTS billing_lock_grace_days int DEFAULT 15`,
    // ── Facturation : abonnements, factures, paiements, compteurs, rappels, alertes ──
    `CREATE TABLE IF NOT EXISTS platform.subscriptions (
      tenant_id             uuid PRIMARY KEY REFERENCES platform.tenants(id) ON DELETE CASCADE,
      billing_enabled       boolean NOT NULL DEFAULT false,
      plan_type             varchar(20),
      tier_index            int,
      negotiated_price_fcfa int,
      cycle                 varchar(10) NOT NULL DEFAULT 'annual' CHECK (cycle IN ('annual','quarterly')),
      period_start          date,
      period_end            date,
      billing_email         varchar(255),
      employees_counted     int,
      state                 varchar(10) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','active','locked')),
      locked_at             timestamptz,
      updated_at            timestamptz NOT NULL DEFAULT now()
    )`,
    // Facture normalisée (FNE) : identité fiscale du client, lue par le service « finance ».
    `ALTER TABLE platform.subscriptions ADD COLUMN IF NOT EXISTS billing_ncc varchar(20)`,
    `ALTER TABLE platform.subscriptions ADD COLUMN IF NOT EXISTS billing_phone varchar(30)`,
    `ALTER TABLE platform.subscriptions ADD COLUMN IF NOT EXISTS billing_template varchar(3) DEFAULT 'B2B'`,
    // Tenants existants : facturation désactivée (rien n'est émis sans activation explicite).
    `INSERT INTO platform.subscriptions (tenant_id, billing_enabled)
       SELECT id, false FROM platform.tenants ON CONFLICT DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS platform.invoices (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      number         varchar(24) UNIQUE NOT NULL,
      kind           varchar(12) NOT NULL CHECK (kind IN ('invoice','credit_note')),
      tenant_id      uuid NOT NULL REFERENCES platform.tenants(id),
      reason         varchar(12) NOT NULL CHECK (reason IN ('first','renewal','installment','upgrade','credit')),
      installment_no int NOT NULL DEFAULT 0,
      period_start   date NOT NULL,
      period_end     date NOT NULL,
      due_date       date NOT NULL,
      amount_fcfa    int NOT NULL CHECK (amount_fcfa > 0),
      status         varchar(10) NOT NULL CHECK (status IN ('due','paid','cancelled','issued')),
      credit_of      uuid REFERENCES platform.invoices(id),
      snapshot       jsonb NOT NULL,
      pdf            bytea,
      issued_at      timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS platform_invoices_idem_uq
       ON platform.invoices(tenant_id, reason, period_start, installment_no)
       WHERE kind = 'invoice' AND status <> 'cancelled'`,
    `CREATE INDEX IF NOT EXISTS platform_invoices_tenant_idx ON platform.invoices(tenant_id, issued_at DESC)`,
    `CREATE TABLE IF NOT EXISTS platform.invoice_payments (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id  uuid NOT NULL REFERENCES platform.invoices(id),
      amount_fcfa int NOT NULL CHECK (amount_fcfa > 0),
      received_on date NOT NULL,
      note        text,
      recorded_by uuid,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS platform_invoice_payments_inv_idx ON platform.invoice_payments(invoice_id)`,
    `CREATE TABLE IF NOT EXISTS platform.invoice_counters (
      kind  varchar(12),
      year  int,
      last  int NOT NULL,
      PRIMARY KEY (kind, year)
    )`,
    `CREATE TABLE IF NOT EXISTS platform.billing_notices (
      invoice_id uuid REFERENCES platform.invoices(id),
      notice     varchar(10) CHECK (notice IN ('issued','before','due','after')),
      sent_at    timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (invoice_id, notice)
    )`,
    `CREATE TABLE IF NOT EXISTS platform.billing_alerts (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id   uuid,
      kind        varchar(32) NOT NULL,
      message     text NOT NULL,
      created_at  timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz
    )`,

    // ── Renommage produit : met à jour les anciennes valeurs par défaut uniquement ──
    ...platformRenameStatements(),

    // ── Modèles Claude retirés : catalogue, réglage plateforme (après la
    // création de platform_settings ci-dessus) ──
    ...platformClaudeModelStatements(),
  ]
  for (const sql of alters) {
    await pool.query(sql).catch(() => undefined)
  }
  platformMigrated = true
}
