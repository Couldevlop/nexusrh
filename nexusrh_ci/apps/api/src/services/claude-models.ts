/**
 * Modèles Claude : modèle par défaut et liste des modèles RETIRÉS.
 *
 * Source unique, lue par la configuration (`AI_MODEL`), le catalogue de repli
 * du sourcing, la table `platform.platform_settings`, la migration de reprise
 * et la résolution des identifiants choisis par les tenants.
 *
 * SOURCE : documentation officielle Anthropic, page « Model deprecations »
 * (https://platform.claude.com/docs/en/about-claude/model-deprecations),
 * consultée le 19/12/2026. Un modèle retiré répond 404 `not_found_error` :
 * toute requête qui le vise échoue. Mettre cette liste à jour à chaque
 * annonce de retrait (préavis d'au moins 60 jours).
 *
 * Pourquoi `claude-sonnet-5-5` : remplaçant recommandé de
 * `claude-sonnet-4-20250514` (retrait du 15/06/2026), statut « Active »,
 * retrait « pas avant le 28/09/2027 ». Prix officiels (page Pricing, même
 * date) : 2 $ / 10 $ par million de jetons en entrée / sortie.
 *
 * ATTENTION — Claude 4.7 et suivants (dont Sonnet 5.5) refusent en 400
 * `temperature`, `top_p` et `top_k` : aucun appel Anthropic ne doit les
 * envoyer.
 */

export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5'

/** Libellé du modèle par défaut (catalogue de repli). */
export const DEFAULT_CLAUDE_MODEL_LABEL = 'Claude Sonnet 5.5'

/**
 * Modèles retirés (statut « Retired ») → remplaçant recommandé par la même
 * page. Seuls les alias que la page cite (« claude-sonnet-4-5 ») sont repris.
 */
export const RETIRED_CLAUDE_MODELS: Readonly<Record<string, string>> = {
  'claude-sonnet-4-5-20250929': 'claude-sonnet-5-5', // retiré le 30/11/2026
  'claude-sonnet-4-5':          'claude-sonnet-5-5',
  'claude-opus-4-1-20250805':   'claude-opus-4-8',   // retiré le 05/08/2026
  'claude-sonnet-4-20250514':   'claude-sonnet-5-5', // retiré le 15/06/2026
  'claude-opus-4-20250514':     'claude-opus-4-8',   // retiré le 15/06/2026
  'claude-3-haiku-20240307':    'claude-haiku-4-5-20251001', // retiré le 20/04/2026
  'claude-3-7-sonnet-20250219': 'claude-sonnet-5-5', // retiré le 19/02/2026
  'claude-3-5-haiku-20241022':  'claude-haiku-4-5-20251001', // retiré le 19/02/2026
  'claude-3-5-sonnet-20241022': 'claude-sonnet-5-5', // retiré le 28/10/2025
  'claude-3-5-sonnet-20240620': 'claude-sonnet-5-5',
  'claude-3-opus-20240229':     'claude-opus-4-8',   // retiré le 05/01/2026
  'claude-3-sonnet-20240229':   'claude-sonnet-5-5', // retiré le 21/07/2025
  'claude-2.1':                 'claude-opus-4-8',
  'claude-2.0':                 'claude-opus-4-8',
}

export function isRetiredClaudeModel(modelId: string): boolean {
  return Object.prototype.hasOwnProperty.call(RETIRED_CLAUDE_MODELS, modelId)
}

/**
 * Identifiant réellement envoyé à l'API : un modèle retiré (choix ancien d'un
 * tenant, variable d'environnement oubliée) est remplacé par son successeur
 * plutôt que de faire échouer chaque requête en 404.
 */
export function resolveClaudeModel(modelId: string | null | undefined): string {
  if (!modelId) return DEFAULT_CLAUDE_MODEL
  // Test de propriété PROPRE : un identifiant comme « constructor » ne doit pas
  // ressortir une fonction du prototype d'Object.
  return isRetiredClaudeModel(modelId) ? RETIRED_CLAUDE_MODELS[modelId]! : modelId
}
