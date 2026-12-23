# CLAUDE.md — NexusRH : SIRH SaaS Multi-Tenant · Côte d'Ivoire

> Contexte maître pour Claude Code. Placé dans `/nexusrh/nexusrh_ci/CLAUDE.md`.
> Projet **indépendant** de `/nexusrh/` : tout le code, schémas, config et données sont sous `/nexusrh/nexusrh_ci/`.
> Specs détaillées (lues à la demande) : `nexusrh_ci/docs/reference/` — voir l'index en bas.

---

## MISSION

**NexusRH** — premier SIRH SaaS **multi-tenant** production-ready pour les **entreprises ivoiriennes**.
Conformité native **Code du Travail CI + CNPS 2024 + ITS/DGI + OHADA**.
Tenant = entreprise isolée (schéma PostgreSQL dédié). Un **super_admin** gère les tenants ; chaque tenant a son **admin**.
**Fichiers complets. Pas de TODO, pas de pseudo-code, pas de confirmation.**

**Identité produit** : NexusRH · « La RH Intelligente, au service de l'Afrique qui avance » · Éditeur **OpenLab Consulting** (Abidjan) · Devise **FCFA (XOF)** exclusivement · Langue **français** (UI + IA + docs). Marché : PME/ETI/filiales/public/ONG — CI & CEDEAO. Contacts complets → `docs/reference/` (specs) ou section Contacts ci-dessous.

---

## RÈGLES ABSOLUES

1. Fichiers réels et complets — jamais de `// à compléter`
2. TypeScript strict — pas de `any`, pas de `@ts-ignore`
3. Gestion d'erreurs exhaustive — chaque async a son try/catch
4. Jamais de secrets hardcodés — toujours des variables d'environnement
5. Génère dans l'ordre : infra → shared → api → web → tests
6. Après chaque module : vérifie la compilation (`tsc --noEmit`)
7. **Le seed doit créer des données visibles et fonctionnelles dès le premier lancement**
8. **Chaque route et chaque bouton UI doivent fonctionner sans erreur 404/500**
9. **Toutes les valeurs monétaires sont en FCFA (entiers, pas de décimales)**
10. **Le moteur de paie applique CNPS 2024 + ITS/DGI CI — jamais les taux français**

---

## STACK TECHNIQUE (NE PAS DÉVIER)

> Versions réelles = les `package.json` (racine + quatre paquets). Ce bloc en est le reflet ;
> en cas de doute c'est `package.json` qui tranche, jamais cette liste.

```
Monorepo pnpm 9 + Turborepo 2 · React 18 + TS 5 + Vite 6 · shadcn/ui + Radix + Tailwind 3
Framer Motion 11 · Zustand 4 + TanStack Query 5 · React Hook Form + Zod 4 · React Router 7
Backend Node 20 + Fastify 5 + TS · Drizzle ORM (PostgreSQL multi-schema) · PostgreSQL 16 + Redis 7
EXCEPTION VOULUE (décision du 23/12/2026) : `apps/finance` est en Java 21 + Spring Boot, architecture
   hexagonale (domain → application → infrastructure → bootstrap, vérifiée par ArchUnit). Hors pnpm : `mvn verify`.
IA multi-fournisseurs : Mistral (`MISTRAL_API_KEY`), Claude (@anthropic-ai/sdk) et modèle LOCAL
   compatible OpenAI (`AI_LOCAL_API_URL`, p. ex. Lucie-7B) — clé et modèle configurables PAR TENANT
Auth @fastify/jwt 10 + oauth2 + otplib (MFA TOTP) · PDF PDFKit + pdf-lib · Email Nodemailer 10
Fichiers : octets en `bytea` dans le schéma du tenant (CV, documents, contrats signés, logos, photos).
   `@aws-sdk/client-s3` est DÉCLARÉ mais importé par AUCUN code applicatif : S3/MinIO n'est pas branché.
Recherche juridique Meilisearch 1.10 (repli plein texte PostgreSQL) · Elasticsearch SUPPRIMÉ (014da80)
Charts Recharts · i18n react-i18next — DEUX langues, `fr` et `en` (`apps/web/src/i18n/locales/`)
Tests Vitest 4 + Playwright · Lint ESLint 10 (format plat), configuration UNIQUE à la racine
CI/CD GitHub Actions + Docker · Jobs BullMQ · Mobile Money Wave/MTN/Orange · PWA (offline partiel)
```

