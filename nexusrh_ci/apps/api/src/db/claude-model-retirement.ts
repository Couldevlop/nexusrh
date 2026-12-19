/**
 * Reprise des modèles Claude retirés — migration paresseuse, idempotente et
 * non destructive.
 *
 * La production n'exécute jamais le corps du seed : le catalogue
 * `platform.ai_models`, la valeur `platform.platform_settings.ai_model` et le
 * choix de modèle de chaque tenant (`ai_settings.claude_model`) gardent donc
 * les identifiants d'origine, qui répondent 404 depuis leur retrait. Ces
 * instructions :
 *   - désactivent (sans supprimer : l'historique d'usage y est joint) les
 *     modèles retirés du catalogue, et y ajoutent le modèle par défaut actif ;
 *   - remplacent un réglage plateforme ou tenant retiré par son successeur.
 * Rejouées à chaque démarrage, elles ne modifient plus rien une fois appliquées.
 *
 * Source des identifiants : services/claude-models.ts (documentation
 * officielle, datée).
 */
import { assertValidSchemaName } from '../utils/schema-name.js'
import {
  DEFAULT_CLAUDE_MODEL, DEFAULT_CLAUDE_MODEL_LABEL, RETIRED_CLAUDE_MODELS,
} from '../services/claude-models.js'

// Identifiants de modèle : constantes du code, jamais une saisie. La garde
// rend impossible toute injection si la liste venait à être mal éditée.
const MODEL_ID_RE = /^[a-z0-9][a-z0-9.-]{1,99}$/

function lit(modelId: string): string {
  if (!MODEL_ID_RE.test(modelId)) throw new Error(`Identifiant de modèle invalide : ${modelId}`)
  return `'${modelId}'`
}

function retiredList(): string {
  return Object.keys(RETIRED_CLAUDE_MODELS).map(lit).join(', ')
}

/** `CASE` qui rend le successeur d'un identifiant retiré. */
function replacementCase(column: string): string {
  const whens = Object.entries(RETIRED_CLAUDE_MODELS)
    .map(([retired, next]) => `WHEN ${lit(retired)} THEN ${lit(next)}`)
    .join(' ')
  return `CASE ${column} ${whens} ELSE ${column} END`
}

export function platformClaudeModelStatements(): string[] {
  return [
    // Modèle par défaut présent et actif dans le catalogue. Prix officiels
    // (2 $ / 10 $ par million de jetons, 19/12/2026) × 0,92, même convention
    // que les autres lignes. Ligne déjà présente : rien ne change (prix ou
    // désactivation décidés par le super_admin respectés).
    `INSERT INTO platform.ai_models
       (provider, model_id, display_name, max_tokens, input_cost_per_1m_eur, output_cost_per_1m_eur, is_active, sort_order)
     VALUES ('claude', ${lit(DEFAULT_CLAUDE_MODEL)}, '${DEFAULT_CLAUDE_MODEL_LABEL}', 4000, 1.84, 9.20, true, 10)
     ON CONFLICT (provider, model_id) DO NOTHING`,
    `UPDATE platform.ai_models SET is_active = false, updated_at = now()
      WHERE provider = 'claude' AND is_active = true AND model_id IN (${retiredList()})`,
    `ALTER TABLE platform.platform_settings ALTER COLUMN ai_model SET DEFAULT ${lit(DEFAULT_CLAUDE_MODEL)}`,
    `UPDATE platform.platform_settings SET ai_model = ${replacementCase('ai_model')}
      WHERE ai_model IN (${retiredList()})`,
  ]
}

export function tenantClaudeModelStatements(schemaName: string): string[] {
  assertValidSchemaName(schemaName)
  return [
    `UPDATE "${schemaName}".ai_settings SET claude_model = ${replacementCase('claude_model')}, updated_at = now()
      WHERE claude_model IN (${retiredList()})`,
  ]
}
