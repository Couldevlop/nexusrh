# Facturation des abonnements — étape 1 — Plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** NexusRH émet, envoie et relance seul les factures annuelles (virement bancaire), passe en lecture seule les clients impayés, et ne demande au super_admin qu'un clic « Payé ».

**Architecture:** Les calculs purs (tranche, prorata, échéancier, numérotation, rappels) et l'émission d'une facture (SQL via une interface `Queryable`) vivent dans `@nexusrhci/shared` pour servir à l'API (activation, pointage, avoirs) et au worker (tâche quotidienne `billing-daily`). Les tables sont dans le schéma `platform`. L'API applique la lecture seule par un hook `onRequest` (402) calqué sur le hors-ligne ; le PDF est rendu par l'API à la demande depuis l'instantané figé de la facture, puis mis en cache en `bytea`. Le worker n'a pas PDFKit (aucune nouvelle dépendance) : ses e-mails portent la référence, le montant, l'échéance et les coordonnées bancaires, et renvoient vers le PDF dans l'application.

**Tech Stack:** TypeScript strict, Fastify 5 + Zod 4 + pg, BullMQ (worker), PDFKit (API), React 18 + TanStack Query + react-i18next (fr/en), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-17-facturation-abonnements-design.md` (commit 680aebd).

## Global Constraints

- FCFA entiers partout : colonnes `integer`/`bigint`, arrondi `Math.round` à l'entier, jamais de décimales affichées.
- Aucune TVA : un seul montant net ; mention fiscale paramétrable, défaut « TVA non applicable ».
- Paiement par virement uniquement ; aucune intégration Mobile Money ni paiement en ligne.
- Numéros : `NX-AAAA-NNNN` (factures) et `AV-AAAA-NNNN` (avoirs), année = année d'émission, séquence continue par (type, année), 4 chiffres minimum.
- Défauts paramétrables : émission 30 j avant l'échéance (15 j avant la fin d'essai), rappels J-7 / J / J+7, lecture seule à J+15 (dès l'échéance pour la première facture d'un essai), majoration trimestrielle 5 %.
- Paliers Entreprise par défaut : 151–500, 501–1 000, 1 001 et plus (dernier ouvert).
- Tranches : Starter ≤ 30, Business ≤ 150 (lus de `PLAN_OFFER_LIMITS`), Entreprise au-delà ; Secteur public jamais reclassé automatiquement.
- Tenants existants (migration) et tenants créés par un cabinet : `billing_enabled = false`. Tenants créés par le super_admin via `createTenantWithSchema` : `billing_enabled = true`.
- Lecture seule : `GET`/`HEAD`/`OPTIONS` toujours permis, plus une liste blanche de `POST` de lecture (exports, recherche, IA) ; sinon `402 { billingLocked: true, … }`. Le hors-ligne (503) prime.
- Toutes les tables dans `platform` ; le seul accès au schéma d'un tenant est `SELECT COUNT(*) FROM "<schema>".employees WHERE status = 'active'`, schéma validé par `/^[a-z][a-z0-9_]{0,62}$/` avant interpolation.
- RBAC : `/platform/billing/*` = `super_admin` ; `/billing/me`, `/billing/invoices/:id/pdf` = `admin` du tenant (facture d'un autre tenant → 404) ; `/billing/status` = tout rôle de tenant.
- Toute action (émission, envoi, avoir, pointage, changement d'offre, verrouillage, déverrouillage) est tracée : `auditPlatform` côté API, ligne d'audit plateforme équivalente côté worker.
- Textes UI en français et anglais, parité des clés fr/en.
- Dépôt : `git add -f` pour les nouveaux fichiers ; commits par pathspec `git commit -m "…" -- <chemins>` ; messages en français SANS `Co-Authored-By` ni mention de Claude ; ne jamais indexer `apps/api/src/db/seed.ts`, `apps/web/package.json`, `pnpm-lock.yaml`, `docs/MAINTENANCE.md`, `apps/web/tests/e2e/referentiel-country-selector.spec.ts`, `apps/web/playwright.config.ts` ; jamais `eslint --fix` à l'aveugle ; aucune nouvelle dépendance.
- Machine à mémoire limitée : lancer uniquement les tests ciblés de la tâche, `tsc --noEmit` du paquet touché, et `npx eslint` sur les fichiers touchés.

## Review Focus

- Deux exécutions de `billing-daily` le même jour (ou une exécution manquée la veille) → aucune facture ni aucun e-mail en double, aucun rappel sauté (déclenchement par seuil atteint, pas par égalité). Test en T6.
- Émissions concurrentes (activation API + job worker) sur la même période → une seule facture, numéros sans trou. Test en T2.
- Prix d'offre ou de palier non renseigné (`null`) au moment d'émettre → aucune facture, une alerte. Tests en T2 et T6.
- Client verrouillé qui exporte ses bulletins / sa DISA ou consulte une page → autorisé ; qui crée un salarié → 402. Test en T5.
- Paiement partiel puis solde ; paiement sur une facture annulée par avoir → refusé (409). Test en T4.

---

### Task 1: Calculs de facturation purs (shared)

**Files:**
- Create: `packages/shared/src/billing.ts`, `packages/shared/src/billing.test.ts`
- Modify: `packages/shared/package.json` (export `./billing`)

**Interfaces:**
- Consumes: `PLAN_OFFER_LIMITS`, `PlanOfferType` de `./plan-offers`.
- Produces:
  - `type BillingCycle = 'annual' | 'quarterly'`
  - `interface EnterpriseTier { minEmployees: number; maxEmployees: number | null; priceFcfa: number | null }`
  - `interface PriceGrid { starter: number | null; business: number | null; public_sector: number | null; enterpriseTiers: EnterpriseTier[] }`
  - `interface ResolvedTier { planType: PlanOfferType; tierIndex: number | null; annualPriceFcfa: number | null }`
  - `resolveTier(activeEmployees: number, grid: PriceGrid, currentPlan: PlanOfferType | null, negotiatedPriceFcfa: number | null): ResolvedTier` — `public_sector` reste `public_sector` ; prix négocié non nul → plan courant conservé (ou résolu s'il est nul), prix = négocié.
  - `isUpgrade(from: ResolvedTier, to: ResolvedTier): boolean` (ordre starter < business < enterprise palier 0 < 1 < 2… ; `public_sector` jamais)
  - `prorateFcfa(oldAnnual: number, newAnnual: number, daysRemaining: number, periodDays: number): number` (≥ 0, arrondi)
  - `quarterlyInstallments(annualFcfa: number, surchargePct: number): [number, number, number, number]` (somme = `Math.round(annual × (1 + pct/100))`, écart d'arrondi porté par la dernière)
  - `addYears(isoDate: string, n: number): string` (29/02 → 28/02), `addDays(isoDate: string, n: number): string`, `daysBetween(fromIso: string, toIso: string): number` — dates `YYYY-MM-DD`, UTC.
  - `quarterStarts(periodStart: string): [string, string, string, string]` (mois +0, +3, +6, +9)
  - `formatInvoiceNumber(kind: 'invoice' | 'credit_note', year: number, seq: number): string`
  - `type NoticeKind = 'before' | 'due' | 'after'`
  - `dueNotice(dueDate: string, today: string, beforeDays: number, afterDays: number, alreadySent: readonly NoticeKind[]): NoticeKind | null` — renvoie le palier atteint le plus avancé non encore envoyé (seuil, pas égalité) ; un palier dépassé et sauté n'est pas rejoué.
  - `lockOn(dueDate: string, graceDays: number): string`

- [ ] **Step 1: Write the failing tests** in `billing.test.ts`:

```ts
const grid: PriceGrid = { starter: 300_000, business: 900_000, public_sector: 1_200_000,
  enterpriseTiers: [{ minEmployees: 151, maxEmployees: 500, priceFcfa: 2_000_000 },
                    { minEmployees: 501, maxEmployees: 1000, priceFcfa: 3_500_000 },
                    { minEmployees: 1001, maxEmployees: null, priceFcfa: 6_000_000 }] }
expect(resolveTier(30, grid, null, null)).toEqual({ planType: 'starter', tierIndex: null, annualPriceFcfa: 300_000 })
expect(resolveTier(31, grid, null, null).planType).toBe('business')
expect(resolveTier(151, grid, null, null)).toEqual({ planType: 'enterprise', tierIndex: 0, annualPriceFcfa: 2_000_000 })
expect(resolveTier(5000, grid, null, null).tierIndex).toBe(2)
expect(resolveTier(900, grid, 'public_sector', null)).toEqual({ planType: 'public_sector', tierIndex: null, annualPriceFcfa: 1_200_000 })
expect(resolveTier(400, grid, 'business', 750_000)).toEqual({ planType: 'business', tierIndex: null, annualPriceFcfa: 750_000 })
expect(resolveTier(10, { ...grid, starter: null }, null, null).annualPriceFcfa).toBeNull()
expect(prorateFcfa(300_000, 900_000, 219, 365)).toBe(360_000)
expect(prorateFcfa(900_000, 300_000, 100, 365)).toBe(0)
expect(quarterlyInstallments(1_000_000, 5)).toEqual([262_500, 262_500, 262_500, 262_500])
expect(quarterlyInstallments(1_000_001, 0).reduce((a, b) => a + b, 0)).toBe(1_000_001)
expect(addYears('2028-02-29', 1)).toBe('2029-02-28')
expect(daysBetween('2027-01-01', '2028-01-01')).toBe(365)
expect(quarterStarts('2027-11-15')).toEqual(['2027-11-15', '2028-02-15', '2028-05-15', '2028-08-15'])
expect(formatInvoiceNumber('invoice', 2027, 42)).toBe('NX-2027-0042')
expect(formatInvoiceNumber('credit_note', 2027, 12345)).toBe('AV-2027-12345')
expect(dueNotice('2027-03-20', '2027-03-12', 7, 7, [])).toBeNull()
expect(dueNotice('2027-03-20', '2027-03-13', 7, 7, [])).toBe('before')
expect(dueNotice('2027-03-20', '2027-03-25', 7, 7, [])).toBe('due')        // J manqué : rattrapé
expect(dueNotice('2027-03-20', '2027-03-27', 7, 7, ['before', 'due'])).toBe('after')
expect(dueNotice('2027-03-20', '2027-03-27', 7, 7, ['before', 'due', 'after'])).toBeNull()
expect(lockOn('2027-03-20', 15)).toBe('2027-04-04')
expect(isUpgrade(resolveTier(30, grid, null, null), resolveTier(31, grid, null, null))).toBe(true)
expect(isUpgrade(resolveTier(600, grid, null, null), resolveTier(200, grid, null, null))).toBe(false)
```

- [ ] **Step 2: Run** `pnpm --filter @nexusrhci/shared exec vitest run src/billing.test.ts` — Expected: FAIL (module absent).
- [ ] **Step 3: Implement** `billing.ts` (fonctions pures, aucun import hors `./plan-offers`) and add `"./billing"` to `exports` (types `./dist/billing.d.ts`, default `./dist/billing.js`).
- [ ] **Step 4: Run** the test, `pnpm --filter @nexusrhci/shared exec tsc --noEmit`, `pnpm --filter @nexusrhci/shared run build` — Expected: PASS, `dist/billing.js` écrit.
- [ ] **Step 5: Commit** `feat(facturation): calculs purs — tranche, prorata, échéancier, numérotation, rappels`.

### Task 2: Schéma `platform` et émission de facture (shared + migrations API)

**Files:**
- Create: `packages/shared/src/billing-store.ts`, `packages/shared/src/billing-store.test.ts`, `apps/api/src/utils/schema-migrations.billing.test.ts`
- Modify: `packages/shared/package.json` (export `./billing-store`), `packages/shared/src/plan-offers.ts` (`PlanPriceUnit = 'per_year'`), `apps/web/src/pages/public/plan-offers.ts` (copie web + son test de verrouillage), `apps/api/src/utils/schema-migrations.ts` (`ensurePlatformSchema`), `apps/api/src/services/tenant-provisioning.service.ts` (+ son test)

**Interfaces:**
- Consumes: T1.
- Produces:
  - DDL idempotente dans `ensurePlatformSchema` :
    - `platform.platform_settings` + colonnes `billing_rccm varchar(100)`, `billing_ncc varchar(50)`, `billing_bank_name varchar(120)`, `billing_account_holder varchar(160)`, `billing_rib varchar(64)`, `billing_iban varchar(64)`, `billing_swift varchar(20)`, `billing_tax_mention text DEFAULT 'TVA non applicable'`, `billing_certification_note text`, `billing_quarterly_surcharge_pct int DEFAULT 5 CHECK (entre 0 et 50)`, `billing_issue_days_before int DEFAULT 30`, `billing_trial_issue_days_before int DEFAULT 15`, `billing_reminder_before_days int DEFAULT 7`, `billing_reminder_after_days int DEFAULT 7`, `billing_lock_grace_days int DEFAULT 15`.
    - `platform.plan_offers` : contrainte `price_unit` remplacée par `IN ('per_year')`, défaut `'per_year'`, lignes existantes passées à `'per_year'` (prix conservés : nuls en production).
    - `platform.enterprise_tiers(position int PRIMARY KEY, min_employees int NOT NULL, max_employees int NULL, price_fcfa int NULL CHECK (price_fcfa IS NULL OR price_fcfa >= 0), updated_at timestamptz)`, amorcée (0,151,500), (1,501,1000), (2,1001,NULL) si vide.
    - `platform.subscriptions(tenant_id uuid PRIMARY KEY REFERENCES platform.tenants(id) ON DELETE CASCADE, billing_enabled boolean NOT NULL DEFAULT false, plan_type varchar(20), tier_index int, negotiated_price_fcfa int, cycle varchar(10) NOT NULL DEFAULT 'annual' CHECK (cycle IN ('annual','quarterly')), period_start date, period_end date, billing_email varchar(255), employees_counted int, state varchar(10) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','active','locked')), locked_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now())` ; amorçage `INSERT … SELECT id FROM platform.tenants ON CONFLICT DO NOTHING` avec `billing_enabled = false`.
    - `platform.invoices(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), number varchar(24) UNIQUE NOT NULL, kind varchar(12) NOT NULL CHECK (kind IN ('invoice','credit_note')), tenant_id uuid NOT NULL REFERENCES platform.tenants(id), reason varchar(12) NOT NULL CHECK (reason IN ('first','renewal','installment','upgrade','credit')), installment_no int NOT NULL DEFAULT 0, period_start date NOT NULL, period_end date NOT NULL, due_date date NOT NULL, amount_fcfa int NOT NULL CHECK (amount_fcfa > 0), status varchar(10) NOT NULL CHECK (status IN ('due','paid','cancelled','issued')), credit_of uuid REFERENCES platform.invoices(id), snapshot jsonb NOT NULL, pdf bytea, issued_at timestamptz NOT NULL DEFAULT now())` + index unique partiel `(tenant_id, reason, period_start, installment_no) WHERE kind = 'invoice' AND status <> 'cancelled'`.
    - `platform.invoice_payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid NOT NULL REFERENCES platform.invoices(id), amount_fcfa int NOT NULL CHECK (amount_fcfa > 0), received_on date NOT NULL, note text, recorded_by uuid, created_at timestamptz NOT NULL DEFAULT now())`.
    - `platform.invoice_counters(kind varchar(12), year int, last int NOT NULL, PRIMARY KEY (kind, year))`.
    - `platform.billing_notices(invoice_id uuid REFERENCES platform.invoices(id), notice varchar(10) CHECK (notice IN ('issued','before','due','after')), sent_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (invoice_id, notice))`.
    - `platform.billing_alerts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, kind varchar(32) NOT NULL, message text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz)`.
  - `billing-store.ts` :
    - `interface Queryable { query<R = unknown>(text: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }> }`
    - `interface InvoiceSnapshot { seller: { legalName: string | null; legalAddress: string | null; rccm: string | null; ncc: string | null; taxMention: string | null; certificationNote: string | null; bank: { bankName: string | null; accountHolder: string | null; rib: string | null; iban: string | null; swift: string | null } }; buyer: { name: string; address: string | null }; planType: PlanOfferType; tierIndex: number | null; employeesCounted: number; label: string; periodStart: string; periodEnd: string; dueDate: string; amountFcfa: number; reference: string }`
    - `interface IssueInput { tenantId: string; reason: 'first' | 'renewal' | 'installment' | 'upgrade'; installmentNo: number; periodStart: string; periodEnd: string; dueDate: string; amountFcfa: number | null; planType: PlanOfferType; tierIndex: number | null; employeesCounted: number; label: string; today: string }`
    - `type IssueResult = { status: 'issued'; invoiceId: string; number: string } | { status: 'exists'; invoiceId: string } | { status: 'skipped'; reason: 'no_price' | 'zero_amount' }`
    - `issueInvoice(client: Queryable, input: IssueInput): Promise<IssueResult>` — appelé DANS une transaction ouverte par l'appelant ; `amountFcfa` nul → `INSERT` dans `platform.billing_alerts` (`kind = 'missing_price'`) puis `skipped/no_price` ; `0` → `skipped/zero_amount` ; existence vérifiée par la clé d'idempotence AVANT d'allouer un numéro ; numéro par `INSERT INTO platform.invoice_counters … ON CONFLICT (kind, year) DO UPDATE SET last = invoice_counters.last + 1 RETURNING last` ; instantané construit depuis `platform_settings` et `platform.tenants` au moment de l'émission ; `status = 'due'`.
    - `issueCreditNote(client: Queryable, invoiceId: string, today: string): Promise<{ number: string; creditNoteId: string }>` — facture d'origine → `cancelled` ; avoir `kind='credit_note'`, `reason='credit'`, même montant, `status='issued'`, `credit_of` renseigné ; `Error('not_cancellable')` si l'origine est déjà `cancelled`, est un avoir, ou porte des paiements.
  - `createTenantWithSchema` insère la ligne `platform.subscriptions` : `billing_enabled = true` pour une création super_admin, `false` pour une création par cabinet (identifier le chemin cabinet via les options existantes passées par `agency.routes.ts`, en ajouter une si aucune ne le distingue).

- [ ] **Step 1: Write failing tests**:
  - `billing-store.test.ts` (faux `Queryable` en mémoire qui journalise les requêtes) : `amountFcfa: null` → `{ status: 'skipped', reason: 'no_price' }` et une requête `INSERT INTO platform.billing_alerts` ; même entrée émise deux fois → second appel `{ status: 'exists' }` sans requête `invoice_counters` ; `today = '2027-12-31'`, `periodStart = '2028-01-01'`, compteur renvoyant `7` → numéro `NX-2027-0007` ; `issueCreditNote` sur une facture avec paiement → rejette `not_cancellable`.
  - `schema-migrations.billing.test.ts` : les requêtes de `ensurePlatformSchema` contiennent `CREATE TABLE IF NOT EXISTS platform.subscriptions`, `platform.invoices`, `platform.invoice_counters`, `platform.enterprise_tiers`, `price_unit IN ('per_year')` et l'amorçage des abonnements à `false`.
  - provisioning : création super_admin → `INSERT INTO platform.subscriptions` avec `true` ; création par cabinet → `false`.
- [ ] **Step 2: Run** `pnpm --filter @nexusrhci/shared exec vitest run src/billing-store.test.ts` et `pnpm --filter @nexusrhci/api exec vitest run src/utils/schema-migrations.billing.test.ts src/services/tenant-provisioning` — Expected: FAIL.
- [ ] **Step 3: Implement** ; corriger tout usage de `'per_month'`/`'per_employee_month'` signalé par `tsc` (le rendu détaillé arrive en T3 ; ici seulement compiler).
- [ ] **Step 4: Run** les tests ci-dessus, `pnpm --filter @nexusrhci/shared run build`, `tsc --noEmit` shared, api et web — Expected: PASS, 0 erreur.
- [ ] **Step 5: Commit** `feat(facturation): tables platform, émission idempotente et avoirs`.

### Task 3: Prix annuels et paliers Entreprise (API + web)

**Files:**
- Modify: `apps/api/src/modules/platform/plan-offers.service.ts`, `apps/api/src/modules/platform/plan-offers.routes.ts`, `apps/web/src/pages/platform/PlanOffersTab.tsx`, `apps/web/src/pages/public/home/PlanOffers.tsx`, `apps/web/src/pages/public/home/usePublicPlans.ts`, `apps/web/src/pages/platform/PlatformDashboard.tsx`, i18n `platform` et `home` fr/en
- Test: tests existants de plan-offers (API), `plan-offers-tab.test.tsx`, tests de `PlanOffers`.

**Interfaces:**
- Consumes: T1 `EnterpriseTier`, T2 tables.
- Produces:
  - `GET /platform/plan-offers` → `{ offers: PlanOfferRow[], enterpriseTiers: EnterpriseTier[] }` ; `PUT` accepte `{ offers, enterpriseTiers }` (Zod strict) ; paliers : triés, contigus (`min[i+1] = max[i] + 1`), premier `min = 151`, seul le dernier a `max = null`, 1 à 10 paliers, sinon 400.
  - `GET /public/plans` → `priceUnit: 'per_year'` partout ; l'offre `enterprise` porte `priceFcfa` = prix du premier palier et `fromPrice: true` (`PublicPlan` reçoit `fromPrice?: boolean`).
  - Tableau de bord plateforme : la clé `estimatedMrr` est conservée ; valeur = Σ des prix annuels résolus des abonnements `billing_enabled` dont `state <> 'pending'`, ÷ 12, arrondi ; `null` s'il n'y en a aucun.
  - Web : l'onglet « Offres publiques » affiche « FCFA / an » et un tableau éditable des paliers (ajout, suppression, bornes, prix) ; la page d'accueil affiche « 300 000 FCFA / an » et, pour Entreprise, « à partir de 2 000 000 FCFA / an » ; prix nul → « Sur devis » inchangé.
- [ ] **Step 1: Tests** : PUT paliers non contigus → 400 ; PUT valide → relu identique ; `/public/plans` → enterprise `fromPrice: true` ; onglet : ajout d'un palier puis enregistrement envoie `enterpriseTiers` ; carte publique affiche « / an » et « à partir de ».
- [ ] **Step 2–4:** échec, implémentation, passage ; `tsc` api + web ; eslint des fichiers touchés.
- [ ] **Step 5: Commit** `feat(facturation): prix annuels et paliers de l'offre Entreprise`.

### Task 4: Routes super_admin `/platform/billing`

**Files:**
- Create: `apps/api/src/modules/billing/billing-admin.routes.ts`, `apps/api/src/modules/billing/billing.service.ts`, `apps/api/src/modules/billing/billing-admin.routes.test.ts`
- Modify: `apps/api/src/app.ts` (préfixe `/platform/billing`), `apps/api/src/security-authz-sweep.golden.test.ts` et `apps/api/src/ui-api-contract.golden.test.ts` (table PREFIX)

**Interfaces:**
- Consumes: T1, T2 (`issueInvoice`, `issueCreditNote`, `Queryable`).
- Produces (toutes `authorize('super_admin')`, Zod strict, `auditPlatform`) :
  - `billing.service.ts` : `countActiveEmployees(pool: Pool, schemaName: string): Promise<number>` (garde de schéma), `loadPriceGrid(client: Queryable): Promise<PriceGrid>`, `loadBillingSettings(client: Queryable): Promise<BillingSettings>` (`BillingSettings` = champs `billing_*` en camelCase).
  - `GET|PUT /platform/billing/settings` (délais 0–90, majoration 0–50, textes bornés).
  - `GET /platform/billing/subscriptions` → `[{ tenantId, tenantName, billingEnabled, planType, tierIndex, negotiatedPriceFcfa, cycle, periodStart, periodEnd, state, employeesCounted, billingEmail, balanceDueFcfa, nextDueDate }]`.
  - `PUT /platform/billing/subscriptions/:tenantId` `{ billingEnabled, cycle, billingEmail: string | null, negotiatedPriceFcfa: number | null, publicSector: boolean }`.
  - `POST /platform/billing/subscriptions/:tenantId/activate` : compte les salariés actifs, `resolveTier`, `period_start` = `trial_ends_at` s'il est futur sinon aujourd'hui, `period_end = addYears(period_start, 1)` ; émet la facture `first` (annuel : prix annuel ; trimestriel : 1re trimestrialité, `installment_no = 1`, raison `first`) avec échéance = `period_start` si c'est une fin d'essai future, sinon aujourd'hui + `billing_lock_grace_days` ; `state = 'active'`. Réponse `{ invoice: { id, number, amountFcfa, dueDate } }`, ou `409 { reason: 'no_price' }`, ou `409 { reason: 'already_active' }`.
  - `GET /platform/billing/invoices?status=due|paid|cancelled|all&q=` (`q` = fragment de numéro ou montant exact) → lignes avec `paidFcfa`, `tenantName`.
  - `POST /platform/billing/invoices/:id/payments` `{ amountFcfa: int > 0, receivedOn: YYYY-MM-DD, note?: string ≤ 500 }` : facture `cancelled` ou avoir → 409 ; Σ paiements ≥ montant → `paid` ; si plus aucune facture `due` du tenant n'a atteint `lockOn(due_date, grâce applicable)` → `state = 'active'`, `locked_at = null`, `invalidateBillingLockCache()` (T5 — créer ici la fonction vide exportée par `billing-lock.service.ts` si T5 n'est pas encore là) ; trop-perçu → `billing_alerts` `kind = 'overpayment'`.
  - `POST /platform/billing/invoices/:id/credit-note` → `issueCreditNote` ; 409 si refusé.
  - `GET /platform/billing/invoices/:id/pdf` → PDF (rendu fourni par T5 ; jusque-là 501).
  - `GET /platform/billing/alerts` (non résolues) ; `POST /platform/billing/alerts/:id/resolve`.
- [ ] **Step 1: Tests** (Fastify `inject`, pool simulé comme les tests de routes existants) : rôle `admin` → 403 ; activation sans prix → 409 `no_price` ; paiement 500 000 sur 900 000 → reste `due` ; second paiement 400 000 → `paid` et déverrouillage ; paiement sur facture `cancelled` → 409 ; avoir sur facture payée → 409.
- [ ] **Step 2–4:** échec, implémentation, passage ; `pnpm --filter @nexusrhci/api exec vitest run src/modules/billing src/security-authz-sweep.golden.test.ts src/ui-api-contract.golden.test.ts` vert.
- [ ] **Step 5: Commit** `feat(facturation): administration — abonnements, factures, pointage, avoirs`.

### Task 5: Côté client — statut, PDF, lecture seule (API)

**Files:**
- Create: `apps/api/src/modules/billing/billing-tenant.routes.ts`, `apps/api/src/modules/billing/invoice-pdf.ts`, `apps/api/src/services/billing-lock.service.ts` (+ tests)
- Modify: `apps/api/src/app.ts` (préfixe `/billing` + hook lecture seule placé APRÈS le hook hors-ligne), `apps/api/src/modules/billing/billing-admin.routes.ts` (route PDF branchée), tables PREFIX des deux golden tests

**Interfaces:**
- Consumes: T2 `InvoiceSnapshot`, T4.
- Produces:
  - `GET /billing/status` (tout rôle de tenant) → `{ state: 'ok' | 'due_soon' | 'overdue' | 'locked', invoiceNumber: string | null, dueDate: string | null }` (`due_soon` = facture `due` à ≤ 7 jours de l'échéance ; `overdue` = échue, non verrouillée).
  - `GET /billing/me` (`admin`) → abonnement, factures du tenant (sans `pdf`), coordonnées bancaires, mention fiscale.
  - `GET /billing/invoices/:id/pdf` (`admin` ; facture d'un autre tenant → 404) → `application/pdf`, `Content-Disposition: attachment; filename="<numéro>.pdf"`.
  - `renderInvoicePdf(snapshot: InvoiceSnapshot, number: string, kind: 'invoice' | 'credit_note'): Promise<Buffer>` (PDFKit, A4, montants FCFA sans décimale, séparateur de milliers = espace simple) ; premier rendu stocké dans `invoices.pdf`, puis servi depuis la base.
  - `getTenantBillingLock(pool: Pool, schemaName: string): Promise<{ locked: boolean; message: string | null; invoiceNumber: string | null }>` (cache 30 s par schéma) ; `invalidateBillingLockCache(): void`.
  - `BILLING_READONLY_POST_ALLOWLIST: readonly string[]` (exportée) : préfixes d'URL des `POST` qui ne font que lire — relevés dans `apps/api/src/modules/**` : exports, génération de documents/rapports/PDF, recherche, assistant IA.
  - Hook : mêmes exemptions que le hors-ligne + `/billing/` ; `super_admin` exempté ; `GET`/`HEAD`/`OPTIONS` → passe ; `POST` dont l'URL commence par une entrée de la liste blanche → passe ; sinon `402 { error: message, statusCode: 402, billingLocked: true }` (message : « Compte en lecture seule : la facture NX-… est impayée. Contactez votre administrateur. ») ; erreur de lecture → passe (fail-open, comme le hors-ligne).
- [ ] **Step 1: Tests** : verrouillé + `GET /employees` → passe ; verrouillé + `POST /employees` → 402 `billingLocked` ; verrouillé + un `POST` de la liste blanche → passe ; hors-ligne + verrouillé → 503 ; PDF d'un autre tenant → 404 ; `hr_manager` sur `/billing/me` → 403 ; le PDF commence par `%PDF`.
- [ ] **Step 2–4:** échec, implémentation, passage ; golden tests verts.
- [ ] **Step 5: Commit** `feat(facturation): statut et factures côté client, lecture seule en cas d'impayé`.

### Task 6: Tâche quotidienne `billing-daily` (worker)

**Files:**
- Create: `apps/worker/src/jobs/billing-daily.ts`, `apps/worker/src/jobs/billing-daily.test.ts`
- Modify: `apps/worker/src/index.ts` (worker + `scheduleBillingDailyCron`, motif `BILLING_DAILY_CRON` défaut `'0 6 * * *'`, `tz: 'Africa/Abidjan'`, même patron que `schedulePasswordExpiryCron`)

**Interfaces:**
- Consumes: T1, T2 (`issueInvoice`, `Queryable`). Patron d'envoi d'e-mail et d'isolation par tenant : `jobs/password-expiry-notice.ts`.
- Produces: `processBillingDailyJob(job: Job): Promise<void>` et, testable, `runBillingDaily(pool: Pool, today: string, send: (to: string, subject: string, html: string) => Promise<void>): Promise<BillingDailyReport>` avec `BillingDailyReport = { issued: number; reminders: number; locked: number; alerts: number; errors: number }`. Pour chaque abonnement `billing_enabled` (transaction par tenant ; un tenant en échec n'arrête pas les autres) :
  1. compter les salariés actifs, mettre à jour `employees_counted` ;
  2. essai : tenant `status = 'trial'`, aucune facture `first`, et `addDays(trial_ends_at, -billing_trial_issue_days_before) ≤ today` → facture `first`, période `[trial_ends_at, +1 an)`, échéance = `trial_ends_at`, `state = 'active'`, `period_*` renseignés ;
  3. dépassement : `isUpgrade(courant, resolveTier(compte, …))` → facture `upgrade` = `prorateFcfa(ancien, nouveau, daysBetween(today, period_end), daysBetween(period_start, period_end))` en annuel ; en trimestriel, prorata de la différence des trimestrialités sur les jours restants du trimestre en cours ; mise à jour `plan_type` / `tier_index` ; montant 0 → rien ;
  4. renouvellement : `addDays(period_end, -billing_issue_days_before) ≤ today` → facture `renewal` sur l'offre recalculée (la baisse ne s'applique qu'ici), période suivante, échéance = `period_end` ; à l'échéance de la période, `period_start`/`period_end` avancent d'un an ; trimestriel : `installment` n° 2 à 4 émise `billing_issue_days_before` jours avant chaque `quarterStarts(period_start)[n-1]`, échéance = ce début de trimestre ; la n° 1 du renouvellement suit la règle annuelle ;
  5. e-mails : `issued` à l'émission puis `dueNotice(...)` ; chaque envoi est inscrit dans `billing_notices` dans la même transaction AVANT l'appel à `send` (rejouer n'envoie rien) ; destinataire `billing_email`, sinon e-mail de l'admin du tenant (rôle `admin`, actif), sinon `billing_alerts` `kind = 'no_recipient'` ;
  6. verrouillage : facture `due` avec `lockOn(due_date, grâce) ≤ today` (grâce 0 pour une facture `first` issue d'un essai, sinon `billing_lock_grace_days`) → `state = 'locked'`, `locked_at = now()` ;
  7. alertes non résolues → un e-mail récapitulatif par jour aux `platform_users` super_admin actifs.
  - Corps d'e-mail en français (HTML échappé) : référence, montant FCFA, échéance, coordonnées bancaires, consigne « Indiquez la référence … dans le libellé de votre virement », lien vers l'onglet facturation des paramètres.
- [ ] **Step 1: Tests** (pool simulé, `today` injecté) : deux exécutions le même jour → 1re `issued = 1`, 2de `issued = 0`, un seul e-mail ; essai à 15 jours de sa fin → facture `first` d'échéance = fin d'essai ; 31 salariés sur Starter (300 000 → 900 000), 219 jours restants sur 365 → facture `upgrade` de 360 000 ; prix nul → aucune facture, 1 alerte ; facture échue depuis 16 jours (grâce 15) → `locked` ; rappel J manqué la veille → `due` envoyé, pas `before` ; tenant en erreur → les suivants traités, `errors = 1`.
- [ ] **Step 2–4:** échec, implémentation, passage ; `tsc` worker.
- [ ] **Step 5: Commit** `feat(facturation): tâche quotidienne — émission, rappels, verrouillage`.

### Task 7: Écran « Facturation » du super_admin (web)

**Files:**
- Create: `apps/web/src/pages/platform/PlatformBilling.tsx`, `apps/web/src/pages/platform/platform-billing.test.tsx`
- Modify: `apps/web/src/App.tsx` (route `/platform/billing`), `apps/web/src/components/layout/PlatformLayout.tsx` (entrée de navigation, icône `Receipt`), i18n `platform` fr/en

**Interfaces:**
- Consumes: T4.
- Produces — quatre onglets :
  - Factures : filtre de statut (défaut « en attente ») et recherche (référence ou montant) ; ligne : numéro, client, montant, payé, échéance (rouge si dépassée) ; actions « Payé » (dialogue : montant prérempli du reste dû, date du jour, note), « Avoir » (confirmation), « PDF ».
  - Abonnements : tableau + édition (facturation active, cycle, e-mail de facturation, prix négocié, secteur public) et bouton « Activer et émettre la première facture » (affiche le numéro émis, ou « Prix non renseigné »).
  - Alertes : liste et « Résolu ».
  - Paramètres : identité (RCCM, compte contribuable), banque, mention fiscale, note de certification, délais, majoration.
- [ ] **Step 1: Tests** : « Payé » envoie `POST /platform/billing/invoices/:id/payments` avec le reste dû ; activation renvoyant 409 `no_price` affiche « Prix non renseigné » ; la route et l'entrée de navigation existent (invariant router ↔ navigation vert).
- [ ] **Step 2–4:** échec, implémentation, passage ; `tsc` web ; eslint.
- [ ] **Step 5: Commit** `feat(facturation): écran de facturation du super_admin`.

### Task 8: Côté client — onglet, bandeaux, 402 (web)

**Files:**
- Create: `apps/web/src/pages/settings/BillingTab.tsx` (dans le dossier des onglets de `SettingsPage` s'il diffère), `apps/web/src/components/layout/BillingBanner.tsx` (+ tests)
- Modify: `SettingsPage` (onglet « Abonnement et factures », visible pour `admin`), `apps/web/src/components/layout/MainLayout.tsx` et `EmployeeLayout.tsx` (bandeau), `apps/web/src/lib/api.ts` (intercepteur 402), i18n fr/en

**Interfaces:**
- Consumes: T5.
- Produces:
  - Onglet : offre (et palier), période, salariés comptés, prochaine échéance, solde dû, coordonnées bancaires et consigne de libellé, tableau des factures avec téléchargement PDF.
  - `BillingBanner` lit `GET /billing/status` (staleTime 5 min) : `due_soon` (admin seulement) → bandeau orange « Facture NX-… à régler avant le JJ/MM/AAAA » ; `overdue` (admin) → orange appuyé ; `locked` (tous les rôles) → bandeau rouge permanent « Compte en lecture seule — facture NX-… impayée », lien vers l'onglet pour l'admin.
  - Intercepteur : réponse 402 avec `billingLocked` → événement `nexusrh:billing-locked` + toast affichant `data.error` ; aucune déconnexion.
- [ ] **Step 1: Tests** : `locked` affiche le bandeau rouge pour un `employee` ; `due_soon` n'affiche rien pour un `manager` ; l'intercepteur 402 émet l'événement sans déconnecter ; l'onglet liste les factures et le lien PDF.
- [ ] **Step 2–4:** échec, implémentation, passage ; `tsc` web ; eslint.
- [ ] **Step 5: Commit** `feat(facturation): abonnement et factures côté client, bandeaux et lecture seule`.

### Task 9: Documentation d'exploitation

**Files:**
- Modify: `nexusrh_ci/CLAUDE.md` (« Tables platform » : tables de facturation ; une ligne « Facturation » dans « Sources de vérité dans le code »), `docs/reference/specs-fonctionnelles.md` (portail super_admin : écran Facturation, cycle de vie d'une facture, lecture seule).
- Ne PAS toucher `docs/MAINTENANCE.md` (modifications non commitées d'un autre chantier).
- [ ] **Step 1:** rédiger ; **Step 2:** commit `docs(facturation): exploitation de la facturation des abonnements`.
