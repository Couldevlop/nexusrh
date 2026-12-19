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
  // Autorisation de transfert présentée comme acquise (étude ARTCI, B-01 : elle
  // reste à obtenir ; le texte doit dire « soumis à », jamais « autorisé par »).
  /autorisation (de l'ARTCI )?(a été |est )?(obtenue|délivrée|accordée)/i,
  /(transfert|hébergement) (est |a été )?autorisé par l'ARTCI/i,
  /authori[sz]ation (from ARTCI |by ARTCI )?(has been |was |is )?(obtained|granted|issued)/i,
  /authori[sz]ed by ARTCI/i,
]

/**
 * Pays ou site d'hébergement précis : interdits tant que l'emplacement du
 * centre de données n'a pas été vérifié par l'éditeur (les pages légales
 * disent seulement « Union européenne »).
 * Le siège social de l'hébergeur (Gunzenhausen, Allemagne) reste permis :
 * c'est une adresse légale, pas le lieu du centre de données.
 */
const PRECISE_LOCATION: readonly RegExp[] = [
  /Finlande|Finland|Helsinki|Tuusula|Falkenstein|Nuremberg|Nürnberg/i,
  /centre de données (situé )?en (Allemagne|Finlande)/i,
  /data cent(re|er) (located )?in (Germany|Finland)/i,
  /hébergée?s? en (Allemagne|Finlande)/i,
  /hosted in (Germany|Finland)/i,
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

  for (const lang of ['fr', 'en'] as const) {
    it(`${lang} : aucune chaîne ne fixe un pays ou un site d'hébergement non vérifié`, () => {
      const dir = join(LOCALES_DIR, lang)
      const offenders: string[] = []
      for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
        const parsed: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'))
        const strings: Array<{ path: string; value: string }> = []
        collectStrings(parsed, '', strings)
        for (const { path, value } of strings) {
          if (PRECISE_LOCATION.some(re => re.test(value))) offenders.push(`${file}:${path} → ${value}`)
        }
      }
      expect(offenders).toEqual([])
    })
  }

  it('les pages légales nomment l\'hébergeur, l\'UE et le transfert hors CEDEAO soumis à l\'ARTCI', () => {
    type Legal = { docs: { notice: { s3: { p: string } }; privacy: { s3: { p: string }; s8: { h: string; p: string } } } }
    const expectations = {
      fr: { eu: /Union européenne/, area: /CEDEAO/, subject: /soumis à l'autorisation préalable de l'ARTCI/ },
      en: { eu: /European Union/, area: /ECOWAS/, subject: /subject to prior authorisation by ARTCI/ },
    } as const
    for (const lang of ['fr', 'en'] as const) {
      const legal = JSON.parse(readFileSync(join(LOCALES_DIR, lang, 'legal.json'), 'utf8')) as Legal
      const { eu, area, subject } = expectations[lang]
      const notice = legal.docs.notice.s3.p
      const transfer = `${legal.docs.privacy.s8.h} ${legal.docs.privacy.s8.p}`
      for (const [where, text] of [['notice.s3', notice], ['privacy.s8', transfer]] as const) {
        expect(text, `${lang} ${where}`).toMatch(/Hetzner Online GmbH/)
        expect(text, `${lang} ${where}`).toMatch(/Industriestr\. 25, 91710 Gunzenhausen/)
        expect(text, `${lang} ${where}`).toMatch(eu)
        expect(text, `${lang} ${where}`).toMatch(area)
        expect(text, `${lang} ${where}`).toMatch(subject)
      }
      expect(transfer, `${lang} privacy.s8`).toMatch(/2013-450/)
      // La section « Finalités » ne doit plus taire l'hébergeur.
      expect(legal.docs.privacy.s3.p, `${lang} privacy.s3`).toMatch(lang === 'fr' ? /hébergeur/ : /hosting provider/)
    }
  })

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
