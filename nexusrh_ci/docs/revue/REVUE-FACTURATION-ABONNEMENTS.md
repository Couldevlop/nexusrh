# Revue manuelle du code — Facturation des abonnements (étape 1)

> Pour le relecteur humain de la PR `develop → main`. Commits `680aebd` (conception) → tête de `develop`.
> 74 fichiers, ~8 300 lignes ajoutées, dont ~3 300 de tests.
> Règles fonctionnelles : `docs/reference/specs-fonctionnelles.md` § Facturation.
> Conception : `docs/superpowers/specs/2026-12-17-facturation-abonnements-design.md`.
> Mode opératoire : `docs/GUIDE-FACTURATION.md`. Version Word : `REVUE-FACTURATION-ABONNEMENTS.docx` (même dossier).

## 1. Ce que fait la branche, en une minute

La plateforme facture elle-même les entreprises clientes : **abonnement annuel payé d'avance**
(facture émise 30 j avant la période, échéance = début de la période ; option trimestrielle majorée),
offre déduite chaque jour du nombre de salariés actifs, FCFA entiers, sans TVA, virement uniquement.
Le super_admin pointe les virements ; un impayé passe le tenant en **lecture seule** (`402`).

| Couche | Fichiers | Rôle |
|---|---|---|
| Règles pures | `packages/shared/src/billing.ts` | tranche, prorata, échéancier, numérotation, rappels, grâce, première facture |
| Persistance | `packages/shared/src/billing-store.ts` | émission idempotente, avoirs, compteurs |
| Schéma | `apps/api/src/utils/schema-migrations.ts` (`ensurePlatformSchema`) | tables `platform.subscriptions`, `invoices`, `invoice_payments`, `invoice_counters`, `billing_notices`, `billing_alerts`, `enterprise_tiers` |
| API super_admin | `apps/api/src/modules/billing/billing-admin.routes.ts` | abonnements, activation, réémission, factures, pointage, avoirs, PDF, alertes, réglages |
| API tenant | `apps/api/src/modules/billing/billing-tenant.routes.ts` | `/billing/status`, `/billing/me`, PDF |
| Lecture seule | `apps/api/src/services/billing-lock.service.ts` + hook `onRequest` (`app.ts:397`) | `402 { billingLocked: true }` |
| Tâche quotidienne | `apps/worker/src/jobs/billing-daily.ts` (+ `index.ts`) | émission, rappels, verrouillage, alertes, récapitulatif |
| Offres / paliers | `apps/api/src/modules/platform/plan-offers.*` | prix annuels, paliers Entreprise, 409 si paliers en usage |
| Web | `PlatformBilling.tsx`, `PlanOffersTab.tsx`, `BillingTab.tsx`, `BillingBanner.tsx`, `lib/api.ts` | écrans et bandeaux |

## 2. Ordre de lecture conseillé

1. `packages/shared/src/billing.ts` puis son test : tout le calendrier y est, le reste l'appelle.
2. `packages/shared/src/billing-store.ts` : idempotence et numérotation.
3. `schema-migrations.ts` : bloc facturation de `ensurePlatformSchema`.
4. `billing-lock.service.ts` puis `app.ts:397` : la barrière qui touche toutes les routes.
5. `billing-daily.ts` : le plus long et le plus risqué (voir § 4).
6. `billing-admin.routes.ts`, `billing-tenant.routes.ts`, `plan-offers.service.ts`, `platform.routes.ts` (suppression).
7. Le web en dernier.

## 3. Invariants à vérifier

### Argent
- [ ] FCFA entiers partout : colonnes `integer`/`bigint`, aucun `numeric`, arrondis maîtrisés (`prorateFcfa`, `quarterlyInstallments`).
- [ ] Une facture émise est immuable : aucun `UPDATE` de montant ; correction = avoir (`issueCreditNote`) + réémission.
- [ ] Numérotation continue sans trou : `invoice_counters` (`ON CONFLICT (kind, year) DO UPDATE … last + 1`) dans la même transaction que l'INSERT.
- [ ] Pas de double émission : verrou consultatif `pg_advisory_xact_lock` (`billing-store.ts:175`) + index unique partiel qui exclut les factures annulées.
- [ ] Paiement : facture relue `FOR UPDATE` avant le pointage (`billing-admin.routes.ts:671`) ; paiement sur facture annulée ou avoir → `409`.
- [ ] Aucune TVA calculée ; mention fiscale paramétrable, « TVA non applicable » par défaut.

