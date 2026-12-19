/**
 * Packs législatifs UEMOA / hors UEMOA — Palier 2 de la stratégie multi-pays.
 *
 * Le pack CIV-2024 porte les règles légales ivoiriennes en vigueur (CNPS,
 * ITS réformé par l'ordonnance n° 2023-719 : barème 0/16/21/24/28/32 % sur
 * 100 % du brut imposable, RICF par parts). Il est verrouillé par les
 * fixtures golden (services/golden).
 *
 * Les 16 packs déclarés ici sont tous `status: 'active'` (calculables). Le
 * degré de vérification de chaque valeur sur texte officiel est suivi dans
 * docs/referentiel-paie-afrique.md, pas par ce statut.
 *
 * Le statut `status: 'stub'` reste prévu pour un futur pack non validé : le
 * moteur refuse alors explicitement de l'exécuter, ce qui évite tout calcul
 * faux involontaire. Un pack existant peut aussi être repassé en `stub` par
 * surcharge en base (super_admin).
 */

export interface ItsBracket {
  /** Borne basse incluse (FCFA / mois) */
  min: number
  /** Borne haute incluse (Infinity pour la dernière tranche) */
  max: number
  /** Taux marginal appliqué à la portion dans la tranche */
  taux: number
}

/**
 * Réduction d'impôt pour charges de famille par nombre de parts, imputée sur
 * l'impôt brut (mensuel).
 */
export interface FamilyTaxReduction {
  /** Célibataire, divorcé ou veuf sans enfant à charge */
  partsSansEnfant: number
  /** Marié (et veuf avec au moins un enfant à charge) */
  partsMarie: number
  /** Part supplémentaire par enfant à charge */
  partsParEnfant: number
  /** Célibataire ou divorcé avec au moins un enfant à charge : majoration */
  majorationParentIsole: number
  /** Plafond du nombre de parts */
  plafondParts: number
  /** Montant mensuel de la réduction par nombre de parts (ordre croissant) */
  montantsParParts: readonly { parts: number; montant: number }[]
}

/** Règle de prime d'ancienneté d'un pack (absente = pas de calcul automatique). */
export interface SeniorityBonusRule {
  /** Paliers ordonnés : à partir de `years` années révolues, taux `rate`. */
  steps: ReadonlyArray<{ years: number; rate: number }>
  /** Taux ajouté par année révolue au-delà du dernier palier. */
  incrementPerYear: number
  /** Taux maximal (null = aucun plafond trouvé dans le texte). */
  maxRate: number | null
  /** Assiette : minimum de la catégorie, ou salaire de base réel. */
  base: 'category_minimum' | 'base_salary'
  /** Texte légal (article, date). */
  source: string
  /** confirmed = texte vérifié ; to_confirm = source secondaire ou ambiguë. */
  confidence: 'confirmed' | 'to_confirm'
}

/**
 * CMU : cotisation forfaitaire mensuelle par bénéficiaire. Bénéficiaires
 * partagés = salarié + conjoint sans emploi d'un salarié marié + enfants de moins de 21 ans dans la limite de
 * `maxSharedChildren` : `employerShare` à la charge de l'employeur, le reste au
 * salarié. Au-delà, le salarié paie la cotisation entière.
 */
export interface CmuRule {
  /** Cotisation mensuelle par bénéficiaire (FCFA) */
  perBeneficiary: number
  /** Part employeur des bénéficiaires partagés (0.5 = 50 %) */
  employerShare: number
  /** Nombre d'enfants dont la cotisation est partagée avec l'employeur */
  maxSharedChildren: number
}

/**
 * Grille de RÉFÉRENCE des salaires minima catégoriels d'un pays, par secteur.
 *
 * Ce n'est PAS une grille par défaut : la grille du tenant reste vide tant que
 * l'admin ne l'a pas pré-remplie (bouton « Pré-remplir avec la grille
 * officielle »), puis elle est modifiable. Un montant n'y figure que s'il est
 * sourcé ; une catégorie sans montant sourcé a `minimum: null`.
 */
export interface ReferenceCategoryMinimum {
  /** Clé de la catégorie (PROFESSIONAL_CATEGORY_KEY_RE). */
  key: string
  label: string
  /** Minimum mensuel en entier de devise ; NULL = non sourcé. */
  minimum: number | null
  /** confirmed = texte officiel ou publication recoupée ; probable = une source secondaire sérieuse. */
  confidence: 'confirmed' | 'probable' | 'to_verify'
}

export interface ReferenceCategoryGrid {
  /** Identifiant du secteur (commerce, btp…). */
  sector: string
  sectorLabel: string
  scope: 'interprofessional' | 'sectoral'
  /** Date d'effet AAAA-MM-JJ. */
  effectiveDate: string
  /** Texte applicable. */
  text: string
  sources: ReadonlyArray<{ label: string; url: string; consultedAt: string }>
  categories: readonly ReferenceCategoryMinimum[]
}

export interface LegislationPack {
  /** Identifiant : ISO-3 pays + année (ex: CIV-2024, BFA-2024) */
  code: string
  /** Nom lisible (ex: "Côte d'Ivoire — 2024") */
  name: string
  /** Pays ISO-3 */
  countryCode: string
  /** Année de référence des valeurs */
  year: number
  /** Devise paie (XOF pour UEMOA, XAF pour CEMAC, NGN pour Nigeria, GHS pour Ghana) */
  currency: 'XOF' | 'GNF' | 'EUR' | 'XAF' | 'NGN' | 'GHS'

  /** Échelle du barème impôt : mensuel (CI/BEN) ou annuel (TGO/TCD/NGA) */
  bracketScale: 'monthly' | 'annual'
  /** active = utilisable / stub = déclaré mais valeurs non validées */
  status: 'active' | 'stub'

  /** SMIG mensuel (FCFA/mois) */
  smigMensuel: number

  /** Plafonds CNPS/CNSS mensuels (FCFA) */
  plafondCnpsRetraite: number
  /** Plafond AT + Prestations Familiales + Maternité */
  plafondCnpsAtPf: number

  /** Cotisations salariales (part employé) */
  tauxCotisationRetraiteSalarie: number
  /** Cotisations patronales (part employeur) */
  tauxCotisationRetraitePatronal: number
  tauxCotisationPfPatronal: number
  tauxCotisationMaternitePatronal: number
  /**
   * Taux AT par défaut si non précisé tenant.
   * En CI : variable selon secteur (2-5%) — le tenant porte sa valeur.
   */
  tauxAtDefaultPatronal: number
  /**
   * Bornes anti-fraude du taux AT employeur (validation de config par pays).
   * Hors [min, max] = config invalide → repli sur le taux par défaut.
   * Optionnel : si absent, le résolveur applique des bornes larges génériques
   * (les taux AT légitimes varient selon les pays : CI 2-5%, SEN/NGA ~1%, NER ~1,75%).
   */
  tauxAtMin?: number
  tauxAtMax?: number

  /** Abattement appliqué au brut avant calcul impôt (0.15 = 15% ; 0 = aucun) */
  abattementImpotSalaire: number
  /**
   * L'abattement ne porte que sur le salaire de base (BF, CGI art. 111) et non
   * sur tout le brut imposable. Absent = `false` (abattement sur tout le brut).
   */
  abattementSurSalaireBase?: boolean
  /**
   * Réduction pour charges de famille exprimée en % de l'impôt brut, indexée
   * par le nombre de charges (conjoint + enfants), dernier palier = plafond.
   * BF (CGI art. 113) : [0, 0.08, 0.10, 0.12, 0.14]. Absent = pas de réduction %.
   */
  reductionImpotPctParCharges?: readonly number[]
  /**
   * Déduire les cotisations sociales salariales de l'assiette de l'impôt sur
   * les salaires. Absent = `true` (comportement historique des packs). La CI
   * (réforme ITS 2024, ordonnance n° 2023-719) taxe 100 % du brut imposable :
   * `false`.
   */
  deduireCotisationsAssietteImpot?: boolean
  /** Barème impôt progressif sur traitements et salaires (mensuel) */
  tranchesImpotSalaire: readonly ItsBracket[]

  /** Crédit d'impôt mensuel — marié sans enfant (ignoré si `reductionChargesFamille`) */
  creditImpotMarieSansEnfant: number
  /** Crédit d'impôt mensuel par enfant à charge (indexé [0]=1 enfant, [1]=2, [2]=3+) — ignoré si `reductionChargesFamille` */
  creditImpotParEnfant: readonly [number, number, number]
  /**
   * Réduction d'impôt pour charges de famille calculée par nombre de parts
   * (RICF ivoirienne). Présente = remplace `creditImpot*` ; absente = logique
   * historique des crédits marié/enfants.
   */
  reductionChargesFamille?: FamilyTaxReduction

  /**
   * Libellé local de l'impôt sur les salaires (utilisé pour l'affichage
   * dans le bulletin et les rubriques de paie).
   * CI: "ITS — Impôt sur Traitements et Salaires"
   * BFA: "IUTS — Impôt Unique sur Traitements et Salaires"
   * SEN: "IR — Impôt sur le Revenu"
   */
  labelImpotSalaire: string

  /** Libellé local de la caisse de sécurité sociale */
  labelCaisseSociale: string  // CNPS / CNSS / IPRES / INPS

  /**
   * Règles légales relatives aux congés et absences (durées, indemnisation).
   * Champ optionnel — le moteur de calcul actuel n'en dépend pas (utilise les
   * absenceDays saisis), mais ces règles servent :
   *   - à la validation côté API (durée maxi acceptée)
   *   - à l'UI (affichage des droits du salarié)
   *   - aux futurs calculs automatisés
   */
  leaveRules?: LeaveRules

  /**
   * Règles de rupture du contrat (préavis + indemnité de licenciement), lues
   * par le solde de tout compte. Optionnel : un pack sans règles validées ne
   * calcule NI préavis NI indemnité (jamais de repli sur les règles CI) — le
   * tenant les paramètre (convention collective) ou les saisit au dossier.
   */
  terminationRules?: TerminationRules

  /**
   * Bulletin de solde : assujettissement aux cotisations sociales (`social`)
   * et à l'impôt sur les salaires (`tax`) de chaque indemnité du solde de tout
   * compte. Absent = défaut du moteur (congés et préavis assujettis,
   * indemnité de licenciement / retraite exonérée).
   */
  settlementTreatment?: Record<'conges' | 'preavis' | 'licenciement', { social: boolean; tax: boolean }>

