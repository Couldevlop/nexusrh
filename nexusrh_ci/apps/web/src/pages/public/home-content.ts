/**
 * Structure de la vitrine publique : domaines fonctionnels, modules, modes de
 * déploiement et FAQ. Le TEXTE est dans i18n (home.json, FR + EN) ; ce fichier
 * ne porte que les clés et leur ordre.
 *
 * Une seule source pour trois sorties :
 *   - le rendu React de la page d'accueil (HomePage) ;
 *   - le JSON-LD (FAQPage, featureList) du pré-rendu (src/prerender/entry.tsx) ;
 *   - llms.txt et llms-full.txt (mêmes textes, aucune divergence possible).
 *
 * Règle éditoriale : chaque module annoncé correspond à du code présent dans le
 * dépôt. `module` = clé du catalogue des modules activables par entreprise
 * (apps/api/src/services/tenant-modules.service.ts, MODULE_KEYS) — vérifiée par
 * home-page.test.tsx. `null` = fonction socle, toujours présente (dossiers
 * salariés, espace salarié, journal d'audit…).
 */

import {
  Search, Handshake, FileSignature, Wallet, Palmtree, GraduationCap, TrendingUp, Repeat, DoorOpen,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

/** Clé du catalogue des modules activables (miroir de MODULE_KEYS côté API). */
export type CatalogModuleKey =
  | 'contracts' | 'payroll' | 'absences' | 'expenses' | 'recruitment' | 'onboarding' | 'training'
  | 'careers' | 'cnps' | 'mobile_money' | 'reporting' | 'integrations' | 'ai' | 'org_chart'
  | 'discipline' | 'offboarding' | 'climate' | 'succession' | 'competencies' | 'calibration'
  | 'mobility' | 'classification' | 'signature' | 'security' | 'sage' | 'dg_view' | 'attendance'
  | 'interview_sim' | 'employer_brand' | 'accounting'

export interface HomeModule {
  /** Clé i18n : home.domains.<domaine>.modules.<key>.{title,text} */
  key: string
  module: CatalogModuleKey | null
}

export interface HomeDomain {
  /** Clé i18n : home.domains.<key>.title */
  key: string
  modules: HomeModule[]
}

export const HOME_DOMAINS: HomeDomain[] = [
  {
    key: 'people',
    modules: [
      { key: 'records',     module: null },
      { key: 'contracts',   module: 'contracts' },
      { key: 'orgChart',    module: 'org_chart' },
      { key: 'discipline',  module: 'discipline' },
      { key: 'offboarding', module: 'offboarding' },
      { key: 'dg',          module: 'dg_view' },
    ],
  },
  {
    key: 'payroll',
    modules: [
      { key: 'engine',       module: 'payroll' },
      { key: 'declarations', module: 'cnps' },
      { key: 'mobileMoney',  module: 'mobile_money' },
      { key: 'bank',         module: 'payroll' },
      { key: 'sage',         module: 'sage' },
      { key: 'expenses',     module: 'expenses' },
    ],
  },
  {
    key: 'time',
    modules: [
      { key: 'leave',          module: 'absences' },
      { key: 'attendance',     module: 'attendance' },
      { key: 'attendancePay',  module: 'attendance' },
    ],
  },
  {
    key: 'talent',
    modules: [
      { key: 'recruitment',  module: 'recruitment' },
      { key: 'agency',       module: null },
      { key: 'competencies', module: 'competencies' },
      { key: 'calibration',  module: 'calibration' },
      { key: 'succession',   module: 'succession' },
      { key: 'mobility',     module: 'mobility' },
      { key: 'training',     module: 'training' },
    ],
  },
  {
    key: 'experience',
    modules: [
      { key: 'selfService',   module: null },
      { key: 'onboarding',    module: 'onboarding' },
      { key: 'climate',       module: 'climate' },
      { key: 'employerBrand', module: 'employer_brand' },
      { key: 'interviewSim',  module: 'interview_sim' },
      { key: 'assistant',     module: 'ai' },
    ],
  },
  {
    key: 'security',
    modules: [
      { key: 'sso',            module: 'security' },
      { key: 'siem',           module: 'security' },
      { key: 'signature',      module: 'signature' },
      { key: 'classification', module: 'classification' },
      { key: 'integrations',   module: 'integrations' },
      { key: 'audit',          module: null },
    ],
  },
]

/** Lignes du tableau comparatif SaaS / on-premise (home.deploy.rows.<key>). */
export const DEPLOY_ROWS = ['hosting', 'data', 'updates', 'start', 'access', 'fit'] as const
/** Points de chaque mode (home.deploy.<mode>.<point>). */
export const DEPLOY_POINTS = {
  saas: ['p1', 'p2', 'p3', 'p4'],
  onprem: ['p1', 'p2', 'p3', 'p4', 'p5'],
} as const

/** FAQ visible de la vitrine (home.faq.items.<key>.{q,a}) — publiée aussi en FAQPage. */
export const HOME_FAQ = [
  'modes', 'hosting', 'compliance', 'mobileMoney', 'migration',
  'groups', 'coverage', 'languages', 'trial', 'support',
] as const

/** Ancres de la page d'accueil (navigation, llms.txt). */
export const HOME_ANCHORS = {
  modules: 'modules',
  deploy: 'deploiement',
  security: 'securite',
  trust: 'confiance',
  faq: 'faq',
  demo: 'demo',
  cycle: 'cycle',
  problems: 'problemes',
  reasons: 'avantages',
  offers: 'offres',
} as const

/** Un numéro : affichage lisible + format E.164 (liens tel:, JSON-LD). */
export interface Phone { display: string; e164: string }

/**
 * Coordonnées de l'éditeur (CLAUDE.md § Contacts, numéros mis à jour sur
 * consigne du porteur le 04/11/2026). Ordre d'affichage : CI, CI, France.
 */
export const PHONES: readonly Phone[] = [
  { display: '+225 07 09 33 42 38', e164: '+2250709334238' },
  { display: '+225 07 49 43 92 03', e164: '+2250749439203' },
  { display: '+33 6 19 24 53 29',   e164: '+33619245329' },
]

export const PUBLISHER = {
  name: 'OpenLab Consulting',
  url: 'https://www.openlabconsulting.com',
  // Adresse UNIQUE : infos@openlabconsulting.com et support@nexusrh-ci.com
  // n'ont jamais existe comme boites aux lettres. Elles etaient publiees sur la
  // vitrine, dans le JSON-LD et au pied de chaque e-mail envoye aux clients.
  email: 'waopron@openlabconsulting.com',
  whatsappDisplay: '+225 07 49 43 92 03',
  whatsapp: 'https://wa.me/2250749439203',
} as const

/** Nombre de modules du catalogue activable (MODULE_KEYS.length côté API) — vérifié par test. */
export const CATALOG_MODULE_COUNT = 30

/**
 * Démonstration du double plafond CNPS (section « proof » de la vitrine) :
 * salaire brut de 2 000 000 FCFA, 1 part. Chiffres comparés au pack CIV-2024
 * de l'API (plafonds, taux, barème ITS, arrondi au franc inférieur) par
 * seo/seo-content.test.ts : un pack modifié sans report ici fait échouer la CI.
 * `key` = clé i18n home.proof.rows.<key> ; `note` = clé de la note éventuelle.
 */
export const PROOF_CNPS = {
  gross: 2_000_000,
  /** Plafond mensuel CNPS retraite affiché par le compteur des chiffres clés. */
  retirementCeiling: 3_375_000,
  rows: [
    { code: '2000', key: 'retirement', note: 'retirementNote', base: '2 000 000', rate: '6,3 %',  amount: '126 000' },
    { code: '3300', key: 'accident',   note: 'accidentNote',   base: '75 000',    rate: '2,0 %',  amount: '1 500' },
    { code: '3100', key: 'family',     note: null,             base: '75 000',    rate: '5,0 %',  amount: '3 750' },
    { code: '2100', key: 'its',        note: null,             base: '2 000 000', rate: '0→24 %', amount: '432 000' },
  ],
} as const

/**
 * Bulletin d'exemple des blocs animés (bulletin à l'écran « Trois raisons »,
 * comparateur avant / après) : brut 450 000 FCFA, célibataire sans enfant (1 part).
 * Chiffres comparés au pack CIV-2024 de l'API par seo/seo-content.test.ts :
 * retraite = 6,3 % sous le plafond retraite, ITS = barème 2024 sur 100 % du brut
 * moins la RICF, CMU part salarié = 500. Net = brut − retraite − ITS − CMU.
 */
export const PAYSLIP_EXAMPLE = {
  gross: 450_000,
  parts: 1,
  retirement: 28_350,
  its: 70_500,
  cmu: 500,
  net: 350_650,
} as const

/**
 * Côté « faux » du comparateur : l'ancien plafond AT/PF appliqué à la cotisation
 * RETRAITE (4 410 au lieu de 28 350) et l'abattement ITS de 15 % supprimé au
 * 01/01/2024. Aucun net chiffré n'est affiché de ce côté.
 */
export const PAYSLIP_PITFALLS = {
  atPfOldCeiling: 70_000,
  wrongRetirement: 4_410,
  removedItsAllowance: 0.15,
} as const

/** Modules transverses de l'anneau extérieur (home.lifecycle.ringModules.<key>). */
export const RING_MODULES = [
  'cnps', 'mobileMoney', 'ai', 'signature', 'attendance', 'expenses', 'climate', 'orgChart',
  'reporting', 'competencies', 'succession', 'discipline', 'classification', 'employerBrand',
  'habilitations',
] as const

export type RingModuleKey = typeof RING_MODULES[number]

export interface LifecycleStage {
  /** Clé i18n : home.lifecycle.stages.<key>.{label,title,text,points.p1..p3} */
  key: string
  icon: LucideIcon
  /** Modules de l'anneau extérieur qui s'allument pendant l'étape. */
  uses: readonly RingModuleKey[]
}

/** Les 9 étapes de l'anneau intérieur, dans l'ordre du cycle de vie. */
export const LIFECYCLE_STAGES = [
  { key: 'recruitment', icon: Search,        uses: ['ai', 'employerBrand'] },
  { key: 'onboarding',  icon: Handshake,     uses: ['orgChart', 'signature'] },
  { key: 'contract',    icon: FileSignature, uses: ['signature', 'classification'] },
  { key: 'payroll',     icon: Wallet,        uses: ['cnps', 'mobileMoney', 'attendance'] },
  { key: 'leave',       icon: Palmtree,      uses: ['attendance', 'expenses'] },
  { key: 'training',    icon: GraduationCap, uses: ['competencies', 'reporting'] },
  { key: 'review',      icon: TrendingUp,    uses: ['competencies', 'succession', 'climate'] },
  { key: 'mobility',    icon: Repeat,        uses: ['competencies', 'ai'] },
  { key: 'exit',        icon: DoorOpen,      uses: ['discipline', 'signature', 'reporting'] },
] as const satisfies readonly LifecycleStage[]
