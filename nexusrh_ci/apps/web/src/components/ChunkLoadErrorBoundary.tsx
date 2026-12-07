import { Component, type ErrorInfo, type ReactNode } from 'react'

interface State { hasReloaded: boolean }
interface Props { children: ReactNode }

/**
 * Error Boundary spécialisé qui détecte les "Failed to fetch dynamically
 * imported module" et déclenche un reload automatique de la page.
 *
 * Contexte : au moment où React.lazy() tente de charger un chunk pour une
 * route, le fetch peut échouer (404 après un déploiement, 503 si un
 * intermédiaire refuse la requête, coupure réseau). React Suspense "swallow"
 * l'erreur sans la remonter à window.error → écran blanc bloquant.
 *
 * Ce boundary catch l'erreur AU NIVEAU REACT (pas window), log et déclenche
 * un reload unique pour retenter le chargement. Si l'erreur revient tout de
 * suite après, on affiche un fallback explicite.
 *
 * ── POURQUOI LE DRAPEAU EXPIRE ────────────────────────────────────────────
 * Le drapeau anti-boucle était posé au premier échec et n'était JAMAIS retiré
 * en cas de succès. Un seul échec passager empoisonnait donc l'onglet pour
 * toute sa durée de vie : le moindre chunk manqué, des heures plus tard,
 * affichait aussitôt le plein écran sans même retenter. C'est ce qui donnait
 * l'impression d'un message affiché « en permanence ».
 *
 * Le drapeau porte déjà un horodatage — il n'était simplement jamais relu. Il
 * n'est désormais pris en compte que pendant FENETRE_ANTI_BOUCLE_MS : assez
 * pour empêcher une boucle de rechargements (deux échecs coup sur coup), trop
 * court pour qu'un incident passager condamne la session. Il est en outre
 * effacé dès que l'application a tenu quelques secondes sans erreur.
 *
 * ── CE QUE LE MESSAGE NE DOIT PAS AFFIRMER ────────────────────────────────
 * L'écran annonçait « Mise à jour de l'application — une nouvelle version est
 * en cours de déploiement ». C'était une supposition, et le plus souvent
 * fausse : le 07/12/2026 la cause réelle était l'annotation
 * `limit-connections: 10` de l'ingress, qui en HTTP/2 compte chaque flux
 * multiplexé comme une connexion et refusait 43 % des chunks en 503 — aucun
 * déploiement n'avait eu lieu depuis onze jours. Un écran d'erreur ne doit
 * décrire que ce qu'il constate.
 */
const STALE_RELOAD_FLAG = 'nexusrh:stale-chunk-reloaded'

/** Durée pendant laquelle un rechargement déjà tenté bloque le suivant. */
const FENETRE_ANTI_BOUCLE_MS = 30_000

/** Délai sans erreur au bout duquel la session est considérée saine. */
const DELAI_OUBLI_MS = 10_000

function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const msg = error.message ?? ''
  return (
    /Failed to fetch dynamically imported module/i.test(msg) ||
    /Importing a module script failed/i.test(msg) ||
    /error loading dynamically imported module/i.test(msg) ||
    /Loading chunk \d+ failed/i.test(msg) ||
    error.name === 'ChunkLoadError'
  )
}

/** Retire le drapeau sans jamais laisser remonter une erreur de stockage. */
function oublierDrapeau(): void {
  try { sessionStorage.removeItem(STALE_RELOAD_FLAG) } catch { /* stockage indisponible */ }
}

/**
 * Un rechargement a-t-il déjà été tenté RÉCEMMENT ?
 *
 * Une entrée illisible ou trop ancienne est traitée comme absente, et retirée :
 * sans quoi une valeur corrompue bloquerait le rechargement pour toujours.
 */
function rechargementRecent(): boolean {
  if (typeof window === 'undefined') return false
  // Déclarée sans valeur initiale : le `catch` sort, donc elle est toujours
  // affectée en aval. Une initialisation à `null` ne serait jamais lue.
  let brut: string | null
  try { brut = sessionStorage.getItem(STALE_RELOAD_FLAG) } catch { return false }
  if (!brut) return false
  const pose = Number(brut)
  if (!Number.isFinite(pose) || Date.now() - pose > FENETRE_ANTI_BOUCLE_MS) {
    oublierDrapeau()
    return false
  }
  return true
}

export class ChunkLoadErrorBoundary extends Component<Props, State> {
  state: State = { hasReloaded: false }
  private oubli: ReturnType<typeof setTimeout> | undefined

  static getDerivedStateFromError(error: unknown): Partial<State> | null {
    if (isChunkLoadError(error)) {
      if (typeof window !== 'undefined' && !rechargementRecent()) {
        try { sessionStorage.setItem(STALE_RELOAD_FLAG, String(Date.now())) } catch { /* mode privé */ }
        window.location.reload()
        return null
      }
      // Rechargement déjà tenté il y a moins de 30 s et l'erreur persiste :
      // retenter en boucle n'aiderait pas, on explique à l'utilisateur.
      return { hasReloaded: true }
    }
    return null
  }

  /**
   * L'application a démarré. Si elle tient DELAI_OUBLI_MS sans erreur de
   * chunk, l'incident précédent est clos : on retire le drapeau pour qu'un
   * échec futur ait droit, lui aussi, à son rechargement automatique.
   */
  componentDidMount(): void {
    if (typeof window === 'undefined') return
    this.oubli = setTimeout(() => {
      if (!this.state.hasReloaded) oublierDrapeau()
    }, DELAI_OUBLI_MS)
  }

  componentWillUnmount(): void {
    if (this.oubli) clearTimeout(this.oubli)
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    if (isChunkLoadError(error)) {
      console.warn('[NexusRH] Chunk non chargé, reload en cours :', error)
    } else {
      // Erreur React autre que stale chunk : on log mais on ne fait rien
      // (l'Error Boundary parent éventuel pourra la gérer)
      console.error('[NexusRH] Erreur React non-chunk :', error, info)
    }
  }

  render(): ReactNode {
    if (this.state.hasReloaded) {
      return (
        <div className="flex h-screen items-center justify-center px-4 text-center">
          <div className="max-w-md space-y-4">
            <h1 className="text-2xl font-bold text-gray-900">Chargement interrompu</h1>
            <p className="text-sm text-gray-600">
              Un élément de l'application n'a pas pu être téléchargé, et la nouvelle
              tentative vient d'échouer elle aussi. C'est le plus souvent passager :
              réessayez.
            </p>
            <p className="text-sm text-gray-600">
              Si cela se reproduit, signalez-le au support en précisant l'heure : la cause
              est à chercher côté serveur ou réseau, pas sur votre poste.
            </p>
            <button
              onClick={() => {
                oublierDrapeau()
                window.location.reload()
              }}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90"
            >
              Réessayer
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
