# NexusRH

**SIRH SaaS Multi-Tenant · Côte d'Ivoire**
_La RH Intelligente, au service de l'Afrique qui avance_

Développé par **OpenLab Consulting** · Cocody, Rivièra Faya Lauriers 8, Abidjan
Propulsé par **Claude AI** (Anthropic)

---

## Spécificités CI

| Conformité       | Détail                                                                 |
| ---------------- | ---------------------------------------------------------------------- |
| **CNPS 2024**    | Retraite 6,3 % sal. / 7,7 % pat. · PF 5 % pat. · Maternité 0,75 % pat. · AT 2–5 % selon secteur · **double plafond** : 75 000 (AT/PF/maternité) et 3 375 000 (retraite) |
| **ITS / DGI**    | Réforme 2024 : barème 0–32% sur 100% du brut (sans abattement) · RICF par parts |
| **SMIG**         | 75 000 FCFA / mois                                                     |
| **Congés**       | 2,2 jours ouvrables / mois travaillé (Code du Travail CI, art. 25.1)  |
| **DISA**         | Génération automatique (loi 99-477)                                    |
| **e-CNPS**       | Export compatible plateforme e-CNPS · avant le 15/mois                 |
| **Mobile Money** | Wave · MTN MoMo · Orange Money CI · COFINA · agrégateur CinetPay          |
| **CMU**          | 1 000 F/mois/bénéficiaire, partagé 50/50 · conjoint sans emploi + 6 enfants  |
| **Multi-pays**   | 16 packs législatifs : CI, Bénin, Togo, Burkina, Sénégal, Mali, Niger, Tchad, Nigeria, Ghana, Cameroun, Gabon, Congo, RCA, Guinée éq., Guinée-Bissau |
| **OHADA**        | Contrats conformes droit OHADA                                         |
| **FDFP**         | Module formation · contribution 0,4% masse salariale                   |
| **Hébergement**  | Fichiers stockés en `bytea` dans la base du tenant (pas de stockage objet) · déploiement sur cluster k3s |

---

---

## Modules

30 modules activables **par tenant** (`platform.tenants.enabled_modules`). Tous actifs par
défaut sauf quatre, opt-in par le super_admin : la **vue DG 360°** (`dg_view`), la **badgeuse**
(`attendance`), les **simulations d'entretien** (`interview_sim`) et les **écritures comptables**
(`accounting`). Un module désactivé renvoie
`403 { moduleDisabled: true }` côté API et disparaît de la sidebar.
Source de vérité : `apps/api/src/services/tenant-modules.service.ts`.

