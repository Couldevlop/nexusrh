/**
 * Jeu de données « parcours de recrutement complet » — de l'offre publiée au
 * collaborateur intégré.
 *
 * Contrairement aux seeds historiques (quelques candidatures isolées, sans
 * décision de pré-tri, donc INVISIBLES dans le pipeline qui n'affiche que les
 * dossiers tranchés par un humain), ce jeu produit une chaîne cohérente :
 *
 *   offre (fiche APEC + critères de pré-tri)
 *     → candidatures (extraction IA, verdict calculé par le VRAI moteur de pré-tri)
 *     → décision humaine (gardé / écarté) + historique daté des étapes
 *     → proposition de contrat (VRAI générateur + VRAI PDF, versions)
 *     → embauche (VRAI service hireApplication : fiche salarié, contrat versé
 *       au dossier, parcours d'intégration)
 *     → contrat au registre + demande de signature électronique
 *     → étapes d'onboarding avancées selon l'ancienneté de l'arrivée.
 *
 * Données 100 % fictives (noms générés, e-mails en @example.com — domaine
 * réservé RFC 2606, aucun envoi possible vers un tiers réel).
 * Déterministe (PRNG à graine) : deux exécutions donnent le même jeu, ce qui
 * rend les captures de démonstration reproductibles.
 * Idempotent : ne fait rien si le jeu est déjà présent dans le schéma.
 */
import type { Pool } from 'pg'
import { ensureTenantSchema } from '../utils/schema-migrations.js'
import { ensureRecruitmentSchemaMigrated } from './provisioning.js'
import { evaluateScreening, type ScreeningCriteria } from '../services/recruitment-screening.service.js'
import { generateHRDocument } from '../services/hr-document-generator.service.js'
import { renderHrDocumentPdf } from '../modules/recruitment/hr-document-pdf.js'
import {
  loadContractEmployer, saveContractProposal, proposalFileName,
} from '../modules/recruitment/contract-proposal.service.js'
import { hireApplication } from '../modules/recruitment/hire.service.js'
import { seedHireManager } from './seed-hierarchy.js'
import { refreshJourneyStatus } from '../services/onboarding.service.js'

// ── Aléa déterministe ───────────────────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

class Rng {
  private next: () => number
  constructor(seed: number) { this.next = mulberry32(seed) }
  float(): number { return this.next() }
  int(min: number, max: number): number { return Math.floor(this.next() * (max - min + 1)) + min }
  pick<T>(arr: readonly T[]): T { return arr[Math.floor(this.next() * arr.length)]! }
  chance(p: number): boolean { return this.next() < p }
  sample<T>(arr: readonly T[], n: number): T[] {
    const copy = [...arr]
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1))
      ;[copy[i], copy[j]] = [copy[j]!, copy[i]!]
    }
    return copy.slice(0, Math.max(0, Math.min(n, copy.length)))
  }
}

// ── Identités fictives ──────────────────────────────────────────────────────

const FIRST_F = [
  'Aïcha', 'Adjoua', 'Akissi', 'Affoué', 'Amenan', 'Aya', 'Bintou', 'Christelle', 'Danielle', 'Djeneba',
  'Estelle', 'Fatoumata', 'Grâce', 'Henriette', 'Inès', 'Josiane', 'Kadidja', 'Laetitia', 'Mariam', 'Nadège',
  'Nina', 'Odile', 'Prisca', 'Rokia', 'Salimata', 'Sandrine', 'Tatiana', 'Viviane', 'Yasmine', 'Zénab',
] as const
const FIRST_M = [
  'Abdoulaye', 'Adama', 'Alassane', 'Arnaud', 'Bakary', 'Brice', 'Cédric', 'Désiré', 'Didier', 'Emmanuel',
  'Fabrice', 'Franck', 'Guy-Roland', 'Hermann', 'Ibrahim', 'Jean-Marc', 'Junior', 'Kader', 'Landry', 'Lassina',
  'Moussa', 'Noël', 'Olivier', 'Patrick', 'Rodrigue', 'Serge', 'Souleymane', 'Thierry', 'Wilfried', 'Yannick',
] as const
const LAST = [
  'Aka', 'Amani', 'Assi', 'Bamba', 'Beugré', 'Brou', 'Camara', 'Cissé', 'Coulibaly', 'Dagnogo',
  'Diabaté', 'Diomandé', 'Dosso', 'Ehui', 'Fofana', 'Gnagne', 'Gnahoré', 'Kacou', 'Kanga', 'Koffi',
  'Konaté', 'Koné', 'Kouadio', 'Kouakou', 'Kouamé', 'Kra', 'Méité', 'N\'Dri', 'N\'Guessan', 'Ouattara',
  'Sanogo', 'Silué', 'Soro', 'Tanoh', 'Touré', 'Traoré', 'Yao', 'Yapi', 'Zadi', 'Zoro',
] as const

