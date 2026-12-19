/**
 * Texte d'une valeur de type inconnu (ligne SQL, JSON externe, cellule).
 *
 * Identique à `String(v)` pour les primitives, `null`, `undefined`, les dates
 * et les tableaux de primitives : remplacer `String(v)` par `scalarText(v)`
 * ne change donc rien pour les valeurs réellement rencontrées. La seule
 * différence est voulue : un objet quelconque, que `String()` rendrait en
 * « [object Object] » (règle `no-base-to-string`), est rendu en JSON — un
 * libellé lisible dans un journal ou un export plutôt qu'une valeur fausse.
 */
export function scalarText(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return String(v)
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v)
  if (typeof v === 'symbol') return v.toString()
  if (typeof v === 'function') return '[function]'
  if (v instanceof Date) return v.toString()
  // `String([1, null, 'a'])` → « 1,,a » : on reproduit la jointure native.
  if (Array.isArray(v)) {
    return v.map((x: unknown) => (x === null || x === undefined ? '' : scalarText(x))).join(',')
  }
  try {
    return JSON.stringify(v) ?? ''
  } catch {
    // Référence circulaire : aucune représentation fidèle possible.
    return '[object]'
  }
}

/** Message d'une erreur capturée (`catch (err)` est `unknown`), sans `any`. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : scalarText(err)
}
