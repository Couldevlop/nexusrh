/**
 * Candidatures — information et conservation (loi CI n° 2013-450, art. 16, 28, 43).
 *
 *  - `privacy_consent_at` / `privacy_notice_version` : horodatage et version de la
 *    notice d'information acceptée par le candidat sur la page carrières publique.
 *    NULL pour une candidature saisie par la RH ou antérieure à la notice.
 *  - clé étrangère `applications.job_id → recruitment_jobs(id) ON DELETE CASCADE` :
 *    jusqu'ici absente, si bien que supprimer une offre laissait ses candidatures
 *    — CV compris — orphelines et invisibles. Les orphelins existants sont
 *    d'abord effacés, avec ce qui les cite (proposition de contrat, décisions du
 *    recruteur), DANS le même bloc que la pose de la contrainte.
 *
 * Le bloc DO ne fait rien dès que la contrainte existe (vérification dans
 * pg_constraint) : `ensureRecruitmentSchemaMigrated` est rejouée à chaque
 * candidature publique, le nettoyage ne doit donc pas tourner à chaque appel.
 * Deux appels concurrents qui posent la contrainte en même temps : le second
 * tombe sur `duplicate_object`, intercepté.
 *
 * Partagé par le provisioning (nouveaux tenants) et la migration paresseuse du
 * recrutement — idempotent.
 */
export function applicationPrivacyStatements(schemaName: string): string[] {
  const s = `"${schemaName}"`
  const orphan = `SELECT a.id FROM ${s}.applications a
                   WHERE NOT EXISTS (SELECT 1 FROM ${s}.recruitment_jobs j WHERE j.id = a.job_id)`
  return [
    `ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS privacy_consent_at timestamptz`,
    `ALTER TABLE ${s}.applications ADD COLUMN IF NOT EXISTS privacy_notice_version varchar(20)`,
    `DO $$
     BEGIN
       IF NOT EXISTS (
         SELECT 1 FROM pg_constraint
          WHERE conname = 'applications_job_id_fkey'
            AND conrelid = to_regclass('${s}.applications')
       ) THEN
         IF to_regclass('${s}.contract_proposals') IS NOT NULL THEN
           DELETE FROM ${s}.contract_proposals WHERE application_id IN (${orphan});
         END IF;
         IF to_regclass('${s}.recruitment_decisions') IS NOT NULL THEN
           DELETE FROM ${s}.recruitment_decisions WHERE application_id IN (${orphan});
         END IF;
         IF to_regclass('${s}.onboarding_journeys') IS NOT NULL THEN
           UPDATE ${s}.onboarding_journeys SET application_id = NULL WHERE application_id IN (${orphan});
         END IF;
         IF to_regclass('${s}.sourced_profiles') IS NOT NULL THEN
           UPDATE ${s}.sourced_profiles SET transferred_to_application_id = NULL
            WHERE transferred_to_application_id IN (${orphan});
         END IF;
         DELETE FROM ${s}.applications a
          WHERE NOT EXISTS (SELECT 1 FROM ${s}.recruitment_jobs j WHERE j.id = a.job_id);
         ALTER TABLE ${s}.applications
           ADD CONSTRAINT applications_job_id_fkey
           FOREIGN KEY (job_id) REFERENCES ${s}.recruitment_jobs(id) ON DELETE CASCADE;
       END IF;
     EXCEPTION WHEN duplicate_object THEN NULL;
     END $$`,
  ]
}
