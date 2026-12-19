import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import { api } from '@/lib/api'

// Catégorie professionnelle de la fiche salarié, liée à la grille du tenant
// (Paramètres → Catégories professionnelles). La valeur stockée est la CLÉ de
// la catégorie. Sans grille, la saisie reste libre comme avant. Une valeur
// existante hors grille reste affichée et signalée, jamais effacée.
export interface GridCategory {
  key: string
  label: string
  minimum: number | null
  countryCode: string | null
}
interface CategoriesView {
  data: GridCategory[]
  configured: boolean
  legalWeeklyHours?: number
  currency?: string
}

export interface CategoryFieldState {
  /** Catégorie reconnue (clé ou libellé exact), sinon null. */
  category: GridCategory | null
  /** Valeur renseignée absente de la grille. */
  outOfGrid: boolean
}

export function categoryFieldState(value: string, grid: readonly GridCategory[]): CategoryFieldState {
  const v = value.trim()
  if (!v) return { category: null, outOfGrid: false }
  const category = grid.find(c => c.key === v) ?? grid.find(c => c.label.trim() === v) ?? null
  return { category, outOfGrid: category === null && grid.length > 0 }
}

/**
 * Minimum applicable au temps de travail saisi (prorata plafonné au temps
 * plein, arrondi supérieur), ou null si la comparaison est impossible. Simple
 * indication : le contrôle qui fait foi est celui de l'API.
 */
export function requiredMinimum(minimum: number | null, weeklyHours: string | number, legalHours: number | undefined): number | null {
  if (minimum === null || !legalHours) return null
  const h = typeof weeklyHours === 'number' ? weeklyHours : parseFloat(weeklyHours)
  const ratio = Number.isFinite(h) && h > 0 ? Math.min(1, h / legalHours) : 1
  return Math.ceil(minimum * ratio - 1e-9)
}

export default function ProfessionalCategoryField({
  value, onChange, className, listId, fallbackOptions, placeholder, baseSalary, weeklyHours,
}: {
  value: string
  onChange: (value: string) => void
  className: string
  listId: string
  fallbackOptions: readonly string[]
  placeholder?: string
  baseSalary: string | number
  weeklyHours: string | number
}) {
  const { t } = useTranslation('employees')
  const { data } = useQuery<CategoriesView>({
    queryKey: ['settings', 'professional-categories', 'employee-form'],
    queryFn: () => api.get('/settings/professional-categories').then(r => r.data as CategoriesView),
    staleTime: 60_000,
    retry: false,
  })
  const grid = data?.configured ? data.data : []

  if (grid.length === 0) {
    return (
      <>
        <input className={className} list={listId} value={value} maxLength={50} placeholder={placeholder}
          onChange={e => onChange(e.target.value)} />
        <datalist id={listId}>{fallbackOptions.map(c => <option key={c} value={c} />)}</datalist>
      </>
    )
  }

  const state = categoryFieldState(value, grid)
  const selected = state.category?.key ?? value.trim()
  const salary = typeof baseSalary === 'number' ? baseSalary : parseInt(baseSalary, 10)
  const required = requiredMinimum(state.category?.minimum ?? null, weeklyHours, data?.legalWeeklyHours)
  const below = required !== null && Number.isFinite(salary) && salary > 0 && salary < required
  const fmt = (n: number) => new Intl.NumberFormat('fr-FR').format(n).replace(/\u202F/g, ' ')

  return (
    <>
      <select className={className} value={selected} onChange={e => onChange(e.target.value)}
        aria-label={t('form.fields.professionalCategory')}>
        <option value="">—</option>
        {state.outOfGrid && (
          <option value={value.trim()}>{t('form.category.outOfGridOption', { value: value.trim() })}</option>
        )}
        {grid.map(c => (
          <option key={c.key} value={c.key}>
            {c.minimum !== null ? `${c.label} — ${fmt(c.minimum)} ${data?.currency ?? ''}`.trim() : c.label}
          </option>
        ))}
      </select>
      {state.outOfGrid && (
        <p className="mt-1 flex items-start gap-1 text-[11px] text-amber-700 dark:text-amber-400">
          <AlertTriangle className="h-3 w-3 shrink-0 mt-px" />{t('form.category.outOfGrid')}
        </p>
      )}
      {below && required !== null && (
        <p className="mt-1 flex items-start gap-1 text-[11px] text-amber-700 dark:text-amber-400" role="status">
          <AlertTriangle className="h-3 w-3 shrink-0 mt-px" />
          {t('form.category.belowMinimum', { minimum: fmt(required), currency: data?.currency ?? '' })}
        </p>
      )}
    </>
  )
}

/** Libellé lisible d'une catégorie stockée (clé → libellé, texte libre inchangé). */
export function useCategoryLabel(): (raw: string | null | undefined) => string | null {
  const { data } = useQuery<CategoriesView>({
    queryKey: ['settings', 'professional-categories', 'employee-form'],
    queryFn: () => api.get('/settings/professional-categories').then(r => r.data as CategoriesView),
    staleTime: 60_000,
    retry: false,
  })
  const grid = data?.configured ? data.data : []
  return (raw) => {
    const v = (raw ?? '').trim()
    if (!v) return null
    return grid.find(c => c.key === v)?.label ?? v
  }
}