  /**
   * Assujettissement des éléments variables (clé = code d'élément variable,
   * ex. PRIME_RENDEMENT) aux cotisations sociales (`social`) et à l'impôt sur
   * les salaires (`tax`). Fusionné sur le défaut du moteur
   * (DEFAULT_VARIABLE_TREATMENT : primes, heures supplémentaires, congés,
   * gratifications et avantages en nature assujettis ; prime de transport
   * exonérée dans la limite de `primeTransportExoneree`).
   */
  traitementElementsVariables?: Readonly<Record<string, { social: boolean; tax: boolean }>>

  /**
   * Plafond mensuel exonéré (cotisations + impôt) de la prime de transport,
   * éventuellement par zone de travail (clé libre, ex. abidjan / bouake /
   * autres). La fraction au-delà du plafond est assujettie. Absent = prime de
   * transport entièrement exonérée (aucun plafond paramétré pour le pays).
   */
  primeTransportExoneree?: { defaut: number; parZone?: Readonly<Record<string, number>> }

  /**
   * Période d'essai par défaut, en jours, pour un salarié et pour un cadre.
   * ABSENT = pas de calcul automatique : la fin d'essai reste celle que l'on
   * saisit. On ne transpose jamais les 15 jours / 1 mois ivoiriens à un autre
   * pays.
   *
   * Côte d'Ivoire : 15 jours (employé) · 1 mois (cadre), renouvelable une fois.
   */
  trialPeriodDays?: { employee: number; executive: number }

  /**
   * Contrat à durée déterminée : durée maximale (renouvellements compris) et
   * nombre de renouvellements autorisés. ABSENT = aucune borne appliquée pour
   * ce pays — on ne transpose jamais la règle d'un pays à un autre, et on
   * n'affiche alors aucune limite à l'écran.
   *
   * Côte d'Ivoire : 2 ans et 2 renouvellements (art. 15.4 du Code du travail).
   */
  fixedTermContract?: { maxMonths: number; maxRenewals: number }

  /** Prime d'ancienneté légale / conventionnelle (absent = saisie manuelle) */
  seniorityBonus?: SeniorityBonusRule

  /**
   * Grilles de référence des minima catégoriels (par secteur). Absent = aucune
   * grille sourcée pour ce pays : le bouton de pré-remplissage n'est pas proposé.
   */
  referenceCategoryGrids?: readonly ReferenceCategoryGrid[]

  /**
   * Couverture maladie universelle (absent = pas de CMU dans le pays). Le
   * moteur ajoute une retenue salariale (2200) et une charge patronale (3400),
   * hors assiettes des cotisations sociales et de l'impôt.
   */
  cmu?: CmuRule

  /** Note pour les administrateurs */
  notes?: string
}

/** Libellé usuel d'une devise de paie (XOF et XAF s'écrivent tous deux FCFA). */
export function currencyLabel(currency: LegislationPack['currency']): string {
  return currency === 'XOF' || currency === 'XAF' ? 'FCFA' : currency
}

/**
 * Paliers ordonnés : le premier dont la borne haute (incluse) couvre la valeur
 * s'applique ; `null` = dernier palier, sans borne.
 */
export interface TerminationRules {
  /**
   * Préavis par défaut selon l'ancienneté en mois : `months` + `days`/30.
   * S'applique quand aucune ligne de `noticeByCategory` ne correspond.
   */
  noticeMonths: ReadonlyArray<NoticeTier>
  /**
   * Préavis par catégorie professionnelle / mode de paie, évalué dans l'ordre
   * (première ligne correspondante). Absent = barème unique `noticeMonths`.
   */
  noticeByCategory?: ReadonlyArray<NoticeCategoryRule>
  /** Taux d'indemnité de licenciement (× salaire mensuel moyen) par année d'ancienneté. */
  severanceRates: ReadonlyArray<{ upToYear: number | null; rate: number }>
  /** Ancienneté minimale (mois) ouvrant droit à l'indemnité. Défaut : 12. */
  severanceMinSeniorityMonths?: number
}

export interface NoticeTier { upToSeniorityMonths: number | null; months: number; days?: number }

/** Mode de paie : 'monthly' = payé au mois ; 'non_monthly' = heure/jour/semaine/quinzaine. */
export type PayBasis = 'monthly' | 'non_monthly'

export interface NoticeCategoryRule {
  key: string
  label: string
  /** Niveau de catégorie minimal / maximal inclus (cf. categoryLevel). */
  minCategoryLevel?: number
  maxCategoryLevel?: number
  /** Restreint la ligne à un mode de paie. */
  payBasis?: PayBasis
  tiers: ReadonlyArray<NoticeTier>
}

/**
 * Allocation de congés : moyenne des 12 mois ÷ 30 × jours calendaires
 * (`average_calendar`), 1/12 de la rémunération de la période (`one_twelfth`),
 * ou le plus favorable des deux (`most_favourable`). Jamais moins que le
 * salaire maintenu.
 */
export type LeaveAllowanceMethod = 'most_favourable' | 'average_calendar' | 'one_twelfth'

export interface LeaveRules {
  /** Congé maternité : nombre de semaines de droit légal */
  maternityWeeks: number
  /** Prolongations légales du congé de maternité */
  maternityExtensions?: {
    /** Semaines ajoutées en cas de naissance multiple */
    multipleBirthWeeks: number
    /** Semaines ajoutées en cas de maladie résultant de la grossesse ou des couches */
    illnessWeeks: number
    /** Prolongation maximale (jours) pendant l'hospitalisation de l'enfant */
    maxChildHospitalizationDays: number
  }
  /** Congé maternité : semaines avant accouchement / après */
  maternitySplit?: { before: number; after: number }
  /** Pourcentage du salaire maintenu pendant maternité (1.0 = 100%) */
  maternityPayRate: number
  /** Source du paiement : 'employer' (employeur seul) | 'social' (caisse seule) | 'shared' (50/50 ou autre) */
  maternityFunding: 'employer' | 'social' | 'shared'

  /** Congé paternité : jours ouvrables */
  paternityDays: number
  /** Source du paiement paternité */
  paternityFunding?: 'employer' | 'social' | 'shared'

  /** AT : le jour J est-il payé par l'employeur (true CI) ou par la caisse (false) */
  workAccidentDayJEmployer: boolean
  /** AT : taux IJSS de la caisse (ex: 0.6666 = 2/3) pour les jours suivants */
  workAccidentIjssRate: number
  /** AT : durée maxi en mois de prise en charge incapacité temporaire */
  workAccidentMaxMonths: number

  /**
   * Maladie sans AT : maintien employeur selon ancienneté.
   * Liste ordonnée par ancienneté minimum (en années) → taux maintien.
   * Le moteur applique le palier dont l'ancienneté est ≤ celle du salarié.
   * Exemple CI : [{minYears: 0, rate: 0.5}, {minYears: 1, rate: 0.75}, {minYears: 5, rate: 1.0}]
   */
  sickLeaveMaintien: Array<{ minYears: number; rate: number }>

  /** Congés payés : nombre de jours ouvrables acquis par mois travaillé */
  annualLeaveDaysPerMonth: number
  /** Jours ouvrables supplémentaires par an selon l'ancienneté (palier le plus haut atteint) */
  annualLeaveSeniorityDays?: Array<{ minYears: number; days: number }>
  /** Calcul de l'allocation / indemnité compensatrice de congés */
  leaveAllowance?: {
    /** Jours calendaires par jour ouvrable de congé (CI : 1,25) */
    calendarDaysPerWorkingDay: number
    method: LeaveAllowanceMethod
  }

  /** Congé deuil familial : jours ouvrables (parent, conjoint, enfant) */
  bereavementDays?: number

  /** Jours ouvrables par semaine (CI = 6 lun-sam, SEN = 5 lun-ven, etc.) */
  workingDaysPerWeek: 5 | 6

  /** Majorations heures supplémentaires (taux à AJOUTER au taux normal) */
  overtimeRates?: {
    /** Heures au-delà de la durée légale (CI : 41e à 46e heure) */
    weekly?: number
    /** Première heure supplémentaire de la semaine = durée légale + 1 (CI : 41, durée légale 40 h). */
    weeklyFromHour?: number
    /**
     * Heures hebdomadaires à partir de `weeklyBeyondFromHour` (CI : au-delà
     * de la 46e heure). Absent = un seul taux hebdomadaire (`weekly`).
     */
    weeklyBeyond?: number
    /** Première heure hebdomadaire majorée au taux `weeklyBeyond` (CI : 47). */
    weeklyBeyondFromHour?: number
    /** Travail de nuit */
    night?: number
    /**
     * Dimanche. Quand `sundayHolidayNight` est présent, `sunday` et `holiday`
     * sont les taux de JOUR (la nuit des dimanches et fériés a son propre taux).
     */
    sunday?: number
    /** Jour férié (de jour si `sundayHolidayNight` est présent) */
    holiday?: number
    /** Nuit des dimanches et jours fériés (CI : +100 %) */
    sundayHolidayNight?: number
  }
}

// ─── Minima catégoriels CI en vigueur au 01/01/2023 ───────────────────────────
// Il n'existe pas de grille interprofessionnelle unique : la CCI du 20/07/1977
// (art. 44 et 47) renvoie aux barèmes sectoriels, revalorisés au 01/01/2023 par
// l'arrêté n° 0050/MEPS/CAB (2023), avec un taux propre à chaque secteur appliqué
// au barème du 01/01/2015 (arrêté n° 2015-855). Le texte de l'arrêté 0050 n'a pas
// pu être lu (AfricanLII inaccessible) : seuls les montants PUBLIÉS sont repris,
// aucun n'est recalculé ici.
const CONSULTE = '2026-12-19'
const CIV_ARRETE_2023 = 'Arrêté n° 0050/MEPS/CAB (2023) portant application du barème des salaires minima catégoriels conventionnels — effet au 01/01/2023'

