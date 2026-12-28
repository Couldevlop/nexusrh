/**
 * Rubriques proposées au renommage dans le constructeur de bulletin. Codes et
 * intitulés viennent du moteur lui-même (bulletin fictif où tout est présent) :
 * aucune liste à tenir à jour à la main.
 */
import { calculatePayrollCI, PAYROLL_VARIABLE_CODES, type AbsencePayrollInfo } from '../../services/payroll-engine-ci.js'
import type { LegislationPack } from '../../services/legislation-packs.js'

const ABSENCES: Array<AbsencePayrollInfo['type']> = ['maternite', 'maladie_sans_at', 'accident_travail']

export function payslipLineCatalog(
  pack: LegislationPack | null | undefined, custom: ReadonlyArray<{ code: string; label: string }> = [],
): Array<{ code: string; label: string }> {
  const out = new Map<string, string>()
  for (const type of ABSENCES) {
    const { lines } = calculatePayrollCI({
      baseSalary: 300000, workedDays: 20, workingDaysMonth: 22, atRate: 0.02,
      maritalStatus: 'single', childrenCount: 0,
      variableElements: Object.fromEntries([...PAYROLL_VARIABLE_CODES].map((c) => [c, 1000])),
      absence: { type, absenceDays: 2 },
      attendanceDeductions: { absenceDays: 1, absenceAmount: 1000, lateMinutes: 1, latenessAmount: 1000, suspendAttendanceBonus: false },
      settlementEarnings: [
        { key: 'conges', label: 'Indemnité compensatrice de congés', amount: 1000 },
        { key: 'preavis', label: 'Indemnité de préavis', amount: 1000 },
        { key: 'licenciement', label: 'Indemnité de licenciement', amount: 1000 },
      ],
      expenseReimbursement: 1000,
      ...(pack ? { legislationPack: pack } : {}),
    })
    // Les précisions propres au bulletin fictif (jours, minutes, taux) sont retirées.
    for (const l of lines) if (!out.has(l.code)) out.set(l.code, l.label.replace(/\s*\([^()]*\d[^()]*\)\s*$/, ''))
  }
  for (const c of custom) if (!out.has(c.code)) out.set(c.code, c.label)
  return [...out].map(([code, label]) => ({ code, label })).sort((a, b) => a.code.localeCompare(b.code))
}
