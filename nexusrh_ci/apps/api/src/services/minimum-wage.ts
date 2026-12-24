/**
 * Respect du salaire minimum légal (SMIG).
 *
 * Le SMIG est un minimum de salaire de base BRUT à temps plein : on ne le
 * compare jamais au net, qui dépend des retenues. Un temps partiel est ramené à
 * la durée légale de 40 h par semaine. Même règle que la fiche salarié et que
 * l'audit de conformité.
 */
const LEGAL_WEEKLY_HOURS = 40

export function meetsMinimumWage(baseSalary: number, weeklyHours: number | null | undefined, minimum: number): boolean {
  const hours = Math.min(LEGAL_WEEKLY_HOURS, Math.max(1, weeklyHours ?? LEGAL_WEEKLY_HOURS))
  return (baseSalary * LEGAL_WEEKLY_HOURS) / hours >= minimum
}
