/**
 * Invariant : aucun modèle Claude RETIRÉ n'est utilisé par défaut.
 *
 * Le défaut `claude-sonnet-4-20250514` est resté dans config.ts, la ConfigMap
 * et le chart Helm des mois après son retrait (15/06/2026) : chaque requête
 * Claude répondait 404 sans que rien ne le signale. Ce test échoue si le
 * modèle par défaut, ou une valeur déployée, figure dans la liste des retirés.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import {
  DEFAULT_CLAUDE_MODEL, RETIRED_CLAUDE_MODELS, isRetiredClaudeModel, resolveClaudeModel,
} from './claude-models.js'
import { platformClaudeModelStatements, tenantClaudeModelStatements } from '../db/claude-model-retirement.js'

const API_SRC = join(__dirname, '..')
const REPO_CI = join(API_SRC, '..', '..', '..')

function read(...parts: string[]): string {
  return readFileSync(join(...parts), 'utf8')
}

describe('modèle Claude par défaut', () => {
  it('n’est pas un modèle retiré', () => {
    expect(isRetiredClaudeModel(DEFAULT_CLAUDE_MODEL)).toBe(false)
  })

  it('aucun remplaçant n’est lui-même retiré', () => {
    for (const next of Object.values(RETIRED_CLAUDE_MODELS)) {
      expect(isRetiredClaudeModel(next), next).toBe(false)
    }
  })

  it('config.ts prend le défaut du module, et résout une valeur retirée', () => {
    const src = read(API_SRC, 'config.ts')
    expect(src).toMatch(/AI_MODEL:\s+z\.string\(\)\.default\(DEFAULT_CLAUDE_MODEL\)/)
    expect(src).toMatch(/model:\s+resolveClaudeModel\(env\.AI_MODEL\)/)
  })

  it.each([
    ['k8s/base/03-configmap.yaml'],
    ['k8s/charts/nexusrh/values.yaml'],
  ])('la valeur déployée de AI_MODEL (%s) n’est pas retirée', (file) => {
    const m = read(REPO_CI, file).match(/AI_MODEL:\s*"?([a-z0-9.-]+)"?/)
    expect(m, `AI_MODEL absent de ${file}`).not.toBeNull()
    expect(isRetiredClaudeModel(m![1]!)).toBe(false)
  })
})

describe('aucun identifiant retiré en dur dans le code de production', () => {
  // seed.ts porte encore le catalogue d'origine : fichier exclu de la
  // branche de cette correction. Le seed n'est jamais exécuté en production,
  // et la migration (db/claude-model-retirement.ts) désactive ces lignes au
  // démarrage. À RETIRER de la liste dès que seed.ts est corrigé.
  const EN_ATTENTE = new Set(['db/seed.ts'])

  function sources(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) out.push(...sources(p))
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p)
    }
    return out
  }

  it('api, worker et web ne citent un modèle retiré que dans claude-models.ts', () => {
    const roots = [API_SRC, join(REPO_CI, 'apps', 'worker', 'src'), join(REPO_CI, 'apps', 'web', 'src')]
    const fautes: string[] = []
    for (const root of roots) {
      for (const file of sources(root)) {
        const rel = relative(API_SRC, file).split(sep).join('/')
        if (rel === 'services/claude-models.ts' || EN_ATTENTE.has(rel)) continue
        const text = readFileSync(file, 'utf8')
        for (const retired of Object.keys(RETIRED_CLAUDE_MODELS)) {
          if (text.includes(`'${retired}'`) || text.includes(`"${retired}"`) || text.includes(`>${retired}<`)) {
            fautes.push(`${rel} : ${retired}`)
          }
        }
      }
    }
    expect(fautes).toEqual([])
  })

  it('la liste d’attente ne garde pas un fichier déjà corrigé', () => {
    for (const rel of EN_ATTENTE) {
      const text = read(API_SRC, rel)
      expect(Object.keys(RETIRED_CLAUDE_MODELS).some((id) => text.includes(id)), rel).toBe(true)
    }
  })
})

describe('resolveClaudeModel', () => {
  it('remplace un modèle retiré par son successeur', () => {
    expect(resolveClaudeModel('claude-sonnet-4-20250514')).toBe('claude-sonnet-5-5')
    expect(resolveClaudeModel('claude-opus-4-20250514')).toBe('claude-opus-4-8')
  })
  it('laisse un modèle actif inchangé, et rend le défaut pour une valeur vide', () => {
    expect(resolveClaudeModel('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001')
    expect(resolveClaudeModel('constructor')).toBe('constructor')
    expect(resolveClaudeModel(null)).toBe(DEFAULT_CLAUDE_MODEL)
    expect(resolveClaudeModel('')).toBe(DEFAULT_CLAUDE_MODEL)
  })
})

describe('migration des modèles retirés', () => {
  it('désactive sans supprimer, et ajoute le défaut sans écraser un réglage', () => {
    const sql = platformClaudeModelStatements().join('\n')
    expect(sql).not.toMatch(/DELETE/i)
    expect(sql).toContain('ON CONFLICT (provider, model_id) DO NOTHING')
    expect(sql).toContain(`'${DEFAULT_CLAUDE_MODEL}'`)
    expect(sql).toContain("'claude-sonnet-4-20250514'")
  })
  it('remappe le choix du tenant, schéma validé', () => {
    const [sql] = tenantClaudeModelStatements('tenant_sotra')
    expect(sql).toContain('"tenant_sotra".ai_settings')
    expect(sql).toContain("WHEN 'claude-sonnet-4-20250514' THEN 'claude-sonnet-5-5'")
    expect(() => tenantClaudeModelStatements('x; DROP TABLE y')).toThrow()
  })
})
