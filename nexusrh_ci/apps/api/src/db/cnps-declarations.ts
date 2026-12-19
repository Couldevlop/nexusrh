/**
 * Déclarations CNPS (périodiques + DISA) — migrations idempotentes partagées
 * par provisioning.ts (nouveaux tenants, migrate-tenants) et
 * schema-migrations.ts (tenants existants : en prod le corps du seed ne tourne
 * jamais). Toutes non destructives et rejouables à l'infini.
 *
 * Ordre : les tables cnps_declarations et disa_records doivent exister.
 */

/**
 * Expression SQL : `data` sans la clé `nni` dans chaque élément objet, ordre
 * des éléments conservé. Une valeur qui n'est pas un tableau est rendue telle
 * quelle (le CASE garde `jsonb_array_elements`, qui échoue sur un objet ou un
 * scalaire — PostgreSQL ne garantit pas l'ordre d'évaluation d'un WHERE).
 */
const stripNniExpr = (col: string) => `CASE WHEN jsonb_typeof(${col}) = 'array' THEN (
    SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(x.elem) = 'object' THEN x.elem - 'nni' ELSE x.elem END
                              ORDER BY x.ord), '[]'::jsonb)
      FROM jsonb_array_elements(${col}) WITH ORDINALITY AS x(elem, ord)
  ) ELSE ${col} END`

/** Vrai si un élément objet de `data` porte encore la clé `nni`. */
const hasNniExpr = (col: string) => `EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END) AS y(elem)
     WHERE jsonb_typeof(y.elem) = 'object' AND y.elem ? 'nni')`

/**
 * P1-5 — purge du NNI persisté en clair. Les déclarations stockaient l'identité
 * DÉCHIFFRÉE de chaque salarié dans `data` (jsonb) : une copie en clair d'une
 * donnée chiffrée au repos dans `employees.nni`, qui survivait aux corrections
 * et à la rotation de clé. Le NNI est désormais relu de `employees` à l'export
 * (`decryptStoredValue`, la colonne mélange clair et chiffré). Seules les
 * lignes qui portent encore la clé sont réécrites : le second passage touche 0
 * ligne.
 */
export function cnpsNniPurgeStatements(schemaName: string): string[] {
  const s = `"${schemaName}"`
  return ['cnps_declarations', 'disa_records'].map((table) =>
    `UPDATE ${s}.${table} SET data = ${stripNniExpr('data')} WHERE ${hasNniExpr('data')}`)
}

/** Statut d'une DISA déposée à la CNPS : figée, plus régénérable. */
export const DISA_STATUS_FILED = 'filed'

/**
 * P1-3 — cycle de vie de la DISA : `draft` (générée, régénérable) → `filed`
 * (déposée à la CNPS). Date et auteur du dépôt tracés. Colonnes ajoutées
 * vides : aucune DISA existante ne devient « déposée » par la migration.
 */
export function disaLifecycleStatements(schemaName: string): string[] {
  const s = `"${schemaName}"`
  return [
    `ALTER TABLE ${s}.disa_records ADD COLUMN IF NOT EXISTS filed_at timestamptz`,
    `ALTER TABLE ${s}.disa_records ADD COLUMN IF NOT EXISTS filed_by uuid`,
  ]
}

/**
 * P1-2 — cumuls mensuels (bulletins, brut, assiettes AM/PF/AT et retraite,
 * cotisations) écrits à la génération d'une déclaration périodique et de la
 * DISA : base du rapprochement DISA ↔ déclarations. NULL = ligne générée
 * avant cette colonne (rapprochée à la maille de la déclaration).
 */
export function cnpsMonthlyTotalsStatements(schemaName: string): string[] {
  const s = `"${schemaName}"`
  return [
    `ALTER TABLE ${s}.cnps_declarations ADD COLUMN IF NOT EXISTS monthly_totals jsonb`,
    `ALTER TABLE ${s}.disa_records ADD COLUMN IF NOT EXISTS monthly_totals jsonb`,
  ]
}

/**
 * P1-6 — date d'affiliation CNPS propre à chaque filiale (son n° employeur a
 * sa propre date) ; celle du tenant est dans `platform.tenants`. NULL = non
 * renseignée : le RNS l'imprime vide, sans hériter de celle du siège.
 */
export function legalEntityAffiliationStatements(schemaName: string): string[] {
  return [`ALTER TABLE "${schemaName}".legal_entities ADD COLUMN IF NOT EXISTS cnps_affiliation_date date`]
}

/** Toutes les migrations du module, dans l'ordre d'application. */
export function cnpsDeclarationStatements(schemaName: string): string[] {
  return [
    ...cnpsNniPurgeStatements(schemaName),
    ...disaLifecycleStatements(schemaName),
    ...cnpsMonthlyTotalsStatements(schemaName),
    ...legalEntityAffiliationStatements(schemaName),
  ]
}
