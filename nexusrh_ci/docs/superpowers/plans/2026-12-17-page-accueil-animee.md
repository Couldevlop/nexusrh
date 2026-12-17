# Page d'accueil animée — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Réécrire en React les 7 blocs animés validés de la page d'accueil publique, et ajouter des offres dont le prix est administrable par le super_admin.

**Architecture:** Côté API, une table `platform.plan_offers` (migration au démarrage), une route publique `GET /public/plans`, des routes super_admin `GET|PUT /platform/plan-offers`, et le champ `plan` dans les demandes de démo. Côté web, un composant par bloc sous `apps/web/src/pages/public/home/`, un hook commun de déclenchement, et des constantes chiffrées vérifiées contre le pack `CIV-2024` ; `HomePage.tsx` assemble.

**Tech Stack:** Fastify 5 + Zod 4 + pg (API) · React 18 + Tailwind 3 + react-i18next (web) · Vitest 4 · Playwright (déjà installé dans `apps/web`).

**Spec:** `docs/superpowers/specs/2026-12-17-page-accueil-animee-design.md` — maquette de référence : `docs/superpowers/specs/assets/2026-12-17-page-accueil/page-complete-v4.html` (durées, couleurs, textes FR font foi).

## Global Constraints

- Aucune nouvelle dépendance ; `framer-motion` (déjà présent) ou CSS.
- TypeScript strict, aucun `any`, aucun `@ts-ignore` ; `pnpm run typecheck` et `pnpm run lint` verts.
- Tout texte visible via i18n namespace `home` (ou `platform` pour l'administration), **FR et EN** ; `home-i18n.test.ts` vert.
- FCFA entiers ; formatage par `formatFCFA` (`apps/web/src/lib/api.ts`).
- Chaque titre de section tient sur **une ligne** à 1280 px ; chapeau = une phrase courte (textes de la maquette v4).
- Pré-rendu : aucun accès à `window`/`document` pendant le rendu ; tout le texte des blocs présent dans le HTML serveur.
- `prefers-reduced-motion: reduce` → état final statique, aucune minuterie.
- Animations démarrées à l'entrée dans l'écran, suspendues hors écran et onglet masqué.
- Aucun emoji rendu : icônes `lucide-react`.
- Aucun nom de client ni de tenant de démo (pas « SOTRA ») dans les mini-interfaces ; pas de faux chiffre de marché.
- Couleurs : `#C43C08`, `#F04E10`, `#0F1214`, `#0E7490`, `#15803D`, `#DC2626` ; ombre décalée `10px 10px 0 0 #F04E10`.
- Commits sur `develop`, nouveaux fichiers ajoutés avec `git add -f` ; **pas** de ligne `Co-Authored-By` ni de mention Claude (règle du dépôt).

## Review Focus

1. **Page sans JavaScript / robot d'indexation** : tous les titres d'étapes, de cartes et de scènes figurent dans le HTML pré-rendu → test `renderToString` (Tâche 10).
2. **Échec ou lenteur de `GET /public/plans`** : la section garde « Sur devis » sans message d'erreur ni saut ; l'API renvoie 503 si la base échoue → tests Tâche 1 et Tâche 9.
3. **Super_admin qui met deux offres en avant, un prix négatif ou décimal** : 400 avec message, rien n'est écrit → test Tâche 2.
4. **Toutes les offres dépubliées** : la grille disparaît, le chapeau et un bouton « Demander un devis » restent → test Tâche 9.
5. **Utilisateur au clavier** : menu « Modules » ouvrable au focus, onglets et cartes manipulables, poignée du comparateur pilotable aux flèches → tests Tâches 6, 7, 8, 10.

---

### Task 1: Table des offres + route publique `GET /public/plans`

**Files:**
- Create: `packages/shared/src/plan-offers.ts` (+ entrée `"./plan-offers"` dans `exports` de `packages/shared/package.json`, sur le modèle de `"./ci-holidays"` ; import `@nexusrhci/shared/plan-offers`)
- Modify: `apps/api/src/utils/schema-migrations.ts` (liste `alters` de `ensurePlatformSchema`, l. ~937)
- Create: `apps/api/src/modules/platform/plan-offers.service.ts`
- Create: `apps/api/src/modules/platform/plan-offers.routes.ts`
- Modify: `apps/api/src/app.ts` (à côté de `demoRoutes`, l. ~449)
- Test: `apps/api/src/modules/platform/plan-offers.routes.test.ts`

**Interfaces:**
- Produces (`@nexusrhci/shared/plan-offers`) :
  `export const PLAN_OFFER_TYPES = ['starter','business','enterprise','public_sector'] as const`
  `export type PlanOfferType = typeof PLAN_OFFER_TYPES[number]`
  `export type PlanPriceUnit = 'per_month' | 'per_employee_month'`
  `export interface PublicPlan { planType: PlanOfferType; priceFcfa: number | null; priceUnit: PlanPriceUnit; featured: boolean; maxUsers: number; maxEmployees: number }`
  `export interface PlanOfferRow { planType: PlanOfferType; priceFcfa: number | null; priceUnit: PlanPriceUnit; isPublished: boolean; isFeatured: boolean; updatedAt: string | null }`
- Produces (service) : `listPlanOffers(): Promise<PlanOfferRow[]>` (ordre de `PLAN_OFFER_TYPES`) ; `listPublicPlans(): Promise<PublicPlan[]>` (publiées seulement, plafonds lus de `PLAN_DEFAULTS`).
- Produces (routes) : `publicPlansRoutes` (plugin, enregistré au préfixe `/public/plans`).

- [ ] **Step 1: Écrire les tests** (même gabarit de mocks que `demo-request.golden.test.ts` : `pg` mocké, `config` mocké)
  - `GET /public/plans` → 200, tableau de 4 éléments dans l'ordre starter, business, enterprise, public_sector, chacun avec `priceFcfa: null` quand la base renvoie NULL, `maxEmployees` = 30 / 150 / 9999 / 500 et `maxUsers` = 30 / 100 / 9999 / 200.
  - une ligne `is_published = false` est absente de la réponse.
  - en-tête `cache-control` = `public, max-age=300`.
  - la requête SQL rejette → 503 `{ error: ... }`, aucune trace de pile dans le corps.
- [ ] **Step 2:** `pnpm --filter api exec vitest run src/modules/platform/plan-offers.routes.test.ts` → FAIL (module introuvable).
- [ ] **Step 3: Migration** — ajouter à `alters` : `CREATE TABLE IF NOT EXISTS platform.plan_offers (plan_type varchar(20) PRIMARY KEY CHECK (plan_type IN (...4 valeurs)), price_fcfa integer NULL CHECK (price_fcfa IS NULL OR price_fcfa >= 0), price_unit varchar(24) NOT NULL DEFAULT 'per_month' CHECK (price_unit IN ('per_month','per_employee_month')), is_published boolean NOT NULL DEFAULT true, is_featured boolean NOT NULL DEFAULT false, updated_at timestamptz, updated_by uuid)` puis `INSERT ... VALUES ('starter',...),('business',..., is_featured = true),('enterprise',...),('public_sector',...) ON CONFLICT (plan_type) DO NOTHING`.
- [ ] **Step 4: Implémenter** le type partagé, le service et `publicPlansRoutes` ; enregistrer `fastify.register(publicPlansRoutes, { prefix: '/public/plans' })` dans `app.ts`. Mapping snake_case → camelCase dans le service. Le limiteur de débit public existant s'applique (préfixe `/public/`).
- [ ] **Step 5:** relancer le test → PASS ; `pnpm --filter api run typecheck` → 0 erreur.
- [ ] **Step 6: Commit** — `feat(api): offres publiques (table plan_offers + GET /public/plans)`

### Task 2: Administration des offres (super_admin) + revenu estimé

**Files:**
- Modify: `apps/api/src/modules/platform/plan-offers.service.ts`, `plan-offers.routes.ts`
- Modify: `apps/api/src/modules/platform/platform.routes.ts:1358-1378` (tuile « MRR »)
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/src/modules/platform/plan-offers.routes.test.ts` (compléter) et `platform.routes.coverage.test.ts` (dashboard)

**Interfaces:**
- Consumes: Task 1 (`PlanOfferRow`, `listPlanOffers`).
- Produces: `updatePlanOffers(rows: PlanOfferUpdate[], userId: string): Promise<PlanOfferRow[]>` avec `PlanOfferUpdate = { planType; priceFcfa: number | null; priceUnit; isPublished; isFeatured }` (dans `@nexusrhci/shared/plan-offers`) ; plugin `planOffersAdminRoutes` au préfixe `/platform/plan-offers` : `GET /` → `{ data: PlanOfferRow[] }`, `PUT /` corps `{ offers: PlanOfferUpdate[] }` → `{ data: PlanOfferRow[] }`.
- Produces: `estimateMrr(offers: PlanOfferRow[], tenants: { planType: string; status: string; maxEmployees: number | null }[]): number | null` — `null` si aucune offre n'a de prix.

- [ ] **Step 1: Tests**
  - `GET`/`PUT /platform/plan-offers` avec jetons `admin`, `hr_manager`, `employee` → 403 ; sans jeton → 401 ; `super_admin` → 200.
  - `PUT` avec deux `isFeatured: true` → 400 ; `priceFcfa: -1` → 400 ; `priceFcfa: 1500.5` → 400 ; `planType: 'trial'` → 400 ; champ inconnu → 400 ; dans ces cas aucune requête `UPDATE` n'est émise.
  - `PUT` valide → un `UPDATE` par offre dans une transaction, `updated_by` = id du super_admin, et `auditPlatform` appelé avec `action: 'plan_offers.update'`.
  - `estimateMrr` (test unitaire pur) : tous prix null → `null` ; starter 65 000 `per_month` + 2 tenants starter actifs → 130 000 ; business 10 000 `per_employee_month` + 1 tenant business actif `maxEmployees` 150 → 1 500 000 ; tenant `trial` ou `suspended` → ignoré.
  - `GET /platform/dashboard` : `estimatedMrr` vaut `null` quand aucune offre n'a de prix.
- [ ] **Step 2:** lancer → FAIL.
- [ ] **Step 3: Implémenter** : schéma Zod `.strict()` (prix `z.number().int().nonnegative().nullable()`, au plus un `isFeatured`, les 4 `planType` exactement une fois) ; transaction via le pool existant (`db/pool.ts`) ; `auditPlatform({ userId, action: 'plan_offers.update', entity: 'plan_offers', changes })`. Dans `platform.routes.ts`, supprimer `T_STARTER` / `T_BUSINESS_PER_EMP` et le commentaire « tarifs INDICATIFS (cf. CLAUDE.md) », lire `listPlanOffers()` + les tenants, renvoyer `estimatedMrr: estimateMrr(...)`.
- [ ] **Step 4:** tests → PASS ; typecheck API → 0 erreur.
- [ ] **Step 5: Commit** — `feat(api): administration des offres publiques et revenu estimé lu des prix`

### Task 3: Champ `plan` des demandes de démo

**Files:**
- Modify: `apps/api/src/modules/public/demo.routes.ts:89-100` (schéma) et l'INSERT
- Modify: `apps/api/src/utils/schema-migrations.ts` (`ALTER TABLE platform.demo_requests ADD COLUMN IF NOT EXISTS plan varchar(20)`)
- Modify: `apps/api/src/services/email.ts` (`sendDemoRequestEmail` : ligne « Offre : … » si présente, valeur échappée comme les autres champs)
- Modify: `apps/web/src/pages/public/DemoForm.tsx`
- Test: `apps/api/src/modules/public/demo-request.golden.test.ts`, `apps/web/src/pages/public/demo-form.test.tsx`

**Interfaces:**
- Consumes: `PlanOfferType` (Task 1).
- Produces: `DemoForm` props `{ plan?: PlanOfferType | null; onClearPlan?: () => void }` (défaut : aucun plan, comportement actuel inchangé).

- [ ] **Step 1: Tests**
  - API : `plan: 'business'` accepté, enregistré (paramètre de l'INSERT) et présent dans l'appel à `sendDemoMock` ; `plan: 'trial'` → 400 ; sans `plan` → 201 comme avant.
  - Web : avec `plan="business"`, le formulaire affiche l'offre (texte i18n `form.planChosen`) et un bouton d'effacement qui appelle `onClearPlan` ; l'envoi inclut `plan: 'business'` ; sans prop, aucun champ `plan` n'est envoyé.
- [ ] **Step 2:** lancer les deux tests → FAIL.
- [ ] **Step 3: Implémenter** (`plan: z.enum(PLAN_OFFER_TYPES).optional()` ; clés i18n `form.planChosen`, `form.planClear` FR/EN).
- [ ] **Step 4:** tests → PASS.
- [ ] **Step 5: Commit** — `feat(demo): offre choisie transmise avec la demande de démo`

### Task 4: Onglet « Offres publiques » + tuile « Non renseigné »

**Files:**
- Create: `apps/web/src/pages/platform/PlanOffersTab.tsx`
- Modify: `apps/web/src/pages/platform/PlatformSettings.tsx:51,72-80` (nouvelle clé `'offers'` dans `TabKey` et `TABS`, rendu `{tab === 'offers' && <PlanOffersTab />}`)
- Modify: `apps/web/src/pages/platform/PlatformDashboard.tsx` (tuile revenu)
- Modify: locales `platform.json` FR/EN (namespace utilisé par ces pages)
- Test: `apps/web/src/pages/platform/plan-offers-tab.test.tsx`

**Interfaces:**
- Consumes: `GET|PUT /platform/plan-offers` (Task 2), `PlanOfferRow`, `PlanOfferUpdate`.

- [ ] **Step 1: Tests**
  - le tableau affiche 4 lignes ; prix vide affiché « Sur devis » ; plafonds en lecture seule (30 / 150 / Illimité / 500 salariés).
  - saisir « 65000 » pour Starter puis Enregistrer → `PUT` avec `priceFcfa: 65000` ; vider le champ → `priceFcfa: null`.
  - cocher « Mise en avant » sur une offre décoche les autres.
  - réponse 400 → message d'erreur personnalisé affiché, valeurs saisies conservées.
  - tableau de bord : `estimatedMrr: null` → texte « Non renseigné — saisir les prix dans Offres publiques ».
- [ ] **Step 2:** lancer → FAIL.
- [ ] **Step 3: Implémenter** avec `useQuery` / `useMutation` comme les onglets voisins ; saisie numérique entière, séparateurs ignorés.
- [ ] **Step 4:** tests → PASS.
- [ ] **Step 5: Commit** — `feat(platform): onglet Offres publiques`

### Task 5: Fondations de la vitrine (hook, constantes vérifiées, i18n)

**Files:**
- Create: `apps/web/src/pages/public/home/useStage.ts`
- Modify: `apps/web/src/pages/public/home-content.ts` (nouvelles constantes)
- Modify: `apps/web/src/pages/public/seo/seo-content.test.ts` (nouveau test pack)
- Modify: `apps/web/src/i18n/locales/{fr,en}/home.json` (toutes les clés des Tâches 6 à 10, textes FR de la maquette v4)
- Test: `apps/web/src/pages/public/home/use-stage.test.tsx`

**Interfaces:**
- Produces: `useStage<T extends HTMLElement>(): { ref: React.RefObject<T>; active: boolean; reducedMotion: boolean }` — `active` vrai seulement si l'élément est dans l'écran **et** l'onglet visible **et** pas de mouvement réduit ; au rendu serveur : `active = false`, `reducedMotion = false`.
- Produces: `useTicker(active: boolean, periodMs: number, count: number): [index: number, setIndex: (i: number) => void]` — avance l'index en boucle tant que `active`.
- Produces (`home-content.ts`) :
  `PAYSLIP_EXAMPLE = { gross: 450_000, parts: 1, retirement: 28_350, its: 70_500, cmu: 500, net: 350_650 } as const`
  `PAYSLIP_PITFALLS = { atPfOldCeiling: 70_000, wrongRetirement: 4_410, removedItsAllowance: 0.15 } as const`
  `LIFECYCLE_STAGES` (9 clés : `recruitment, onboarding, contract, payroll, leave, training, review, mobility, exit`, chacune avec `icon` lucide et `uses: RingModuleKey[]`)
  `RING_MODULES` (15 clés : `cnps, mobileMoney, ai, signature, attendance, expenses, climate, orgChart, reporting, competencies, succession, discipline, classification, employerBrand, habilitations`)
  `HOME_ANCHORS` + `cycle: 'cycle', problems: 'problemes', reasons: 'avantages', offers: 'offres'` (valeurs existantes inchangées)
- Clés i18n (préfixes) : `nav.modules.*`, `lifecycle.*`, `payday.*`, `pains.*`, `reasons.*`, `tour.*`, `compare.*`, `flow.*`, `plans.*`.

- [ ] **Step 1: Tests**
  - pack : `PAYSLIP_EXAMPLE.retirement === Math.floor(min(gross, plafondCnpsRetraite) * tauxCotisationRetraiteSalarie)` ; `its === max(0, itsBrut(gross) - ricf(1))` ; `cmu === 500` ; `net === gross - retirement - its - cmu` (= 350 650) ; `PAYSLIP_PITFALLS.wrongRetirement === Math.floor(70_000 * tauxCotisationRetraiteSalarie)` ; les chiffres affichés dans `frHome.compare` / `enHome.compare` contiennent `fmt(net)`.
  - `useStage` : IntersectionObserver simulé hors écran → `active` faux ; dans l'écran → vrai ; `document.hidden = true` → faux ; `matchMedia('(prefers-reduced-motion: reduce)')` vrai → `active` faux et `reducedMotion` vrai.
  - `useTicker` (minuteries factices) : avance de 0 → 1 après `periodMs`, revient à 0 après `count` ; n'avance pas si `active` faux.
  - `home-i18n.test.ts` (existant) reste vert : parité FR/EN des nouvelles clés.
- [ ] **Step 2:** lancer → FAIL.
- [ ] **Step 3: Implémenter** ; textes FR repris tels quels de la maquette v4, EN rédigés.
- [ ] **Step 4:** `pnpm --filter web exec vitest run src/pages/public src/i18n` → PASS.
- [ ] **Step 5: Commit** — `feat(vitrine): fondations des blocs animés (hook, constantes vérifiées, textes)`

### Task 6: Bloc « Cycle de vie RH » (orbite)

**Files:**
- Create: `apps/web/src/pages/public/home/LifecycleOrbit.tsx`
- Test: `apps/web/src/pages/public/home/lifecycle-orbit.test.tsx`

**Interfaces:**
- Consumes: `useStage`, `useTicker`, `LIFECYCLE_STAGES`, `RING_MODULES`, `CATALOG_MODULE_COUNT`, `HOME_ANCHORS.cycle`.
- Produces: `export default function LifecycleOrbit(): JSX.Element` (section complète avec `id={HOME_ANCHORS.cycle}`).

- [ ] **Step 1: Tests**
  - rendu (et `renderToString`) contient les 9 libellés d'étapes, les 15 modules et le texte de l'étape 1.
  - minuteries factices + `active` : après 4 200 ms la carte affiche l'étape 2, et les modules de `uses` de l'étape 2 portent `data-lit="true"`.
  - boutons Suivant / Précédent / Pause ; clic sur une étape l'active ; touche Entrée sur une étape focalisée l'active.
  - carte en `aria-live="polite"` ; tuiles : `9`, `CATALOG_MODULE_COUNT`, « CI + UEMOA — Côte d'Ivoire intégrée, extensible à l'UEMOA ».
  - mouvement réduit : aucune rotation (classe d'animation absente), étape 1 affichée, boutons fonctionnels.
- [ ] **Step 2:** FAIL. **Step 3:** implémenter (SVG 640×640, rayons 205 / 298, rotation anneau extérieur 60 s mise en pause au survol, déplacement du salarié animé en `requestAnimationFrame` uniquement si `active` ; mobile < 900 px sans libellés d'anneau). **Step 4:** PASS.
- [ ] **Step 5: Commit** — `feat(vitrine): bloc cycle de vie RH`

### Task 7: Blocs « Le 25 du mois » et « Six problèmes »

**Files:**
- Create: `apps/web/src/pages/public/home/PayDayScene.tsx`, `PainCards.tsx`
- Test: `apps/web/src/pages/public/home/payday-pains.test.tsx`

**Interfaces:**
- Consumes: `useStage`, `useTicker`, `PAYSLIP_PITFALLS`, `HOME_ANCHORS.problems`.
- Produces: `PayDayScene(): JSX.Element`, `PainCards(): JSX.Element` (section avec `id={HOME_ANCHORS.problems}`).

- [ ] **Step 1: Tests**
  - PayDayScene : état initial « sans » ; après 8 000 ms (actif) → « avec » (classe `calm`), compteur « prête ✓ » ; après 6 500 ms → « sans » ; l'interrupteur force l'état et arrête la bascule automatique ; le tableur affiche `4 410` et la formule mentionne le plafond AT/PF ; texte des 4 messages et des 5 contrôles présents au rendu serveur.
  - PainCards : 6 cartes, recto et verso présents dans le HTML ; actif → la carte 1 se retourne à 2 600 ms, puis la 2 ; focus clavier ou survol sur une carte la retourne et suspend l'automatisme ; mouvement réduit → aucune rotation automatique, verso accessible au clic.
- [ ] **Step 2:** FAIL. **Step 3:** implémenter (notifications masquées < 900 px). **Step 4:** PASS.
- [ ] **Step 5: Commit** — `feat(vitrine): scène du jour de paie et cartes des points brûlants`

### Task 8: Blocs « Trois raisons » et « Visite guidée »

**Files:**
- Create: `apps/web/src/pages/public/home/ReasonsTabs.tsx`, `ModuleTour.tsx`
- Test: `apps/web/src/pages/public/home/reasons-tour.test.tsx`

**Interfaces:**
- Consumes: `useStage`, `useTicker`, `PAYSLIP_EXAMPLE`, `HOME_ANCHORS.reasons`, `HOME_ANCHORS.modules`.
- Produces: `ReasonsTabs(): JSX.Element` (`id={HOME_ANCHORS.reasons}`), `ModuleTour(): JSX.Element` (`id={HOME_ANCHORS.modules}`).

- [ ] **Step 1: Tests**
  - ReasonsTabs : l'onglet Conformité contient « extensible aux pays de l'UEMOA » (spec § Extension UEMOA) ; `role="tablist"` avec 3 `tab` ; avance à 7 000 ms ; flèches gauche/droite déplacent la sélection ; le panneau bulletin affiche `formatFCFA(PAYSLIP_EXAMPLE.net)` et les 3 retenues.
  - ModuleTour : 4 étapes et 4 scènes présentes dans le HTML ; IntersectionObserver simulé sur l'étape 3 → scène 3 active et point 3 `aria-current` ; clic sur un point appelle `scrollIntoView` de l'étape correspondante ; < 900 px (matchMedia) → pas d'écran collant, scènes empilées.
- [ ] **Step 2:** FAIL. **Step 3:** implémenter. **Step 4:** PASS.
- [ ] **Step 5: Commit** — `feat(vitrine): onglets des trois raisons et visite guidée par module`

### Task 9: Blocs « Comparateur », « Flux en direct » et « Offres »

**Files:**
- Create: `apps/web/src/pages/public/home/PayslipCompare.tsx`, `LiveFlow.tsx`, `PlanOffers.tsx`, `usePublicPlans.ts`
- Test: `apps/web/src/pages/public/home/compare-flow-offers.test.tsx`

**Interfaces:**
- Consumes: `useStage`, `PAYSLIP_EXAMPLE`, `PAYSLIP_PITFALLS`, `PublicPlan`, `PlanOfferType`, `formatFCFA`, `HOME_ANCHORS.offers`.
- Produces: `usePublicPlans(): { plans: PublicPlan[] | null }` (`null` tant que non chargé ou en échec) ; `PlanOffers({ onPick }: { onPick: (plan: PlanOfferType) => void }): JSX.Element` (`id={HOME_ANCHORS.offers}`) ; `PayslipCompare(): JSX.Element` ; `LiveFlow(): JSX.Element`.

- [ ] **Step 1: Tests**
  - PayslipCompare : poignée `role="slider"` avec `aria-valuenow` ; flèche droite +5, flèche gauche −5, bornée 4–96 ; un appui clavier ou souris arrête l'oscillation ; côté « avant » : `4 410`, « plafond AT/PF appliqué à la retraite », aucun net chiffré ; côté NexusRH : 28 350, 70 500, 500, 350 650.
  - LiveFlow : 4 nœuds au rendu serveur ; actif → une entrée de journal ajoutée par étape, 7 au plus.
  - PlanOffers : le chapeau mentionne « Côte d'Ivoire ou dans l'UEMOA » ; rendu serveur = 4 cartes « Sur devis » avec plafonds de `PLAN_DEFAULTS` (30 / 150 / Illimité / 500 salariés) ; `plans` avec starter à 65 000 `per_month` → « à partir de 65 000 FCFA / mois » ; business `per_employee_month` 10 000 → « / salarié / mois » ; appel en échec → « Sur devis » partout, aucun message d'erreur ; offre absente de `plans` → carte retirée ; `plans = []` → grille absente, chapeau + bouton « Demander un devis » présents ; clic « Recevoir un devis » → `onPick('business')`.
- [ ] **Step 2:** FAIL. **Step 3:** implémenter (`usePublicPlans` : `useEffect` + `api.get('/public/plans')`, erreurs avalées). **Step 4:** PASS.
- [ ] **Step 5: Commit** — `feat(vitrine): comparateur de bulletin, flux en direct et offres`

### Task 10: Assemblage de la page, menu « Modules », vérifications de rendu

**Files:**
- Modify: `apps/web/src/pages/public/HomePage.tsx` (barre l. ~172 : menu « Modules » ; ordre des sections du spec § 4 ; retrait du rendu de la grille « six domaines » l. ~334-364 en gardant `HOME_DOMAINS` ; état `pickedPlan` partagé entre `PlanOffers` et `DemoForm`)
- Modify: `apps/web/src/pages/public/home-page.test.tsx`
- Create: `apps/web/tests/e2e/home-titles.spec.ts`

**Interfaces:**
- Consumes: tous les composants des Tâches 6–9 ; `DemoForm` props (Tâche 3).

- [ ] **Step 1: Tests**
  - `home-page.test.tsx` : ordre des `id` de sections = `produit, cycle, problemes, avantages, modules, offres` puis les sections existantes ; ancre `#modules` toujours présente ; liens de la barre et du pied de page résolus ; JSON-LD `featureList` inchangé (instantané des domaines).
  - `renderToString(<HomePage />)` sans `window` : aucune exception, et le HTML contient les 9 étapes, les 6 titres de cartes, les 4 titres de la visite guidée, les 4 noms d'offres et « Sur devis ».
  - menu « Modules » : ouvert au focus clavier (Tab), fermé par Échap, chaque lien pointe vers une ancre existante.
  - clic « Recevoir un devis » sur Business → `#demo` défile et `DemoForm` affiche l'offre Business.
  - `home-titles.spec.ts` (Playwright, 1280×900, page servie par `pnpm dev`) : chaque `main h2` a une hauteur ≤ 1,2 × sa hauteur de ligne (une ligne).
- [ ] **Step 2:** FAIL. **Step 3:** implémenter. **Step 4:** `pnpm --filter web exec vitest run` → PASS.
- [ ] **Step 5: Vérification complète** : `pnpm run typecheck` (0 erreur), `pnpm run lint` (0 erreur), `pnpm test` (vert), `pnpm --filter web run build` (pré-rendu OK : `dist/index.html` contient « Toute la vie RH de votre entreprise »), puis `pnpm --filter web run test:e2e -- home-titles` si la stack locale tourne (sinon le signaler).
- [ ] **Step 6: Commit** — `feat(vitrine): nouvelle page d'accueil animée pour le lancement`
