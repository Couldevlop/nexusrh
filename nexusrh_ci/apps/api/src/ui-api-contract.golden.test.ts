/**
 * Golden — Contrat UI ↔ API : chaque bouton/appel du frontend cible un endpoint
 * backend RÉEL.
 *
 * Risque couvert (CLAUDE.md : « chaque bouton UI doit fonctionner sans 404 ») :
 * un bouton câblé sur un endpoint inexistant (mauvais chemin/méthode) → 404 →
 * fonctionnalité cassée. Ce test recoupe STATIQUEMENT, sans serveur :
 *   - tous les appels `api.{get,post,put,patch,delete}('…')` du code web ;
 *   - toutes les routes `(fastify|app).{method}('…')` du backend (avec préfixes).
 * Il échoue si un appel frontend résoluble n'a aucune route backend correspondante.
 *
 * Limites assumées (NON comptées comme erreurs, juste loggées) : appels dont le
 * chemin est une variable (`api.get(url)`) ou un template à ternaire imbriqué
 * (quotes dans `${…}`) — non résolubles statiquement.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const API_SRC = dirname(fileURLToPath(import.meta.url))          // apps/api/src
const WEB_SRC = join(API_SRC, '..', '..', 'web', 'src')
const MODULES = join(API_SRC, 'modules')

// Préfixe de montage par fichier de routes (source de vérité : app.ts).
const PREFIX: Record<string, string> = {
  'auth/auth.routes.ts': '/auth',
  'auth/auth-mfa.routes.ts': '/auth',
  'platform/platform.routes.ts': '/platform',
  'platform/plan-offers.routes.ts': '/platform/plan-offers',
  'billing/billing-admin.routes.ts': '/platform/billing',
  'platform/leads.routes.ts': '/platform/leads',
  'billing/billing-tenant.routes.ts': '/billing',
  'billing/finance-admin.routes.ts': '/platform/billing/finance',
  'accounting/accounting.routes.ts': '/accounting',
  'platform/legal-watch.routes.ts': '/platform/legal-watch',
  'employees/employees.routes.ts': '/employees',
  'absences/absences.routes.ts': '/absences',
  'attendance/attendance.routes.ts': '/attendance',
  'attendance/attendance-qr.routes.ts': '/attendance',
  'attendance/attendance-kiosk.routes.ts': '/public/attendance-kiosk',
  'payroll/payroll.routes.ts': '/payroll',
  'payroll/payroll-workflow.routes.ts': '/payroll-workflow',
  'payroll/payroll-variables.routes.ts': '/payroll',
  'cnps/cnps.routes.ts': '/cnps',
  'mobile-money/mobile-money.routes.ts': '/mobile-money',
  'bank-transfer/bank-transfer.routes.ts': '/bank-transfer',
  'recruitment/recruitment.routes.ts': '/recruitment',
  'recruitment/screening.routes.ts': '/recruitment',
  'recruitment/contract-proposal.routes.ts': '/recruitment',
  'training/training.routes.ts': '/training',
  'expenses/expenses.routes.ts': '/expenses',
  'approvals/approvals.routes.ts': '/approvals',
  'interims/interims.routes.ts': '/settings',
  'reporting/reporting.routes.ts': '/reporting',
  'careers/careers.routes.ts': '/careers',
  'settings/settings.routes.ts': '/settings',
  'contracts/contracts.routes.ts': '/contracts',
  'contracts/signed-contracts.routes.ts': '/contracts/signed',
  'ai/ai.routes.ts': '/ai',
  'referentiels/referentiels.routes.ts': '/referentiels',
  'agency/agency.routes.ts': '/agency',
  'platform/brand.routes.ts': '/platform/brand',
  'integrations/integrations.routes.ts': '/integrations',
  'onboarding/onboarding.routes.ts': '/onboarding',
  'org-chart/org-chart.routes.ts': '/org-chart',
  'discipline/discipline.routes.ts': '/discipline',
  'offboarding/offboarding.routes.ts': '/offboarding',
  'climate/climate.routes.ts': '/climate',
  'succession/succession.routes.ts': '/succession',
  'competencies/competencies.routes.ts': '/competencies',
  'calibration/calibration.routes.ts': '/calibration',
  'mobility/mobility.routes.ts': '/mobility',
  'classification/classification.routes.ts': '/classification',
  'signature/signature.routes.ts': '/signature',
  'security/security.routes.ts': '/security',
  'sage/sage.routes.ts': '/sage',
  'employer-brand/employer-brand.routes.ts': '/employer-brand',
  'dg/dg.routes.ts': '/dg',
  // Simulations d'entretien : le fichier contient DEUX plugins — interne
  // (interviewSimRoutes @ /interview-sim) et public (interviewSimPublicRoutes @
  // /public/interview-sim, déclaré dans EXTRA_PUBLIC_ROUTES ci-dessous).
  'interview-sim/interview-sim.routes.ts': '/interview-sim',
  // Ajoutés le 26/11/2026 : absents de la table, donc leurs routes n'entraient
  // pas dans l'ensemble des cibles connues. Un appel frontend vers l'une
  // d'elles aurait été signalé comme inexistant — fausse alerte qui pousse à
  // désactiver le test — et aucune de leurs routes n'était confrontée à l'UI.
  'payroll/ci-2023-impact.routes.ts': '/payroll',
  'recruitment/funnel-stats.routes.ts': '/recruitment',
  'public/demo.routes.ts': '/public/demo',
  // Habilitations RH : quatre plugins montés sur le MÊME préfixe
  // (structure / fiches / délégations / piste d'audit), cf. app.ts.
  'habilitations/structure.routes.ts': '/habilitations',
  'habilitations/fiche.routes.ts': '/habilitations',
  'habilitations/delegation.routes.ts': '/habilitations',
  'habilitations/audit.routes.ts': '/habilitations',
  // Droit d'accès / portabilité (loi CI 2013-450, art. 38), ajouté le 18/12/2026.
  'privacy/data-export.routes.ts': '/me',
}

function walk(dir: string, exts: RegExp): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir)) {
    const fp = join(dir, e)
    if (statSync(fp).isDirectory()) out.push(...walk(fp, exts))
    else if (exts.test(e)) out.push(fp)
  }
  return out
}

const segs = (p: string): string[] => p.replace(/\/+$/, '').split('/').filter(Boolean)

// Une route backend (segments, où :param = joker).
interface Route { method: string; seg: string[] }

function backendRoutes(): Route[] {
  const routes: Route[] = []
  for (const [file, prefix] of Object.entries(PREFIX)) {
    let txt: string
    try { txt = readFileSync(join(MODULES, file), 'utf8') } catch { continue }
    const re = /\b(?:fastify|app)\.(get|post|put|patch|delete)\b[^(]*\(\s*[`'"]([^`'"]+)[`'"]/g
    let m: RegExpExecArray | null
    while ((m = re.exec(txt))) {
      const method = m[1]!.toUpperCase()
      const path = m[2] === '/' ? '' : m[2]!
      routes.push({ method, seg: segs(prefix + path) })
    }
  }
  // Routes publiques servies sous un AUTRE préfixe que celui de leur fichier
  // (publicBrandRoutes vit dans brand.routes.ts mais est monté sous /public/brand).
  for (const r of EXTRA_PUBLIC_ROUTES) routes.push({ method: r.method, seg: segs(r.path) })
  return routes
}

// Endpoints publics (sans auth) non couverts par la carte PREFIX par fichier.
const EXTRA_PUBLIC_ROUTES: { method: string; path: string }[] = [
  { method: 'GET', path: '/public/brand/:id' },
  { method: 'GET', path: '/public/brand/by-slug/:slug' },
  // Entraînement d'entretien public (plugin interviewSimPublicRoutes monté sous
  // /public/interview-sim ; les handlers sont définis en '/:token' dans le fichier
  // interview-sim.routes.ts, donc non résolus par la carte PREFIX par fichier).
  { method: 'GET', path: '/public/interview-sim/:token' },
  { method: 'POST', path: '/public/interview-sim/:token/consent' },
  { method: 'POST', path: '/public/interview-sim/:token/submit' },
  // Formulaire public « Demander une démo » (demoRoutes monté sous /public/demo).
  { method: 'GET', path: '/public/demo/captcha' },
  { method: 'POST', path: '/public/demo/request' },
  // Offres publiées (publicPlansRoutes, monté sous /public/plans mais déclaré
  // dans plan-offers.routes.ts, dont le préfixe de fichier est l'admin).
  { method: 'GET', path: '/public/plans' },
]

// Résout un chemin d'appel frontend en segments, ou null si non résoluble.
function resolveFrontPath(raw: string): string[] | null {
  if (!raw.startsWith('/')) return null
  let p = raw.replace(/\$\{[^}]*\}/g, ':p') // ${x} équilibré → joker
  if (p.includes('${') || p.includes('`')) return null // ternaire/template tronqué
  p = p.replace(/\?.*$/, '')                 // query string
  return segs(p)
}

function matches(call: { method: string; seg: string[] }, routes: Route[]): boolean {
  return routes.some(r =>
    r.method === call.method &&
    r.seg.length === call.seg.length &&
    r.seg.every((rs, i) => rs.startsWith(':') || call.seg[i] === ':p' || rs === call.seg[i]),
  )
}

describe('Golden Contrat UI↔API — chaque appel frontend cible un endpoint réel', () => {
  const routes = backendRoutes()

  it('le backend expose un nombre plausible de routes (extraction OK)', () => {
    expect(routes.length).toBeGreaterThan(150)
  })

  it('aucun fichier de routes n’est absent de la table des préfixes', () => {
    // `backendRoutes` n'itère QUE sur les entrées de PREFIX : un fichier absent
    // laisse ses routes hors de l'ensemble des cibles connues, et tout appel
    // frontend vers elles devient une fausse alerte — le genre de bruit qui
    // finit par faire désactiver un test. Constaté sur 3 fichiers le 26/11/2026.
    const absents = walk(MODULES, /\.routes\.ts$/)
      .map(fp => fp.slice(MODULES.length + 1).split(/[\\/]/).join('/'))
      .filter(rel => !(rel in PREFIX))
    expect(
      absents,
      'Fichier(s) de routes absents de PREFIX :\n' + absents.map(f => `  ${f}`).join('\n')
      + '\nAjoutez-y leur préfixe de montage (source de vérité : app.ts).\n',
    ).toEqual([])
  })

  it('aucun appel api.* du frontend ne pointe vers un endpoint inexistant', () => {
    const missing: string[] = []
    let resolved = 0, unresolved = 0
    const callRe = /\bapi\.(get|post|put|patch|delete)\(\s*([`'"])([^`'"]*)\2/g

    for (const fp of walk(WEB_SRC, /\.(ts|tsx)$/)) {
      const txt = readFileSync(fp, 'utf8')
      let m: RegExpExecArray | null
      while ((m = callRe.exec(txt))) {
        const method = m[1]!.toUpperCase()
        const raw = m[3]!
        const seg = resolveFrontPath(raw)
        if (!seg) { unresolved++; continue }
        resolved++
        if (!matches({ method, seg }, routes)) {
          missing.push(`${method} ${raw}  @ ${fp.slice(WEB_SRC.length + 1).replace(/\\/g, '/')}`)
        }
      }
    }

    // Diagnostic lisible en cas d'échec.
    const report = `Appels résolus: ${resolved}, non résolus (dynamiques): ${unresolved}, sans endpoint: ${missing.length}\n` +
      missing.map(s => '  ✗ ' + s).join('\n')
    expect(missing, report).toEqual([])
  })
})
