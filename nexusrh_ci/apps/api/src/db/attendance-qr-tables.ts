import { assertValidSchemaName } from '../utils/schema-name.js'

/**
 * Badgeuse par QR code — DDL partagé entre le provisionnement d'un tenant
 * (`provisionTenantSchema`) et la migration paresseuse (`ensureTenantSchema`).
 * Une seule définition : les deux chemins ne peuvent pas diverger.
 *
 * `attendance_kiosks` — bornes d'entrée (tablette ou écran). Aucun secret en
 * clair : `token_hash` est l'empreinte SHA-256 du jeton d'appairage,
 * `qr_secret_enc` le secret HMAC du QR tournant chiffré en AES-256-GCM.
 *
 * `attendance_badges` — badges QR personnels. `token_hash` seul est stocké ;
 * au plus UN badge actif par salarié (index unique partiel), l'historique des
 * badges révoqués est conservé pour la piste d'audit.
 *
 * `attendance_qr_devices` — appareils (téléphones) depuis lesquels un salarié a
 * pointé en mode A, identifiant aléatoire du navigateur stocké HACHÉ. Le
 * premier appareil devient l'appareil de référence ; un pointage depuis un
 * autre est accepté mais marqué « appareil inhabituel » (jamais bloquant :
 * un changement de téléphone est légitime). La RH peut réinitialiser.
 *
 * Tout est idempotent (IF NOT EXISTS) : rejouable sans effet.
 */
export function attendanceQrTableStatements(schemaName: string): string[] {
  assertValidSchemaName(schemaName)
  const s = `"${schemaName}"`
  return [
    `CREATE TABLE IF NOT EXISTS ${s}.attendance_kiosks (
      id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name             varchar(150) NOT NULL,
      legal_entity_id  uuid,
      mode_phone       boolean NOT NULL DEFAULT true,
      mode_badge       boolean NOT NULL DEFAULT true,
      token_hash       varchar(64) NOT NULL,
      qr_secret_enc    text NOT NULL,
      created_by       uuid,
      created_at       timestamptz NOT NULL DEFAULT now(),
      updated_at       timestamptz NOT NULL DEFAULT now(),
      token_rotated_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at     timestamptz,
      revoked_at       timestamptz,
      revoked_by       uuid
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}.attendance_badges (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id  uuid NOT NULL,
      token_hash   varchar(64) NOT NULL,
      issued_by    uuid,
      issued_at    timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz,
      revoked_at   timestamptz,
      revoked_by   uuid
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}.attendance_qr_devices (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      employee_id   uuid NOT NULL,
      device_hash   varchar(64) NOT NULL,
      is_reference  boolean NOT NULL DEFAULT false,
      first_seen_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at  timestamptz NOT NULL DEFAULT now(),
      UNIQUE (employee_id, device_hash)
    )`,
    // Géorepérage facultatif (preuve de présence du mode A) : les trois
    // colonnes sont NULL ensemble quand il est désactivé.
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS geo_lat double precision`,
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS geo_lng double precision`,
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS geo_radius_m integer`,
    // Validation du mode A par la borne (code de présence) : ACTIVÉE par défaut,
    // y compris pour les bornes déjà créées.
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS presence_check boolean NOT NULL DEFAULT true`,
    // Photo de contrôle à chaque pointage validé par la borne : désactivée par défaut.
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS photo_enabled boolean NOT NULL DEFAULT false`,
    // Limitation des codes de présence faux (5 / min puis 30 s de pause).
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS code_fail_count integer NOT NULL DEFAULT 0`,
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS code_fail_window_start timestamptz`,
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS code_locked_until timestamptz`,
    // Supervision : heure du dernier pointage enregistré par la borne.
    `ALTER TABLE ${s}.attendance_kiosks ADD COLUMN IF NOT EXISTS last_punch_at timestamptz`,
    // Pannes de borne CONSTATÉES PAR LE SERVEUR : silence entre le dernier signal
    // reçu et le premier après le retour. Seul un scan hors ligne tombant dans
    // une de ces fenêtres peut être rejoué à son heure de lecture.
    `CREATE TABLE IF NOT EXISTS ${s}.attendance_kiosk_outages (
      id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kiosk_id   uuid NOT NULL,
      started_at timestamptz NOT NULL,
      ended_at   timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_att_outage_kiosk_idx" ON ${s}.attendance_kiosk_outages(kiosk_id, ended_at DESC)`,
    // Pointages hors ligne REJETÉS par la RH : le pointage est supprimé (la
    // journée est recalculée sans lui) et son identifiant de scan est gardé ici,
    // pour qu'un rejeu du même scan ne le fasse pas réapparaître.
    `CREATE TABLE IF NOT EXISTS ${s}.attendance_offline_rejections (
      kiosk_id    uuid NOT NULL,
      dedup_key   text NOT NULL,
      employee_id uuid NOT NULL,
      punched_at  timestamptz NOT NULL,
      direction   text NOT NULL,
      rejected_by text,
      rejected_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (kiosk_id, dedup_key)
    )`,
    // Panne dans laquelle tombait le pointage rejeté : tous les rejeux de ce
    // salarié pour cette panne sont refusés ensuite (faits connus du serveur).
    `ALTER TABLE ${s}.attendance_offline_rejections ADD COLUMN IF NOT EXISTS outage_id uuid`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_att_offrej_emp_idx" ON ${s}.attendance_offline_rejections(kiosk_id, employee_id, punched_at)`,
    // Photos de contrôle (option de la borne) : JPEG basse résolution, conservées
    // 30 jours (purge quotidienne du worker + filtre en lecture). Aucune
    // reconnaissance faciale, aucune donnée biométrique : une image, pour la RH.
    `CREATE TABLE IF NOT EXISTS ${s}.attendance_punch_photos (
      punch_id    uuid PRIMARY KEY,
      employee_id uuid NOT NULL,
      kiosk_id    uuid NOT NULL,
      photo       bytea NOT NULL,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_att_photo_created_idx" ON ${s}.attendance_punch_photos(created_at)`,
    // Codes de présence (mode A) : empreinte HMAC seule, usage unique, 60 s.
    `CREATE TABLE IF NOT EXISTS ${s}.attendance_presence_codes (
      id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kiosk_id         uuid NOT NULL,
      employee_id      uuid NOT NULL,
      code_hash        varchar(64) NOT NULL,
      direction        varchar(10) NOT NULL,
      context          jsonb,
      device_hash      varchar(64),
      created_at       timestamptz NOT NULL DEFAULT now(),
      expires_at       timestamptz NOT NULL,
      consumed_at      timestamptz,
      result_status    varchar(12),
      result_direction varchar(10),
      result_at        timestamptz,
      punch_id         uuid
    )`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_att_presence_kiosk_idx" ON ${s}.attendance_presence_codes(kiosk_id, code_hash)`,
    `CREATE INDEX IF NOT EXISTS "${schemaName}_att_presence_emp_idx" ON ${s}.attendance_presence_codes(employee_id, created_at DESC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "${schemaName}_att_badge_hash_uq" ON ${s}.attendance_badges(token_hash)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "${schemaName}_att_badge_active_uq" ON ${s}.attendance_badges(employee_id) WHERE revoked_at IS NULL`,
  ]
}
