/**
 * Affirmations de conformité « protection des données » — loi CI n° 2013-450.
 *
 * Constat de l'étude ARTCI du 18/12/2026 (écart E-06) : l'écran de paramètres
 * de la plateforme affichait « Données hébergées conformément à la loi CI
 * 2013-450 », coché en vert. Rien ne démontre cette conformité : les formalités
 * ARTCI (déclaration, autorisation de transfert hors CEDEAO) ne sont pas faites
 * et le lieu d'hébergement de production n'est pas en Côte d'Ivoire.
 *
 * Une phrase d'interface ne doit jamais affirmer une conformité ou un
 * hébergement souverain que le produit ne garantit pas. Ce test balaye toutes
 * les traductions (fr et en) et refuse les formulations affirmatives.
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const LOCALES_DIR = join(__dirname, 'locales')

/** Formulations interdites : conformité ou souveraineté affirmées sans preuve. */
const FORBIDDEN: readonly RegExp[] = [
  /hébergées? conformément/i,
  /hosted in accordance/i,
  /conforme à la loi (CI )?(n° )?2013-450/i,
  /compliant with (CI |Ivorian )?law (No\. )?2013-450/i,
  /hébergement souverain/i,
  /sovereign (CI )?hosting/i,
]

function collectStrings(node: unknown, path: string, out: Array<{ path: string; value: string }>): void {
  if (typeof node === 'string') {
    out.push({ path, value: node })
    return
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      collectStrings(child, path ? `${path}.${key}` : key, out)
    }
  }
}

describe('Traductions — aucune affirmation de conformité 2013-450 non démontrée', () => {
  for (const lang of ['fr', 'en'] as const) {
    it(`${lang} : aucune chaîne n'affirme un hébergement conforme ou souverain`, () => {
      const dir = join(LOCALES_DIR, lang)
      const offenders: string[] = []
      for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
        const parsed: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'))
        const strings: Array<{ path: string; value: string }> = []
        collectStrings(parsed, '', strings)
        for (const { path, value } of strings) {
          if (FORBIDDEN.some(re => re.test(value))) offenders.push(`${file}:${path} → ${value}`)
        }
      }
      expect(offenders).toEqual([])
    })
  }

  it('la mention 2013-450 des paramètres plateforme reste présente, sous une forme factuelle', () => {
    for (const lang of ['fr', 'en'] as const) {
      const raw = readFileSync(join(LOCALES_DIR, lang, 'platform.json'), 'utf8')
      const parsed = JSON.parse(raw) as { settings: { legal: { compliance: { dataLaw: string } } } }
      const text = parsed.settings.legal.compliance.dataLaw
      expect(text).toMatch(/2013-450/)
      expect(text).toMatch(/ARTCI/)
    }
  })
})
