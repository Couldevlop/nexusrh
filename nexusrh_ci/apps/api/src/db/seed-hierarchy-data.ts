/**
 * Organisation de démonstration SOTRA — données PURES (aucun accès DB).
 *
 * Alignée sur la hiérarchie de production communiquée par la fondatrice :
 * Nadège Coulibaly (DG, Abidjan) au sommet, avec sous elle Augustin Bamba
 * (DG SOTRA Bouaké), Christophe Fadiga (DGA), le conseil juridique
 * (Ouattara), le secrétariat de direction (Zouhoula), le DAF (Diallo), le DSI
 * (Ehui), la DRH (Atta) et le chef de dépôt ; l'atelier (Yao) et la sécurité
 * (Soro) sous le DGA ; les développeurs sous le chef de projet IT (Camara).
 * Seuls les noms de famille étaient fixés : les prénoms des fonctions autres
 * que DG, DG Bouaké et DGA sont des choix de démo.
 *
 * Consommé par seed.ts (insertion) et par seed-hierarchy.test.ts (invariant :
 * un sommet, zéro orphelin, zéro boucle, au plus 12 subordonnés directs).
 */

export interface SotraLeader {
  key: string
  firstName: string
  lastName: string
  gender: 'M' | 'F'
  dept: string
  title: string
  level: 'cadre' | 'agent_maitrise'
  salary: number
  city: string
  /** Clé du responsable (null = sommet). Toujours une clé définie AVANT. */
  manager: string | null
  seniorityMonths: number
}

/** Dans l'ordre d'insertion : chaque responsable précède ses subordonnés. */
export const SOTRA_LEADERS: readonly SotraLeader[] = [
  { key: 'dg',      firstName: 'Nadège',     lastName: 'Coulibaly', gender: 'F', dept: 'DG',  title: 'Directrice Générale',               level: 'cadre',          salary: 1_800_000, city: 'Abidjan', manager: null,  seniorityMonths: 120 },
  { key: 'dgBke',   firstName: 'Augustin',   lastName: 'Bamba',     gender: 'M', dept: 'DG',  title: 'Directeur Général SOTRA Bouaké',    level: 'cadre',          salary: 1_200_000, city: 'Bouaké',  manager: 'dg',  seniorityMonths: 96 },
  { key: 'dga',     firstName: 'Christophe', lastName: 'Fadiga',    gender: 'M', dept: 'DG',  title: 'Directeur Général Adjoint',         level: 'cadre',          salary: 1_400_000, city: 'Abidjan', manager: 'dg',  seniorityMonths: 108 },
  { key: 'jur',     firstName: 'Mariame',    lastName: 'Ouattara',  gender: 'F', dept: 'DG',  title: 'Conseillère juridique',             level: 'cadre',          salary: 750_000,   city: 'Abidjan', manager: 'dg',  seniorityMonths: 72 },
  { key: 'secdir',  firstName: 'Akissi',     lastName: 'Zouhoula',  gender: 'F', dept: 'DG',  title: 'Secrétaire de direction',           level: 'agent_maitrise', salary: 380_000,   city: 'Abidjan', manager: 'dg',  seniorityMonths: 84 },
  { key: 'daf',     firstName: 'Ibrahim',    lastName: 'Diallo',    gender: 'M', dept: 'FIN', title: 'DAF',                               level: 'cadre',          salary: 1_100_000, city: 'Abidjan', manager: 'dg',  seniorityMonths: 90 },
  { key: 'dsi',     firstName: 'Serge',      lastName: 'Ehui',      gender: 'M', dept: 'IT',  title: 'DSI',                               level: 'cadre',          salary: 1_100_000, city: 'Abidjan', manager: 'dg',  seniorityMonths: 66 },
  { key: 'drh',     firstName: 'Florence',   lastName: 'Atta',      gender: 'F', dept: 'RH',  title: 'DRH',                               level: 'cadre',          salary: 1_050_000, city: 'Abidjan', manager: 'dg',  seniorityMonths: 78 },
  { key: 'cpit',    firstName: 'Mamadou',    lastName: 'Camara',    gender: 'M', dept: 'IT',  title: 'Chef de projet IT',                 level: 'cadre',          salary: 650_000,   city: 'Abidjan', manager: 'dsi', seniorityMonths: 48 },
  { key: 'atelier', firstName: 'Koffi',      lastName: 'Yao',       gender: 'M', dept: 'MTN', title: 'Chef atelier',                      level: 'agent_maitrise', salary: 420_000,   city: 'Abidjan', manager: 'dga', seniorityMonths: 102 },
  { key: 'secu',    firstName: 'Lacina',     lastName: 'Soro',      gender: 'M', dept: 'SEC', title: 'Chef sécurité',                     level: 'agent_maitrise', salary: 300_000,   city: 'Abidjan', manager: 'dga', seniorityMonths: 60 },
  { key: 'com',     firstName: 'Evelyne',    lastName: 'Kassi',     gender: 'F', dept: 'COM', title: 'Responsable commercial & marketing', level: 'cadre',          salary: 700_000,   city: 'Abidjan', manager: 'dga', seniorityMonths: 54 },
  { key: 'carro',   firstName: 'Gilles',     lastName: 'Aké',       gender: 'M', dept: 'MTN', title: "Chef d'équipe carrosserie",         level: 'agent_maitrise', salary: 260_000,   city: 'Abidjan', manager: 'atelier', seniorityMonths: 70 },
]

