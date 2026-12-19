/**
 * Minimum catégoriel — lien entre la fiche salarié et la grille du tenant.
 *
 * `employees.professional_category` stocke la CLÉ de la catégorie de la
 * grille (`platform.tenants.professional_categories`). Les valeurs libres
 * historiques restent valides : une valeur égale à un libellé de la grille est
 * reconnue (et migrée vers la clé à l'enregistrement de la grille), une valeur
 * inconnue reste affichée telle quelle et signalée « hors grille ».
 *
 * Tout lecteur qui affiche ou interprète la catégorie (bulletin, exports,
 * niveau de catégorie du préavis) passe par `categoryDisplayLabel` : il voit
 * le libellé, jamais la clé technique.
 */
import { assertValidSchemaName } from '../utils/schema-name.js'
import type { LegislationPack } from './legislation-packs.js'
import {
  categoriesForCountry, parseProfessionalCategories, type ProfessionalCategory,
} from './professional-categories.service.js'

interface Queryable {
  query<R = unknown>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>
}

export interface ResolvedEmployeeCategory {
  /** Valeur stockée (trim), NULL si vide. */
  raw: string | null
  /** Catégorie de la grille reconnue (clé ou libellé exact). */
  category: ProfessionalCategory | null
  /** Libellé à afficher : celui de la grille, sinon la valeur brute. */
  label: string | null
  /** Minimum de la catégorie (mois complet, temps plein), NULL si inconnu. */
  minimum: number | null
  /** Valeur renseignée mais absente de la grille (grille paramétrée). */
  outOfGrid: boolean
}

const clean = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null

function findCategory(raw: string, list: readonly ProfessionalCategory[]): ProfessionalCategory | null {
  return list.find(c => c.key === raw) ?? list.find(c => c.label.trim() === raw) ?? null
}

/**
 * Catégorie d'un salarié dans la grille, restreinte aux catégories de son pays
 * (`countryCode` du pack de sa filiale) : une catégorie réservée à un autre
 * pays n'apporte pas son minimum.
 */
export function resolveEmployeeCategory(
  rawValue: unknown,
  grid: readonly ProfessionalCategory[],
  countryCode: string | null | undefined,
): ResolvedEmployeeCategory {
  const raw = clean(rawValue)
  if (raw === null) return { raw: null, category: null, label: null, minimum: null, outOfGrid: false }
  const category = findCategory(raw, categoriesForCountry(grid, countryCode))
  if (category) return { raw, category, label: category.label, minimum: category.minimum, outOfGrid: false }
  // Libellé d'une catégorie d'un autre pays : on l'affiche quand même lisiblement.
  const other = findCategory(raw, grid)
  return { raw, category: null, label: other?.label ?? raw, minimum: null, outOfGrid: grid.length > 0 }
}

/** Libellé lisible d'une valeur stockée (clé → libellé ; texte libre inchangé). */
export function categoryDisplayLabel(rawValue: unknown, grid: readonly ProfessionalCategory[]): string | null {
  const raw = clean(rawValue)
  if (raw === null) return null
  return grid.find(c => c.key === raw)?.label ?? raw
}

/**
 * Valeur à stocker pour une saisie : la clé si la saisie est une clé ou un
 * libellé exact de la grille, sinon la saisie telle quelle (compatibilité
 * avec la saisie libre et les imports).
 */
export function normalizeCategoryValue(rawValue: unknown, grid: readonly ProfessionalCategory[]): string | null {
  const raw = clean(rawValue)
  if (raw === null) return null
  return findCategory(raw, grid)?.key ?? raw
}

/**
 * Durée légale hebdomadaire du pack : la première heure supplémentaire moins
 * un (CI : heures supp. à partir de la 41e → 40 h). Sans cette donnée, 40 h —
 * même défaut que la colonne `employees.weekly_hours`.
 */
export function legalWeeklyHours(pack: Pick<LegislationPack, 'leaveRules'>): number {
  const from = pack.leaveRules?.overtimeRates?.weeklyFromHour
  return from !== undefined && from > 1 ? from - 1 : 40
}