const CIV_GRID_COMMERCE: ReferenceCategoryGrid = {
  sector: 'commerce',
  sectorLabel: 'Commerce, distribution, négoce et professions libérales (+11 %)',
  scope: 'sectoral',
  effectiveDate: '2023-01-01',
  text: CIV_ARRETE_2023,
  sources: [
    { label: 'Weplanify — grille détaillée (18 catégories)', url: 'https://weplanify.io/blog/convention-collective-categorie-cote-divoire', consultedAt: CONSULTE },
    { label: 'Compta360 — 18 catégories, minimum 75 000, maximum 230 918', url: 'https://compta360.net/grilles-salariales', consultedAt: CONSULTE },
  ],
  // Une seule source détaillée (nombre de catégories, minimum et maximum
  // recoupés par compta360) : « probable », sauf le maximum « confirmé ».
  categories: [
    { key: 'com_1a', label: '1re catégorie A', minimum: 75_000, confidence: 'probable' },
    { key: 'com_1b', label: '1re catégorie B', minimum: 83_344, confidence: 'probable' },
    { key: 'com_2', label: '2e catégorie', minimum: 89_375, confidence: 'probable' },
    { key: 'com_3', label: '3e catégorie', minimum: 92_084, confidence: 'probable' },
    { key: 'com_4', label: '4e catégorie', minimum: 99_506, confidence: 'probable' },
    { key: 'com_5', label: '5e catégorie', minimum: 118_737, confidence: 'probable' },
    { key: 'com_6_m1', label: '6e catégorie (M1, agent de maîtrise)', minimum: 128_907, confidence: 'probable' },
    { key: 'com_7a_m2', label: '7e catégorie A (M2, agent de maîtrise)', minimum: 129_313, confidence: 'probable' },
    { key: 'com_7b_m3', label: '7e catégorie B (M3, agent de maîtrise)', minimum: 135_942, confidence: 'probable' },
    { key: 'com_8a_m4', label: '8e catégorie A (M4, agent de maîtrise)', minimum: 135_942, confidence: 'probable' },
    { key: 'com_8b_m5', label: '8e catégorie B (M5, agent de maîtrise)', minimum: 137_955, confidence: 'probable' },
    { key: 'com_8c', label: '8e catégorie C (cadre)', minimum: 137_955, confidence: 'probable' },
    { key: 'com_9a', label: '9e catégorie A (cadre)', minimum: 139_660, confidence: 'probable' },
    { key: 'com_9b', label: '9e catégorie B (cadre)', minimum: 157_121, confidence: 'probable' },
    { key: 'com_10a', label: '10e catégorie A (cadre)', minimum: 164_938, confidence: 'probable' },
    { key: 'com_10b', label: '10e catégorie B (cadre)', minimum: 184_733, confidence: 'probable' },
    { key: 'com_10c', label: '10e catégorie C (cadre)', minimum: 207_824, confidence: 'probable' },
    { key: 'com_11', label: '11e catégorie (cadre)', minimum: 230_918, confidence: 'confirmed' },
  ],
}

const CIV_GRID_BTP: ReferenceCategoryGrid = {
  sector: 'btp',
  sectorLabel: 'Bâtiment, travaux publics et activités connexes (+15 %) — employés, maîtrise, cadres',
  scope: 'sectoral',
  effectiveDate: '2023-01-01',
  text: CIV_ARRETE_2023,
  sources: [
    { label: 'Weplanify — 1re et 5e catégories employés, M1, cadre 1A', url: 'https://weplanify.io/blog/convention-collective-categorie-cote-divoire', consultedAt: CONSULTE },
    { label: 'Compta360 — maximum BTP 395 746', url: 'https://compta360.net/grilles-salariales', consultedAt: CONSULTE },
    { label: 'Barème officiel BTP au 01/01/2015 (contrôle : montant publié = barème 2015 × 1,15)', url: 'https://cotedivoirepaie.ci/wp-content/uploads/2022/07/BTP-et-activites-connexes.pdf', consultedAt: CONSULTE },
  ],
  // Montant repris seulement s'il est PUBLIÉ pour 2023 ; il est alors confirmé
  // par le barème officiel 2015 × 1,15 (65 400 → 75 210, 97 617 → 112 260,
  // 120 715 → 138 822, 155 475 → 178 796, 344 127 → 395 746). Les autres
  // catégories restent sans minimum (non publiées). Ouvriers (barème horaire)
  // non repris.
  categories: [
    { key: 'btp_emp_1', label: '1re catégorie (employé)', minimum: 75_210, confidence: 'confirmed' },
    { key: 'btp_emp_2', label: '2e catégorie (employé)', minimum: null, confidence: 'to_verify' },
    { key: 'btp_emp_3', label: '3e catégorie (employé)', minimum: null, confidence: 'to_verify' },
    { key: 'btp_emp_4', label: '4e catégorie (employé)', minimum: null, confidence: 'to_verify' },
    { key: 'btp_emp_5', label: '5e catégorie (employé)', minimum: 112_260, confidence: 'confirmed' },
    { key: 'btp_emp_6', label: '6e catégorie (employé)', minimum: null, confidence: 'to_verify' },
    { key: 'btp_emp_7a', label: '7e catégorie A (employé)', minimum: null, confidence: 'to_verify' },
    { key: 'btp_emp_7b', label: '7e catégorie B (employé)', minimum: null, confidence: 'to_verify' },
    { key: 'btp_m1', label: 'Agent de maîtrise M1', minimum: 138_822, confidence: 'confirmed' },
    { key: 'btp_m2', label: 'Agent de maîtrise M2', minimum: null, confidence: 'to_verify' },
    { key: 'btp_m3', label: 'Agent de maîtrise M3', minimum: null, confidence: 'to_verify' },
    { key: 'btp_m4', label: 'Agent de maîtrise M4', minimum: null, confidence: 'to_verify' },
    { key: 'btp_m5', label: 'Agent de maîtrise M5', minimum: null, confidence: 'to_verify' },
    { key: 'btp_cadre_1a', label: 'Ingénieur / cadre 1A', minimum: 178_796, confidence: 'confirmed' },
    { key: 'btp_cadre_1b', label: 'Ingénieur / cadre 1B', minimum: null, confidence: 'to_verify' },
    { key: 'btp_cadre_2a', label: 'Ingénieur / cadre 2A', minimum: null, confidence: 'to_verify' },
    { key: 'btp_cadre_2b', label: 'Ingénieur / cadre 2B', minimum: null, confidence: 'to_verify' },
    { key: 'btp_cadre_3a', label: 'Ingénieur / cadre 3A', minimum: null, confidence: 'to_verify' },
    { key: 'btp_cadre_3b', label: 'Ingénieur / cadre 3B', minimum: 395_746, confidence: 'confirmed' },
  ],
}

