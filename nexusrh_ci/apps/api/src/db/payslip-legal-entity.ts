/**
 * Filiale des bulletins de paie (`pay_slips.legal_entity_id`) — tenants à filiales.
 *
 * La DISA, les déclarations CNPS, la RNS et les tuiles CNPS d'une filiale ne
 * lisent QUE les bulletins `ps.legal_entity_id = <filiale>` (le tenant à
 * filiales exige la filiale sur toutes ces routes). Un bulletin écrit sans
 * filiale dans un tenant à filiales est donc INVISIBLE de toute obligation
 * déclarative : constaté sur SOTRA (Abidjan siège + Bouaké), DISA et
 * déclarations à 0 salarié alors que six mois de paie étaient clôturés.
 *
 * Deux volets dans ce fichier, partagés par les routes et la migration :
 *
 *   1. `payslipLegalEntityBackfillSql` — REPRISE des bulletins existants,
 *      exécutée par la migration paresseuse (`utils/schema-migrations.ts`).
 *   2. Garde-fous applicatifs (fonctions pures + messages) : aucune écriture de
 *      bulletin ne doit produire `legal_entity_id` NULL dans un tenant à filiales.
 *
 * Aucune contrainte CHECK en base : un tenant mono-entité garde légitimement
 * `legal_entity_id` NULL, et la forme du tenant vit dans `platform.tenants`.
 */
import { assertValidSchemaName } from '../utils/schema-name.js'

/**
 * Reprise des bulletins sans filiale d'un tenant à filiales.
 *
 * Source retenue, dans l'ordre :
 *   - la filiale de l'employé (`employees.legal_entity_id`) ;
 *   - à défaut, celle de la période du bulletin (`pay_periods.legal_entity_id`,
 *     renseignée sur les déclinaisons par filiale du circuit multi-filiales).
 *
 * Ce qu'elle NE fait PAS (volontairement) :
 *   - n'écrase jamais une filiale déjà renseignée (`ps.legal_entity_id IS NULL`) ;
 *   - ne tranche pas un conflit : si l'employé et la période désignent deux
 *     filiales différentes, le bulletin reste sans filiale (source ambiguë) ;
 *   - ne devine rien : employé et période sans filiale → bulletin inchangé ;
 *   - n'attribue qu'une filiale qui existe dans `legal_entities` ;
 *   - ne touche ni aux tenants mono-entité (`has_subsidiaries = false`), ni aux
 *     périodes : la DISA et les déclarations retiennent un bulletin dont la
 *     période (`ps.period_id`) est `closed`, quelle que soit la filiale de cette
 *     période. Les bulletins du seed SOTRA sont portés par la période globale du
 *     mois (sans filiale, `closed`) : les rattacher à leur filiale suffit.
 *
 * Limite connue : la filiale de l'employé est sa filiale ACTUELLE. Un salarié
 * muté d'une filiale à l'autre verrait ses bulletins antérieurs à la mutation
 * repris sous sa nouvelle filiale (aucun historique d'affectation n'existe).
 *
 * UPDATE seul, idempotent : une fois repris, `legal_entity_id IS NULL` ne vise
 * plus ces lignes. La clause sur `platform.tenants` borne la reprise aux tenants
 * à filiales — un tenant qui passe ensuite en filiales est repris au prochain
 * démarrage de l'API.
 */
export function payslipLegalEntityBackfillSql(schemaName: string): string {
  assertValidSchemaName(schemaName)
  const s = `"${schemaName}"`
  return `UPDATE ${s}.pay_slips ps
     SET legal_entity_id = src.legal_entity_id
    FROM (
      SELECT ps2.id, COALESCE(e.legal_entity_id, pp.legal_entity_id) AS legal_entity_id
        FROM ${s}.pay_slips ps2
        JOIN ${s}.employees e ON e.id = ps2.employee_id
        LEFT JOIN ${s}.pay_periods pp ON pp.id = ps2.period_id
       WHERE ps2.legal_entity_id IS NULL
         AND (e.legal_entity_id IS NULL OR pp.legal_entity_id IS NULL
              OR e.legal_entity_id = pp.legal_entity_id)
    ) src
   WHERE ps.id = src.id
     AND ps.legal_entity_id IS NULL
     AND src.legal_entity_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM ${s}.legal_entities le WHERE le.id = src.legal_entity_id)
     AND EXISTS (SELECT 1 FROM platform.tenants t
                  WHERE t.schema_name = '${schemaName}' AND t.has_subsidiaries = true)`
}

/** Employé candidat à un bulletin, réduit à ce que le garde-fou lit. */
export interface PayslipEmployeeRef {
  id: string
  first_name?: string | null
  last_name?: string | null
  legal_entity_id: string | null
}

/** Nom lisible d'un salarié pour un message d'erreur RH. */
export function employeeLabel(e: PayslipEmployeeRef): string {
  const name = `${e.first_name ?? ''} ${e.last_name ?? ''}`.trim()
  return name || e.id
}

/**
 * Salariés d'un lot de paie qui produiraient un bulletin sans filiale.
 * Tenant mono-entité : toujours vide (NULL y est la norme).
 */
export function employeesWithoutLegalEntity<T extends PayslipEmployeeRef>(
  hasSubsidiaries: boolean, employees: readonly T[],
): T[] {
  if (!hasSubsidiaries) return []
  return employees.filter((e) => !e.legal_entity_id)
}

/**
 * Refus d'un lot de paie qui contient des salariés sans filiale. `hiddenCount` :
 * salariés concernés hors du périmètre RH de l'appelant (comptés, jamais nommés).
 */
export function payslipWithoutLegalEntityError(
  employees: readonly PayslipEmployeeRef[], hiddenCount = 0,
): string {
  const names = employees.slice(0, 20).map(employeeLabel)
  const total = employees.length + hiddenCount
  const parts: string[] = []
  if (names.length > 0) parts.push(names.join(', '))
  if (employees.length > names.length) parts.push(`${employees.length - names.length} autre(s)`)
  if (hiddenCount > 0) parts.push(`${hiddenCount} hors de votre périmètre`)
  return 'Ce tenant gère des filiales : un bulletin doit toujours être rattaché à une filiale. '
    + `${total} salarié(s) à payer ne sont rattaché(s) à aucune filiale : ${parts.join(', ')}. `
    + 'Rattachez-les à leur filiale depuis leur fiche, puis relancez.'
}

/** Ligne d'import refusée : salarié sans filiale dans un tenant à filiales. */
export function importRowWithoutLegalEntityError(line: number, email: string): string {
  return `Ligne ${line} (${email}) : ce tenant gère des filiales et ce salarié n'est rattaché à aucune filiale — `
    + 'rattachez-le à sa filiale depuis sa fiche, puis réimportez cette ligne.'
}

/** Écriture d'un bulletin refusée faute de pouvoir enregistrer sa filiale. */
export const PAYSLIP_LEGAL_ENTITY_WRITE_ERROR =
  "Ce tenant gère des filiales : le bulletin n'a pas pu être enregistré avec sa filiale, "
  + "la clôture est interrompue (aucun bulletin n'est écrit sans filiale). "
  + "Des bulletins ont pu être enregistrés avant l'interruption : contactez le support avant de relancer la clôture."

