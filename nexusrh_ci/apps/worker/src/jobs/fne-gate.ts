import { FinanceServiceError, financeClientFromEnv, type FinanceClient } from '@nexusrhci/shared/finance-client'

/**
 * « Cette facture attend-elle encore sa certification DGI ? » — pour une exécution.
 *
 * Sans service « finance », la réponse est toujours non. Dans le doute elle est OUI :
 * annoncer une facture non normalisée est irréversible, attendre le lendemain ne
 * coûte rien. Après une panne, le service n'est plus rappelé (délai de 5 s par
 * facture, alors que des verrous SQL sont tenus).
 */
export function certificationGate(connect: () => FinanceClient | null = financeClientFromEnv): (invoiceId: string) => Promise<boolean> {
  let finance: FinanceClient | null = null
  let down = false
  try {
    finance = connect()
  } catch {
    down = true
  }
  return async (invoiceId) => {
    if (down) return true
    if (!finance) return false
    try {
      const state = await finance.documentState(invoiceId)
      return state.required && !state.reference
    } catch (err) {
      // Facture émise dans la transaction en cours : le service ne la voit pas encore.
      if (err instanceof FinanceServiceError && err.status === 404) {
        try { return await finance.productionActivated() } catch { /* panne : traitée ci-dessous */ }
      }
      down = true
      return true
    }
  }
}