// ─── Pack CI 2024 — référence légale ──────────────────────────────────────────
// Toute modification doit être sourcée (texte légal) et répercutée dans les
// fixtures golden, recalculées et vérifiées à la main (services/golden).
export const CIV_2024: LegislationPack = {
  referenceCategoryGrids: [CIV_GRID_COMMERCE, CIV_GRID_BTP],
  seniorityBonus: {
    steps: [{ years: 2, rate: 0.02 }],
    incrementPerYear: 0.01,
    maxRate: 0.25,
    base: 'category_minimum',
    source: 'CCI du 19/07/1977, art. 55 (Cour suprême, arrêt n° 351 du 15/06/2006)',
    confidence: 'confirmed',
  },
  code: 'CIV-2024',
  name: 'Côte d\'Ivoire — CNPS + ITS 2024',
  countryCode: 'CIV',
  year: 2024,
  currency: 'XOF',
  bracketScale: 'monthly',
  status: 'active',
  smigMensuel: 75_000,
  // Communiqué CNPS « Nouveau plafond des cotisations sociales » (11/01/2023),
  // pris pour le décret n° 2022-986 du 21/12/2022 (SMIG 75 000) : en vigueur au
  // 01/01/2023. Retraite = 45 × SMIG ; AT / PF / maternité = SMIG.
  plafondCnpsRetraite: 3_375_000,
  plafondCnpsAtPf: 75_000,
  tauxCotisationRetraiteSalarie: 0.063,
  tauxCotisationRetraitePatronal: 0.077,
  tauxCotisationPfPatronal: 0.050,
  tauxCotisationMaternitePatronal: 0.0075,
  tauxAtDefaultPatronal: 0.02,
  tauxAtMin: 0.02,                            // CI : 2 % (commerce/services)
  tauxAtMax: 0.05,                            // CI : 5 % (extraction/mines)
  // ITS — réforme de l'ordonnance n° 2023-719 du 13/09/2023 (en vigueur au
  // 01/01/2024) : barème mensuel progressif sur 100 % du revenu brut
  // imposable (abattement forfaitaire supprimé, cotisations CNPS salariales
  // non déduites de l'assiette), puis RICF par nombre de parts.
  abattementImpotSalaire: 0,
  deduireCotisationsAssietteImpot: false,
  tranchesImpotSalaire: [
    { min: 0,          max: 75_000,    taux: 0.00 },
    { min: 75_001,     max: 240_000,   taux: 0.16 },
    { min: 240_001,    max: 800_000,   taux: 0.21 },
    { min: 800_001,    max: 2_400_000, taux: 0.24 },
    { min: 2_400_001,  max: 8_000_000, taux: 0.28 },
    { min: 8_000_001,  max: Infinity,  taux: 0.32 },
  ],
  // Crédits marié/enfants du régime antérieur à 2024 : remplacés par la RICF.
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  reductionChargesFamille: {
    partsSansEnfant: 1,
    partsMarie: 2,
    partsParEnfant: 0.5,
    majorationParentIsole: 0.5,
    plafondParts: 5,
    montantsParParts: [
      { parts: 1,   montant: 0 },
      { parts: 1.5, montant: 5_500 },
      { parts: 2,   montant: 11_000 },
      { parts: 2.5, montant: 16_500 },
      { parts: 3,   montant: 22_000 },
      { parts: 3.5, montant: 27_500 },
      { parts: 4,   montant: 33_000 },
      { parts: 4.5, montant: 38_500 },
      { parts: 5,   montant: 44_000 },
    ],
  },
  labelImpotSalaire: 'ITS — Impôt sur Traitements et Salaires',
  labelCaisseSociale: 'CNPS',
  // Règles légales de congés CI 2024 (Code du Travail CI + CNPS)
  leaveRules: {
    maternityWeeks: 14,
    maternitySplit: { before: 6, after: 8 },
    // CT art. 23.6 : +2 sem. naissance multiple, +3 sem. maladie, hospitalisation ≤ 12 mois
    maternityExtensions: { multipleBirthWeeks: 2, illnessWeeks: 3, maxChildHospitalizationDays: 365 },
    maternityPayRate: 1.0,
    maternityFunding: 'social',           // CNPS rembourse 100% via bordereau
    paternityDays: 10,
    paternityFunding: 'employer',
    workAccidentDayJEmployer: true,       // Jour J payé employeur
    workAccidentIjssRate: 1.0,            // IJSS CNPS = salaire journalier (selon décret)
    workAccidentMaxMonths: 12,
    sickLeaveMaintien: [
      { minYears: 0, rate: 0.5 },
      { minYears: 1, rate: 0.75 },
      { minYears: 5, rate: 1.0 },
    ],
    // CT art. 25.1 / CCI art. 69 : 2,2 jours ouvrables par mois de service
    annualLeaveDaysPerMonth: 2.2,
    // CT art. 25.2 (ordonnance 2021-902)
    annualLeaveSeniorityDays: [
      { minYears: 5, days: 1 }, { minYears: 10, days: 2 }, { minYears: 15, days: 3 },
      { minYears: 20, days: 5 }, { minYears: 25, days: 7 }, { minYears: 30, days: 8 },
    ],
    // CCI art. 71 (moyenne ÷ 30 × jours calendaires) / décret 98-39 art. 12 (1/12)
    leaveAllowance: { calendarDaysPerWorkingDay: 1.25, method: 'most_favourable' },
    bereavementDays: 3,
    workingDaysPerWeek: 6,
    // Décret n° 2024-898 du 16/10/2024, art. 25 (abroge le décret 96-203, mêmes
    // taux) : 41e–46e h +15 % ; au-delà de la 46e h +50 % ; nuit +75 % ;
    // dimanche / férié de jour +75 % ; dimanche / férié de nuit +100 %.
    overtimeRates: {
      weekly: 0.15, weeklyFromHour: 41, weeklyBeyond: 0.5, weeklyBeyondFromHour: 47,
      night: 0.75, sunday: 0.75, holiday: 0.75, sundayHolidayNight: 1.0,
    },
  },
  // CMU (loi n° 2014-131 du 24/03/2014) : 1 000 F/mois par bénéficiaire, 500
  // employeur + 500 salarié pour le salarié, le conjoint sans emploi et 6 enfants
  // de moins de 21 ans ; au-delà du 6e enfant, 1 000 à la charge du salarié
  // (CLEISS ; servicepublic.gouv.ci). Recouvrée par la CNPS.
  cmu: { perBeneficiary: 1000, employerShare: 0.5, maxSharedChildren: 6 },
  // Préavis : décret n° 96-200 du 7 mars 1996 (repris par le décret
  // n° 2026-198 du 15 avril 2026) pris pour l'art. 18.4 CT, identique à
  // l'art. 34 de la CCI de 1977. Indemnité : décret n° 2017-210 du 30 mars 2017
  // (art. 2 et 4) / art. 39 CCI — 1 an minimum, salaire global mensuel moyen
  // des 12 derniers mois, fractions d'année au prorata des mois complets
  // (ex. 13 mois → 13/12 d'année au taux de la tranche).
  // Ancienneté en mois : bornes « jusqu'à N ans » incluses (6 ans = 72 mois).
  // Bulletin de solde : l'indemnité compensatrice de congés et celle de préavis
  // ont le caractère de salaire (assiette CNPS + ITS) ; l'indemnité de
  // licenciement / de départ à la retraite, dans la limite légale, est
  // exonérée d'ITS et hors assiette CNPS.
  settlementTreatment: {
    conges:       { social: true,  tax: true },
    preavis:      { social: true,  tax: true },
    licenciement: { social: false, tax: false },
  },
  // Primes, heures supplémentaires, indemnité de congés, gratifications et
  // avantages en nature font partie du brut soumis à CNPS et ITS (CGI art. 116
  // et s. ; assiette CNPS = rémunération totale). Seule l'indemnité de
  // transport est exonérée, dans la limite du montant fixé par arrêté conjoint
  // Emploi / Budget (CGI art. 116 al. 10 modifié par l'annexe fiscale 2023,
  // art. 1 ; arrêté n° 2020-012/MEPS/CAB du 30/01/2020) : Abidjan 30 000,
  // Bouaké 24 000, autres villes 20 000 FCFA/mois. La CNPS exclut l'indemnité
  // de transport de l'assiette dans la même limite (guide employeur CNPS) ;
  // l'excédent est cotisable et imposable.
  traitementElementsVariables: {
    PRIME_ANCIENNETE:  { social: true, tax: true },
    PRIME_RENDEMENT:   { social: true, tax: true },
    HEURES_SUPP_NORM:  { social: true, tax: true },
    HEURES_SUPP_47:    { social: true, tax: true },
    HEURES_SUPP_NUIT:  { social: true, tax: true },
    HEURES_SUPP_DIM:   { social: true, tax: true },
    HEURES_SUPP_FERIE: { social: true, tax: true },
    ICP:               { social: true, tax: true },
    GRATIFICATION:     { social: true, tax: true },
    AVANTAGE_NATURE:   { social: true, tax: true },
  },
  // Essai : 15 jours (employé) · 1 mois (cadre) — art. 14 CT CI.
  trialPeriodDays: { employee: 15, executive: 30 },
  // CDD : 2 ans au total, 2 renouvellements (art. 15.4 CT CI).
  fixedTermContract: { maxMonths: 24, maxRenewals: 2 },
  primeTransportExoneree: {
    defaut: 30_000,
    parZone: { abidjan: 30_000, bouake: 24_000, autres: 20_000 },
  },
  terminationRules: {
    noticeByCategory: [
      {
        key: 'cat6_plus', label: '6e catégorie et au-delà (maîtrise, cadres)',
        minCategoryLevel: 6,
        tiers: [
          { upToSeniorityMonths: 192, months: 3 },
          { upToSeniorityMonths: null, months: 4 },
        ],
      },
      {
        key: 'cat1_5_non_monthly', label: 'Catégories 1 à 5 — payés à l’heure, au jour, à la semaine ou à la quinzaine',
        maxCategoryLevel: 5, payBasis: 'non_monthly',
        tiers: [
          { upToSeniorityMonths: 6, months: 0, days: 8 },
          { upToSeniorityMonths: 12, months: 0, days: 15 },
          { upToSeniorityMonths: 72, months: 1 },
          { upToSeniorityMonths: 132, months: 2 },
          { upToSeniorityMonths: 192, months: 3 },
          { upToSeniorityMonths: null, months: 4 },
        ],
      },
    ],
    // Défaut : catégories 1 à 5 payés au mois (cas le plus courant).
    noticeMonths: [
      { upToSeniorityMonths: 72, months: 1 },
      { upToSeniorityMonths: 132, months: 2 },
      { upToSeniorityMonths: 192, months: 3 },
      { upToSeniorityMonths: null, months: 4 },
    ],
    severanceRates: [
      { upToYear: 5, rate: 0.30 },
      { upToYear: 10, rate: 0.35 },
      { upToYear: null, rate: 0.40 },
    ],
    severanceMinSeniorityMonths: 12,
  },
}

// ─── Packs autres pays — STATUS = 'active' ───────────────────────────────────
// Valeurs issues de sources officielles ou semi-officielles (CLEISS, PwC Tax
// Summaries, sites des caisses nationales). Ces packs sont actifs : le moteur
// calcule, ce qui ne vaut PAS validation juridique — des règles fines restent
// non modélisées (parts familiales, abattements spécifiques, AT par secteur
// local…) et chaque pays doit être contrôlé par un expert paie local avant
// production (degré de vérification : docs/referentiel-paie-afrique.md).
// Le super_admin peut repasser un pack en `stub` (le moteur refuse alors de
// calculer) par la surcharge `status_override` en base.