**Qualité** : `pnpm run lint` (ESLint 10, `eslint.config.mjs` racine, couvre les 4 paquets) ·
`pnpm run typecheck` · `pnpm test`. La **règle n°2** ci-dessus est devenue mécanique :
`@typescript-eslint/no-explicit-any` et `@typescript-eslint/ban-ts-comment` sont en `error`.
`@ts-expect-error` reste permis **avec** justification (lui échoue quand l'erreur disparaît).
`@typescript-eslint/no-unnecessary-type-assertion` est volontairement `off` : son autocorrection
casse la compilation — ne jamais lancer `eslint --fix` à l'aveugle.

---

## ARCHITECTURE MULTI-TENANT (CRITIQUE)

**Stratégie : schema-per-tenant.**

```
schema "platform"      ← tables globales (tenants, platform_users, settings)
schema "tenant_<slug>" ← toutes les tables RH d'un client (isolées), ex. tenant_sotra
```

**Résolution du tenant (middleware Fastify) :**
1. JWT contient `{ userId, tenantId, schemaName, role }`
2. `tenant.ts` extrait `schemaName` du token
3. Chaque requête DB : `SET search_path = {schemaName}, shared`
4. Le code applicatif n'écrit **JAMAIS** le nom du schema en dur
5. `super_admin` = accès au schema `platform` uniquement (zéro donnée RH)

**Tables `platform`** : `tenants` (slug, name, planType `trial|starter|business|enterprise|public_sector`, status, schemaName, maxUsers, maxEmployees, primaryColor, secondaryColor, logoUrl, sector, city, trialEndsAt, `enabled_modules` jsonb, `manager_scope` `direct|hierarchy`, `employee_contract_access`, `manager_contract_upload`…), `platform_users` (super_admin), `tenant_invitations`, tables des cabinets (`agency_*`).

**Facturation des abonnements** (toutes dans `platform`, créées par `ensurePlatformSchema` dans `schema-migrations.ts`) :
`subscriptions` (1 ligne par tenant : `billing_enabled`, offre, période, cycle annuel|trimestriel, `state` pending|active|locked),
`invoices` (factures `NX-AAAA-NNNN` et avoirs `AV-AAAA-NNNN`, PDF en `bytea`), `invoice_payments`, `invoice_counters` (séquence par type et année),
`billing_notices` (rappels envoyés), `billing_alerts`, `enterprise_tiers` (paliers Entreprise) ; `billing_digest_runs` est créée par le worker.
Montants en FCFA entiers, **sans TVA** (mention `TVA non applicable` paramétrable), paiement **par virement uniquement**.
Les prix annuels (offres + paliers) sont **vides par défaut** : une facture n'est émise que si le prix est renseigné (sinon alerte).
Tenants existants et tenants créés par un cabinet : `billing_enabled = false` ; créés par le super_admin : `true`.
Émission 30 j avant l'échéance (15 j avant la fin d'essai), rappels J-7 / J / J+7, **lecture seule** à J+15 (dès l'échéance pour la 1re facture d'un essai) :
`402 { billingLocked: true }` sur les écritures, `GET`/exports jamais bloqués. Déblocage = pointage du solde, avoir, ou facturation désactivée.
Job `billing-daily` du worker : 06:00 Africa/Abidjan (`BILLING_DAILY_CRON`). Détail → `docs/reference/specs-fonctionnelles.md` § Facturation.
Salariés comptés : `is_active = true AND deleted_at IS NULL` (la colonne `employees.status` n'existe pas).
Première facture = `firstInvoiceSchedule` (shared, partagée API/worker) : essai déjà échu → période dès le jour même, échéance + délai de grâce (jamais antidatée).
En lecture seule, `POST /cnps/disa/generate` et `/cnps/declarations/generate` restent permis (obligations légales du client).
Abonnement facturable resté `pending` hors essai → alerte `pending_activation`. `409` : suppression d'un tenant qui a des factures ;
changement du nombre/des bornes des paliers Entreprise tant qu'un abonnement Entreprise facturé est `active|locked` (prix modifiables).
Mode opératoire super_admin → `docs/GUIDE-FACTURATION.md`.

**FNE (DGI) et écritures comptables** — service `apps/finance` (Java), schéma PostgreSQL `finance`, interne au cluster :
- La FNE ne concerne QUE les factures d'abonnement d'OpenLab (régime TEE → code `TVAD`, aucune TVA), jamais celles des clients.
- Java ne lit jamais un schéma `tenant_*` : l'API lui envoie la paie clôturée, agrégée et sans nom. Il lit les factures dans `platform`.
- `FINANCE_SERVICE_URL` absente (chart : `finance.enabled: false`) = comportement d'avant, sans certification.
- Une fois la production FNE activée : PDF en `409 fne_pending` et e-mail au client retenus jusqu'à la certification.
- Réponse DGI perdue → statut `UNKNOWN` : JAMAIS renvoyée sans confirmation humaine (double certification, donc impôt en double).
- Le serveur de test de la DGI n'est pas chiffré : seules des pièces fictives y partent. La clé API se saisit à l'écran (chiffrée), jamais dans le code.
- Module client `accounting` (opt-in) : journal de paie SYSCOHADA, comptes modifiables, export CSV/XLSX.

**Tables par tenant** : socle `users, employees, departments, legal_entities, contracts, payroll_rules, pay_periods, pay_slips, variable_elements, absence_types, absence_balances, absences, recruitment_jobs, applications, trainings, training_sessions, training_enrollments, expense_reports, expense_lines, career_skills, employee_skills, evaluations, hr_events, employee_documents, employee_photos, notifications, audit_log, refresh_tokens, workflow_configs, mobile_money_payments, cnps_declarations, disa_records` — plus les tables des modules du cycle de vie des talents et de la conformité (`disciplinary_actions`, `offboarding_*`, enquêtes de climat, `succession_plans/_candidates`, `job_profiles`, `competency_framework`, `employee_competencies`, `mobility_requests`, sessions de calibrage, classification, signature, habilitations, badgeuse, simulations d'entretien…).

> **La liste des tables n'est PAS la source de vérité** : chaque module crée les siennes dans
> `apps/api/src/db/` (provisioning + migration paresseuse). Pour savoir ce qui existe, lire
> `apps/api/src/db/provisioning.ts` et `apps/api/src/utils/schema-migrations.ts`, jamais cette
> énumération.

**Modules activables par tenant** — source de vérité : `MODULE_KEYS` dans
`apps/api/src/services/tenant-modules.service.ts` (30 clés). `platform.tenants.enabled_modules`
(jsonb) ne stocke que les **surcharges** ; un module absent prend son défaut. **Quatre modules
sont opt-in** (défaut `false`, activables par le super_admin) : `dg_view`, `attendance`,
`interview_sim` et `accounting` ; tous les autres sont actifs par défaut (`MODULE_DEFAULTS`). L'application est faite par un hook `preHandler` global (`app.ts`)
qui renvoie `403 { moduleDisabled: true }` ; le front masque en plus la sidebar (defense in depth,
la vérité reste côté API — OWASP A01).

```
contracts · payroll · absences · expenses · recruitment · onboarding · training · careers · cnps
mobile_money · reporting · integrations · ai · org_chart · discipline · offboarding · climate
succession · competencies · calibration · mobility · classification · signature · security · sage
dg_view (opt-in) · attendance (opt-in) · interview_sim (opt-in) · employer_brand
accounting (opt-in)
```

> `employee_photos` (PII, `UNIQUE(employee_id)`) est servie par `GET /employees/:id/photo` **authentifié** — **jamais** par `/public/brand/:id`, qui reste réservé aux **logos publics**. Les en-têtes de webhook sont chiffrés au repos (`integration_webhooks.headers_enc`).

---

## RÔLES ET PERMISSIONS (RBAC — appliqué API **ET** front)

```
super_admin  → Plateforme uniquement. Crée/gère les tenants. Zéro accès RH.
admin        → Admin d'un tenant. Tous les droits RH dans son tenant.
hr_manager   → Gère tous les employés, paie, absences, recrutement.
hr_officer   → Saisie et consultation RH, pas de clôture paie ni suppression.
manager      → Voit son équipe. Approuve absences/frais de ses subordonnés.
employee     → Uniquement son propre espace self-service.
readonly     → Consultation seule, aucune modification.
dg           → Vue DG 360° (module `dg_view`, opt-in par tenant). Lecture agrégée.
raf_site     → RAF de site/filiale (habilitations RH : périmètre limité à son ou ses sites).
```

**Hors tenant — cabinets (`agency`)** : `agency_owner` / `agency_member` vivent dans le schéma
`platform` (tables `agency_*`) et accèdent aux tenants qu'ils gèrent par **re-scoping de token**.
Ce ne sont PAS des rôles de tenant : ne jamais les ajouter à la matrice ci-dessous.

> La matrice ci-dessous est le **socle historique**. Les droits fins sont désormais pilotés par le
> module **habilitations** (grille fonction × action par sous-groupe, fiche N+1/N+2, hors périmètre
> = 404) : source de vérité `ROLE_DEFAULT_PERMISSIONS` (`apps/api/src/db/habilitations-bootstrap`),
> pas ce tableau.

| Module | admin | hr_mgr | hr_off | manager | employee | readonly |
|---|---|---|---|---|---|---|
| Paramétrage tenant | RW | - | - | - | - | - |
| Employés (tous) | RW | RW | RW | R | - | R |
| Mon profil | - | - | - | - | R | - |
| Contrats OHADA | RW | RW | R | - | R(sien) | R |
| Paie clôture | RW | RW | - | - | - | - |
| Bulletins (tous) | RW | RW | R | - | - | R |
| Mon bulletin | - | - | - | - | R | - |
| CNPS Déclarations | RW | RW | R | - | - | R |
| DISA Génération | RW | RW | - | - | - | - |
| Absences (saisie) | RW | RW | RW | RW(équipe) | RW(soi) | - |
| Absences (approbation) | RW | RW | - | RW(équipe) | - | - |
| Recrutement | RW | RW | RW | R | - | R |
| Formation / FDFP | RW | RW | RW | R | - | R |
| Formation (inscription) | - | - | - | - | RW | - |
| Notes de frais (saisie) | RW | RW | RW | RW(équipe) | RW(soi) | - |
| Notes de frais (valid.) | RW | RW | - | RW(équipe) | - | - |
| Carrière/Compétences | RW | RW | RW | RW(équipe) | R(soi) | R |
| Reporting | RW | RW | R | R(équipe) | - | R |
| IA Assistant | RW | RW | RW | RW | R(limité) | - |
| Mobile Money Paiements | RW | RW | - | - | - | R |
| Utilisateurs tenant | RW | - | - | - | - | - |

**3 variantes de dashboard** : plateforme (`/platform/dashboard`) · RH-admin-manager (`/dashboard`) · employee (`/mon-espace`, sidebar réduite). Détail des écrans, modules CI (CNPS/OHADA/Mobile Money/FDFP), portail super_admin → `docs/reference/specs-fonctionnelles.md`.

---

## VALEURS LÉGALES CI 2024 (CRITIQUE — source de vérité)

```typescript
export const CI_LEGAL_CONSTANTS_2024 = {
  // SMIG
  SMIG_MENSUEL: 75_000, SMIG_HORAIRE: 433, // FCFA (en vigueur depuis le 01/01/2023)

  // CNPS — DOUBLE PLAFOND (ne jamais confondre) — en vigueur au 01/01/2023
  // (communiqué CNPS « Nouveau plafond des cotisations sociales », décret n° 2022-986).
  // Anciens plafonds (avant le 01/01/2023) : 70 000 (AT/PF/AM) et 2 700 000 retraite (45 × 60 000) ;
  // 1 647 315 est un plafond retraite encore plus ancien (SMIG 36 607). Ne plus les utiliser.
  PLAFOND_CNPS_AT_PF_MENSUEL: 75_000,        // AT, Prestations familiales, Maternité (= SMIG)
  PLAFOND_CNPS_RETRAITE_MENSUEL: 3_375_000,  // Retraite (45 × SMIG)
  TAUX_CNPS_RETRAITE_SAL: 0.063, TAUX_CNPS_RETRAITE_PAT: 0.077,
  TAUX_CNPS_PF_PAT: 0.05, TAUX_CNPS_MATERNITE_PAT: 0.0075,
  TAUX_CNPS_AT_COMMERCE: 0.02, TAUX_CNPS_AT_BTP: 0.03,
  TAUX_CNPS_AT_INDUSTRIE: 0.04, TAUX_CNPS_AT_EXTRACTION: 0.05,

  // ITS — réforme au 01/01/2024 (Ordonnance n° 2023-719 du 13/09/2023) : remplace IS/CN/IGR.
  // Barème sur 100 % du brut imposable : PAS d'abattement, cotisations CNPS salariales NON déduites.
  ABATTEMENT_ITS: 0,
  TRANCHES_ITS_MENSUELLES: [
    { min: 0, max: 75_000, taux: 0.0 },
    { min: 75_001, max: 240_000, taux: 0.16 },
    { min: 240_001, max: 800_000, taux: 0.21 },
    { min: 800_001, max: 2_400_000, taux: 0.24 },
    { min: 2_400_001, max: 8_000_000, taux: 0.28 },
    { min: 8_000_001, max: Infinity, taux: 0.32 },
  ],
  // RICF (réduction pour charges de famille), imputée sur l'impôt brut : 5 500 par demi-part au-delà de 1.
  // Parts : célibataire/divorcé/veuf sans enfant 1 · marié 2 · +0,5/enfant · isolé avec ≥1 enfant 1,5 + 0,5/enfant · plafond 5.
  RICF_PAR_PARTS: { 1: 0, 1.5: 5_500, 2: 11_000, 2.5: 16_500, 3: 22_000, 3.5: 27_500, 4: 33_000, 4.5: 38_500, 5: 44_000 },
  // Exemples célibataire 0 enfant : brut 200 000 → 20 000 · 450 000 → 70 500 · 1 500 000 → 312 000

  // Congés (jours OUVRABLES) — CT art. 25.1 / CCI art. 69 : 2,2 j par mois de service
  CONGES_JOURS_PAR_MOIS: 2.2,
  // CT art. 25.2 (ordonnance 2021-902) : jours supplémentaires selon l'ancienneté
  ANCIENNETE_BONUS_JOURS: [ { annees: 5, joursSupp: 1 }, { annees: 10, joursSupp: 2 }, { annees: 15, joursSupp: 3 },
                            { annees: 20, joursSupp: 5 }, { annees: 25, joursSupp: 7 }, { annees: 30, joursSupp: 8 } ],

  // Assiette CNPS + ITS : primes (ancienneté, rendement), heures supp., ICP, gratifications et
  // avantages en nature SONT soumis. Prime de transport exonérée jusqu'à 30 000 F/mois (Abidjan),
  // 24 000 (Bouaké), 20 000 (autres villes) — CGI art. 116 al. 10, arrêté n° 2020-012/MEPS/CAB ;
  // excédent soumis. Hors bases : frais remboursés (6000), licenciement dans la limite légale,
  // indemnités maternité / AT. Paramétrable par rubrique (pack `traitementElementsVariables`,
  // tenant `payroll_rules.subject_social/subject_tax`).

  // Heures supplémentaires — décret n° 2024-898 du 16/10/2024, art. 25 (abroge le décret n° 96-203, mêmes taux).
  // Rubriques : 1400 NORM · 1450 HEURES_SUPP_47 · 1500 NUIT · 1520 HEURES_SUPP_DIM · 1550 FERIE (dim./férié de nuit).
  MAJORATIONS_HEURES_SUPP: {
    semaine: 0.15 /*41e–46e h*/, auDelaDe46h: 0.5 /*à partir de la 47e h*/, nuit: 0.75,
    dimancheFerieJour: 0.75, dimancheFerieNuit: 1.0,
  },

  // CMU (loi n° 2014-131 ; CLEISS 2025) — 1 000 F / mois / bénéficiaire, hors bases CNPS et ITS.
  // Bénéficiaires partagés (500 salarié + 500 employeur) : le salarié, son CONJOINT SANS EMPLOI
  // (compté seulement si marié ET cmu_spouse_covered = true) et jusqu'à 6 enfants de moins de 21 ans.
  // À partir du 7e enfant : 1 000 F entièrement à la charge du salarié.
  // Lignes de bulletin : 2200 (part salarié, réduit le net) · 3400 (part employeur, coût employeur).
  // Fiche salarié : cmu_spouse_covered boolean NULL (« Conjoint sans emploi » : true / false /
  // NULL = non renseigné → conjoint non compté, salarié marié signalé « à vérifier » sur la fiche,
  // en préparation RAF et dans le rapport d'impact) ; cmu_children_covered (enfants < 21 ans,
  // NULL = enfants à charge — l'âge n'est pas suivi). Pas de CMU sur un bulletin de solde émis
  // un mois sans jour de contrat (`cmu.suspended`) ; un congé maternité complet la garde.
  CMU: { parBeneficiaire: 1_000, partEmployeur: 0.5, enfantsPartages: 6 },

  // Délais & FDFP
  // DISA : dépôt au plus tard le 31 mars N+1 (fiche CNPS « Recouvrement » 2021, formulaire EN-GIC-11).
  // Déclarations périodiques : mensuelles dès 20 salariés, trimestrielles en dessous, sous 15 jours.
  DISA_ECHEANCE: '31/03 N+1', ECNPS_DELAI_MENSUEL: 15, TAUX_CONTRIBUTION_FDFP: 0.004, // 0,4% masse sal. (>10 sal.)
}
```

**Préavis** (décret n° 96-200 du 7/03/1996, art. 18.4 CT / art. 34 CCI ; source de vérité = `terminationRules` du pack CIV_2024) : catégories 1–5 payées au mois : ≤ 6 ans 1 mois · ≤ 11 ans 2 mois · ≤ 16 ans 3 mois · > 16 ans 4 mois ; catégories 1–5 non mensualisées : ≤ 6 mois 8 j · ≤ 1 an 15 j, puis comme ci-dessus ; 6e catégorie et au-delà (maîtrise, cadres) : ≤ 16 ans 3 mois · > 16 ans 4 mois.
**Congés spéciaux** : maternité 14 sem. (6+8) · paternité 10j · deuil familial 3j.

**Multi-pays — 16 packs législatifs.** `apps/api/src/services/legislation-packs.ts` est la source de
vérité : `CIV-2024` (défaut), `BEN-2024`, `TGO-2024`, `BFA-2024`, `SEN-2024`, `MLI-2024`, `NER-2024`,
`TCD-2024`, `NGA-2024`, `GHA-2024`, `CMR-2024`, `GAB-2024`, `COG-2024`, `CAF-2024`, `GNQ-2024`,
`GNB-2024`. L'admin choisit un **pays** et le pack s'installe ; `getLegislationPack(code)` retombe
sur `CIV_2024` pour un code inconnu. Attention : la clé du registre s'écrit avec un **tiret**
(`'CIV-2024'`), l'export TypeScript avec un **souligné** (`CIV_2024`). SMIG, devise, préavis,
barèmes, prime d'ancienneté et traitement des éléments variables se lisent du pack — **jamais** en dur.
**Plafonds CNPS, barème ITS détaillé, taux AT par secteur, jours fériés CI 2024, DISA (Loi 99-477)** → `docs/reference/paie-mobile-money-ia.md`.

`PLAN_DEFAULTS` (utilisé à la création de tenant — pièges #2) :
```typescript
const PLAN_DEFAULTS = {
  trial:         { maxUsers: 10,   maxEmployees: 20  },
  starter:       { maxUsers: 30,   maxEmployees: 30  },
  business:      { maxUsers: 100,  maxEmployees: 150 },
  enterprise:    { maxUsers: 9999, maxEmployees: 9999 },
  public_sector: { maxUsers: 200,  maxEmployees: 500 },
}
```

---

## PATTERNS ET PIÈGES — SPÉCIFIQUES CI

1. **CNPS — double plafond.** AT/PF/Maternité plafonnés à 75 000 FCFA ; Retraite à 3 375 000 FCFA (depuis le 01/01/2023 ; 70 000 / 2 700 000 sont les plafonds immédiatement antérieurs, 1 647 315 un plafond retraite plus ancien). Jamais le même plafond pour toutes les branches. Tester avec des salaires à 2 000 000 FCFA (sous le plafond retraite) et 4 000 000 FCFA (au-dessus). Valeurs lues du pack `CIV_2024`, jamais recopiées en dur. Impact sur les bulletins clôturés depuis 01/2023 : `GET /payroll/ci-2023-impact` (lecture seule, admin/hr_manager, `?format=csv`).
2. **ITS — barème 2024 sur 100 % du brut imposable.** Plus d'abattement de 15 % (supprimé au 01/01/2024) et les cotisations CNPS salariales ne sont PAS déduites de l'assiette : `its_brut = barème(brut_imposable)` (0/16/21/24/28/32 %), PUIS `ITS = max(0, its_brut − RICF(parts))`. Ne jamais réintroduire l'ancien régime (abattement, tranches 1,5/5/10/15 %, crédits 5 500 + 3 000/6 000/9 000). `PLAN_DEFAULTS` (ci-dessus) toujours dans l'INSERT tenant.
3. **FCFA entiers.** Colonnes PostgreSQL `integer`/`bigint`, jamais `numeric(10,2)`. Aucun centime sur les bulletins.
4. **Mobile Money — numéros CI.** Format `+225 07…` (Wave/Orange) ou `+225 05…` (MTN). Valider `/^\+2250[57]\d{8}$/` avant tout virement.
5. **Stockage des fichiers — en base, pas en objet.** Les fichiers (CV, documents salarié, contrats signés, logos, photos) sont stockés en `bytea` **dans le schéma du tenant**. `@aws-sdk/client-s3` reste déclaré dans `apps/api/package.json` mais **aucun code applicatif ne l'importe**, et aucune variable `S3_*` n'apparaît dans le schéma de `config.ts` : ne pas documenter MinIO/S3 comme un stockage actif, et ne pas y brancher de nouveau chemin sans décision explicite. Le service `minio` de `docker-compose.yml` n'est utilisé par aucun code. `HOSTING_LOCATION` n'est lu **nulle part** (vérifié toutes casses) : le basculement d'hébergement annoncé par l'ancienne documentation n'existe pas dans le code. L'application appelle en revanche des services externes (IA, SMTP, Mobile Money) — ne pas écrire que rien ne sort de l'infrastructure.
6. **DISA — annuelle, formulaire CNPS EN-GIC-11 v04.** Exercice N-1, dépôt **au plus tard le 31 mars N+1** (avec la DASC, non produite par NexusRH). **Aucun job de génération automatique** : `apps/worker/src/jobs/cnps.ts` ne fait qu'un log et `FEATURE_DISA_GENERATOR` n'est lu nulle part ; la DISA se génère à la main (`POST /cnps/disa/generate`, une par n° CNPS employeur). Calcul dans `apps/api/src/services/disa-export.ts` : bulletins des périodes **clôturées** seulement, salaires soumis = somme des assiettes mensuelles plafonnées (`base` des lignes 2000/3100), repli min(brut, plafond du pack) pour les bulletins importés sans lignes. Export `?format=csv|xlsx` : colonnes du formulaire, sans cotisation ni ITS (l'ITS relève de l'état 301 DGI).
7. **findTenantAndUser.** Collecte TOUS les candidats puis compare le hash de chacun ; jamais retourner le premier tenant sans vérifier le mot de passe. Toujours passer le mot de passe en paramètre.
8. **safeEval moteur paie.** N'injecte que les variables calculées — PAS les taux. Embarquer le taux numériquement : `BASE_RETRAITE * 0.063` (pas `* TAUX_CNPS_SAL`).
9. **Congés — jours ouvrables.** Lundi→samedi inclus, hors fériés. `absence_types.calculation_mode = 'working_days'` pour le type CP. Pas de jours calendaires.
10. **Jours fériés CI — calculés, jamais une liste figée.** Source de vérité unique :
    `joursFeriesCI(year)` de `@nexusrhci/shared/ci-holidays` (pure et déterministe), utilisée par
    `absence-duration.service.ts` et `attendance.routes.ts`. Elle couvre les **dates fixes**
    (01/01, 01/05, 07/08, 15/08, 01/11, 15/11, 25/12) et les **fêtes chrétiennes mobiles**
    calculées à partir de Pâques. Les **fêtes musulmanes** (Aïd el-Fitr, Tabaski, Maouloud) suivent
    le calendrier lunaire : elles ne sont PAS dans l'helper, et **aucune table de paramétrage ne les porte à ce jour**
    (aucune table de fériés dans le provisioning) : elles ne sont donc pas comptées. L'en-tête de
    l'helper les renvoie à un paramétrage par tenant/année — c'est une intention, pas un
    mécanisme existant.
    Ne jamais recopier une liste d'années en dur : elle serait fausse dès l'année suivante.

> Moteur de paie pas-à-pas, rubriques préconfigurées, intégration Mobile Money, prompt IA → `docs/reference/paie-mobile-money-ia.md`.

---

## DÉMARRAGE

```bash
cd D:/OPENLAB/nexusrh/nexusrh_ci
cp .env.example .env            # minimum : DATABASE_URL + JWT_SECRET (≥32 car.) + ENCRYPTION_KEY (64 hex)
docker-compose up -d postgres redis meilisearch   # postgres:5434 · redis:6380 · meili:7701
pnpm install
pnpm --filter api run db:seed   # platform + super_admin + 4 tenants + cabinet Talents CI
pnpm run dev
```

> `ENCRYPTION_KEY` est **fatale en production** si absente (une API qui démarre sans pouvoir
> chiffrer rend 500 à la première création d'employé). L'IA est optionnelle en local : sans
> `MISTRAL_API_KEY` / `ANTHROPIC_API_KEY` / `AI_LOCAL_API_URL`, seul le module `ai` est inerte.
> `docker-compose.yml` déclare aussi `minio`, `mailhog` et `elasticsearch` : **aucun n'est requis**
> (S3 n'est pas branché, Elasticsearch a été supprimé du code).

| Service | URL (ports décalés pour cohabiter avec /nexusrh) |
|---|---|
| Frontend | http://localhost:3001 |
| API | http://localhost:4001 |
| Service finance (Java, optionnel, interne) | http://localhost:4091 |
| Swagger | http://localhost:4001/docs (hors production ; `ENABLE_DOCS=true` pour forcer) |
| Meilisearch | http://localhost:7701 |

Variables d'environnement (obligatoires, échecs au démarrage, variables inertes) →
`docs/reference/env-example.md`. Liste exhaustive → `apps/api/src/config.ts`.

---

## COMPTES DE CONNEXION

> ⚠️ **MFA OBLIGATOIRE EN PROD** (`mfa_required_super_admin` + `mfa_required_tenant_users` = `true`, PR #206/#207). Un compte sans MFA enrôlée reçoit au login un token restreint (`mfaPending`, 403 sur toute route métier) et est redirigé vers **`/mfa-setup`** : QR + 10 codes de secours affichés une seule fois, puis **reconnexion obligatoire**. Impossible à contourner par URL. Un code de secours s'utilise à la place du code TOTP dans le même champ. Détail → `docs/reference/specs-fonctionnelles.md` § Authentification.

> **Identifiants de démo (mots de passe + secret TOTP) → `nexusrh_ci/.credentials-local.md`** (fichier LOCAL, non versionné). Mot de passe `super_admin` **roté les 19-20/07/2026** (l'ancien avait fuité).
> Les valeurs sont pilotées par les variables d'env `SEED_SUPERADMIN_PASSWORD` / `SEED_DEMO_PASSWORD` / `SEED_OPENLAB_PASSWORD` / `SEED_MFA_TOTP_SECRET` (défauts fonctionnels dans `apps/api/src/db/seed.ts`). Aucun mot de passe n'est plus écrit en clair dans le dépôt.

**Plateforme** — `superadmin@nexusrh-ci.com` → `/platform/dashboard`
> ⚠️ Seedé `ON CONFLICT DO NOTHING` : en PROD le mot de passe a été changé et survit aux re-seeds. Le défaut ne marche que sur base neuve.

**SOTRA** (thème orange `#E85D04` · domaine **`@sotra.ci`**, pas `sotra-ci.com`) :
| Email | Rôle | Redirige |
|---|---|---|
| `admin@sotra.ci` | admin | `/dashboard` |
| `rh@sotra.ci` | hr_manager | `/dashboard` |
| `chef.perso@sotra.ci` | hr_officer | `/dashboard` |
| `manager@sotra.ci` | manager | `/dashboard` |
| `employe@sotra.ci` | employee | `/mon-espace` |
| `dg@sotra.ci` | dg | `/dashboard` |
| `mfa@sotra.ci` | hr_officer (MFA activé) | `/dashboard` |
| `raf.abidjan@sotra.ci` · `raf.bouake@sotra.ci` | raf_site (périmètre site) | `/dashboard` |

**Cabinet Expertise CI** (thème bleu `#1D4ED8`) :
| Email | Rôle |
|---|---|
| `admin@cabinet-expertise.ci` | admin |
| `employe2@cabinet-expertise.ci` | employee |

**Autres tenants seedés** : `tenant_openlab_consulting` (OpenLab Consulting, plan business) et
`tenant_woyaa`. Les 4 schémas seedés sont `tenant_sotra`, `tenant_cabinet_expertise_ci`,
`tenant_openlab_consulting`, `tenant_woyaa` (`TENANT_SCHEMAS` dans `seed.ts`).

**Cabinet de recrutement — hors tenant** (schéma `platform`, tables `agency_*`, accès par
re-scoping de token) — **deux identifiants** seedés dans `platform.agency_users` :
`owner@cabinet-talents.ci` (agency_owner) et `recruteur@cabinet-talents.ci` (agency_member).
`contact@` et `recrutement@cabinet-talents.ci` figurent dans le seed comme adresses de contact /
d'expédition, **pas** comme comptes de connexion. Détail →
`docs/GUIDE-CABINET-RECRUTEMENT.md`.

---

## CHECKLIST AVANT DE GÉNÉRER

- [ ] Architecture multi-tenant (schema-per-tenant) comprise
- [ ] Moteur de paie CI : CNPS (double plafond) + ITS (barème 2024 0–32 % sur 100 % du brut → RICF par parts)
- [ ] SMIG 75 000 FCFA vérifié sur chaque bulletin · FCFA entiers partout (zéro décimale)
- [ ] Mobile Money : Wave + MTN + Orange (format +225, regex validée)
- [ ] Modules CI : CNPS/DISA, OHADA contrats, FDFP formation
- [ ] DISA EN-GIC-11 : périodes clôturées, double plafond, dépôt avant le 31 mars N+1
- [ ] Jours fériés via `joursFeriesCI(year)` (jamais une liste figée) · 2,2 j ouvrables / mois de service (CT art. 25.1)
- [ ] `findTenantAndUser` passe le mot de passe ET itère tous les candidats
- [ ] `max_users` / `max_employees` selon plan CI dans l'INSERT tenant
- [ ] `ensureSchemaMigrated` dans chaque handler absences/expenses/careers
- [ ] RBAC appliqué côté API (middleware) ET front (guards + sidebar)
- [ ] Seed : 4 tenants (SOTRA 80 emp. + Cabinet Expertise 25 + OpenLab + Woyaa) + cabinet Talents CI, zéro écran vide
- [ ] Module déclaré dans `MODULE_KEYS` si c'est un module activable, et masqué côté sidebar
- [ ] PWA offline partiel · Ports décalés (4001/3001/5434/6380/7701) · IA calibrée CI
- [ ] `pnpm run typecheck` ET `pnpm run lint` verts après chaque module majeur

---

## CONTACTS OPENLAB CONSULTING

```
OpenLab Consulting · Cocody, Rivièra Faya Lauriers 8, Abidjan, CI
Email waopron@openlabconsulting.com · Tel CI +225 07 09 33 42 38 · +225 07 49 43 92 03 · Tel FR +33 6 19 24 53 29 · www.openlabconsulting.com
Support NexusRH : WhatsApp +225 07 49 43 92 03 (wa.me/2250749439203) · waopron@openlabconsulting.com · Lun–Ven 7h30–18h00 (Abidjan)
```

---

## INDEX DES RÉFÉRENCES (`docs/reference/` — lire à la demande)

> **`docs/` est LOCAL, jamais versionné** (décision du 18/12/2026, dépôt GitHub public) :
> ne jamais `git add -f` un fichier sous `docs/`. Les fichiers ci-dessous existent sur le poste,
> pas sur le dépôt.

| Fichier | Contenu |
|---|---|
| `docs/reference/specs-fonctionnelles.md` | Dashboards par rôle (détail), modules CI (CNPS/OHADA/Mobile Money/FDFP routes), portail super_admin + wizard, thématisation, ordre de génération, plans & tarification |
| `docs/reference/paie-mobile-money-ia.md` | Conformité CI détaillée (CNPS/ITS/préavis prose), moteur de paie pas-à-pas, 16 rubriques préconfigurées, intégration Mobile Money, prompt assistant IA |
| `docs/reference/seed.md` | Seed complet : SOTRA (80 emp, 480 bulletins, CNPS/DISA, Mobile Money) + Cabinet Expertise (25 emp) |
| `docs/reference/env-example.md` | Variables d'environnement (DB, chiffrement, IA, SMTP, Mobile Money, recherche) |
| `docs/MAINTENANCE.md` | Opérations : reset des mots de passe démo, re-seed, migration des schémas tenants, **rotation de `ENCRYPTION_KEY` à deux clés**, expiration des mots de passe, garde-fous de déploiement, veille réglementaire |
| `docs/GUIDE-CABINET-RECRUTEMENT.md` | Cabinet de recrutement (acteur multi-tenant, re-scoping de token) |
| `docs/GUIDE-FACTURATION.md` | Facturation des abonnements — mode opératoire super_admin (réglages, activation, pointage, avoirs, alertes) |
| `docs/revue/` | Guides de revue manuelle du code par PR (`.md` source + `.docx` opérationnel régénéré par `python docs/revue/md_to_docx.py <fichier.md>`) |
| `docs/referentiel-paie-afrique.md` | Référentiel paie Afrique (packs multi-pays) |

**Sources de vérité dans le code** (à préférer à toute documentation) :

| Sujet | Fichier |
|---|---|
| Modules activables | `apps/api/src/services/tenant-modules.service.ts` (`MODULE_KEYS`) |
| Packs législatifs (16 pays) | `apps/api/src/services/legislation-packs.ts` |
| Variables d'environnement | `apps/api/src/config.ts` (schéma Zod) |
| Droits fins RH | `apps/api/src/db/habilitations-bootstrap.ts` |
| Jours fériés CI | `packages/shared/src/ci-holidays.ts` |
| Chiffrement + rotation | `packages/shared/src/crypto.ts` |
| Schémas tenants | `apps/api/src/db/provisioning.ts`, `apps/api/src/utils/schema-migrations.ts` |
| Facturation | `packages/shared/src/billing.ts` (calculs purs), `apps/api/src/modules/billing/`, `apps/api/src/services/billing-lock.service.ts` (lecture seule), `apps/worker/src/jobs/billing-daily.ts` (job quotidien) |

---

_NexusRH — SIRH SaaS Multi-Tenant · Propulsé par Claude AI (Anthropic) · Conforme Code du Travail ivoirien & CNPS 2024 · OpenLab Consulting, Abidjan_
