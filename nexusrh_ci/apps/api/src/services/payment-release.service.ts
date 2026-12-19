/**
 * Libération des paiements de salaire — période clôturée + second acteur.
 *
 * S'applique aux deux sorties d'argent irrévocables :
 *   POST /mobile-money/campaigns/:reference/execute
 *   POST /bank-transfer/send
 *
 * RÈGLES (décision de la direction du 19/12/2026, étape V2 E0.3) :
 *   1. Toujours : chaque bulletin payé appartient à une période de paie
 *      CLÔTURÉE (`pay_periods.status = 'closed'`, période de sa filiale). Sans
 *      période correspondante, c'est un refus : on ne paie pas une paie qui n'a
 *      pas passé le circuit de validation.
 *   2. Double validation (défaut ACTIVE, `platform.tenants.payment_dual_approval`,
 *      réglable par le super_admin pour un client qui n'a qu'un administrateur) :
 *      la personne qui paie n'est PAS celle qui a initié la paie de la période
 *      (`pay_periods.initiated_by`, posé sur la parente en multi-filiales). La
 *      décision réutilise `decidePayrollActor` : mêmes règles de séparation
 *      des tâches et mêmes rôles (admin, hr_manager) que la validation de paie.
 *      Une période dont l'initiateur est inconnu est refusée (fermé par défaut).
 *   Désactiver la double validation ne lève JAMAIS la règle 1.
 *
 * Fermé par défaut : réglage illisible ou absent = double validation exigée.
 */
import { decidePayrollActor, type PayrollLevelState, type Queryable } from './payroll-validation.service.js'

export interface PaymentPeriodRow {
  /** Statut de la période du bulletin ; `null` = aucune période correspondante. */
  status: string | null
  /** Initiateur de la paie (fille, sinon parente) ; `null` = inconnu. */
  initiatedBy: string | null
}

export type PaymentRelease =
  | { allowed: true; dualApproval: boolean }
  | {
      allowed: false
      status: 403 | 409
      reason: 'period_not_closed' | 'initiator' | 'initiator_unknown' | 'role'
      error: string
    }

export const PAYMENT_REFUSALS = {
  period_not_closed: 'Paiement refusé : la période de paie de ces bulletins n\'est pas clôturée (validation de la paie à terminer).',
  initiator: 'Paiement refusé : la personne qui a initié la paie ne peut pas exécuter le paiement. Un second administrateur ou responsable RH doit le faire.',
  initiator_unknown: 'Paiement refusé : l\'initiateur de la paie de cette période est inconnu, la double validation ne peut pas être vérifiée.',
  role: 'Paiement refusé : seul un administrateur ou un responsable RH distinct de l\'initiateur peut exécuter le paiement.',
} as const

/** État de validation minimal : un seul « niveau », ouvert à l'équipe RH. */
function paymentState(initiatorId: string): PayrollLevelState {
  return {
    level: 1, requiredLevels: 1,
    designated: null, designatedAvailable: false, functionLabel: null,
    slaDays: 0, enteredAt: null, dueAt: null, overdue: false, teamCanAct: true,
    initiatorId, approverIds: [],
  }
}

/** Décision PURE (testée sans base). */
export function decidePaymentRelease(
  rows: readonly PaymentPeriodRow[],
  actor: { userId: string; role: string },
  dualApproval: boolean,
): PaymentRelease {
  // Aucun bulletin trouvé = rien de vérifiable : refus (fermé par défaut).
  if (rows.length === 0 || rows.some((r) => r.status !== 'closed')) {
    return { allowed: false, status: 409, reason: 'period_not_closed', error: PAYMENT_REFUSALS.period_not_closed }
  }
  if (!dualApproval) return { allowed: true, dualApproval: false }

  if (rows.some((r) => !r.initiatedBy)) {
    return { allowed: false, status: 409, reason: 'initiator_unknown', error: PAYMENT_REFUSALS.initiator_unknown }
  }
  for (const initiator of new Set(rows.map((r) => r.initiatedBy as string))) {
    const d = decidePayrollActor(paymentState(initiator), actor)
    if (!d.allowed) {
      const reason = d.reason === 'initiator' ? 'initiator' : 'role'
      return { allowed: false, status: 403, reason, error: PAYMENT_REFUSALS[reason] }
    }
  }
  return { allowed: true, dualApproval: true }
}

/** Réglage du tenant. Illisible, absent ou NULL → `true` (fermé par défaut). */
export async function loadPaymentDualApproval(db: Queryable, schemaName: string): Promise<boolean> {
  try {
    const r = await db.query<{ payment_dual_approval: boolean | null }>(
      `SELECT payment_dual_approval FROM platform.tenants WHERE schema_name = $1 LIMIT 1`,
      [schemaName],
    )
    return r.rows[0]?.payment_dual_approval !== false
  } catch {
    return true
  }
}

/**
 * Période (statut + initiateur) de chaque bulletin désigné, par `ps.period_id`
 * (même jointure que la DISA, services/disa-export.ts) : les bulletins du seed
 * SOTRA portent une filiale mais appartiennent à la période globale du mois.
 * Statut : celui de la parente si la période en a une (le dernier niveau de
 * validation clôture parente ET filles), sinon le sien.
 * Référence de la double validation : l'initiateur de la paie (période, sinon
 * parente) ; à défaut, la personne qui a clôturé. Les périodes reprises par
 * l'import historique (settings.routes.ts) ou le seed n'ont pas d'initiateur :
 * payer reste alors l'affaire d'une personne distincte de celle qui a clôturé.
 * Ni initiateur ni clôtureur : refus (initiator_unknown).
 *
 * `slipFilter` est un fragment SQL construit par l'appelant avec SES
 * paramètres (`$1`…), sur l'alias `ps` (et `e` pour l'employé).
 */
export async function loadPaymentPeriodRows(
  db: Queryable, schemaName: string, slipFilter: string, params: unknown[],
): Promise<PaymentPeriodRow[]> {
  const r = await db.query<{ status: string | null; initiated_by: string | null }>(
    `SELECT COALESCE(parent.status, pp.status) AS status,
            COALESCE(pp.initiated_by::text, parent.initiated_by::text,
                     pp.closed_by::text, parent.closed_by::text) AS initiated_by
       FROM "${schemaName}".pay_slips ps
       JOIN "${schemaName}".employees e ON e.id = ps.employee_id
       LEFT JOIN "${schemaName}".pay_periods pp
              ON pp.id = ps.period_id
       LEFT JOIN "${schemaName}".pay_periods parent ON parent.id = pp.parent_period_id
      WHERE ${slipFilter}`,
    params,
  )
  return r.rows.map((x) => ({ status: x.status, initiatedBy: x.initiated_by }))
}