// Bénin — CNSS + ITS 2024 (source : Code général des impôts 2024 + CNSS Bénin)
export const BEN_2024: LegislationPack = {
  seniorityBonus: {
    steps: [{ years: 3, rate: 0.03 }, { years: 5, rate: 0.05 }, { years: 7, rate: 0.06 }],
    incrementPerYear: 0.01,
    maxRate: 0.19,
    base: 'base_salary',
    source: 'Convention Collective G\u00e9n\u00e9rale du Travail du B\u00e9nin, art. 65 : 3 % du salaire de base apr\u00e8s 3 ans, 5 % apr\u00e8s 5 ans, +1 % par ann\u00e9e de pr\u00e9sence en sus de la 7e \u00e0 la 20e ann\u00e9e incluse (soit 19 % au plafond) \u2014 texte v\u00e9rifi\u00e9. Le palier \u00e0 7 ans maintient la 6e ann\u00e9e \u00e0 5 %, comme le texte.',
    confidence: 'confirmed',
  },
  code: 'BEN-2024',
  name: 'Bénin — CNSS + ITS 2024',
  countryCode: 'BEN',
  year: 2024,
  currency: 'XOF',
  bracketScale: 'monthly',
  status: 'active',
  smigMensuel: 52_000,                       // CLEISS — depuis 01/01/2023
  plafondCnpsRetraite: 0,                    // pas de plafond CNSS Bénin
  plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.036,      // CLEISS Bénin 2024
  tauxCotisationRetraitePatronal: 0.064,     // CLEISS Bénin 2024
  tauxCotisationPfPatronal: 0.09,            // CLEISS — PF (incl. 0,2% maternité)
  tauxCotisationMaternitePatronal: 0.0,      // intégré dans PF (0,2% sur 9%)
  tauxAtDefaultPatronal: 0.02,               // 1-4% selon risque
  abattementImpotSalaire: 0.0,               // pas d'abattement forfaitaire
  tranchesImpotSalaire: [
    { min: 0,        max: 60_000,    taux: 0.000 },
    { min: 60_001,   max: 150_000,   taux: 0.100 },
    { min: 150_001,  max: 250_000,   taux: 0.150 },
    { min: 250_001,  max: 500_000,   taux: 0.190 },
    { min: 500_001,  max: Infinity,  taux: 0.300 },
  ],
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'ITS — Impôt sur Traitements et Salaires',
  labelCaisseSociale: 'CNSS',
  // Règles légales Bénin (Code du Travail Bénin, Loi 98-004)
  leaveRules: {
    maternityWeeks: 14,
    maternitySplit: { before: 6, after: 8 },
    maternityPayRate: 1.0,
    maternityFunding: 'shared',            // 50% CNSS + 50% employeur
    paternityDays: 3,
    paternityFunding: 'employer',
    workAccidentDayJEmployer: false,
    workAccidentIjssRate: 0.6667,          // 2/3 du salaire journalier (CNSS Bénin)
    workAccidentMaxMonths: 12,
    sickLeaveMaintien: [
      { minYears: 0, rate: 0.5 },
      { minYears: 1, rate: 1.0 },           // convention collective interprof.
    ],
    annualLeaveDaysPerMonth: 2.0,
    bereavementDays: 3,
    workingDaysPerWeek: 6,
    overtimeRates: { weekly: 0.12, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'Sources: CLEISS (cleiss.fr/docs/cotisations/benin.html), CGI Bénin 2024 ' +
         '(api.impots.bj), wageindicator.org/fr-bj. À valider avec un expert paie ' +
         'local avant activation. Note : réforme 2025 a supprimé les déductions familiales.',
}

// Togo — CNSS + IRPP 2024 (source : CNSS.tg, Code général des impôts Togo)
// ATTENTION : barème IRPP Togo est ANNUEL — bracketScale: 'annual'
export const TGO_2024: LegislationPack = {
  seniorityBonus: {
    steps: [{ years: 2, rate: 0.02 }, { years: 4, rate: 0.03 }],
    incrementPerYear: 0.01,
    maxRate: 0.30,
    base: 'category_minimum',
    source: 'CCI du Togo revis\u00e9e du 12/12/2011, art. 36 (2 % \u00e0 2 ans ; 1 % par ann\u00e9e \u00e0 partir de la 4e, max 30 %) \u2014 texte v\u00e9rifi\u00e9. NB : la convention du 19/05/2026 d\u00e9place la prime \u00e0 l\'art. 40 et porte le plafond \u00e0 35 % : pr\u00e9voir un pack TGO_2026.',
    confidence: 'confirmed',
  },
  code: 'TGO-2024',
  name: 'Togo — CNSS (avec AMU) + IRPP 2024',
  countryCode: 'TGO',
  year: 2024,
  currency: 'XOF',
  bracketScale: 'annual',
  status: 'active',
  smigMensuel: 52_500,                       // CLEISS Togo 2023
  plafondCnpsRetraite: 0,
  plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.09,       // CNSS.tg 2024 : 4% vieillesse + 5% AMU
  tauxCotisationRetraitePatronal: 0.175,     // 12,5% vieillesse + 5% AMU
  tauxCotisationPfPatronal: 0.03,            // CNSS.tg 2024
  tauxCotisationMaternitePatronal: 0.0,      // intégré dans PF
  tauxAtDefaultPatronal: 0.02,               // Risques professionnels
  abattementImpotSalaire: 0.28,              // Abattement forfaitaire après CNSS
  tranchesImpotSalaire: [
    // Bornes ANNUELLES (cf. bracketScale: 'annual')
    { min: 0,           max: 900_000,     taux: 0.00 },
    { min: 900_001,     max: 3_000_000,   taux: 0.03 },
    { min: 3_000_001,   max: 6_000_000,   taux: 0.10 },
    { min: 6_000_001,   max: 9_000_000,   taux: 0.15 },
    { min: 9_000_001,   max: 12_000_000,  taux: 0.20 },
    { min: 12_000_001,  max: 15_000_000,  taux: 0.25 },
    { min: 15_000_001,  max: 20_000_000,  taux: 0.30 },
    { min: 20_000_001,  max: Infinity,    taux: 0.35 },
  ],
  creditImpotMarieSansEnfant: 0,             // Togo : déduction 10 000 FCFA/mois/personne (max 6)
  creditImpotParEnfant: [10_000, 20_000, 30_000],
  labelImpotSalaire: 'IRPP — Impôt sur le Revenu des Personnes Physiques',
  labelCaisseSociale: 'CNSS',
  leaveRules: {
    maternityWeeks: 14,
    maternitySplit: { before: 6, after: 8 },
    maternityPayRate: 1.0,
    maternityFunding: 'social',           // CNSS Togo couvre 100% via IJSS
    paternityDays: 3,
    paternityFunding: 'employer',
    workAccidentDayJEmployer: false,
    workAccidentIjssRate: 0.6667,
    workAccidentMaxMonths: 12,
    sickLeaveMaintien: [
      { minYears: 0, rate: 0.5 },
      { minYears: 1, rate: 1.0 },
    ],
    annualLeaveDaysPerMonth: 2.5,
    bereavementDays: 3,
    workingDaysPerWeek: 6,
    overtimeRates: { weekly: 0.20, night: 0.5, sunday: 0.65, holiday: 1.0 },
  },
  notes: 'Sources: CNSS.tg (cnss.tg/employeurs/cotisations-sociales/), togofirst.com, ' +
         'Code général des impôts Togo. Barème IRPP ANNUEL — déduction familiale ' +
         '10 000 FCFA/mois/personne (max 6). À valider avant activation.',
}

// Burkina Faso — CNSS + IUTS 2024
export const BFA_2024: LegislationPack = {
  seniorityBonus: {
    steps: [{ years: 3, rate: 0.05 }],
    incrementPerYear: 0.01,
    maxRate: null,
    base: 'base_salary',
    source: 'D\u00e9cret n\u00b0 2010-810/PRES/PM/MTSS du 31/12/2010, art. 9 (et non art. 5, qui porte sur l\'assiette) : 5 % apr\u00e8s 3 ans, +1 % par ann\u00e9e suppl\u00e9mentaire. NON LU DE PREMI\u00c8RE MAIN (PDF officiel en 404) : assiette exacte et existence d\'un plafond non v\u00e9rifi\u00e9es.',
    confidence: 'to_confirm',
  },
  code: 'BFA-2024',
  name: 'Burkina Faso — CNSS + IUTS 2024',
  countryCode: 'BFA',
  year: 2024,
  currency: 'XOF',
  bracketScale: 'monthly',
  status: 'active',
  smigMensuel: 45_000,                       // Conseil des ministres du 29/06/2023
  plafondCnpsRetraite: 800_000,              // arrêté 2022-067 du 30/08/2022
  plafondCnpsAtPf: 800_000,
  tauxCotisationRetraiteSalarie: 0.055,      // CNSS BF (décret 2023-0129)
  tauxCotisationRetraitePatronal: 0.085,
  tauxCotisationPfPatronal: 0.06,
  tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.015,              // risques professionnels : taux unique 1,5 %
  tauxAtMin: 0.015,
  tauxAtMax: 0.015,
  // CGI BF art. 111 : abattement forfaitaire 25 % du SALAIRE DE BASE
  // (20 % catégories supérieures — non modélisé : la catégorie n'est pas au contrat)
  abattementImpotSalaire: 0.25,
  abattementSurSalaireBase: true,
  // CGI BF art. 113 : 8/10/12/14 % de l'IUTS pour 1/2/3/4 charges
  reductionImpotPctParCharges: [0, 0.08, 0.10, 0.12, 0.14],
  // CGI BF art. 112 (à jour LF 2021)
  tranchesImpotSalaire: [
    { min: 0,        max: 30_000,   taux: 0.000 },
    { min: 30_001,   max: 50_000,   taux: 0.121 },
    { min: 50_001,   max: 80_000,   taux: 0.139 },
    { min: 80_001,   max: 120_000,  taux: 0.157 },
    { min: 120_001,  max: 170_000,  taux: 0.184 },
    { min: 170_001,  max: 250_000,  taux: 0.217 },
    { min: 250_001,  max: Infinity, taux: 0.250 },
  ],
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'IUTS — Impôt Unique sur Traitements et Salaires',
  labelCaisseSociale: 'CNSS',
  leaveRules: {
    maternityWeeks: 14, maternitySplit: { before: 4, after: 10 },
    maternityPayRate: 1.0, maternityFunding: 'shared',
    paternityDays: 3, paternityFunding: 'employer',
    workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 0.5 }, { minYears: 1, rate: 1.0 }],
    annualLeaveDaysPerMonth: 2.5, bereavementDays: 3, workingDaysPerWeek: 6,
    overtimeRates: { weekly: 0.15, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'Sources : CNSS Burkina, Code général des impôts BF, ' +
         'Code du Travail BF (Loi 028-2008). À valider expert local.',
}

// Sénégal — IPRES + CSS + IR 2024
export const SEN_2024: LegislationPack = {
  seniorityBonus: {
    steps: [{ years: 2, rate: 0.02 }],
    incrementPerYear: 0.01,
    maxRate: 0.25,
    base: 'category_minimum',
    source: 'CCNI, art. 45 \u2014 Cour supr\u00eame du S\u00e9n\u00e9gal, Bulletin des arr\u00eats ch. sociale 2021 : 2 % du salaire minimum de la cat\u00e9gorie apr\u00e8s 2 ans, +1 % par ann\u00e9e en sus jusqu\'\u00e0 la 25e incluse. La CCNI de 2019 reprend le dispositif \u00e0 l\'art. 52.',
    confidence: 'confirmed',
  },
  code: 'SEN-2024',
  name: 'Sénégal — IPRES + CSS + IR 2024',
  countryCode: 'SEN',
  year: 2024,
  currency: 'XOF',
  bracketScale: 'monthly',
  status: 'active',
  smigMensuel: 64_710,
  plafondCnpsRetraite: 432_000,
  plafondCnpsAtPf: 63_000,
  tauxCotisationRetraiteSalarie: 0.056,
  tauxCotisationRetraitePatronal: 0.084,
  tauxCotisationPfPatronal: 0.07,
  tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.01,
  abattementImpotSalaire: 0.30,
  tranchesImpotSalaire: [
    { min: 0,         max: 50_000,     taux: 0.000 },
    { min: 50_001,    max: 145_833,    taux: 0.200 },
    { min: 145_834,   max: 333_333,    taux: 0.250 },
    { min: 333_334,   max: 583_333,    taux: 0.300 },
    { min: 583_334,   max: 1_250_000,  taux: 0.350 },
    { min: 1_250_001, max: Infinity,   taux: 0.400 },
  ],
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'IR — Impôt sur le Revenu',
  labelCaisseSociale: 'IPRES + CSS',
  leaveRules: {
    maternityWeeks: 14, maternitySplit: { before: 6, after: 8 },
    maternityPayRate: 1.0, maternityFunding: 'social',         // CSS Sénégal
    paternityDays: 1, paternityFunding: 'employer',
    workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [
      { minYears: 0, rate: 0.5 }, { minYears: 1, rate: 0.75 }, { minYears: 3, rate: 1.0 },
    ],
    annualLeaveDaysPerMonth: 2.0, bereavementDays: 3,
    workingDaysPerWeek: 5,                                       // ⚠️ Sénégal : 40h lun-ven
    overtimeRates: { weekly: 0.15, night: 0.6, sunday: 0.6, holiday: 1.0 },
  },
  notes: 'Régime sénégalais avec parts familiales (système complexe à implémenter ' +
         'séparément). Sources : IPRES, CSS, Code du Travail SN (Loi 97-17). ' +
         'À valider expert local.',
}

// Mali — INPS + ITS 2024
export const MLI_2024: LegislationPack = {
  seniorityBonus: {
    steps: [{ years: 3, rate: 0.03 }, { years: 5, rate: 0.05 }],
    incrementPerYear: 0.01,
    maxRate: 0.15,
    base: 'category_minimum',
    source: 'Code du travail, art. 97 (loi 2017-21)',
    confidence: 'confirmed',
  },
  code: 'MLI-2024',
  name: 'Mali — INPS + ITS 2024',
  countryCode: 'MLI',
  year: 2024,
  currency: 'XOF',
  bracketScale: 'monthly',
  status: 'active',
  smigMensuel: 40_000,
  plafondCnpsRetraite: 0,
  plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.036,
  tauxCotisationRetraitePatronal: 0.054,
  tauxCotisationPfPatronal: 0.08,
  tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.02,
  abattementImpotSalaire: 0.0,
  tranchesImpotSalaire: [
    { min: 0,        max: 175_000,   taux: 0.000 },
    { min: 175_001,  max: 600_000,   taux: 0.050 },
    { min: 600_001,  max: 1_200_000, taux: 0.130 },
    { min: 1_200_001,max: Infinity,  taux: 0.300 },
  ],
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'ITS — Impôt sur Traitements et Salaires',
  labelCaisseSociale: 'INPS',
  leaveRules: {
    maternityWeeks: 14, maternitySplit: { before: 6, after: 8 },
    maternityPayRate: 1.0, maternityFunding: 'social',
    paternityDays: 3, paternityFunding: 'employer',
    workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 0.5 }, { minYears: 1, rate: 1.0 }],
    annualLeaveDaysPerMonth: 2.5, bereavementDays: 3, workingDaysPerWeek: 6,
    overtimeRates: { weekly: 0.10, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'Sources : INPS Mali, Code du Travail ML (Loi 92-020). À valider expert local.',
}

// Niger — CNSS + ITS 2024
export const NER_2024: LegislationPack = {
  seniorityBonus: {
    steps: [{ years: 3, rate: 0.03 }],
    incrementPerYear: 0.01,
    maxRate: 0.24,
    base: 'category_minimum',
    source: 'CCI du 15/12/1972, art. 47 \u2014 NON LU DE PREMI\u00c8RE MAIN : mfpt.gouv.ne ne sert le PDF qu\'en HTTP simple. Les sources concordent sur 3 % apr\u00e8s 3 ans puis +1 %/an jusqu\'\u00e0 la 24e ann\u00e9e, sur le minimum cat\u00e9goriel, mais WageIndicator affiche 1,3 %. \u00c0 trancher sur le texte officiel.',
    confidence: 'to_confirm',
  },
  code: 'NER-2024',
  name: 'Niger — CNSS + ITS 2024',
  countryCode: 'NER',
  year: 2024,
  currency: 'XOF',
  bracketScale: 'monthly',
  status: 'active',
  smigMensuel: 30_047,
  plafondCnpsRetraite: 0,
  plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.0525,
  tauxCotisationRetraitePatronal: 0.065,
  tauxCotisationPfPatronal: 0.085,
  tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.0175,
  abattementImpotSalaire: 0.17,
  tranchesImpotSalaire: [
    { min: 0,        max: 25_000,    taux: 0.010 },
    { min: 25_001,   max: 50_000,    taux: 0.020 },
    { min: 50_001,   max: 100_000,   taux: 0.060 },
    { min: 100_001,  max: 165_000,   taux: 0.130 },
    { min: 165_001,  max: 330_000,   taux: 0.250 },
    { min: 330_001,  max: 1_000_000, taux: 0.320 },
    { min: 1_000_001,max: Infinity,  taux: 0.350 },
  ],
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'ITS — Impôt sur Traitements et Salaires',
  labelCaisseSociale: 'CNSS',
  leaveRules: {
    maternityWeeks: 14, maternitySplit: { before: 6, after: 8 },
    maternityPayRate: 0.5, maternityFunding: 'shared',           // 50% CNSS / 50% employeur
    paternityDays: 1, paternityFunding: 'employer',
    workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 0.5 }, { minYears: 1, rate: 1.0 }],
    annualLeaveDaysPerMonth: 2.5, bereavementDays: 3, workingDaysPerWeek: 6,
    overtimeRates: { weekly: 0.10, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'Sources : CNSS Niger, Code du Travail NE (Loi 2012-45). À valider expert local.',
}

// Tchad — CNPS + IRPP 2024 (CEMAC, devise XAF)
// ATTENTION : Tchad est hors UEMOA — devise XAF (CEMAC), pas XOF
export const TCD_2024: LegislationPack = {
  code: 'TCD-2024',
  name: 'Tchad — CNPS + IRPP 2024',
  countryCode: 'TCD',
  year: 2024,
  currency: 'XAF',
  bracketScale: 'annual',
  status: 'active',
  smigMensuel: 60_000,                       // wageindicator.org / Loi 09.004
  plafondCnpsRetraite: 500_000,              // cnps-tchad.com — plafond uniforme
  plafondCnpsAtPf: 500_000,
  tauxCotisationRetraiteSalarie: 0.035,      // 3,5% salarié (retraite uniquement)
  tauxCotisationRetraitePatronal: 0.05,      // 5% employeur
  tauxCotisationPfPatronal: 0.075,           // 7,5% PF/maternité
  tauxCotisationMaternitePatronal: 0.0,      // intégré dans PF
  tauxAtDefaultPatronal: 0.04,               // 4% AT (uniforme)
  abattementImpotSalaire: 0.0,
  tranchesImpotSalaire: [
    // Bornes ANNUELLES en XAF — source : PwC Tax Summaries Chad (août 2024)
    { min: 0,           max: 800_000,     taux: 0.000  },
    { min: 800_001,     max: 6_000_000,   taux: 0.105  },
    { min: 6_000_001,   max: 7_500_000,   taux: 0.150  },
    { min: 7_500_001,   max: 9_000_000,   taux: 0.200  },
    { min: 9_000_001,   max: 12_000_000,  taux: 0.250  },
    { min: 12_000_001,  max: Infinity,    taux: 0.300  },
  ],
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'IRPP — Impôt sur le Revenu des Personnes Physiques',
  labelCaisseSociale: 'CNPS Tchad',
  leaveRules: {
    maternityWeeks: 14,
    maternitySplit: { before: 6, after: 8 },
    maternityPayRate: 1.0,
    maternityFunding: 'social',
    paternityDays: 1,                      // Tchad : pas explicite, 1 j. conventionnel
    paternityFunding: 'employer',
    workAccidentDayJEmployer: false,
    workAccidentIjssRate: 0.6667,
    workAccidentMaxMonths: 12,
    // Tchad : barème ancienneté étendu (source : rivermate.com/guides/chad/leave)
    sickLeaveMaintien: [
      { minYears: 0, rate: 1.0 },          // <5 ans : 6 mois plein
      { minYears: 5, rate: 1.0 },          // 5-10 ans : 6 mois plein + 6 mois 50%
      { minYears: 10, rate: 1.0 },         // >10 ans : 12 mois plein
    ],
    annualLeaveDaysPerMonth: 2.0,          // 24 j/an = 2 j/mois
    bereavementDays: 3,
    workingDaysPerWeek: 6,
    overtimeRates: { weekly: 0.30, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'Sources : CNPS Tchad (cnps-tchad.com), PwC Worldwide Tax Summaries Chad ' +
         '(mise à jour août 2024), rivermate.com/guides/chad/leave. Devise XAF ' +
         '(CEMAC, pas UEMOA). SMIG stagnant à 60 000 XAF depuis 2011. À valider ' +
         'avec expert paie local. Note : maintien maladie complexe (durées par ' +
         'palier ancienneté) — leaveRules.sickLeaveMaintien simplifié.',
}

// Nigeria — PAYE + Pension 2024 (devise NGN, hors zone franc)
// ATTENTION : barème NTA 2025 plus favorable s'applique à partir de 2026
export const NGA_2024: LegislationPack = {
  code: 'NGA-2024',
  name: 'Nigeria — PAYE + Pension 2024',
  countryCode: 'NGA',
  year: 2024,
  currency: 'NGN',
  bracketScale: 'annual',
  status: 'active',
  smigMensuel: 70_000,                       // 70 000 NGN/mois (eff. 1er mai 2024)
  plafondCnpsRetraite: 0,
  plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.08,       // Pension contribution 8% employee
  tauxCotisationRetraitePatronal: 0.10,      // 10% employer
  tauxCotisationPfPatronal: 0.025,           // NHF 2,5% (charge salarié réelle, simplifié patronal)
  tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.01,               // EC Scheme — approximatif
  abattementImpotSalaire: 0.0,               // Nigeria : pas d'abattement % mais CRA fixe
  tranchesImpotSalaire: [
    // Bornes ANNUELLES en NGN — source : PwC Worldwide Tax Summaries Nigeria
    { min: 0,           max: 300_000,     taux: 0.07 },
    { min: 300_001,     max: 600_000,     taux: 0.11 },
    { min: 600_001,     max: 1_100_000,   taux: 0.15 },
    { min: 1_100_001,   max: 1_600_000,   taux: 0.19 },
    { min: 1_600_001,   max: 3_200_000,   taux: 0.21 },
    { min: 3_200_001,   max: Infinity,    taux: 0.24 },
  ],
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'PAYE — Pay As You Earn (PIT)',
  labelCaisseSociale: 'PenCom / NHF',
  // Nigeria Labour Act (CAP L1) + PRA 2014
  leaveRules: {
    maternityWeeks: 12,                    // Labour Act CAP L1 — minimum 12 sem.
    maternitySplit: { before: 6, after: 6 },
    maternityPayRate: 0.5,                 // 50% au minimum si ancienneté ≥ 6 mois
    maternityFunding: 'employer',
    paternityDays: 14,                     // Federal civil service uniquement
    paternityFunding: 'employer',
    workAccidentDayJEmployer: false,
    workAccidentIjssRate: 1.0,             // ECS — Employee Compensation Scheme
    workAccidentMaxMonths: 24,
    sickLeaveMaintien: [
      { minYears: 0, rate: 1.0 },          // up to 12 working days/year full pay
    ],
    annualLeaveDaysPerMonth: 0.5,          // 6 j ouvrables/an (12 mois service)
    bereavementDays: 3,
    workingDaysPerWeek: 5,                 // ⚠️ Nigeria : lun-ven (40h)
    overtimeRates: { weekly: 0.50, night: 0.5, sunday: 1.0, holiday: 1.0 },
  },
  notes: 'Sources : PwC Worldwide Tax Summaries Nigeria, FIRS, PenCom, ' +
         'Labour Act CAP L1, africa-hr.com. Barème PAYE ANNUEL en NGN. ' +
         'NTA 2025 introduit un barème plus progressif applicable 2026 ' +
         '(à intégrer dans NGA-2026). Le calcul réel inclut la Consolidated ' +
         'Relief Allowance (CRA = 200 000 NGN + 20% du brut) non encore ' +
         'implémentée dans le moteur générique. Paternité : Labour Act ne la ' +
         'prévoit pas — 14 jours appliqués au civil service fédéral. À valider.',
}

// Ghana — PAYE (GRA) + SSNIT 2024 (CEDEAO anglophone, GHS). Non-OHADA, structure
// proche du Nigeria (PAYE + caisse contributive). status='active'.
export const GHA_2024: LegislationPack = {
  code: 'GHA-2024',
  name: 'Ghana — PAYE + SSNIT 2024',
  countryCode: 'GHA',
  year: 2024,
  currency: 'GHS',
  bracketScale: 'monthly',
  status: 'active',
  smigMensuel: 490,                          // ~ NDMW 18,15 GHS/j × 27 j (GH 2024)
  plafondCnpsRetraite: 0,                     // SSNIT max insurable earning non modélisé (à valider)
  plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.055,       // SSNIT part salarié 5,5 % (Act 766)
  tauxCotisationRetraitePatronal: 0.13,       // SSNIT part employeur 13 % (Tier 1 + Tier 2 = 18,5 %)
  tauxCotisationPfPatronal: 0.0,
  tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.0,                 // pas de branche AT séparée (Workmen's Comp. à charge employeur)
  abattementImpotSalaire: 0.0,               // Ghana : pas d'abattement %, réliefs spécifiques (non modélisés)
  tranchesImpotSalaire: [
    // Bornes MENSUELLES en GHS — source : GRA PAYE 2024 (barème résidents)
    { min: 0,        max: 490,     taux: 0.00 },
    { min: 491,      max: 600,     taux: 0.05 },
    { min: 601,      max: 730,     taux: 0.10 },
    { min: 731,      max: 3_730,   taux: 0.175 },
    { min: 3_731,    max: 20_125,  taux: 0.25 },
    { min: 20_126,   max: 50_416,  taux: 0.30 },
    { min: 50_417,   max: Infinity, taux: 0.35 },
  ],
  creditImpotMarieSansEnfant: 0,
  creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'PAYE — Pay As You Earn (Income Tax)',
  labelCaisseSociale: 'SSNIT',
  // Labour Act 2003 (Act 651)
  leaveRules: {
    maternityWeeks: 12,                       // Act 651 s.57 — 12 semaines (14 si complications/multiples)
    maternitySplit: { before: 0, after: 12 },
    maternityPayRate: 1.0,                    // plein salaire
    maternityFunding: 'employer',
    paternityDays: 0,                         // non statutaire
    workAccidentDayJEmployer: true,           // Workmen's Compensation Act — employeur responsable
    workAccidentIjssRate: 1.0,
    workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 1.0 }],
    annualLeaveDaysPerMonth: 1.25,            // 15 j ouvrables/an (Act 651 s.20)
    bereavementDays: 3,
    workingDaysPerWeek: 5,                    // 40h/sem, lun-ven
    overtimeRates: { weekly: 0.5, night: 0.5, sunday: 1.0, holiday: 1.0 },
  },
  notes: 'Sources : Ghana Revenue Authority (PAYE 2024, barème résidents converti en mensuel), ' +
         'SSNIT (Act 766 : 18,5 % = 5,5 % salarié + 13 % employeur, Tier 1+2), Labour Act 2003 ' +
         '(Act 651). NON MODÉLISÉ / À VALIDER PAR EXPERT LOCAL : plafond SSNIT (max insurable ' +
         'earning ~GHS 52 000/mois), réliefs fiscaux (mariage, enfants, formation, prêt immo), ' +
         'NHF/NHIL, Tier 3 facultatif. Devise GHS (Cedi).',
}

// ─── Packs CEMAC + UEMOA complémentaires (campagne 2026-06-23) ────────────────
// Valeurs recherchées sur sources officielles/PwC/CLEISS, documentées dans
// docs/referentiel-paie-afrique.md (confiance + sources par pays). Actifs ;
// restent NON modélisés : quotient familial, cotisation santé distincte,
// surtaxes — contrôle par un expert local avant production. Retour en `stub`
// possible par surcharge DB (`status_override`).

// Cameroun — CNPS + IRPP 2024 (CEMAC, XAF)
export const CMR_2024: LegislationPack = {
  code: 'CMR-2024', name: 'Cameroun — CNPS + IRPP 2024', countryCode: 'CMR', year: 2024,
  currency: 'XAF', bracketScale: 'annual', status: 'active',
  smigMensuel: 60_000,
  plafondCnpsRetraite: 750_000, plafondCnpsAtPf: 750_000,
  tauxCotisationRetraiteSalarie: 0.042, tauxCotisationRetraitePatronal: 0.042,
  tauxCotisationPfPatronal: 0.07, tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.0175, tauxAtMin: 0.0175, tauxAtMax: 0.05,
  abattementImpotSalaire: 0.30,
  tranchesImpotSalaire: [
    { min: 0,          max: 2_000_000, taux: 0.10 },
    { min: 2_000_001,  max: 3_000_000, taux: 0.15 },
    { min: 3_000_001,  max: 5_000_000, taux: 0.25 },
    { min: 5_000_001,  max: Infinity,  taux: 0.35 },
  ],
  creditImpotMarieSansEnfant: 0, creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'IRPP — Impôt sur le Revenu des Personnes Physiques',
  labelCaisseSociale: 'CNPS',
  leaveRules: {
    maternityWeeks: 14, maternitySplit: { before: 6, after: 8 }, maternityPayRate: 1.0, maternityFunding: 'social',
    paternityDays: 0, workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 1.0 }], annualLeaveDaysPerMonth: 1.5, bereavementDays: 3,
    workingDaysPerWeek: 6, overtimeRates: { weekly: 0.20, night: 0.5, sunday: 0.4, holiday: 1.0 },
  },
  notes: 'CNPS sal 4,2%/pat 4,2%+7%PF+1,75-5%AT, plafond 750k (cnps.cm/CLEISS). IRPP annuel ' +
         'après abattement 30% plafonné 400k/mois (impots.cm, Circ. LF 2024). NON MODÉLISÉ : ' +
         'CAC 10% IRPP, CFC 1%sal+1,5%pat, FNE 1%pat, CRTV. Voir docs/referentiel-paie-afrique.md.',
}