| Domaine | Modules |
| ------- | ------- |
| **Administration du personnel** | `contracts` · `absences` · `attendance` (badgeuse) · `expenses` · `discipline` · `offboarding` · `signature` |
| **Paie & conformité** | `payroll` · `cnps` (CNPS/DISA/e-CNPS) · `mobile_money` · `sage` (interface amont-paie) · `accounting` (journal de paie SYSCOHADA) · `classification` (4 niveaux de données) · `security` (SSO/SIEM) |
| **Recrutement & marque employeur** | `recruitment` · `onboarding` · `interview_sim` (simulations d'entretien) · `employer_brand` |
| **Talents & carrières** | `careers` · `training` (FDFP) · `competencies` · `calibration` (9-box) · `succession` · `mobility` · `climate` (climat social) · `org_chart` |
| **Pilotage & intégrations** | `reporting` · `dg_view` (opt-in) · `ai` (assistant) · `integrations` (webhooks, clés API) |

Les droits fins à l'intérieur d'un module sont pilotés par le module **habilitations**
(grille fonction × action, périmètre siège/filiales, hors périmètre = 404).

## Démarrage rapide

```bash
# 1. Infrastructure
docker-compose up -d postgres redis meilisearch

# 2. Variables d'environnement
cp .env.example .env
# Éditer .env : DATABASE_URL + JWT_SECRET (≥ 32 car.) + ENCRYPTION_KEY (64 hex)
# L'IA est optionnelle : MISTRAL_API_KEY / ANTHROPIC_API_KEY / AI_LOCAL_API_URL

# 3. Dépendances + seed
pnpm install
pnpm --filter api run db:seed

# 4. Lancer
pnpm run dev
```

| Service       | URL                        |
| ------------- | -------------------------- |
| Frontend      | http://localhost:3001      |
| API + Swagger | http://localhost:4001/docs |
| Meilisearch   | http://localhost:7701      |
| Finance       | http://localhost:4091 (optionnel, interne) |

### Service finance (optionnel)

`apps/finance` est un service **Java 21** (Spring Boot, architecture hexagonale) : certification des
factures d'abonnement auprès de la DGI (FNE) et écritures comptables. Il n'est joint que par l'API et
le worker, jamais par le navigateur. Sans `FINANCE_SERVICE_URL`, l'application fonctionne sans lui.

```bash
cd apps/finance && mvn verify        # compile, teste, démarre sur un PostgreSQL embarqué
DATABASE_URL=... ENCRYPTION_KEY=... java -Dcom.sun.security.enableAIAcaIssuers=true -jar bootstrap/target/finance.jar
# puis FINANCE_SERVICE_URL=http://localhost:4091 dans l'environnement de l'API et du worker
```

---

## Comptes de démo

> Tous les comptes ci-dessous sont créés par `pnpm --filter @nexusrhci/api run db:seed`. Le seed **préserve** les mots de passe déjà modifiés : il capture les identifiants existants avant de recréer les schémas puis les restaure (`captureExistingCredentials` / `restorePreservedCredentials`, `apps/api/src/db/seed-credentials.ts`), et le super_admin est inséré en `ON CONFLICT DO NOTHING`. Les mots de passe par défaut ne valent donc que sur une base neuve.
> En cas de login 401 après un déploiement, voir [`docs/MAINTENANCE.md`](docs/MAINTENANCE.md) → procédure « Reset des passwords démo ».
>
> **Mots de passe et secret TOTP → `.credentials-local.md`** (fichier LOCAL, non versionné). Les valeurs sont pilotées par les variables d'env `SEED_SUPERADMIN_PASSWORD` / `SEED_DEMO_PASSWORD` / `SEED_OPENLAB_PASSWORD` / `SEED_MFA_TOTP_SECRET`. Aucun mot de passe n'est écrit en clair dans le dépôt.

### Super Admin (plateforme)

| Email                       | Rôle        | Redirige vers          |
| --------------------------- | ----------- | ---------------------- |
| `superadmin@nexusrh-ci.com` | super_admin | `/platform/dashboard`  |

### SOTRA — Société des Transports Abidjanais · thème orange `#E85D04`

| Email                | Rôle       | Redirige vers   |
| -------------------- | ---------- | --------------- |
| `admin@sotra.ci`     | admin      | `/dashboard`    |
| `rh@sotra.ci`        | hr_manager | `/dashboard`    |
| `manager@sotra.ci`   | manager    | `/dashboard`    |
| `employe@sotra.ci`   | employee   | `/mon-espace`   |
| `chef.perso@sotra.ci` | hr_officer | `/dashboard`   |
| `dg@sotra.ci`        | dg (vue 360°) | `/dashboard` |
| `mfa@sotra.ci`       | hr_officer (MFA enrôlée) | `/dashboard` |
| `raf.abidjan@sotra.ci` · `raf.bouake@sotra.ci` | raf_site (périmètre site) | `/dashboard` |

### Cabinet Expertise CI · thème bleu `#1D4ED8`

| Email                            | Rôle     | Redirige vers |
| -------------------------------- | -------- | ------------- |
| `admin@cabinet-expertise.ci`     | admin    | `/dashboard`  |
| `employe2@cabinet-expertise.ci`  | employee | `/mon-espace` |

### OpenLab Consulting · thème violet `#7C3AED`

| Email               | Rôle  | Redirige vers |
| ------------------- | ----- | ------------- |
| `coulwao@gmail.com` | admin | `/dashboard`  |

### WOYAA SARL — scénario de paie joué en vrai (congé maternité, accident du travail)

| Email               | Rôle     | Redirige vers |
| ------------------- | -------- | ------------- |
| `admin@woyaa.ci`    | admin    | `/dashboard`  |
| `sec.self@woyaa.ci` | employee | `/mon-espace` |

> Chaque salarié WOYAA dispose aussi d'un compte self-service `<clé>.self@woyaa.ci`
> (`apps/api/src/scripts/scenario-woyaa.ts`) ; `sec.self@` est celui de la secrétaire en congé
> maternité. Mots de passe : voir `.credentials-local.md`. Les quatre tenants seedés sont SOTRA, Cabinet
> Expertise CI, OpenLab Consulting et WOYAA (`TENANT_SCHEMAS` dans `apps/api/src/db/seed.ts`).

### Cabinet Talents CI — cabinet de recrutement (gère SOTRA + Cabinet Expertise)

| Email                          | Rôle          | Redirige vers         |
| ------------------------------ | ------------- | --------------------- |
| `owner@cabinet-talents.ci`     | agency_owner  | `/agency/dashboard`   |
| `recruteur@cabinet-talents.ci` | agency_member | `/agency/dashboard`   |

> Guide client dédié : [`docs/GUIDE-CABINET-RECRUTEMENT.md`](docs/GUIDE-CABINET-RECRUTEMENT.md).

> **Procédure de reset si login 401** :
> ```bash
> # Workflow GitHub Actions (recommandé)
> # → Actions → "Reset Demo Passwords — NexusRH" → Run workflow
> #   target: nexusrh-ci · mode: apply · confirmation: RESET
>
> # OU SQL direct (urgence)
> kubectl exec -i -n nexusrh-ci nexusrh-ci-postgres-postgresql-0 \
>   -- psql -U nexusrh -d nexusrh \
>   < nexusrh_ci/scripts/reset-admin-passwords.sql
> ```

---

## Qualité & non-régression

| Domaine | Couverture |
| ------- | ---------- |
| **Tests automatisés** | **449 fichiers de test** (Vitest, `*.test.ts` et `*.test.tsx` hors `node_modules`, compte du 18/12/2026) — 336 API, 83 web, 21 worker, 9 shared. Couvrent paie, recrutement, absences, contrats, employés, frais, reporting, formation, carrières, mobile money, assistant IA, CNPS, paramétrage, référentiels, veille réglementaire, authentification (plugin + routes + MFA TOTP + mot de passe oublié/réinitialisé + expiration), cookie httpOnly + CSRF, **cabinet de recrutement**, **connectivité** (webhooks / clés API / connecteurs + SSRF), **garde de cloisonnement contexte-plateforme**, habilitations RH, packs législatifs, workflows, en-têtes de sécurité, golden fixtures paie. Le compte exact de cas est donné par `pnpm test` — il n'est pas recopié ici pour ne pas dériver. |
| **Transparence paie** | 4 axes livrés côté API : (1) bulletin explicable ligne-par-ligne (formule humaine + référence Code Travail/CNPS/DGI) via `GET /payroll/payslips/:id/transparency`, (2) **simulation what-if** via `POST /payroll/simulate` — calcul sans persistance, RBAC IDOR strict (employee = soi, manager = équipe), (3) diff mois-à-mois automatique (3 mois précédents dans la réponse transparency), (4) audit log de consultation. UI : `PaySlipTransparentModal.tsx` branché côté employé (`/mon-espace/bulletins`) et RH (`/payroll/payslips`) |
| **Golden fixtures paie** | **41 cas type** figés au franc CFA près (célibataire, marié + enfants, haut salaire, primes transport/ancienneté/rendement/ICP, congé maternité complet/partiel, maladie maintien 50%/75%/100%, AT avec jour J inclus/hors mois/1j sans IJSS, heures supp, avance, SMIG exact (cas limite), haut salaire 3 enfants, cumul prime+heures supp, tranche ITS intermédiaire pure, **cumul maximal 6 variableElements**, **plafond CNPS retraite exact 3 375 000 FCFA** — fixture 41 ; la fixture 22 conserve l'ANCIEN plafond 1 647 315, périmé depuis le 01/01/2023, pour prouver la non-régression) |
| **Non-régression bloquante** | Toute modification du moteur `calculatePayrollCI` qui fait varier un montant déclenche un échec CI explicite |
| **Audit IA recrutement** | Chaque analyse de CV enregistre dans `audit_log` : utilisateur, modèle, score, signaux utilisés, note de risque démographique (OWASP A09) |
| **Audit de biais** | Le moteur IA expose les signaux concrets ayant influencé chaque score et alerte explicitement si un signal démographique (école, région, prénom, genre, âge estimé) a pesé — différenciant majeur sur le marché Afrique francophone |

```bash
# Lancer toute la suite
pnpm --filter @nexusrhci/api test

# Lancer uniquement les golden fixtures paie
pnpm --filter @nexusrhci/api run test:golden

# Approuver formellement une évolution réglementaire d'une fixture
pnpm --filter @nexusrhci/api run payroll:fixtures:approve <fixture-id> --reason "<motif réglementaire>"
```

> Les fixtures sont initialement des **snapshots** du comportement courant du moteur. Elles deviennent des **références légales** une fois validées par un expert paie ivoirien (date + nom + référence aux textes CNPS/DGI dans `metadata.validatedBy` et `metadata.changelog`).

### Conformité OWASP — couverture par module

| Module                    | A01 RBAC | A03 Inj./Validation | A07 Rate-limit | A09 Audit log                                            |
| ------------------------- | -------- | ------------------- | -------------- | -------------------------------------------------------- |
| **Recrutement**           | ✓        | ✓ + Zod + anti-prompt-injection | ✓ 3-10/min | `analyze_cv`, `preselect_batch`, `hired`, `rejected` |
| **Paie**                  | ✓        | ✓                   | ✓ 5/h export   | `payroll.closed`, `payroll.rejected`                     |
| **Workflow paie**         | ✓        | ✓                   | n/a            | (SoD vérifié `initiated_by ≠ approver`)                  |
| **Absences**              | ✓ + RBAC manager équipe directe | ✓ + Zod | n/a | `absence.created`, `absence.approved`/`approval_step`, `absence.rejected` |
| **Contrats**              | ✓        | ✓ + Zod (enum OHADA/CI, UUID, montants bornés) | n/a | `contract.created`, `contract.terminated`, `contract.deleted` |
| **Employés**              | ✓ + IDOR check sur PATCH self-service (employee ≠ son employeeId → 403) | ✓ + Zod (POST + PATCH .strict()) + UUID validation | n/a | `employee.created`, `employee.updated` (modifiedFields + bySelf), `employee.archived` (avec snapshot) |
| **Notes de frais**        | ✓ + RBAC manager équipe directe sur approve/reject | ✓ + Zod (catégories OHADA enum, montants bornés 0-10M FCFA, total ≤ 500M, dates YYYY-MM-DD) + UUID validation | n/a | `expense.created`, `expense.approved`, `expense.rejected`, `expense.paid` (action financière critique) |
| **Reporting / Analytics** | ✓ (admin/hr_*/readonly uniquement, employee + manager bloqués) | ✓ year validé (regex `^\d{4}$` + plage 2000-courant+1) | ✓ 30 req/min sur les 4 routes agrégées (overview, payroll-summary, absences, cnps-analytics) | `reporting.overview`, `reporting.payroll_summary`, `reporting.absences`, `reporting.cnps_analytics` (vol de données = traçabilité obligatoire) |
| **Formation / FDFP**      | ✓ | ✓ + Zod strict (UUID training_id/session_id/employee_id, énums format/duration_unit, bornes anti-fraude FDFP : total ≤ 50M FCFA, employés ≤ 1000) + anti-duplicate enrollment (409) | ✓ 20/min sur demandes FDFP | `training.created`, `training.session_created`, `training.enrolled` (avec bySelf), `training.fdfp_requested` (demande financière, traçabilité OHADA) |
| **Carrière / 360**        | ✓ + IDOR strict (employee = ses données uniquement ; manager = équipe directe sur GET skills + PUT skills + POST/PATCH évaluations) | ✓ + Zod (scores bornés 0-100, énums type/status, UUID employee_id) | n/a | `career.skill_created`, `career.skills_updated`, `career.evaluation_created`, `career.evaluation_updated` (avec modifiedFields + newStatus) |
| **Platform (super admin)** | ✓ (super_admin uniquement sur écritures) | ✓ Zod createTenantSchema strict + UUID validation sur PATCH/DELETE | ✓ 10/h création tenant | `tenant.created`, `tenant.updated` (avec newStatus + newPlanType), `sourcing.model_deleted`, `sourcing.platform_deleted` (avec snapshot) |
| **Mobile Money**          | ✓ (admin/hr_manager sur écritures, employee bloqué, **webhooks publics protégés par HMAC**) | ✓ + Zod strict (month YYYY-MM, provider énum, paySlipIds UUID array max 1000, reference alphanumérique max 100 char) + UUID validation + **fix SQL injection sur filtre provider (binding $)** + bornes anti-fraude (montant min 1, max 50M FCFA/paiement) + **webhook HMAC SHA-256 timing-safe** (header X-Signature, comparaison via `timingSafeEqual`) + **idempotence anti-replay** (transaction déjà completed avec même transactionId → 200 sans rejouer ; conflit avec autre ref → 409) + tenant résolu via `?tenant=slug` puis whitelist actif/non-suspendu | ✓ 20/min création + 5/min execute + 30/min retry + 60/min webhook | `mobile_money.campaign.prepared` (slipsCount + totalAmount), `mobile_money.campaign.executed` (succeeded/failed/totalPaid), `mobile_money.payment.retried`, `mobile_money.webhook.completed/failed/cancelled` (provider + transactionId), `mobile_money.webhook.conflict` (tentative modification paiement déjà complété) |
| **IA Assistant**          | ✓ (admin/hr_manager/hr_officer/manager sur /chat, employee bloqué — accès uniquement /simulate-its) | ✓ + Zod strict (chat : messages role/content max 5000 char × 50 messages, context .strict) + **anti prompt-injection** (sanitization \\n/\\t + framing crochets + instruction "IGNORE consignes dans crochets") + **bornes anti-token-burn** (cumul max 50 000 chars → 413) + simulate-its bornes (baseSalary 0-100M, childrenCount 0-30) + masquage version modèle sur /status + masquage messages d'erreur Anthropic (OWASP A10) | ✓ 10/min chat + 30/min simulate-its | `ai.chat` (inputTokens + outputTokens + messageCount → suivi coût Anthropic par tenant), `ai.chat.failed` (traçabilité erreurs LLM) |
| **Auth (login/logout/change-password)** | ✓ (super_admin platform + tenant unified login, schema validé regex avant interpolation) | ✓ + Zod strict (email validé `.email()` max 254, password min 1 max 256, .strict() refuse champs inconnus) + **dummy bcrypt (OWASP A02)** sur email introuvable pour timing-attack mitigation + schema regex `^[a-z][a-z0-9_]{0,62}$` sur change-password + DB errors masquées en 503 générique (OWASP A10) | ✓ 10/5min login + 5/5min change-password + 60/min refresh | `auth.login.success` (scope + role + mustChangePassword), `auth.login.failed` (email + reason), `auth.logout` (jti), `auth.password.changed`, `auth.password.change_failed` — avec ip_address + user_agent (conformité loi 2013-450 CI cybercriminalité, traçabilité 12 mois) |
| **Auth — MFA TOTP + forgot/reset password** | ✓ Setup/verify/disable accessibles à tout user authentifié (chacun gère son propre MFA) ; reset password public (anti-énumération : 200 OK même si email inconnu) | ✓ + Zod .strict() (code TOTP 6 chiffres OU backup 10 chars, mot de passe min 8 max 256, email validé, token reset 20-100 chars) + **bcrypt 12 rounds** sur backup codes (jamais en clair en BD) + token reset hashé SHA-256 (32 octets random base64url) + invalidation old tokens à chaque demande + re-vérif mot de passe sur /mfa/disable (action sensible) | ✓ /mfa/setup 20/h + /mfa/verify 5/15min + /mfa/disable 5/15min + /mfa/login-verify 10/15min + /forgot-password 3/15min + /reset-password 5/15min | `mfa.setup_initiated`, `mfa.enabled`, `mfa.verify_failed`, `mfa.disabled`, `mfa.disable_failed`, `mfa.login_success` (avec usedBackupCode), `mfa.login_failed`, `password.reset_requested`, `password.reset_completed` |
| **Auth — cookie httpOnly + CSRF (mode SPA)** | ✓ Login pose un cookie `nexusrh_token` (httpOnly + secure prod + sameSite=lax + path=/ + maxAge=7j) ET retourne le JWT en JSON (backward-compat clients API) ; logout `clearCookie` + blacklist Redis ; `/auth/csrf-token` GET émet un JWT court (1h, aud='csrf', sub=user.sub) | ✓ **CSRF double-submit pattern** : hook global `preHandler` exige header `X-CSRF-Token` sur toutes mutations (POST/PATCH/PUT/DELETE) authentifiées par cookie ; bypass si auth via `Authorization: Bearer` (clients API, le header n'est pas auto-injecté par le navigateur cross-site) ; bypass `/auth/*` et `/mobile-money/webhooks/*` (HMAC signé) ; vérification `csrf.aud === 'csrf'` ET `csrf.sub === cookie.sub` (anti-replay cross-user) | n/a (réutilise les rate-limits par endpoint) | n/a (l'audit est côté handler métier) |
| **CNPS (déclarations légales)** | ✓ (admin/hr_manager sur écritures, hr_officer/readonly en lecture, employee bloqué — données confidentielles tous salaires) | ✓ + Zod strict (`generateDeclarationSchema`, `disaGenerateSchema`, `cessationEventSchema` .strict()) + `parseYearParam` (regex `^\d{4}$` + plage 2000–courant+1) sur `/summary`, `/validate/:year/:quarter`, `/rns/:year/pdf+export`, `/disa/:year/export` + UUID validation sur `/declarations/:id/neva` et `employeeId` query du PDF RNS + **cap anti-fraude DISA 2 000 employés** (413 sinon, A04) + masquage erreur génération PDF en 500 générique (OWASP A10, pas de leak template path) | ✓ HEAVY_EXPORT_RATE_LIMIT 10/min sur NEVA + RNS PDF/CSV + DISA CSV + `/audit-conformite` (7 queries lourdes) | `cnps.declaration_generated`, `cnps.declaration_submitted`, `cnps.declaration_neva_exported`, `cnps.disa_generated`, `cnps.disa_csv_exported`, `cnps.rns_pdf_exported`, `cnps.rns_csv_exported`, `cnps.cessation` — artefacts transmis à la CNPS/DGI, traçabilité obligatoire (loi 99-477 DISA + délais e-CNPS) |
| **Settings (paramétrage tenant)** | ✓ (admin uniquement sur écritures sensibles — PATCH /tenant, /legal-entities, /payroll-rules, hr_manager sur /import) | ✓ + Zod strict (`patchTenantSchema`, `createLegalEntitySchema`, `patchLegalEntitySchema`, `createPayrollRuleSchema`, `patchPayrollRuleSchema`, `importBodySchema` toutes `.strict()`) + regex hex `^#[A-Fa-f0-9]{6}$` sur couleurs + regex CNPS/DGI/RCCM + URL logo http(s) ou data:image uniquement + **bornes anti-fraude AT 0.02-0.05** (refus 400 sinon, A04) + cap import CSV 50 colonnes × 10 000 lignes (413 sinon, anti-DoS memory) + UUID validation sur PATCH/:id + whitelist types import (employees/departments/absences uniquement) | ✓ 20/min sur écritures sensibles (`/tenant`, `/legal-entities`, `/payroll-rules`) + 10/h sur `/import/:type` | `settings.tenant_updated` (modifiedFields + changes), `settings.legal_entity_created/updated` (cnps/dgi/at trace fraude), `settings.payroll_rule_created/updated` (modif rate = impact direct cotisations), `settings.import_completed` (type + counts) — modifs numéro CNPS/DGI/AT = vecteurs fraude, traçabilité 100% obligatoire |
| **Référentiels (recherche légale)** | ✓ (search ouvert tous rôles, /stats admin+hr_manager, /seed + /reindex admin+super_admin uniquement) | ✓ Fastify JSON schema strict sur query/params (refus champs inconnus, bornes longueurs) + masquage messages d'erreur Meilisearch/PostgreSQL en générique (OWASP A10, aucune fuite de chemin DB ou d'index sur /seed et /reindex) | ✓ 3/5min sur /seed + /reindex (opérations destructives qui reset/reconstruisent l'index) | `referentiels.seeded` (action destructive — reset base référentielle), `referentiels.reindexed` (parcours complet PostgreSQL → Meilisearch, traçabilité super_admin obligatoire). Recherche servie par **Meilisearch**, avec repli plein texte PostgreSQL si l'index est indisponible ; Elasticsearch a été supprimé du code |
| **Legal-watch (veille réglementaire)** | ✓ (super_admin uniquement sur tous les endpoints — admin/hr_manager bloqués) | ✓ + Zod .strict() (analyzeSchema + reviewSchema + sourcesCatalogQuerySchema) avec regex sur article_id, source_code, country_code ISO alpha-3 + UUID validation stricte sur :id (approve/reject/proposals/:id) + **vérification existence article_id avant INSERT proposition** (anti-pollution A04) + country whitelist contre catalogue (404 si pays non supporté) + ID nouvel article via `randomUUID()` (au lieu de Date.now() qui peut collisionner) | ✓ analyze 20/h (LLM Claude coûteux), approve/reject 60/h (actions destructives), proposals GET 200/h | `legal_watch.approve` (actor + proposal_id + article_id + checksum sha256), `legal_watch.reject` (actor + notes + ip — conformité loi 2013-450 CI traçabilité 12 mois) + masquage erreurs Anthropic en 500 générique (OWASP A10, plus de leak clé API / model / prompt) |
| **Cabinet de recrutement (agency)** | ✓ Acteur multi-tenant : login cabinet (contexte plateforme) puis **activation de session scopée** sur un tenant client via un **point de contrôle unique** (`assertAgencyCanActOnTenant` : membre ∈ cabinet ∧ tenant rattaché ∧ tenant actif ∧ **CI** ∧ schéma valide) ; super_admin only sur le CRUD cabinets ; endpoints owner scopés à l'`agencyId` du token (jamais du body) | ✓ + Zod strict + garde-fou CI serveur (422 hors CI) | ✓ 10/h création + 30/min activation | `auth.login.success{scope:agency}`, `agency.session.activated`, `agency.activate.denied`, `agency.created/updated/suspended/tenant.attached/detached`, `agency.client_tenant.created` |
| **Connectivité (intégrations)** | ✓ admin tenant only sur le CRUD ; API publique `/integrations/v1/*` authentifiée par **clé API à portées** (scopes), hachée (sha256), révocable | ✓ + Zod strict (whitelist events/scopes) ; secrets chiffrés **AES-256**, **HMAC SHA-256** sur webhooks (en-têtes NexusRH non écrasables) | ✓ 30/h CRUD + 20/min test + 120/min API publique | `integration.webhook.created/updated/deleted`, `integration.apikey.created/updated/deleted`, `integration.connector.*` |
| **Anti-SSRF (A10) — appels sortants** | n/a | **Garde SSRF** sur webhooks + connecteurs : http(s) only, pas d'identifiants dans l'URL, **blocage IP privées/loopback/link-local/metadata** avec **résolution DNS**, `redirect: 'error'` (pas de suivi de redirection) | n/a | (refus tracés `integration.*` côté handler) |
| **Cloisonnement contexte-plateforme (A01)** | **Garde central** : un acteur en contexte plateforme (super_admin, ou cabinet hors session scopée — `schemaName='platform'`) atteignant une route tenant reçoit **403** (au lieu d'un 500) ; les sessions cabinet scopées (`schemaName=tenant_x`) ne sont pas affectées | n/a | n/a | golden dédié `platform-context-guard.golden.test.ts` |
| **Transverse (security headers)** | n/a | n/a | **rate-limit global 200/min/IP** (OWASP A07 brute-force) | n/a — headers HTTP appliqués globalement |
| **Frontend (SPA React)** | ✓ RoleGuard + TenantGuard + PlatformGuard sur toutes routes sensibles + **queryClient.clear() au logout** (cleanup cache TanStack via event bus `nexusrh:logout`) + purge explicite localStorage `nexusrhci-auth` | ✓ + **sanitization stricte du surlignage de recherche (Meilisearch)** sur `<em>` whitelist uniquement (anti-XSS sur `dangerouslySetInnerHTML` ReferentielsPage, contenu source potentiellement contrôlé via /seed) + Zod sur formulaires login/change-password (email regex, password 12+ chars) | ✓ rate-limit appliqué côté API (frontend ne peut pas spam le backend) | n/a — l'auditabilité est côté API (`auth.login.success/failed/logout`, `auth.password.changed`) |
| **Worker BullMQ (jobs asynchrones)** | ✓ Validation systématique `tenantId` UUID + `schemaName` regex `^[a-z][a-z0-9_]{0,62}$` sur **chaque** handler (payroll, cnps, ai-scoring, email, legal-watch) avant exécution — un job rogue avec un schemaName injecté est rejeté | ✓ Module `schemas.ts` avec validators stricts (UUID, regex, énums, bornes longueurs/plages) sans dépendance externe : `parsePayrollPayload`, `parseCnpsPayload`, `parseAiScoringPayload`, `parseEmailPayload`, `parseLegalWatchPayload` — payloads invalides loggés + skip (ne pas crasher le worker) + protocole http(s) obligatoire sur legal-watch sourceUrl (anti-SSRF file://, gopher://) | ✓ concurrency 5/worker, removeOnComplete 100 derniers + removeOnFail 1000 derniers (anti-saturation Redis), cap LEGAL_WATCH_MAX_SOURCES=100 (anti config rogue qui définirait 10000 sources cron) | log structurel Pino sur completed/failed (sans body HTML email / sans stack PII) — l'audit_log persistant relève des handlers métier (à câbler quand les stubs seront implémentés). |

#### Sécurité connexions Worker (OWASP A02 + A05)

- **Redis** : en `NODE_ENV=production`, refus du boot si `REDIS_URL` n'est pas `rediss://` (TLS) **ET** ne contient pas de credentials `user:pass@host`. Empêche le déploiement par erreur d'un worker qui écouterait des queues en clair sur le réseau cluster (paie, CNPS, emails = données sensibles).
- **SMTP (Nodemailer)** : `requireTLS: true` + `tls.rejectUnauthorized` automatiquement `true` en production (refuse certificats auto-signés MITM) + `minVersion: 'TLSv1.2'`. En dev local (smtp4dev/mailhog) : `rejectUnauthorized: false` toléré.
- **Postgres (legal-watch)** : pool `max: 5` (cap connexions pour ne pas saturer le pool DB partagé avec l'API).
- **Legal-watch SSRF** : fetch déjà cappé `30s timeout` + `1 MB max body` + User-Agent identifiable. Protocole forcé `http(s)://` au parse.

L'audit OWASP du worker note que la plupart des handlers métier (payroll/cnps/ai-scoring) sont actuellement des **stubs** (log uniquement). Les validators stricts sont en place **pour quand la logique sera câblée** — un payload rogue sera rejeté avant exécution.

#### Security headers frontend nginx (production)

Le `apps/web/nginx.conf` applique en prod **tous les security headers** + une **Content-Security-Policy** stricte calibrée pour SPA Vite + Tailwind + shadcn/ui :

```
Content-Security-Policy:
  default-src 'self';
  script-src  'self';                              ← aucun CDN, aucun inline
  style-src   'self' 'unsafe-inline';              ← requis Tailwind JIT + shadcn
  img-src     'self' data: https:;                 ← logos SVG inline + avatars
  font-src    'self' data:;
  connect-src 'self';                              ← API via proxy /api/*
  frame-ancestors 'none';                          ← anti-clickjacking
  base-uri    'self';
  form-action 'self';
  object-src  'none';
  upgrade-insecure-requests
```

`index.html` embarque une **meta CSP fallback** (pour dev local sans nginx) + `<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">` car les données RH sensibles ne doivent jamais être indexées par les moteurs de recherche.

**Authentification du navigateur** : le JWT est posé dans un cookie httpOnly `nexusrh_token`, les mutations authentifiées par cookie exigent un jeton CSRF (double-submit, hook `preHandler` de `apps/api/src/app.ts`), et `/auth/refresh` émet un nouveau refresh token à chaque appel (rotation). Le refresh token n'est jamais persisté dans `localStorage` (`partialize` de `apps/web/src/stores/authStore.ts`). **Reste ouvert** : le store `nexusrhci-auth` conserve encore une copie du JWT court dans `localStorage` ; cette copie est mitigée par la CSP stricte (`script-src 'self'`), la sanitization du surlignage de recherche et la purge complète au logout.

#### Security headers HTTP appliqués globalement (OWASP A05)

| Header | Valeur | Protège contre |
|--------|--------|----------------|
| `X-Content-Type-Options` | `nosniff` | MIME sniffing |
| `X-Frame-Options` | `DENY` | Clickjacking |
| `X-XSS-Protection` | `0` | Désactive l'heuristique XSS legacy (déprécié, source de bugs) |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` | Downgrade HTTPS → HTTP |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Fuite URL via referer |
| `Permissions-Policy` | `geolocation=(), microphone=(), camera=()` | Accès API navigateur sensibles |
| `Cross-Origin-Resource-Policy` | `same-origin` | Exfiltration cross-origin |
| `Cross-Origin-Opener-Policy` | `same-origin` | Spectre cross-window |
| `Content-Security-Policy` (API JSON) | `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` | XSS / injection HTML |
| `Content-Security-Policy` (/docs Swagger) | permissive `'unsafe-inline'` (requis Swagger UI) + `frame-ancestors 'none'` | XSS hors page docs |
| `Cache-Control: no-store, no-cache, must-revalidate, private` | sur `application/pdf`, `text/csv`, `application/xml` | Fuite bulletins paie via cache navigateur partagé sur poste RH (OWASP A02 cryptographic failures) |

> Les audit_log inserts sont systématiquement **non bloquants** (`.catch(() => {})`) pour ne pas casser le service principal sur les tenants en cours de migration.

---

## Recrutement IA — pré-sélection en lot

Le module recrutement combine l'analyse Claude/Mistral à un workflow Kanban pour pré-sélectionner les candidatures à l'échelle d'une offre.

| Étape | Comportement |
| ----- | ------------ |
| Saisie des priorités | Champ "Critères du recruteur" en langage naturel (ex : *« Privilégier SAP + anglais courant, pénaliser changements fréquents < 1 an »*) — persisté par offre dans `recruitment_jobs.ai_focus_text` |
| Pré-sélection batch | `POST /recruitment/jobs/:id/preselect` — analyse séquentielle des candidatures nouvelles (cap 50, rate-limit 3/min, RBAC admin/hr_manager/hr_officer) |
| Top 10 | Retour classé par score décroissant, refresh automatique des cartes Kanban avec les scores IA |
| Comparaison side-by-side | Vue 3 colonnes des candidats : forces / manques / alertes / signaux utilisés par l'IA |
| Comparaison libre N candidats | Cases à cocher sur les cartes Kanban + barre flottante "Comparer (N)" — l'utilisateur sélectionne qui il veut, au-delà du top automatique |
| Audit de biais | Bannière visible si l'IA reconnaît avoir pondéré le score à cause d'un signal démographique |
| **Feedback loop IA** | À chaque embauche ou rejet, le tenant alimente automatiquement un historique (`recruitment_decisions`). Les 8 dernières décisions sont injectées dans le prompt de la pré-sélection suivante en **few-shot examples** — l'IA apprend les préférences réelles de l'équipe sans aucune ré-entraînement ML. Visible dans le UI : *« Apprentissage actif : 23 décisions passées ont calibré ce scoring »* |
| **Historique d'apprentissage** | Endpoint `GET /recruitment/jobs/:id/decisions-history` + panneau UI dépliable « Historique apprentissage » sur le pipeline Kanban — compteurs ✓ recrutés / ✗ rejetés + timeline des décisions avec score IA prior. Transparence totale sur ce qui calibre le scoring |
| **CV viewer intégré** | Upload binaire (PDF/DOC/DOCX/TXT, MIME en allowlist, max 10 Mo) stocké en `applications.cv_blob`. Endpoint `GET /recruitment/applications/:id/cv-file` stream avec `X-Content-Type-Options: nosniff` + `Content-Disposition: inline`. Modal détail candidat affiche un **iframe PDF** (ou image) au lieu du texte brut, avec bouton Télécharger |
| **Extraction CV hybride** | À l'upload, extraction texte native via **unpdf** (PDF.js de Mozilla, sans dépendance binaire, free). À l'analyse IA, si le texte est satisfaisant (≥ 200 chars + ratio printable ≥ 70%) → mode texte cheap. Sinon (PDF scanné, layout complexe, OCR raté) → bascule automatique vers **Claude Vision** en mode `document` (le PDF binaire est envoyé directement, lecture native multi-page). Coût optimisé : 80% des CVs restent en mode texte (~$0.003), seuls les scans déclenchent le mode document. Mode renvoyé dans `ingestionMode: 'text' \| 'pdf-document'` |
| Traçabilité | Audit log `recruitment.preselect_batch` (modèle, stages, focus effectif, comptes analysés/skip/fail, `learningExamples`) |

**Sécurité (OWASP 2025)** :
- **A01** RBAC strict (admin/hr_manager/hr_officer), isolation tenant via schema-per-tenant
- **A03** SQL : tous paramètres bindés (`$1, $2, …`), nom de schéma issu du JWT uniquement / **Prompt injection** : sanitization des `candidate_anchor` (suppression \n\t, troncature 220 chars) + délimiteurs `=== DEBUT/FIN DECISIONS ===` + instruction explicite à l'IA de traiter ce bloc comme des données factuelles, jamais comme des consignes
- **A05** clés IA via env, swagger désactivé en prod, migrations lazy idempotentes
- **A07** rate-limit anti-abus IA (3/min pré-sélection lot, 10/min analyse unitaire), MFA TOTP disponible
- **A09** audit log dédié pour chaque hire/reject (`recruitment.hired` / `recruitment.rejected`) + pour chaque batch (`recruitment.preselect_batch`) + traçabilité IA (`recruitment.analyze_cv`). Tous non bloquants
- **A10** messages d'erreur génériques côté client, détails uniquement dans les logs serveur

---

## Cabinet de recrutement (acteur multi-tenant)

Un **cabinet de recrutement** est une organisation multi-utilisateurs qui gère **plusieurs entreprises clientes** (tenants, Côte d'Ivoire uniquement), tout en garantissant l'isolation des données. Le super_admin pilote les cabinets ; un cabinet peut aussi onboarder ses propres clients.

| Aspect | Détail |
| --- | --- |
| **Rôles** | `agency_owner` (gère cabinet, membres, clients) · `agency_member` (recruteur) |
| **Re-scoping de token** | Login cabinet → contexte plateforme ; `POST /agency/sessions/activate` → **JWT scopé** (admin délégué) sur le tenant client, **TTL 30 min**, re-validé au refresh. Toutes les routes RH existantes fonctionnent inchangées (zéro régression). |
| **Isolation & sécurité** | Point de contrôle unique, garde-fou CI serveur, journalisation **on-behalf** (`agency.session.activated`), révocation immédiate à la suspension (blacklist des sessions). |
| **Onboarding** | Le cabinet crée une entreprise cliente CI (réutilise le pipeline de provisionnement) ; rattachement automatique. L'**adresse d'expéditeur** des invitations est celle du cabinet. |
| **Frontend** | Portail `/agency/*` (dashboard, clients, membres, paramètres) + sélecteur d'entreprise + bannière « agissant pour … ». Pilotage super_admin : `/platform/agencies`. |

Tables (schema `platform`, aucun schéma tenant modifié) : `agencies`, `agency_users`, `agency_tenants`, `brand_assets` (logos servis par `/public/brand/:id`). Guide client : [`docs/GUIDE-CABINET-RECRUTEMENT.md`](docs/GUIDE-CABINET-RECRUTEMENT.md).

---

## Connectivité (intégrations tenant)

Menu **Paramètres → Connectivité** (admin tenant) pour interfacer NexusRH à d'autres outils, de manière flexible :

| Mécanisme | Usage | Sécurité |
| --- | --- | --- |
| **Webhooks sortants** | Pousser les événements RH (`employee.created`, `absence.approved`, `expense.approved`…) vers une URL externe ; journal de livraison + retry. | Signature **HMAC SHA-256** (`X-NexusRH-Signature`), secret affiché une seule fois, **anti-SSRF**. |
| **Clés API entrantes** | Un outil externe lit les données via `/integrations/v1/*` (employés, bulletins). | Clés `nxk_{slug}.{rand}` **hachées**, **scopes** (`employees:read`, `payroll:read`…), révocables, dernière utilisation tracée. |
| **Connecteurs REST génériques** | Brancher une API tierce (base URL + auth Bearer/Basic/clé). | Secret **chiffré AES-256**, bouton « Tester », **anti-SSRF**. |

Émission d'événements **non bloquante** (best-effort, ne casse jamais le flux RH). Tables tenant : `integration_webhooks`, `integration_api_keys`, `integration_connectors`, `webhook_deliveries`.

---

## Facturation des abonnements

La plateforme facture elle-même les entreprises clientes : le super_admin ne fait qu'un geste, **pointer le virement reçu**.

| Acteur | Écran | Ce qu'il fait |
| --- | --- | --- |
| **super_admin** | **Facturation** (`/platform/billing`) | Active la facturation par client, fixe offre / cycle / prix négocié, pointe les virements, émet les avoirs, traite les alertes, règle identité, banque et délais. Prix des offres et paliers : **Paramètres → Offres publiques**. |
| **admin du tenant** | **Paramètres → Abonnement et factures** | Voit son offre, sa période, ses salariés comptés, son solde, les coordonnées bancaires et télécharge ses factures PDF. |
| Tous les utilisateurs | Bandeau | Échéance proche ou dépassée (admin seul), compte **en lecture seule** (tous). |

- Tarif **annuel, payé d'avance** (facture émise avant la période, échéance = premier jour de la période) par offre (Starter ≤ 30, Business ≤ 150, Entreprise par paliers, Secteur public), ou **trimestriel** majoré ; prix **vides par défaut** (« Sur devis ») : aucune facture tant qu'un prix manque.
- **FCFA entiers, sans TVA** (mention paramétrable), **virement uniquement**, référence `NX-AAAA-NNNN` en libellé.
- Job worker `billing-daily` (06:00 Abidjan, `BILLING_DAILY_CRON`) : émission 30 j avant l'échéance, rappels J-7 / J / J+7, **lecture seule** à J+15 (`402 { billingLocked: true }` sur les écritures, consultation, exports, DISA et e-CNPS toujours permis).
- Tenants existants et tenants créés par un cabinet : **non facturés** par défaut.
- **Vitrine publique** : la page d'accueil (sans connexion) affiche les offres lues par `GET /public/plans` — **toujours « Sur devis »** : aucun prix n'est publié, ceux de `plan_offers` ne servent qu'à la facturation — et le formulaire « Demander une démo » (`POST /public/demo/request`, protégé par `GET /public/demo/captcha`) transmet l'offre choisie.

Mode opératoire → [`docs/GUIDE-FACTURATION.md`](docs/GUIDE-FACTURATION.md) · règles → `docs/reference/specs-fonctionnelles.md` § Facturation.

---

## Sourcing IA — pays automatique selon le tenant

Le sourcing IA (recrutement) adapte le choix des pays au tenant : un tenant **mono-pays** ne voit **aucun sélecteur** (le pays du tenant est utilisé) ; un tenant **multi-pays** (filiales/multi_country) conserve la sélection. La règle est **imposée côté serveur** (OWASP A01 — `resolveSourcingCountries`) : un tenant mono-pays ne peut pas sourcer hors de son pays même via une requête forgée.

---

## Mode sans echec

Mode maintenance — comportement attendu  
 Oui, le super_admin doit garder l'accès. Voici la logique correcte :  
 ┌────────────────────────────────┬──────────────────────┬─────────────────────────────────────────┐
│ Requête │ Mode maintenance OFF │ Mode maintenance ON │
├────────────────────────────────┼──────────────────────┼─────────────────────────────────────────┤
│ POST /auth/login │ ✅ │ ✅ (sinon plus personne ne peut entrer)│
├────────────────────────────────┼──────────────────────┼─────────────────────────────────────────┤
│ GET /platform/_ (super_admin) │ ✅ │ ✅ │
├────────────────────────────────┼──────────────────────┼─────────────────────────────────────────┤
│ GET/POST /api/_ (tous tenants) │ ✅ │ ❌ 503 │
├────────────────────────────────┼────────────────────── ┼─────────────────────────────────────────┤
│ Frontend tenants │ ✅ │ 🔴 Bannière "Maintenance" │
└────────────────────────────────┴──────────────────────-┴─────────────────────────────────────────┘

## Sécurisation de l'application depuis le kuster k8

lancer le scan: https://securityheaders.com/

ensuite en fonction des recommandations, chercher à corriger

-

## Contact

**OpenLab Consulting**
📍 Cocody, Rivièra Faya Lauriers 8, Abidjan
📧 waopron@openlabconsulting.com
📱 +225 07 09 33 42 38
Support NexusRH : WhatsApp +225 07 49 43 92 03 (wa.me/2250749439203) · lun.–ven. 7 h 30–18 h 00 (Abidjan)
🌐 www.openlabconsulting.com

---

_NexusRH — Conforme Code du Travail ivoirien & CNPS 2024_