export interface SotraTeam {
  dept: string
  size: number
  titles: readonly string[]
  /** Responsables (clés de SOTRA_LEADERS ou 'depot'), répartis à tour de rôle. */
  managers: readonly string[]
  salaryRange?: readonly [number, number]
  level?: 'cadre' | 'agent_maitrise' | 'employe' | 'ouvrier'
  /** Mémorise les membres sous `${leadKey}${i}` (relais d'équipe). */
  leadKey?: string
}

/**
 * Collaborateurs, dans l'ordre d'insertion. La PREMIÈRE équipe (une seule
 * personne) est Kouassi (employe@sotra.ci) : Direction Générale, cadre.
 * Aucun intitulé d'encadrement n'est tiré au hasard.
 */
export const SOTRA_TEAMS: readonly SotraTeam[] = [
  { dept: 'DG',  size: 1,  titles: ['Assistant de direction'], managers: ['dga'], salaryRange: [300_000, 600_000] },
  { dept: 'EXP', size: 3,  titles: ['Régulateur'], managers: ['depot'], salaryRange: [160_000, 180_000], level: 'agent_maitrise', leadKey: 'regul' },
  { dept: 'EXP', size: 27, titles: ['Conducteur de bus', 'Receveur', 'Contrôleur', 'Dispatcher'], managers: ['depot'] },
  { dept: 'MTN', size: 8,  titles: ['Mécanicien', 'Technicien'], managers: ['atelier'] },
  { dept: 'MTN', size: 5,  titles: ['Carrossier', 'Électricien auto', 'Magasinier'], managers: ['carro'] },
  { dept: 'FIN', size: 7,  titles: ['Comptable', 'Contrôleur de gestion', 'Trésorier', 'Analyste financier', 'Auditeur interne'], managers: ['daf'] },
  { dept: 'RH',  size: 4,  titles: ['Chargé RH', 'Gestionnaire paie', 'Chargé formation', 'Chargé recrutement'], managers: ['drh'] },
  { dept: 'COM', size: 5,  titles: ['Commercial', 'Chargé de produit', 'Community manager', 'Chargé communication'], managers: ['com'] },
  { dept: 'IT',  size: 2,  titles: ['Développeur', 'Analyste développeur'], managers: ['cpit'] },
  { dept: 'IT',  size: 2,  titles: ['Administrateur système', 'Technicien support'], managers: ['dsi'] },
  { dept: 'SEC', size: 4,  titles: ['Agent de sécurité', 'Rondier'], managers: ['secu'] },
]

/** Responsable de chaque service (code → clé). Tous pendent de la DG. */
export const SOTRA_DEPT_HEADS: Readonly<Record<string, string>> = {
  DG: 'dg', EXP: 'depot', MTN: 'atelier', FIN: 'daf', RH: 'drh', COM: 'com', IT: 'dsi', SEC: 'secu',
}