// Gabon — CNSS + CNAMGS + IRPP 2024 (CEMAC, XAF)
export const GAB_2024: LegislationPack = {
  code: 'GAB-2024', name: 'Gabon — CNSS + CNAMGS + IRPP 2024', countryCode: 'GAB', year: 2024,
  currency: 'XAF', bracketScale: 'annual', status: 'active',
  smigMensuel: 150_000,
  plafondCnpsRetraite: 1_500_000, plafondCnpsAtPf: 1_500_000,
  tauxCotisationRetraiteSalarie: 0.045, tauxCotisationRetraitePatronal: 0.05,
  tauxCotisationPfPatronal: 0.121, tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.03,
  abattementImpotSalaire: 0.20,
  tranchesImpotSalaire: [
    { min: 0,          max: 1_500_000,  taux: 0.00 },
    { min: 1_500_001,  max: 1_920_000,  taux: 0.05 },
    { min: 1_920_001,  max: 2_700_000,  taux: 0.10 },
    { min: 2_700_001,  max: 3_600_000,  taux: 0.15 },
    { min: 3_600_001,  max: 5_160_000,  taux: 0.20 },
    { min: 5_160_001,  max: 7_500_000,  taux: 0.25 },
    { min: 7_500_001,  max: 11_000_000, taux: 0.30 },
    { min: 11_000_001, max: Infinity,   taux: 0.35 },
  ],
  creditImpotMarieSansEnfant: 0, creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'IRPP — Impôt sur le Revenu des Personnes Physiques',
  labelCaisseSociale: 'CNSS + CNAMGS',
  leaveRules: {
    maternityWeeks: 14, maternitySplit: { before: 6, after: 8 }, maternityPayRate: 1.0, maternityFunding: 'social',
    paternityDays: 0, workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 0.5 }, { minYears: 1, rate: 1.0 }], annualLeaveDaysPerMonth: 2.0,
    bereavementDays: 3, workingDaysPerWeek: 6, overtimeRates: { weekly: 0.10, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'PwC Tax Summaries Gabon + CLEISS. Salarié 4,5% = CNSS pension 2,5% + CNAMGS santé 2%. ' +
         'Patronal 20,1% (pension 5 + PF 8 + AT 3 + CNAMGS 4,1 replié dans PF). Plafond 1,5M/mois. ' +
         'IRPP annuel abattement 20%. NON MODÉLISÉ : quotient familial 1-4,5 parts, TCTS 5% (exo<150k).',
}