/** Partie locale d'e-mail ASCII (sans accents ni apostrophes). */
function emailPart(v: string): string {
  return v.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

// ── Référentiel des offres ──────────────────────────────────────────────────

type ContractKind = 'cdi' | 'cdd' | 'stage'

interface JobSeed {
  title: string
  dept: string
  contract: ContractKind
  salary: [number, number]
  jobLevel: 'employe_technicien' | 'agent_maitrise' | 'cadre' | 'cadre_dirigeant'
  experience: 'debutant_accepte' | 'min_1_an' | '1_3_ans' | '3_7_ans' | 'min_7_ans'
  education: 'bac' | 'bac_2' | 'bac_3' | 'bac_5'
  workMode: 'on_site' | 'hybrid' | 'remote'
  visibility: 'external' | 'internal' | 'both'
  status: 'open' | 'paused' | 'closed'
  location: string
  publishedDaysAgo: number
  volume: number
  hires: number
  offers: number
  skills: readonly string[]
  criteria: ScreeningCriteria
  mission: string
  profile: string
  questions: readonly string[]
}

const JOBS: readonly JobSeed[] = [
  {
    title: 'Responsable commercial grands comptes', dept: 'Commercial', contract: 'cdi',
    salary: [850_000, 1_200_000], jobLevel: 'cadre', experience: '3_7_ans', education: 'bac_5',
    workMode: 'hybrid', visibility: 'external', status: 'open', location: 'Abidjan — Plateau',
    publishedDaysAgo: 78, volume: 34, hires: 2, offers: 1,
    skills: ['Négociation', 'Prospection B2B', 'CRM', 'Grands comptes', 'Anglais', 'Management d\'équipe', 'Reporting'],
    criteria: { minExperienceYears: 4, requiredSkills: ['Négociation'], maxExpectedSalary: 1_400_000, minDiploma: 'bac+4', autoRejectBelowScore: 45, knockoutEnabled: true },
    mission: 'Développer le portefeuille des enseignes de la grande distribution et piloter 4 commerciaux.',
    profile: 'Bac+5 commerce, 5 ans de vente B2B, négociateur aguerri.',
    questions: ['Racontez une négociation annuelle que vous avez retournée.', 'Comment structurez-vous un plan de compte ?', 'Quel indicateur suivez-vous chaque lundi ?'],
  },
  {
    title: 'Chef de quai logistique', dept: 'Logistique', contract: 'cdi',
    salary: [380_000, 480_000], jobLevel: 'agent_maitrise', experience: '1_3_ans', education: 'bac_2',
    workMode: 'on_site', visibility: 'both', status: 'open', location: 'Abidjan — Yopougon',
    publishedDaysAgo: 64, volume: 30, hires: 2, offers: 1,
    skills: ['Gestion de quai', 'CACES', 'WMS', 'Encadrement', 'Sécurité', 'Inventaire'],
    criteria: { minExperienceYears: 2, requiredSkills: ['Gestion de quai'], allowedLocations: ['Abidjan', 'Bingerville', 'Anyama'], autoRejectBelowScore: 40, knockoutEnabled: true },
    mission: 'Organiser la réception et l\'expédition de 40 camions/jour sur l\'entrepôt central.',
    profile: 'BTS logistique, expérience de chef d\'équipe, rigueur sécurité.',
    questions: ['Comment gérez-vous un retard de 3 camions en heure de pointe ?', 'Quelle est votre routine sécurité en début de poste ?'],
  },
  {
    title: 'Comptable fournisseurs', dept: 'Finance', contract: 'cdi',
    salary: [420_000, 550_000], jobLevel: 'agent_maitrise', experience: '1_3_ans', education: 'bac_3',
    workMode: 'on_site', visibility: 'external', status: 'open', location: 'Abidjan — Plateau',
    publishedDaysAgo: 55, volume: 26, hires: 1, offers: 1,
    skills: ['SYSCOHADA', 'Sage', 'Rapprochement bancaire', 'Excel', 'Fiscalité CI', 'Clôture mensuelle'],
    criteria: { minExperienceYears: 2, requiredSkills: ['SYSCOHADA'], minDiploma: 'bac+2', autoRejectBelowScore: 45, knockoutEnabled: true },
    mission: 'Tenir la comptabilité fournisseurs (1 200 factures/mois) et préparer les clôtures.',
    profile: 'Licence comptabilité, SYSCOHADA révisé, maîtrise de Sage.',
    questions: ['Comment traitez-vous une facture sans bon de commande ?', 'Votre méthode de rapprochement en fin de mois ?'],
  },
  {
    title: 'Développeur full-stack', dept: 'Informatique', contract: 'cdi',
    salary: [700_000, 1_000_000], jobLevel: 'cadre', experience: '3_7_ans', education: 'bac_5',
    workMode: 'remote', visibility: 'external', status: 'open', location: 'Abidjan — Cocody',
    publishedDaysAgo: 47, volume: 28, hires: 1, offers: 1,
    skills: ['TypeScript', 'React', 'Node.js', 'PostgreSQL', 'Docker', 'Tests automatisés', 'Anglais'],
    criteria: { minExperienceYears: 3, requiredSkills: ['TypeScript'], preferredSkills: ['PostgreSQL'], autoRejectBelowScore: 50, knockoutEnabled: true },
    mission: 'Faire évoluer le portail clients et l\'application des commerciaux terrain.',
    profile: 'Ingénieur, 3 ans minimum sur une stack TypeScript en production.',
    questions: ['Décrivez un incident de production que vous avez résolu.', 'Comment testez-vous une API ?', 'Quand refusez-vous une fonctionnalité ?'],
  },
  {
    title: 'Chargé(e) de recrutement', dept: 'Ressources Humaines', contract: 'cdd',
    salary: [450_000, 600_000], jobLevel: 'agent_maitrise', experience: '1_3_ans', education: 'bac_3',
    workMode: 'hybrid', visibility: 'external', status: 'open', location: 'Abidjan — Marcory',
    publishedDaysAgo: 41, volume: 24, hires: 1, offers: 1,
    skills: ['Sourcing', 'Entretien structuré', 'Droit du travail CI', 'Marque employeur', 'ATS'],
    criteria: { minExperienceYears: 1, requiredSkills: ['Sourcing'], autoRejectBelowScore: 40, knockoutEnabled: true },
    mission: 'Piloter 30 recrutements par an, du sourcing à l\'intégration.',
    profile: 'Licence RH, première expérience en cabinet ou en entreprise.',
    questions: ['Comment évaluez-vous un candidat sans biais ?', 'Votre meilleur canal de sourcing à Abidjan ?'],
  },
  {
    title: 'Commercial terrain — Yamoussoukro', dept: 'Commercial', contract: 'cdi',
    salary: [250_000, 350_000], jobLevel: 'employe_technicien', experience: 'min_1_an', education: 'bac',
    workMode: 'on_site', visibility: 'external', status: 'open', location: 'Yamoussoukro',
    publishedDaysAgo: 36, volume: 32, hires: 2, offers: 1,
    skills: ['Vente terrain', 'Permis B', 'Merchandising', 'Encaissement', 'Dioula'],
    criteria: { requiredSkills: ['Vente terrain'], allowedLocations: ['Yamoussoukro', 'Bouaflé', 'Toumodi'], autoRejectBelowScore: 35, knockoutEnabled: true },
    mission: 'Animer 120 points de vente sur la zone Centre et développer le référencement.',
    profile: 'Bac, permis B, une première expérience de la vente terrain.',
    questions: ['Comment gagnez-vous un nouveau point de vente ?', 'Racontez une journée type de tournée.'],
  },
  {
    title: 'Contrôleur de gestion', dept: 'Finance', contract: 'cdi',
    salary: [900_000, 1_300_000], jobLevel: 'cadre', experience: '3_7_ans', education: 'bac_5',
    workMode: 'hybrid', visibility: 'both', status: 'open', location: 'Abidjan — Plateau',
    publishedDaysAgo: 30, volume: 18, hires: 1, offers: 1,
    skills: ['Contrôle de gestion', 'Power BI', 'Budget', 'Excel', 'SYSCOHADA', 'Anglais'],
    criteria: { minExperienceYears: 3, requiredSkills: ['Budget'], minDiploma: 'bac+5', autoRejectBelowScore: 50, knockoutEnabled: true },
    mission: 'Construire le budget, le reporting mensuel et les analyses de marge par enseigne.',
    profile: 'Master finance ou école de commerce, 3 ans en contrôle de gestion.',
    questions: ['Quel écart budgétaire vous a le plus appris ?', 'Comment présentez-vous un chiffre à un DG pressé ?'],
  },
  {
    title: 'Magasinier cariste', dept: 'Logistique', contract: 'cdd',
    salary: [150_000, 190_000], jobLevel: 'employe_technicien', experience: 'debutant_accepte', education: 'bac',
    workMode: 'on_site', visibility: 'external', status: 'open', location: 'Abidjan — Vridi',
    publishedDaysAgo: 22, volume: 28, hires: 2, offers: 1,
    skills: ['CACES', 'Préparation de commandes', 'Inventaire', 'Sécurité', 'Lecture de bons'],
    criteria: { requiredSkills: ['CACES'], allowedLocations: ['Abidjan'], autoRejectBelowScore: 30, knockoutEnabled: true },
    mission: 'Préparer les commandes magasins et tenir les stocks de l\'entrepôt de Vridi.',
    profile: 'CACES à jour, sens de la sécurité, ponctualité.',
    questions: ['Comment vérifiez-vous une palette avant chargement ?'],
  },
  {
    title: 'Assistant(e) marketing digital', dept: 'Marketing', contract: 'stage',
    salary: [100_000, 150_000], jobLevel: 'employe_technicien', experience: 'debutant_accepte', education: 'bac_3',
    workMode: 'hybrid', visibility: 'external', status: 'open', location: 'Abidjan — Cocody',
    publishedDaysAgo: 15, volume: 22, hires: 0, offers: 0,
    skills: ['Réseaux sociaux', 'Canva', 'Rédaction', 'Analytics', 'Photographie'],
    criteria: { requiredSkills: ['Réseaux sociaux'], autoRejectBelowScore: 30, knockoutEnabled: true },
    mission: 'Animer les réseaux sociaux de l\'enseigne et les campagnes promotionnelles.',
    profile: 'Licence communication, créatif(ve), à l\'aise avec les outils digitaux.',
    questions: ['Montrez-nous une publication dont vous êtes fier(e).'],
  },
  {
    title: 'Responsable des ressources humaines', dept: 'Ressources Humaines', contract: 'cdi',
    salary: [1_300_000, 1_800_000], jobLevel: 'cadre_dirigeant', experience: 'min_7_ans', education: 'bac_5',
    workMode: 'on_site', visibility: 'internal', status: 'paused', location: 'Abidjan — Plateau',
    publishedDaysAgo: 12, volume: 9, hires: 0, offers: 0,
    skills: ['Relations sociales', 'Paie CI', 'CNPS', 'Droit du travail CI', 'Management d\'équipe'],
    criteria: { minExperienceYears: 7, requiredSkills: ['Droit du travail CI'], minDiploma: 'bac+5', autoRejectBelowScore: 55, knockoutEnabled: true },
    mission: 'Diriger la fonction RH (420 collaborateurs), le dialogue social et la paie.',
    profile: 'Master RH, 8 ans d\'expérience dont 3 en management d\'équipe RH.',
    questions: ['Votre approche d\'une négociation avec les délégués du personnel ?'],
  },
  {
    title: 'Technicien de maintenance froid', dept: 'Logistique', contract: 'cdi',
    salary: [300_000, 400_000], jobLevel: 'employe_technicien', experience: '1_3_ans', education: 'bac_2',
    workMode: 'on_site', visibility: 'external', status: 'open', location: 'Abidjan — Koumassi',
    publishedDaysAgo: 8, volume: 16, hires: 0, offers: 0,
    skills: ['Froid industriel', 'Électricité', 'Maintenance préventive', 'Habilitation électrique'],
    criteria: { minExperienceYears: 1, requiredSkills: ['Froid industriel'], autoRejectBelowScore: 35, knockoutEnabled: true },
    mission: 'Assurer la maintenance des chambres froides et des vitrines réfrigérées.',
    profile: 'BTS froid et climatisation, habilitation électrique.',
    questions: ['Quelle panne de chambre froide avez-vous déjà diagnostiquée ?'],
  },
  {
    title: 'Caissier(ère) principal(e)', dept: 'Commercial', contract: 'cdd',
    salary: [180_000, 220_000], jobLevel: 'employe_technicien', experience: 'min_1_an', education: 'bac',
    workMode: 'on_site', visibility: 'external', status: 'closed', location: 'Abidjan — Treichville',
    publishedDaysAgo: 95, volume: 20, hires: 1, offers: 0,
    skills: ['Encaissement', 'Gestion de caisse', 'Relation client', 'Mobile Money'],
    criteria: { requiredSkills: ['Encaissement'], autoRejectBelowScore: 30, knockoutEnabled: true },
    mission: 'Superviser les caisses du magasin de Treichville et les clôtures journalières.',
    profile: 'Bac, expérience de caisse, rigueur et intégrité.',
    questions: ['Comment réagissez-vous à un écart de caisse ?'],
  },
]

const DEPT_CODES: Record<string, string> = {
  Direction: 'DIR', 'Ressources Humaines': 'RH', Commercial: 'COM', Logistique: 'LOG',
  Finance: 'FIN', Informatique: 'IT', Marketing: 'MKT',
}

const LOCATIONS_BY_JOB = (job: JobSeed): string[] => {
  if (job.location.startsWith('Yamoussoukro')) return ['Yamoussoukro', 'Yamoussoukro', 'Yamoussoukro', 'Bouaflé', 'Toumodi', 'Bouaké']
  return ['Abidjan', 'Abidjan', 'Abidjan', 'Abidjan', 'Abidjan', 'Bingerville', 'Anyama', 'Bouaké']
}

const DIPLOMA_BY_EDU: Record<JobSeed['education'], string[]> = {
  bac: ['bac', 'bac', 'bac', 'bac+2', 'bac+2', 'bepc'],
  bac_2: ['bac+2', 'bac+2', 'bac+2', 'bac+3', 'bac+3', 'bac'],
  bac_3: ['bac+3', 'bac+3', 'bac+3', 'bac+5', 'bac+4', 'bac+2'],
  bac_5: ['bac+5', 'bac+5', 'bac+5', 'bac+5', 'bac+4', 'bac+3'],
}

const CONTRACT_TYPE_LABEL: Record<ContractKind, string> = { cdi: 'cdi', cdd: 'cdd', stage: 'stage' }

const ONBOARDING_TEMPLATES = [
  {
    name: 'Parcours d\'intégration standard', seniority: 'any', keywords: null, isDefault: true,
    description: 'Pré-boarding, jour J, première semaine, premier mois, fin de période d\'essai.',
    steps: [
      ['Envoi du livret d\'accueil et des accès', 'Livret, plan d\'accès, contacts utiles, horaires.', 'before_start', 'hr', -5],
      ['Création du compte et du poste de travail', 'Messagerie, accès NexusRH, matériel prêt le jour J.', 'before_start', 'it', -2],
      ['Accueil par le manager et visite du site', 'Présentation de l\'équipe et des locaux.', 'day_one', 'manager', 0],
      ['Signature du règlement intérieur', 'Lecture et signature, remise de la charte informatique.', 'day_one', 'hr', 0],
      ['Désignation d\'un parrain', 'Un collègue référent pour les questions du quotidien.', 'first_week', 'buddy', 2],
      ['Formation sécurité et procédures', 'Consignes de sécurité, gestes et procédures internes.', 'first_week', 'manager', 3],
      ['Point d\'étonnement à 30 jours', 'Ce qui surprend, ce qui manque, ce qui marche.', 'first_month', 'hr', 30],
      ['Objectifs de la période d\'essai', 'Fixation des objectifs mesurables avec le N+1.', 'first_month', 'manager', 14],
      ['Bilan de fin de période d\'essai', 'Entretien de confirmation et plan de développement.', 'probation_end', 'hr', 85],
    ],
  },
  {
    name: 'Intégration force de vente & terrain', seniority: 'any',
    keywords: 'commercial, caissier, magasinier, cariste, technicien, chef de quai', isDefault: false,
    description: 'Parcours métier : tournée en binôme, produits, sécurité entrepôt.',
    steps: [
      ['Remise de la tenue et du badge', 'Tenue, badge d\'accès, équipements de protection.', 'before_start', 'hr', -3],
      ['Accueil sur site par le chef d\'équipe', 'Présentation de l\'équipe et des consignes.', 'day_one', 'manager', 0],
      ['Formation produits et procédures', 'Gamme, tarifs, procédures d\'encaissement ou de stock.', 'first_week', 'manager', 2],
      ['Tournée ou poste en binôme', '3 jours en binôme avec un titulaire expérimenté.', 'first_week', 'buddy', 3],
      ['Formation sécurité entrepôt', 'Circulation, CACES, gestes et postures.', 'first_week', 'manager', 4],
      ['Premier objectif individuel', 'Objectif chiffré et suivi hebdomadaire.', 'first_month', 'manager', 15],
      ['Bilan de période d\'essai', 'Entretien de confirmation avec le manager et les RH.', 'probation_end', 'hr', 60],
    ],
  },
  {
    name: 'Intégration cadre & management', seniority: 'cadre',
    keywords: 'responsable, contrôleur, développeur, chef, directeur', isDefault: false,
    description: 'Immersion direction, feuille de route 30/60/90, bilan d\'essai renforcé.',
    steps: [
      ['Préparation du dossier cadre', 'Contrat cadre, téléphone et ordinateur de fonction.', 'before_start', 'hr', -7],
      ['Rendez-vous avec la Direction générale', 'Stratégie, priorités de l\'année, attentes.', 'day_one', 'manager', 0],
      ['Tour des directions', 'Rencontre de chaque directeur : enjeux et interfaces.', 'first_week', 'manager', 4],
      ['Feuille de route à 90 jours', 'Construire et présenter son plan 30/60/90.', 'first_month', 'employee', 21],
      ['Point d\'étape à 45 jours', 'Revue de la feuille de route avec le N+1.', 'first_month', 'manager', 45],
      ['Bilan de période d\'essai cadre', 'Entretien de confirmation (3 mois, renouvelable).', 'probation_end', 'hr', 85],
    ],
  },
] as const

// ── Utilitaires de dates ────────────────────────────────────────────────────

const DAY = 86_400_000
const daysAgo = (n: number, hour = 9): Date => {
  const d = new Date(Date.now() - n * DAY)
  d.setHours(hour, (n * 7) % 60, 0, 0)
  return d
}
const isoDate = (d: Date): string => d.toISOString().slice(0, 10)

// ── Résultat ────────────────────────────────────────────────────────────────

export interface RecruitmentJourneyStats {
  skipped: boolean
  jobs: number
  applications: number
  pendingReview: number
  inPipeline: number
  rejected: number
  proposals: number
  hires: number
  signatures: number
  onboardingJourneys: number
}

export interface RecruitmentJourneyOptions {
  /** Graine du jeu (même graine = mêmes données). */
  seed?: number
  /** Multiplie le volume de candidatures par offre (1 = ~280). */
  volumeFactor?: number
  /** Journal de progression (console par défaut : silencieux). */
  log?: (msg: string) => void
}

/**
 * Peuple un schéma tenant avec le parcours complet offre → onboarding.
 * Exige un utilisateur admin dans le tenant (auteur des actes RH).
 */
export async function seedRecruitmentJourney(
  pool: Pool,
  schema: string,
  opts: RecruitmentJourneyOptions = {},
): Promise<RecruitmentJourneyStats> {
  const log = opts.log ?? (() => undefined)
  const rng = new Rng(opts.seed ?? 20_261_212)
  const factor = opts.volumeFactor ?? 1
  const s = `"${schema}"`
  const stats: RecruitmentJourneyStats = {
    skipped: false, jobs: 0, applications: 0, pendingReview: 0, inPipeline: 0,
    rejected: 0, proposals: 0, hires: 0, signatures: 0, onboardingJourneys: 0,
  }

  // Colonnes APEC, pré-tri, propositions, onboarding : migrations lazy.
  await ensureTenantSchema(schema)
  await ensureRecruitmentSchemaMigrated(schema)

  const slugPrefix = schema.replace(/^tenant_/, '').toUpperCase()
  const refOf = (i: number) => `${slugPrefix}-DEMO-${String(i + 1).padStart(3, '0')}`
  const already = await pool.query(`SELECT 1 FROM ${s}.recruitment_jobs WHERE reference = $1 LIMIT 1`, [refOf(0)])
  if (already.rows[0]) {
    log('jeu de recrutement déjà présent — ignoré')
    return { ...stats, skipped: true }
  }

  const admin = await pool.query<{ id: string; first_name: string | null; last_name: string | null; email: string }>(
    `SELECT id, first_name, last_name, email FROM ${s}.users WHERE role = 'admin' ORDER BY created_at LIMIT 1`,
  )
  const actor = admin.rows[0]
  if (!actor) throw new Error(`seedRecruitmentJourney : aucun admin dans ${schema}`)
  const actorName = [actor.first_name, actor.last_name].filter(Boolean).join(' ') || 'Direction des RH'

  // ── Départements ──
  const deptIds = new Map<string, string>()
  for (const name of [...new Set(JOBS.map(j => j.dept))]) {
    const found = await pool.query<{ id: string }>(`SELECT id FROM ${s}.departments WHERE lower(name) = lower($1) LIMIT 1`, [name])
    const code = new Map(Object.entries(DEPT_CODES)).get(name) ?? name.slice(0, 3).toUpperCase()
    deptIds.set(name, found.rows[0]?.id ?? (await pool.query<{ id: string }>(
      `INSERT INTO ${s}.departments (name, code) VALUES ($1, $2) RETURNING id`, [name, code],
    )).rows[0]!.id)
  }

  // ── Modèles d'onboarding (avant les embauches : le service choisit le meilleur) ──
  for (const tpl of ONBOARDING_TEMPLATES) {
    const exists = await pool.query(`SELECT 1 FROM ${s}.onboarding_templates WHERE name = $1`, [tpl.name])
    if (exists.rows[0]) continue
    const r = await pool.query<{ id: string }>(
      `INSERT INTO ${s}.onboarding_templates (name, description, seniority, job_keywords, is_default, is_active, created_by)
       VALUES ($1,$2,$3,$4,$5,true,$6) RETURNING id`,
      [tpl.name, tpl.description, tpl.seniority, tpl.keywords, tpl.isDefault, actor.id],
    )
    let order = 0
    for (const [title, description, phase, owner, offset] of tpl.steps) {
      await pool.query(
        `INSERT INTO ${s}.onboarding_template_steps
           (template_id, title, description, phase, owner_role, due_offset_days, sort_order, resources)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'[]')`,
        [r.rows[0]!.id, title, description, phase, owner, offset, order++],
      )
    }
  }

  const usedNames = new Set<string>()
  const newIdentity = (): { first: string; last: string; gender: 'F' | 'M' } => {
    for (;;) {
      const gender = rng.chance(0.5) ? 'F' : 'M'
      const first = rng.pick(gender === 'F' ? FIRST_F : FIRST_M)
      const last = rng.pick(LAST)
      const key = `${first} ${last}`
      if (!usedNames.has(key)) { usedNames.add(key); return { first, last, gender } }
    }
  }

  const hireQueue: Array<{ appId: string; job: JobSeed; first: string; last: string; salary: number; decidedDaysAgo: number }> = []
  const offerQueue: Array<{ appId: string; job: JobSeed; first: string; last: string; salary: number; decidedDaysAgo: number }> = []

  for (let ji = 0; ji < JOBS.length; ji++) {
    const job = JOBS[ji]!
    const published = daysAgo(job.publishedDaysAgo, 8)
    const jobRes = await pool.query<{ id: string }>(
      `INSERT INTO ${s}.recruitment_jobs
         (title, department_id, location, contract_type, salary_min, salary_max,
          description, requirements, status, published_at, closed_at, created_by, created_at,
          visibility, target_departments, target_job_levels, public_slug, reference,
          experience_level, job_level, sector, required_education, benefits, work_mode,
          start_date, recruitment_process, screening_criteria)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$10,$13,$14,$15,$16,$17,$18,$19,'commerce',$20,$21,$22,$23,$24,$25)
       RETURNING id`,
      [
        job.title, deptIds.get(job.dept) ?? null, job.location, CONTRACT_TYPE_LABEL[job.contract],
        job.salary[0], job.salary[1],
        `${job.mission}\n\nVous rejoignez une enseigne de distribution en forte croissance (12 magasins, 3 entrepôts).`,
        `${job.profile}\n\nCompétences : ${job.skills.join(', ')}.`,
        job.status, published,
        job.status === 'closed' ? daysAgo(Math.max(job.publishedDaysAgo - 45, 1)) : null,
        actor.id,
        job.visibility,
        job.visibility === 'external' ? [] : [deptIds.get(job.dept)].filter((d): d is string => !!d),
        job.visibility === 'external' ? [] : [job.jobLevel === 'cadre' || job.jobLevel === 'cadre_dirigeant' ? 'cadre' : 'agent_maitrise'],
        `${job.title}-${ji + 1}`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 80),
        refOf(ji),
        job.experience, job.jobLevel, job.education,
        job.jobLevel.startsWith('cadre')
          ? 'Mutuelle famille, véhicule de fonction, 13e mois, prime d\'objectifs'
          : 'Mutuelle, prime de transport, 13e mois, cantine',
        job.workMode,
        isoDate(new Date(Date.now() + 30 * DAY)),
        'Pré-tri des CV → entretien RH → entretien manager → mise en situation → proposition',
        JSON.stringify(job.criteria),
      ],
    )
    const jobId = jobRes.rows[0]!.id
    stats.jobs++

    // ── Candidatures ──
    const count = Math.max(4, Math.round(job.volume * factor))
    const span = Math.max(job.publishedDaysAgo - 1, 1)
    type Cand = { id: string; score: number; flagged: boolean; createdDaysAgo: number; first: string; last: string; expected: number }
    const cands: Cand[] = []
    for (let i = 0; i < count; i++) {
      const id = newIdentity()
      // Arrivées concentrées sur les premières semaines, traîne ensuite.
      const createdDaysAgo = Math.max(0, Math.round(job.publishedDaysAgo - span * Math.pow(rng.float(), 1.6)))
      const years = Math.max(0, Math.round((0.45 + rng.float() * 1.1) * ((job.criteria.minExperienceYears ?? 1) + 3)))
      const skillHit = rng.chance(0.9)
      const skills = rng.sample(job.skills, rng.int(2, Math.min(5, job.skills.length)))
      const required = job.criteria.requiredSkills ?? []
      const candSkills = skillHit ? [...new Set([...required, ...skills])] : skills.filter(k => !required.includes(k))
      const location = rng.pick(LOCATIONS_BY_JOB(job))
      const diploma = rng.pick(DIPLOMA_BY_EDU[job.education])
      const languages = rng.chance(0.4) ? ['Français', 'Anglais'] : ['Français']
      const expected = Math.round((job.salary[0] + rng.float() * (job.salary[1] - job.salary[0]) * 1.15) / 5000) * 5000
      const match = candSkills.filter(k => job.skills.includes(k)).length / job.skills.length
      let score = Math.max(18, Math.min(97, Math.round(35 + match * 45 + Math.min(years, 10) * 1.8 + rng.int(-10, 10))))
      const verdict = evaluateScreening(job.criteria, {
        yearsExperience: years, skills: candSkills, highestDiploma: diploma,
        location, languages, expectedSalary: expected,
      }, score)
      const flagged = verdict.decision === 'auto_reject'
      // Un critère obligatoire manquant pèse aussi sur l'adéquation affichée.
      if (flagged) score = Math.max(18, score - rng.int(18, 30))
      const rec = score >= 85 ? 'strong_yes' : score >= 70 ? 'yes' : score >= 55 ? 'maybe' : 'no'
      const gaps = verdict.failedRules.length > 0 ? verdict.failedRules.slice(0, 2) : (years < 2 ? ['Expérience encore courte'] : ['Mobilité à confirmer'])
      const created = daysAgo(createdDaysAgo, rng.int(7, 20))
      const email = `${emailPart(id.first)}.${emailPart(id.last)}${rng.int(1, 99)}@example.com`
      const r = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications
           (job_id, first_name, last_name, email, phone, cover_letter, stage, source,
            ai_score, ai_recommendation, ai_match_percentage, ai_summary, ai_strengths, ai_gaps,
            ai_red_flags, ai_interview_questions, ai_model_used, ai_analyzed_at,
            ai_years_experience, ai_skills, ai_diploma, ai_location, ai_languages,
            expected_salary, screening_verdict, screening_failed_rules, screened_at,
            created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'new',$7,$8,$9,$10,$11,$12,$13,'[]',$14,'mistral-small',$15,
                 $16,$17,$18,$19,$20,$21,$22,$23,$15,$15,$15)
         RETURNING id`,
        [
          jobId, id.first, id.last, email,
          `+225 07 ${rng.int(10, 99)} ${rng.int(10, 99)} ${rng.int(10, 99)} ${rng.int(10, 99)}`,
          `Madame, Monsieur, fort(e) de ${years} an(s) d'expérience, je souhaite rejoindre votre équipe en tant que ${job.title.toLowerCase()}.`,
          rng.pick(['careers_page', 'careers_page', 'careers_page', 'careers_page', 'sourced_ai', 'manual']),
          score, rec, Math.round(match * 100),
          score >= 70
            ? `Profil solide : ${years} an(s) d'expérience, ${candSkills.slice(0, 2).join(' et ')} maîtrisés.`
            : `Profil à étudier : ${years} an(s) d'expérience, adéquation partielle avec le poste.`,
          JSON.stringify(candSkills.slice(0, 3)),
          JSON.stringify(gaps),
          JSON.stringify(job.questions),
          created,
          years, JSON.stringify(candSkills), diploma, location, JSON.stringify(languages),
          expected, flagged ? 'flagged' : 'pass', JSON.stringify(verdict.failedRules),
        ],
      )
      cands.push({ id: r.rows[0]!.id, score, flagged, createdDaysAgo, first: id.first, last: id.last, expected })
      stats.applications++
    }

    // ── Décisions humaines + progression dans le pipeline ──
    // Les mieux classés avancent le plus loin ; les plus récents restent à trier.
    const ranked = [...cands].sort((a, b) => b.score - a.score)
    let hiresLeft = job.hires
    let offersLeft = job.offers
    for (const c of ranked) {
      const history: Array<[string | null, string, number]> = [[null, 'new', c.createdDaysAgo]]
      const decideIn = rng.int(1, 4)
      const decidedDaysAgo = c.createdDaysAgo - decideIn
      // Dossiers reçus il y a moins de 3 jours : file de revue du pré-tri.
      if (decidedDaysAgo < 1 || (job.status === 'paused' && rng.chance(0.5))) {
        await insertHistory(pool, s, c.id, history)
        stats.pendingReview++
        continue
      }
      const age = c.createdDaysAgo
      let finalStage: string
      let rejection: string | null = null
      let note: string | null = null
      if (c.flagged || c.score < 50) {
        finalStage = 'rejected'
        rejection = c.flagged ? 'rejected_auto_screening' : 'rejected_profile'
        note = c.flagged ? 'Critère obligatoire non rempli (pré-tri).' : 'Profil en deçà des attendus du poste.'
        history.push(['new', 'rejected', decidedDaysAgo])
      } else {
        // Chemin type, borné par l'ancienneté du dossier (≈ 5-8 jours par étape).
        const path = ['screening', 'interview', 'test', 'offer', 'hired']
        let reach: number
        if (hiresLeft > 0 && age >= 32) { reach = 4; hiresLeft-- }
        else if (offersLeft > 0 && age >= 20) { reach = 3; offersLeft-- }
        else {
          const maxByAge = Math.min(2, Math.floor((age - decideIn) / 7))
          reach = Math.max(0, Math.min(maxByAge, c.score >= 78 ? 2 : c.score >= 64 ? 1 : 0))
          if (reach >= 1 && rng.chance(0.25)) {
            // Sortie après entretien : motif structuré (candidat ou entreprise).
            rejection = rng.pick(['rejected_after_interview', 'declined_by_candidate_salary', 'declined_by_candidate_other_offer'])
            note = rejection === 'rejected_after_interview' ? 'Entretien manager non concluant.' : 'Le candidat a décliné.'
          }
        }
        let prev = 'new'
        let t = decidedDaysAgo
        const stepDays = reach >= 3 ? Math.max(3, Math.floor((decidedDaysAgo - 2) / (reach + 1))) : 6
        for (let k = 0; k <= reach; k++) {
          history.push([prev, path[k]!, Math.max(1, t)])
          prev = path[k]!
          t -= stepDays
        }
        finalStage = prev
        if (rejection) {
          history.push([prev, 'rejected', Math.max(0, t)])
          finalStage = 'rejected'
        }
      }
      const decidedAt = daysAgo(decidedDaysAgo, 11)
      // Un dossier « hired » passe par le VRAI service d'embauche (plus bas) :
      // ici on s'arrête à l'étape offre, l'embauche posera le reste.
      const stageNow = finalStage === 'hired' ? 'offer' : finalStage
      const histNow = finalStage === 'hired' ? history.slice(0, -1) : history
      await pool.query(
        `UPDATE ${s}.applications
            SET stage = $2, screening_decision = $3, screening_reason = $4,
                screening_decided_by = $5, screening_decided_at = $6,
                rejection_reason = $7, rejection_note = $8,
                updated_at = $9
          WHERE id = $1`,
        [
          c.id, stageNow,
          c.flagged ? 'dismissed' : 'kept',
          c.flagged ? 'Non conforme aux critères obligatoires de l\'offre.' : (finalStage === 'rejected' && rejection === 'rejected_profile' ? 'Écarté après lecture du CV.' : 'Profil retenu pour la suite du processus.'),
          actor.id, decidedAt, rejection, note,
          daysAgo(Math.max(0, histNow[histNow.length - 1]![2]), 15),
        ],
      )
      await insertHistory(pool, s, c.id, histNow)
      // Un rejet décidé par un humain nourrit l'apprentissage du scoring IA,
      // comme le fait la route de changement d'étape (pas l'auto-rejet du pré-tri).
      if (finalStage === 'rejected' && rejection !== 'rejected_auto_screening') {
        await insertDecision(pool, s, c.id, 'rejected', daysAgo(Math.max(0, histNow[histNow.length - 1]![2]), 15), actor.id)
      }
      if (finalStage === 'rejected') stats.rejected++
      else stats.inPipeline++
      const salary = Math.round(Math.min(Math.max(c.expected, job.salary[0]), job.salary[1]) / 5000) * 5000
      const lastT = history[history.length - 1]![2]
      if (finalStage === 'hired') hireQueue.push({ appId: c.id, job, first: c.first, last: c.last, salary, decidedDaysAgo: lastT })
      else if (finalStage === 'offer') offerQueue.push({ appId: c.id, job, first: c.first, last: c.last, salary, decidedDaysAgo: lastT })
    }
  }
  log(`${stats.jobs} offres, ${stats.applications} candidatures (${stats.pendingReview} à trier)`)

  // ── Propositions de contrat (vrai générateur + vrai PDF) ──
  // Le jeu contient des propositions : l'option tenant qui les rend visibles
  // (bouton « Contrat » du pipeline, désactivé par défaut) est activée, sans
  // quoi l'écran contredirait les données.
  await pool.query(`UPDATE platform.tenants SET contract_generation_enabled = true WHERE schema_name = $1`, [schema])
  const employer = await loadContractEmployer(schema, null)
  const proposalFor = async (
    item: { appId: string; job: JobSeed; first: string; last: string; salary: number },
    startDate: string, withRevision: boolean,
  ): Promise<void> => {
    const type = item.job.contract === 'cdd' ? 'cdd_ci' : 'cdi_ci'
    const isCadre = item.job.jobLevel.startsWith('cadre')
    const endDate = type === 'cdd_ci' ? isoDate(new Date(new Date(startDate).getTime() + 365 * DAY)) : undefined
    const doc = generateHRDocument({
      type, tenantName: employer.legal.name, city: employer.legal.city ?? 'Abidjan',
      employer: {
        cnpsNumber: employer.legal.cnpsNumber ?? undefined, rccm: employer.legal.rccm ?? undefined,
        address: employer.legal.address ?? undefined,
      },
      employee: { firstName: item.first, lastName: item.last, jobTitle: item.job.title, category: isCadre ? 'Cadre' : item.job.jobLevel === 'agent_maitrise' ? 'Agent de maîtrise' : 'Employé' },
      salary: item.salary, startDate, endDate, isCadre,
    })
    const offerDetails = {
      type, salary: item.salary, startDate, ...(endDate ? { endDate } : {}), isCadre,
      jobTitle: item.job.title, generatedAt: new Date().toISOString(),
    }
    const versions = withRevision
      ? [doc.markdown, doc.markdown.replace(/\n## /, '\n> Clause ajoutée après échange avec le candidat : prise de poste à la date convenue.\n\n## ')]
      : [doc.markdown]
    for (const md of versions) {
      const pdf = Buffer.from(await renderHrDocumentPdf(md, employer.branding))
      await saveContractProposal(schema, {
        applicationId: item.appId, legalEntityId: employer.legalEntityId, contractType: type,
        offerDetails, markdown: md, pdf, fileName: proposalFileName(type, item.last), createdBy: actor.id,
      })
      stats.proposals++
    }
  }

  const insertSignature = async (
    title: string, employeeId: string | null, cand: { first: string; last: string; email: string | null },
    signed: boolean, sentDaysAgo: number,
  ): Promise<void> => {
    const sent = daysAgo(sentDaysAgo, 10)
    const done = signed ? daysAgo(Math.max(0, sentDaysAgo - 2), 16) : null
    const req = await pool.query<{ id: string }>(
      `INSERT INTO ${s}.signature_requests
         (title, document_type, message, status, sequential, created_by, expires_at, completed_at, created_at, updated_at)
       VALUES ($1,'contract',$2,$3,true,$4,$5,$6::timestamptz,$7::timestamptz,COALESCE($6::timestamptz,$7::timestamptz)) RETURNING id`,
      [title, 'Merci de relire et signer votre contrat de travail.', signed ? 'signed' : 'pending',
        actor.id, new Date(sent.getTime() + 14 * DAY), done, sent],
    )
    await pool.query(
      `INSERT INTO ${s}.signature_signatories
         (request_id, employee_id, name, email, order_index, status, signed_at, signature_text, ip_address)
       VALUES ($1,$2,$3,$4,0,$5,$6,$7,$8),
              ($1,NULL,$9,$10,1,$11,$12,$13,$14)`,
      [
        req.rows[0]!.id, employeeId, `${cand.first} ${cand.last}`, cand.email,
        signed ? 'signed' : 'pending', signed ? daysAgo(Math.max(0, sentDaysAgo - 1), 18) : null,
        signed ? `${cand.first} ${cand.last}` : null, signed ? '196.47.12.8' : null,
        actorName, actor.email,
        signed ? 'signed' : 'pending', done, signed ? actorName : null, signed ? '196.47.12.21' : null,
      ],
    )
    stats.signatures++
  }

  // Candidats à l'étape « offre » : proposition générée (parfois révisée),
  // signature électronique en attente.
  for (const [i, o] of offerQueue.entries()) {
    const start = isoDate(new Date(Date.now() + (10 + i * 4) * DAY))
    await proposalFor(o, start, i % 2 === 0)
    const email = (await pool.query<{ email: string }>(`SELECT email FROM ${s}.applications WHERE id = $1`, [o.appId])).rows[0]?.email ?? null
    if (i % 3 !== 2) await insertSignature(`Contrat de travail — ${o.first} ${o.last}`, null, { first: o.first, last: o.last, email }, false, Math.max(1, o.decidedDaysAgo))
  }

  // Recrutés : proposition → VRAI service d'embauche → registre des contrats,
  // signature complète, onboarding avancé selon la date d'arrivée.
  const today = isoDate(new Date())
  for (const [i, h] of hireQueue.entries()) {
    // Date d'arrivée échelonnée : certains sont arrivés il y a 2 mois, d'autres
    // arrivent la semaine prochaine (pré-boarding en cours).
    const arrivalDaysAgo = [58, 41, 27, 16, 9, 4, 1, -6, -12, -3, 33, 21][i % 12]!
    const start = isoDate(new Date(Date.now() - arrivalDaysAgo * DAY))
    const hiredDaysAgo = Math.max(arrivalDaysAgo + 10, 1)
    await proposalFor(h, start, i % 3 === 0)
    // Le service d'embauche exige un responsable (sauf sommet) : celui du
    // service de l'offre, à défaut le sommet du tenant.
    const hireManager = await seedHireManager(pool, schema, h.appId)
    const result = await hireApplication(schema, h.appId, hireManager ? { managerId: hireManager } : {}, { userId: actor.id, ip: null })
    if (!result) throw new Error(`embauche impossible pour la candidature ${h.appId}`)
    const employeeId = result.employeeId
    const hiredAt = daysAgo(hiredDaysAgo, 12)
    await pool.query(
      `WITH upd AS (
         UPDATE ${s}.applications SET stage = 'hired', hired_at = $2, updated_at = $2 WHERE id = $1 RETURNING id
       )
       INSERT INTO ${s}.application_stage_history (application_id, from_stage, to_stage, changed_by, changed_at)
       SELECT id, 'offer', 'hired', $3, $2 FROM upd`,
      [h.appId, hiredAt, actor.id],
    )
    await insertDecision(pool, s, h.appId, 'hired', hiredAt, actor.id)
    // Fiche salarié : date d'entrée et fin d'essai cohérentes avec l'offre.
    const isCadre = h.job.jobLevel.startsWith('cadre')
    const trialEnd = isoDate(new Date(new Date(start).getTime() + (isCadre ? 90 : 30) * DAY))
    await pool.query(
      `UPDATE ${s}.employees SET hire_date = $2, trial_end_date = $3 WHERE id = $1`,
      [employeeId, start, trialEnd],
    )
    const ctype = h.job.contract === 'cdd' ? 'cdd' : 'cdi'
    await pool.query(
      `INSERT INTO ${s}.contracts
         (employee_id, type, start_date, end_date, trial_end_date, base_salary, job_title, job_level,
          convention, status, signature_status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Convention collective interprofessionnelle','active','signed',$9)`,
      [employeeId, ctype, start,
        ctype === 'cdd' ? isoDate(new Date(new Date(start).getTime() + 365 * DAY)) : null,
        trialEnd, h.salary, h.job.title, isCadre ? 'cadre' : 'agent_maitrise', hiredAt],
    )
    const email = (await pool.query<{ email: string }>(`SELECT email FROM ${s}.applications WHERE id = $1`, [h.appId])).rows[0]?.email ?? null
    await insertSignature(`Contrat de travail — ${h.first} ${h.last}`, employeeId, { first: h.first, last: h.last, email }, true, hiredDaysAgo + 3)

    // Onboarding : étapes dont l'échéance est passée → faites (sauf une en
    // retard pour la démonstration), la plus proche → en cours.
    if (result.onboarding?.journeyId) {
      const journeyId = result.onboarding.journeyId
      await pool.query(`UPDATE ${s}.onboarding_journeys SET started_at = $2 WHERE id = $1`, [journeyId, hiredAt])
      // Échéances recalculées sur la vraie date d'arrivée : le service les
      // ramène à aujourd'hui quand elles sont passées (clampDueDate), ce qui
      // est juste pour une embauche réelle mais efface l'historique d'une démo.
      await pool.query(
        `UPDATE ${s}.onboarding_steps st
            SET due_date = $2::date + ts.due_offset_days
           FROM ${s}.onboarding_journeys j
           JOIN ${s}.onboarding_template_steps ts ON ts.template_id = j.template_id
          WHERE j.id = $1 AND st.journey_id = j.id AND ts.sort_order = st.sort_order AND ts.title = st.title`,
        [journeyId, start],
      )
      const steps = await pool.query<{ id: string; due_date: string | null }>(
        `SELECT id, to_char(due_date, 'YYYY-MM-DD') AS due_date FROM ${s}.onboarding_steps WHERE journey_id = $1 ORDER BY sort_order`,
        [journeyId],
      )
      let lateLeft = i % 4 === 1 ? 1 : 0
      let progressSet = false
      for (const st of steps.rows) {
        const due = st.due_date ?? today
        let status: 'todo' | 'in_progress' | 'done' = 'todo'
        if (due < today) {
          if (lateLeft > 0 && due > isoDate(new Date(Date.now() - 20 * DAY))) { lateLeft--; status = 'in_progress' }
          else status = 'done'
        } else if (!progressSet) { status = 'in_progress'; progressSet = true }
        await pool.query(
          `UPDATE ${s}.onboarding_steps
              SET status = $2::varchar, completed_at = CASE WHEN $2::varchar = 'done' THEN ($3::date + time '16:00') ELSE NULL END,
                  completed_by = CASE WHEN $2::varchar = 'done' THEN $4::uuid ELSE NULL END, updated_at = now()
            WHERE id = $1`,
          [st.id, status, due, actor.id],
        )
      }
      await refreshJourneyStatus(pool, schema, journeyId)
      stats.onboardingJourneys++
    }
    stats.hires++
  }
  log(`${stats.proposals} propositions de contrat, ${stats.hires} embauches, ${stats.signatures} signatures, ${stats.onboardingJourneys} parcours d'intégration`)
  return stats
}

/** Historique d'étapes daté ; la première entrée (from_stage NULL) est unique. */
/**
 * Décision humaine (recruté / rejeté) telle que l'enregistre la route de
 * changement d'étape : elle alimente l'« Historique d'apprentissage IA » et
 * les exemples réinjectés dans la prochaine pré-sélection.
 */
async function insertDecision(
  pool: Pool, s: string, appId: string, decision: 'hired' | 'rejected', at: Date, actorId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO ${s}.recruitment_decisions
       (job_id, application_id, decision, decided_by, decided_at,
        prior_ai_score, prior_ai_recommendation, candidate_anchor)
     SELECT job_id, id, $2, $3, $4, ai_score, ai_recommendation,
            left(trim(concat_ws(' — ', trim(concat_ws(' ', first_name, last_name)), ai_summary)), 230)
       FROM ${s}.applications WHERE id = $1`,
    [appId, decision, actorId, at],
  )
}

async function insertHistory(
  pool: Pool, s: string, appId: string, history: Array<[string | null, string, number]>,
): Promise<void> {
  for (const [from, to, ago] of history) {
    await pool.query(
      `INSERT INTO ${s}.application_stage_history (application_id, from_stage, to_stage, changed_at)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [appId, from, to, daysAgo(Math.max(0, ago), from === null ? 8 : 14)],
    )
  }
}