/**
 * Minimum rapporté au temps de travail : temps partiel → au prorata des heures
 * (ratio plafonné à 1, un horaire au-delà de la durée légale relève des heures
 * supplémentaires, pas du minimum). Arrondi à l'entier supérieur : le minimum
 * est un plancher, on ne l'abaisse jamais d'un franc par arrondi.
 */
export function effectiveCategoryMinimum(
  minimum: number, weeklyHours: unknown, pack: Pick<LegislationPack, 'leaveRules'>,
): number {
  const legal = legalWeeklyHours(pack)
  const h = typeof weeklyHours === 'number' ? weeklyHours : Number(weeklyHours)
  const ratio = Number.isFinite(h) && h > 0 ? Math.min(1, h / legal) : 1
  return Math.ceil(minimum * ratio - 1e-9)
}

export type CategoryMinimumStatus = 'ok' | 'below' | 'no_minimum' | 'no_category' | 'out_of_grid' | 'no_grid'

export interface CategoryMinimumCheck {
  status: CategoryMinimumStatus
  categoryLabel: string | null
  /** Minimum applicable au salarié (temps de travail compris). */
  required: number | null
  /** Écart à combler (> 0 seulement si `below`). */
  shortfall: number
}

export function checkCategoryMinimum(input: {
  baseSalary: number
  weeklyHours: unknown
  category: unknown
  grid: readonly ProfessionalCategory[]
  pack: Pick<LegislationPack, 'leaveRules' | 'countryCode'>
}): CategoryMinimumCheck {
  const { grid, pack } = input
  if (grid.length === 0) return { status: 'no_grid', categoryLabel: null, required: null, shortfall: 0 }
  const r = resolveEmployeeCategory(input.category, grid, pack.countryCode)
  if (r.raw === null) return { status: 'no_category', categoryLabel: null, required: null, shortfall: 0 }
  if (r.outOfGrid) return { status: 'out_of_grid', categoryLabel: r.label, required: null, shortfall: 0 }
  if (r.minimum === null) return { status: 'no_minimum', categoryLabel: r.label, required: null, shortfall: 0 }
  const required = effectiveCategoryMinimum(r.minimum, input.weeklyHours, pack)
  const base = Math.floor(input.baseSalary)
  return base < required
    ? { status: 'below', categoryLabel: r.label, required, shortfall: required - base }
    : { status: 'ok', categoryLabel: r.label, required, shortfall: 0 }
}

const money = (n: number): string => new Intl.NumberFormat('fr-FR').format(n).replace(/\u202F|\u00A0/g, ' ')

/** Message FR explicite d'un salaire sous le minimum de sa catégorie. */
export function categoryMinimumMessage(check: CategoryMinimumCheck, currency: string): string | null {
  if (check.status !== 'below' || check.required === null) return null
  return `Salaire de base inférieur au minimum catégoriel : ${check.categoryLabel ?? 'catégorie'} = `
    + `${money(check.required)} ${currency} minimum (manque ${money(check.shortfall)} ${currency}).`
}

/** Minimum catégoriel à passer au moteur de paie (prime d'ancienneté), temps de travail compris. */
export function seniorityCategoryMinimum(
  emp: { professional_category?: unknown; weekly_hours?: unknown },
  grid: readonly ProfessionalCategory[],
  pack: Pick<LegislationPack, 'leaveRules' | 'countryCode'>,
): number | null {
  const r = resolveEmployeeCategory(emp.professional_category, grid, pack.countryCode)
  return r.minimum === null ? null : effectiveCategoryMinimum(r.minimum, emp.weekly_hours, pack)
}

export interface TenantCategorySettings {
  grid: ProfessionalCategory[]
  /** Minimum catégoriel bloquant (409 à la saisie, dossier non prêt en préparation RAF). */
  blocking: boolean
}

/**
 * Grille + réglage « bloquant » du tenant.
 * - Par défaut (écrans, import) : lecture en échec = grille vide, non bloquant.
 * - `strict` (clôture de paie, soumission RAF, indemnités de rupture) : l'échec
 *   est REMONTÉ. « Aucune grille » et « lecture en échec » ne doivent pas se
 *   confondre : sinon toutes les primes d'ancienneté partiraient en silence sur
 *   le SMIG et les clés de catégorie seraient lues comme des libellés.
 */