### Calendrier (payé d'avance)
- [ ] Première facture : `firstInvoiceSchedule`. Essai en cours → période et échéance à la fin d'essai ; essai absent ou échu → période dès aujourd'hui, échéance + grâce. Jamais antidatée. Même fonction appelée par `/activate` et par le worker.
- [ ] Renouvellement émis `issueDaysBefore` (30) jours avant `period_end` ; échéance = début de la nouvelle période.
- [ ] Dépassement de tranche : facture `upgrade` au prorata des jours restants ; baisse seulement au renouvellement.
- [ ] Lecture seule à échéance + `lockGraceDays` (`lockGraceFor` : 0 pour la 1re facture d'un essai).

### Multi-tenant et sécurité
- [ ] Le super_admin ne lit aucune donnée RH : seul le `COUNT(*)` des `employees` (`is_active = true AND deleted_at IS NULL`) sort du schéma tenant, avec un nom de schéma validé.
- [ ] Routes tenant : facture filtrée par le `tenant_id` du jeton ; facture d'un autre tenant → `404` (pas `403`).
- [ ] Routes `/platform/billing/*` réservées au `super_admin` (balayage `security-authz-sweep.golden`).
- [ ] Hook lecture seule : `GET`/`HEAD`/`OPTIONS` toujours permis ; liste blanche de `POST` de lecture comparée sur le chemin sans query string ; DISA et e-CNPS permis ; `/auth`, `/platform`, `/public`, `/billing`, `/agency` ouverts ; hors-ligne (503) prioritaire.
- [ ] Échec de lecture du statut : le hook laisse passer (non verrouillé, non mis en cache) — choix assumé, à valider.
- [ ] Cache du verrou (30 s) vidé à chaque pointage, avoir, activation, désactivation (`invalidateBillingLockCache`). Le cache est par instance d'API.

### Worker
- [ ] Idempotent : rejouer le même jour ne réémet rien (`billing_notices ON CONFLICT DO NOTHING`, `billing_digest_runs`).
- [ ] Un tenant en erreur n'arrête pas les autres (compteur `errors`).
- [ ] Une seule alerte ouverte par tenant et par type (`alertOnce`).
- [ ] Connexions fermées (pool, client Redis) en fin de passage.

### Suppression et grille
- [ ] `DELETE /platform/tenants/:id` → `409 has_invoices` avant le `DROP SCHEMA`.
- [ ] `PUT /platform/plan-offers` → `409 enterprise_tiers_in_use` si le nombre ou les bornes des paliers changent alors qu'un abonnement Entreprise facturé est `active` ou `locked` (grille relue `FOR UPDATE`).

## 4. Points d'attention connus

| Sujet | État |
|---|---|
| Comptage des salariés sur une colonne inexistante (`status`) | Corrigé (3146998) ; rejoué sur un vrai PostgreSQL, l'ancienne requête rendait `42703` |
| Avoir sur renouvellement ou trimestrialité | réémis le lendemain par le worker ; arrêter = désactiver la facturation (documenté) |
| Tenants suspendus | toujours facturés (choix documenté) |
| Trimestrialités 2 à 4 | prix de la grille du jour d'émission (choix documenté) |
| `billing_digest_runs` | créée par le worker, absente des migrations (mineur) |
| Libellés RIB/IBAN/SWIFT en dur côté web | mineur, sigles identiques en fr et en |
| Lint | 21 erreurs ESLint dans des fichiers touchés, toutes antérieures à la branche |

## 5. Avant le déploiement (bloquant)

- **M9** : en production, `SELECT plan_type, price_fcfa FROM platform.plan_offers;` ne doit renvoyer que des `NULL`. La migration relit un prix existant comme annuel : un prix mensuel déjà saisi serait facturé douze fois trop bas.
- Les tenants existants restent `billing_enabled = false` : rien n'est facturé tant que le super_admin n'active rien.

## 6. Rejouer localement

```bash
pnpm --filter @nexusrhci/shared run build
pnpm run typecheck
cd packages/shared && npx vitest run src/billing.test.ts src/billing-store.test.ts src/dead-exports.golden.test.ts
cd apps/worker && npx vitest run src/jobs/billing-daily.test.ts
cd apps/api && npx vitest run src/modules/billing src/billing-readonly.test.ts src/services/billing-lock.service.test.ts src/modules/platform/plan-offers.routes.test.ts src/ui-api-contract.golden.test.ts src/security-authz-sweep.golden.test.ts
cd apps/web && npx vitest run src/pages/platform src/pages/settings src/components/layout/BillingBanner.test.tsx src/lib/api-billing-402.test.ts
```

Passage réel : cloner la base locale (`CREATE DATABASE billing_check TEMPLATE nexusrhci`), y lancer `ensurePlatformSchema()` puis `runBillingDaily(pool, today, send)` deux fois ; le second passage doit rendre `issued: 0, alerts: 0` et aucun e-mail. Supprimer la base ensuite.

## 7. Parcours manuel dans le navigateur

1. super_admin → Paramètres → Offres publiques : saisir un prix annuel Starter.
2. Facturation → Paramètres : RCCM, NCC, banque, IBAN.
3. Facturation → Abonnements : sur un tenant de test, cocher « Facturation active », e-mail, puis « Activer et émettre la première facture » → facture `NX-AAAA-NNNN`, PDF lisible.
4. admin du tenant → Paramètres → Abonnement et factures : offre, solde, coordonnées bancaires, PDF.
5. super_admin → « Payé » (montant total) → statut « Payées ».
6. Désactiver la facturation du tenant de test à la fin : aucune facture ne doit rester due sur un vrai client.

## 8. Décision du relecteur

| Point | Décision | Commentaire |
|---|---|---|
| Invariants argent (§ 3) | ☐ OK ☐ À reprendre | |
| Calendrier payé d'avance | ☐ OK ☐ À reprendre | |
| Lecture seule et sécurité | ☐ OK ☐ À reprendre | |
| Worker | ☐ OK ☐ À reprendre | |
| M9 vérifié en production | ☐ Fait | |
| **Fusion sur `main`** | ☐ Accordée ☐ Refusée | Relecteur / date : |