// Congo (Brazzaville) — CNSS + IRPP 2024 (CEMAC, XAF)
export const COG_2024: LegislationPack = {
  code: 'COG-2024', name: 'Congo (Brazzaville) — CNSS + IRPP 2024', countryCode: 'COG', year: 2024,
  currency: 'XAF', bracketScale: 'annual', status: 'active',
  smigMensuel: 90_000,
  plafondCnpsRetraite: 1_200_000, plafondCnpsAtPf: 1_200_000,
  tauxCotisationRetraiteSalarie: 0.04, tauxCotisationRetraitePatronal: 0.08,
  tauxCotisationPfPatronal: 0.1003, tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.0225,
  abattementImpotSalaire: 0.20,
  tranchesImpotSalaire: [
    { min: 0,          max: 464_000,    taux: 0.01 },
    { min: 464_001,    max: 1_000_000,  taux: 0.10 },
    { min: 1_000_001,  max: 3_000_000,  taux: 0.25 },
    { min: 3_000_001,  max: Infinity,   taux: 0.40 },
  ],
  creditImpotMarieSansEnfant: 0, creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'IRPP — Impôt sur le Revenu des Personnes Physiques',
  labelCaisseSociale: 'CNSS',
  leaveRules: {
    maternityWeeks: 15, maternitySplit: { before: 6, after: 9 }, maternityPayRate: 0.5, maternityFunding: 'social',
    paternityDays: 0, workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 0.5 }, { minYears: 1, rate: 1.0 }], annualLeaveDaysPerMonth: 2.0,
    bereavementDays: 3, workingDaysPerWeek: 6, overtimeRates: { weekly: 0.10, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'PwC Tax Summaries Congo + CLEISS. Salarié CNSS 4% (plafond ~1,2M/mois ≈ 21952€/an). ' +
         'IRPP annuel abattement 20% (à confirmer). Patronal estimé (retraite 8 + PF 10,03 + AT 2,25). ' +
         'NON MODÉLISÉ : Taxe Unique sur Salaires 7,5%. Maternité 15 sem. indemnité 50%. À valider CNSS.cg.',
}

