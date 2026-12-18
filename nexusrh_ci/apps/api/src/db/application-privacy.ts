/**
 * Candidatures — information et conservation (loi CI n° 2013-450, art. 16, 28, 43).
 *
 *  - `privacy_consent_at` / `privacy_notice_version` : horodatage et version de la
 *    notice d'information acceptée par le candidat sur la page carrières publique.
 *    NULL pour une candidature saisie par la RH ou antérieure à la notice.
 *  - clé étrangère `applications.job_id → recruitment_jobs(id) ON DELETE CASCADE` :
 *    jusqu'ici absente, si bien que supprimer une offre laissait ses candidatures
 *    — CV compris — orphelines et invisibles. Posée `NOT VALID` : appliquée à
 *    toute écriture nouvelle, sans contrôler l'existant. La migration reste
 *    NON DESTRUCTIVE (invariant migration-multipays-backward-compat : aucun
 *    DELETE dans une migration) ; les orphelins existants sont effacés par le
 *    job de purge du worker (`expiredApplicationsSql` : offre absente).
 *
 * Le bloc DO ne fait rien dès que la contrainte existe (vérification dans
 * pg_constraint) : `ensureRecruitmentSchemaMigrated` est rejouée à chaque
 * candidature publique. Deux appels concurrents : le second tombe sur
 * `duplicate_object`, intercepté.
 *
 * Partagé par le provisioning (nouveaux tenants) et la migration paresseuse du
 * recrutement — idempotent.
 */
export function applicationPrivacyStatements(schemaName: string): string[] {
  const s = `"${schemaName}"`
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
         ALTER TABLE ${s}.applications
           ADD CONSTRAINT applications_job_id_fkey
           FOREIGN KEY (job_id) REFERENCES ${s}.recruitment_jobs(id) ON DELETE CASCADE NOT VALID;
       END IF;
     EXCEPTION WHEN duplicate_object THEN NULL;
     END $$`,
  ]
}
