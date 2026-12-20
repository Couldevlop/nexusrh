/**
 * Badgeuse QR — photo de contrôle prise par la borne (option par borne,
 * désactivée par défaut).
 *
 * But : dissuader de badger pour un collègue. Ce n'est NI de la
 * reconnaissance faciale NI une donnée biométrique : une image JPEG basse
 * résolution, regardée par un humain de la RH en cas de doute, rien d'autre.
 *
 *  - stockée en `bytea` dans le schéma du tenant, jamais servie publiquement ;
 *  - visible par la RH dans son périmètre uniquement (route RH, 404 sinon) ;
 *  - conservée 30 jours : purge quotidienne par le worker
 *    (`attendance-photo-purge`), ET filtre de 30 jours sur la lecture, pour que
 *    la durée annoncée tienne même si le worker est arrêté.
 *
 * Une photo invalide ou absente ne bloque jamais le pointage : il est marqué
 * « sans photo » (`raw.photo = 'missing'`), visible par la RH.
 */
import { pool } from '../../db/pool.js'
import { isValidSchemaName } from '../../utils/schema-name.js'

/** Durée de conservation annoncée sur l'écran de la borne. */
export const PHOTO_RETENTION_DAYS = 30
/** Taille maximale d'une photo décodée (320 px de large, JPEG : ~10–30 Ko attendus). */
export const PHOTO_MAX_BYTES = 120_000

/** Décode une photo JPEG envoyée en base64 (avec ou sans préfixe data:). `null` si invalide. */
export function decodeJpeg(raw: unknown): Buffer | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200_000) return null
  const b64 = raw.replace(/^data:image\/jpeg;base64,/, '')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null
  const buf = Buffer.from(b64, 'base64')
  // Signature JPEG (SOI + marqueur) : rien d'autre n'est stocké.
  if (buf.length < 4 || buf.length > PHOTO_MAX_BYTES || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null
  return buf
}

/** Enregistre la photo d'un pointage (purge au passage les photos échues). Ne lève jamais. */
export async function storePunchPhoto(schema: string, input: { punchId: string; employeeId: string; kioskId: string; photo: Buffer }): Promise<boolean> {
  if (!isValidSchemaName(schema)) return false
  try {
    await pool.query(
      `INSERT INTO "${schema}".attendance_punch_photos (punch_id, employee_id, kiosk_id, photo)
       VALUES ($1, $2, $3, $4) ON CONFLICT (punch_id) DO NOTHING`,
      [input.punchId, input.employeeId, input.kioskId, input.photo],
    )
    await pool.query(
      `DELETE FROM "${schema}".attendance_punch_photos WHERE created_at < now() - make_interval(days => $1)`,
      [PHOTO_RETENTION_DAYS],
    ).catch(() => undefined)
    return true
  } catch {
    return false
  }
}