// Centrafrique — CNSS + IRPP 2024 (CEMAC, XAF) — ESTIMATION (données rares)
export const CAF_2024: LegislationPack = {
  code: 'CAF-2024', name: 'Centrafrique — CNSS + IRPP 2024 (estimation)', countryCode: 'CAF', year: 2024,
  currency: 'XAF', bracketScale: 'annual', status: 'active',
  smigMensuel: 35_000,
  plafondCnpsRetraite: 0, plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.03, tauxCotisationRetraitePatronal: 0.07,
  tauxCotisationPfPatronal: 0.06, tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.03,
  abattementImpotSalaire: 0.0,
  tranchesImpotSalaire: [
    { min: 0,          max: 1_500_000,  taux: 0.00 },
    { min: 1_500_001,  max: 4_000_000,  taux: 0.10 },
    { min: 4_000_001,  max: 8_000_000,  taux: 0.20 },
    { min: 8_000_001,  max: Infinity,   taux: 0.30 },
  ],
  creditImpotMarieSansEnfant: 0, creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'IRPP — Impôt sur le Revenu des Personnes Physiques',
  labelCaisseSociale: 'CNSS',
  leaveRules: {
    maternityWeeks: 14, maternitySplit: { before: 6, after: 8 }, maternityPayRate: 0.5, maternityFunding: 'social',
    paternityDays: 0, workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 0.5 }], annualLeaveDaysPerMonth: 2.0, bereavementDays: 3,
    workingDaysPerWeek: 6, overtimeRates: { weekly: 0.10, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'ESTIMATION RÉGIONALE CEMAC — quasi aucune donnée RCA en ligne (CNSS couvre <2% population). ' +
         'SMIG, taux, barème À CONFIRMER impérativement (CNSS RCA / DGI Centrafrique). NE PAS ACTIVER sans source officielle.',
}

// Guinée équatoriale — INSESO + IRPF 2024 (CEMAC, XAF, doc espagnole)
export const GNQ_2024: LegislationPack = {
  code: 'GNQ-2024', name: 'Guinée équatoriale — INSESO + IRPF 2024', countryCode: 'GNQ', year: 2024,
  currency: 'XAF', bracketScale: 'annual', status: 'active',
  smigMensuel: 128_000,
  plafondCnpsRetraite: 0, plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.05, tauxCotisationRetraitePatronal: 0.225,
  tauxCotisationPfPatronal: 0.0, tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.0,
  abattementImpotSalaire: 0.0,
  tranchesImpotSalaire: [
    { min: 0,          max: 1_400_000,  taux: 0.00 },
    { min: 1_400_001,  max: 5_000_000,  taux: 0.10 },
    { min: 5_000_001,  max: 10_000_000, taux: 0.15 },
    { min: 10_000_001, max: 15_000_000, taux: 0.20 },
    { min: 15_000_001, max: Infinity,   taux: 0.25 },
  ],
  creditImpotMarieSansEnfant: 0, creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'IRPF — Impuesto sobre la Renta de las Personas Físicas',
  labelCaisseSociale: 'INSESO',
  leaveRules: {
    maternityWeeks: 12, maternitySplit: { before: 6, after: 6 }, maternityPayRate: 1.0, maternityFunding: 'social',
    paternityDays: 0, workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 0.5 }], annualLeaveDaysPerMonth: 2.5, bereavementDays: 3,
    workingDaysPerWeek: 5, overtimeRates: { weekly: 0.25, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'IRPF annuel 0-25% vérifié PwC Tax Summaries Equatorial Guinea. INSESO salarié 4,5% + WPF 0,5%; ' +
         'patronal 21,5% + WPF 1% (sources secondaires, à confirmer INSESO). Doc en espagnol. À valider.',
}

// Guinée-Bissau — INSS + Imposto Profissional 2024 (UEMOA lusophone, XOF)
export const GNB_2024: LegislationPack = {
  code: 'GNB-2024', name: 'Guinée-Bissau — INSS + Imposto Profissional 2024', countryCode: 'GNB', year: 2024,
  currency: 'XOF', bracketScale: 'monthly', status: 'active',
  smigMensuel: 50_000,
  plafondCnpsRetraite: 0, plafondCnpsAtPf: 0,
  tauxCotisationRetraiteSalarie: 0.08, tauxCotisationRetraitePatronal: 0.14,
  tauxCotisationPfPatronal: 0.0, tauxCotisationMaternitePatronal: 0.0,
  tauxAtDefaultPatronal: 0.02,
  abattementImpotSalaire: 0.0,
  tranchesImpotSalaire: [
    // CANDIDAT NON CONFIRMÉ (Código do Imposto Profissional, Decreto 4/84 art. 27) — à valider
    { min: 0,        max: 100_000,   taux: 0.10 },
    { min: 100_001,  max: 300_000,   taux: 0.20 },
    { min: 300_001,  max: 500_000,   taux: 0.30 },
    { min: 500_001,  max: Infinity,  taux: 0.35 },
  ],
  creditImpotMarieSansEnfant: 0, creditImpotParEnfant: [0, 0, 0],
  labelImpotSalaire: 'Imposto Profissional',
  labelCaisseSociale: 'INSS',
  leaveRules: {
    maternityWeeks: 9, maternitySplit: { before: 0, after: 9 }, maternityPayRate: 1.0, maternityFunding: 'employer',
    paternityDays: 0, workAccidentDayJEmployer: false, workAccidentIjssRate: 0.6667, workAccidentMaxMonths: 12,
    sickLeaveMaintien: [{ minYears: 0, rate: 0.5 }], annualLeaveDaysPerMonth: 2.5, bereavementDays: 3,
    workingDaysPerWeek: 5, overtimeRates: { weekly: 0.5, night: 0.5, sunday: 0.5, holiday: 1.0 },
  },
  notes: 'SSA/ISSA + Britacom (Sistema Fiscal Guineense 2025). INSS sal 8%/pat 14%, AT 2%, PAS de prestations ' +
         'familiales, pas de plafond, Imposto do Selo 0,3% (non modélisé). SMIG 50k (décret déc. 2024). ' +
         'BARÈME Imposto Profissional NON CONFIRMÉ (sources contradictoires) — tranches = CANDIDAT à valider ' +
         '(Código do Imposto Profissional, Decreto 4/84 art. 27). Lusophone, IVA depuis 2025.',
}

export const LEGISLATION_PACKS: Record<string, LegislationPack> = {
  'CIV-2024': CIV_2024,
  'BEN-2024': BEN_2024,
  'TGO-2024': TGO_2024,
  'BFA-2024': BFA_2024,
  'SEN-2024': SEN_2024,
  'MLI-2024': MLI_2024,
  'NER-2024': NER_2024,
  'TCD-2024': TCD_2024,
  'NGA-2024': NGA_2024,
  'GHA-2024': GHA_2024,
  'CMR-2024': CMR_2024,
  'GAB-2024': GAB_2024,
  'COG-2024': COG_2024,
  'CAF-2024': CAF_2024,
  'GNQ-2024': GNQ_2024,
  'GNB-2024': GNB_2024,
}

/** Pack par défaut : CI 2024 — garantit le comportement existant. */
export const DEFAULT_LEGISLATION_PACK = CIV_2024

export function getLegislationPack(code: string | null | undefined): LegislationPack {
  if (!code) return DEFAULT_LEGISLATION_PACK
  return LEGISLATION_PACKS[code] ?? DEFAULT_LEGISLATION_PACK
}

// Mapping pays ISO-3 → pack législatif applicable. Sert au paramétrage tenant :
// l'admin choisit un PAYS, le pack correspondant s'installe automatiquement.
/**
 * Pays ISO-3 → code de pack. SOURCE UNIQUE : le résolveur de contexte de paie
 * en tenait une COPIE, restée bloquée à neuf pays — un tenant camerounais,
 * ghanéen, gabonais, congolais, centrafricain, équato-guinéen ou
 * bissau-guinéen se voyait donc appliquer la législation IVOIRIENNE (SMIG,
 * CNPS, ITS, devise) sans le moindre avertissement. Ne jamais redupliquer
 * cette table.
 */
export const COUNTRY_TO_PACK_CODE: Record<string, string> = {
  CIV: 'CIV-2024', BEN: 'BEN-2024', TGO: 'TGO-2024', BFA: 'BFA-2024',
  SEN: 'SEN-2024', MLI: 'MLI-2024', NER: 'NER-2024', TCD: 'TCD-2024', NGA: 'NGA-2024',
  CMR: 'CMR-2024', GAB: 'GAB-2024', COG: 'COG-2024', CAF: 'CAF-2024',
  GNQ: 'GNQ-2024', GNB: 'GNB-2024', GHA: 'GHA-2024',
}

/** Pack législatif d'un pays ISO-3 (null si le pays n'est pas pris en charge). */
export function getPackByCountry(countryCode: string | null | undefined): LegislationPack | null {
  if (!countryCode) return null
  const code = COUNTRY_TO_PACK_CODE[countryCode.toUpperCase()]
  return code ? (LEGISLATION_PACKS[code] ?? null) : null
}

/** Le pays ISO-3 est-il pris en charge (un pack existe) ? */
export function isSupportedCountry(countryCode: string | null | undefined): boolean {
  return !!countryCode && countryCode.toUpperCase() in COUNTRY_TO_PACK_CODE
}

/** Libellés FR des pays pris en charge (pour l'UI de paramétrage). */
export const COUNTRY_LABELS: Record<string, string> = {
  CIV: 'Côte d\'Ivoire', BEN: 'Bénin', TGO: 'Togo', BFA: 'Burkina Faso',
  SEN: 'Sénégal', MLI: 'Mali', NER: 'Niger', TCD: 'Tchad', NGA: 'Nigeria',
  CMR: 'Cameroun', GAB: 'Gabon', COG: 'Congo', CAF: 'Centrafrique',
  GNQ: 'Guinée équatoriale', GNB: 'Guinée-Bissau', GHA: 'Ghana',
}

/**
 * Liste des pays sélectionnables au paramétrage tenant (résumé pour le sélecteur).
 * Triée : pack actif d'abord, puis ordre alphabétique du libellé.
 */
export function listCountries(): Array<{
  countryCode: string; packCode: string; name: string
  status: 'active' | 'stub'; currency: LegislationPack['currency']; smigMensuel: number
}> {
  return Object.entries(COUNTRY_TO_PACK_CODE)
    .map(([countryCode, packCode]) => {
      const p = LEGISLATION_PACKS[packCode]!
      return {
        countryCode, packCode, name: COUNTRY_LABELS[countryCode] ?? p.name,
        status: p.status, currency: p.currency, smigMensuel: p.smigMensuel,
      }
    })
    .sort((a, b) =>
      a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'active' ? -1 : 1)
}

/**
 * Applique une SURCHARGE de base de données (sous-ensemble de champs + statut) à un
 * pack défini en code. Architecture hybride : le code reste la référence versionnée ;
 * le super_admin peut surcharger une valeur (ex. nouveau SMIG) ou activer un pack.
 */
export function applyPackOverride(
  base: LegislationPack,
  override: { overrides?: Record<string, unknown> | null; status_override?: string | null } | null | undefined,
): LegislationPack {
  if (!override) return base
  const merged = { ...base, ...(override.overrides ?? {}) } as LegislationPack
  if (override.status_override === 'active' || override.status_override === 'stub') {
    merged.status = override.status_override
  }
  return merged
}