export async function loadTenantCategorySettings(
  db: Queryable, schema: string, options: { strict?: boolean } = {},
): Promise<TenantCategorySettings> {
  try {
    const r = await db.query<{ professional_categories: unknown; category_minimum_blocking: boolean | null }>(
      `SELECT professional_categories, category_minimum_blocking FROM platform.tenants WHERE schema_name = $1 LIMIT 1`,
      [schema],
    )
    const row = r?.rows?.[0]
    return { grid: parseProfessionalCategories(row?.professional_categories), blocking: row?.category_minimum_blocking === true }
  } catch (err) {
    if (options.strict) throw err
    return { grid: [], blocking: false }
  }
}

/**
 * Migre les valeurs libres qui correspondent EXACTEMENT à un libellé de la
 * grille vers sa clé. Idempotent, non destructif : une valeur inconnue n'est
 * jamais touchée. Rend le nombre de fiches migrées.
 */
export async function migrateFreeTextCategories(
  db: Queryable, schema: string, grid: readonly ProfessionalCategory[],
): Promise<number> {
  assertValidSchemaName(schema)
  const pairs = grid.filter(c => c.label.trim() !== c.key)
  if (pairs.length === 0) return 0
  const r = await db.query<{ id: string }>(
    `UPDATE "${schema}".employees e SET professional_category = m.key, updated_at = now()
       FROM unnest($1::text[], $2::text[]) AS m(key, label)
      WHERE btrim(e.professional_category) = m.label
        AND e.professional_category IS DISTINCT FROM m.key
      RETURNING e.id`,
    [pairs.map(c => c.key), pairs.map(c => c.label.trim())],
  )
  return r?.rows?.length ?? 0
}

export interface CategoryMinimumGate {
  check: CategoryMinimumCheck
  /** Avertissement à rendre au client (null = conforme ou non applicable). */
  warning: string | null
  /** Refus 409 : salaire sous le minimum ET réglage bloquant activé. */
  blocked: boolean
}

/**
 * Contrôle à la saisie d'une fiche (création / modification) : salaire de base
 * effectif vs minimum de la catégorie effective, au temps de travail effectif.
 * Avertissement par défaut, bloquant seulement si le tenant l'a activé.
 */
export function categoryMinimumGate(
  ctx: {
    categoryGrid: readonly ProfessionalCategory[]
    categoryMinimumBlocking: boolean
    legislation: { legislationPack: Pick<LegislationPack, 'leaveRules' | 'countryCode' | 'currency'> }
  },
  input: { baseSalary: number; weeklyHours: unknown; category: unknown },
): CategoryMinimumGate {
  const pack = ctx.legislation.legislationPack
  const check = checkCategoryMinimum({ ...input, grid: ctx.categoryGrid, pack })
  const warning = categoryMinimumMessage(check, pack.currency)
  return { check, warning, blocked: warning !== null && ctx.categoryMinimumBlocking }
}

export const BELOW_CATEGORY_MINIMUM_CODE = 'BELOW_CATEGORY_MINIMUM'

/**
 * Fragment SQL : libellé de la catégorie d'un salarié (clé de la grille →
 * libellé ; texte libre ou clé inconnue → valeur stockée). Pour les lecteurs
 * SQL (exports, préavis) qui ne doivent jamais voir la clé technique.
 * `column` est une référence de colonne écrite par le code (jamais saisie).
 */
export function categoryLabelSql(schema: string, column: string): string {
  assertValidSchemaName(schema)
  if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(column)) throw new Error('Colonne invalide')
  return `COALESCE((SELECT pc->>'label' FROM platform.tenants pt,
      jsonb_array_elements(CASE WHEN jsonb_typeof(pt.professional_categories) = 'array' THEN pt.professional_categories ELSE '[]'::jsonb END) pc
     WHERE pt.schema_name = '${schema}' AND pc->>'key' = ${column} LIMIT 1), ${column})`
}
