# Seed — Données complètes CI

> Référence détaillée. Chargée à la demande depuis `nexusrh_ci/CLAUDE.md`.

**Règle absolue : après `db:seed`, toute l'application fonctionne sans erreur.**
**Toutes les listes affichent des données. Zéro écran vide.**

### Compte super_admin (schema platform)

```
Email    : superadmin@nexusrh-ci.com
Password : voir .credentials-local.md (défaut = variable SEED_SUPERADMIN_PASSWORD)
```

> ⚠️ Seedé avec `ON CONFLICT DO NOTHING` : en PROD le mot de passe a été changé et survit
> aux re-seeds. La valeur par défaut ne fonctionne que sur une base neuve.
> **Mots de passe / secret TOTP → `nexusrh_ci/.credentials-local.md`** (non versionné).

### Tenant 1 — SOTRA (Société de Transport Abidjanais)

```
slug        : sotra | schema : tenant_sotra
Secteur     : Transport | Taux AT CNPS : 3,00 %
Ville       : Abidjan (Treichville)
Plan        : business | status : active
Convention  : Transport urbain CI
primaryColor : #E85D04 | secondaryColor : #F48C06
Logo        : SVG initiales "ST"
CNPS employeur : CI-00123456-X
DGI         : CI-DGI-7890
RCCM        : CI-ABJ-2005-B-123456

Utilisateurs tenant (mots de passe → .credentials-local.md / SEED_DEMO_PASSWORD) :
  admin@sotra.ci      → admin
  rh@sotra.ci         → hr_manager
  chef.perso@sotra.ci → hr_officer
  manager@sotra.ci    → manager (département Exploitation)
  employe@sotra.ci    → employee (lié à "Kouassi Coulibaly")
  dg@sotra.ci         → dg
  mfa@sotra.ci        → hr_officer (MFA déjà enrôlée — secret TOTP dans .credentials-local.md)
  raf.abidjan@sotra.ci → raf_site (périmètre Abidjan)
  raf.bouake@sotra.ci  → raf_site (périmètre Bouaké)

80 employés (noms ivoiriens réalistes) — source de vérité : SOTRA_DEPTS dans seed.ts :
  Direction Générale      : 5   (DG, DGA, secrétariat, juridique)
  Exploitation           : 30  (conducteurs, receveurs, contrôleurs, régulateurs)
  Maintenance            : 15  (mécaniciens, carrossiers, électriciens auto)
  Finance & Comptabilité : 8   (comptables, contrôle de gestion, DAF)
  Ressources Humaines    : 5   (chargés RH, paie, formation, DRH)
  Commercial & Marketing : 6
  Informatique           : 6
  Sécurité               : 5

Salaires (FCFA brut mensuel) — fourchette PAR DÉPARTEMENT, tirée de SOTRA_DEPTS :
  Direction Générale      : 300 000 – 600 000
  Exploitation           :  80 000 – 180 000
  Maintenance            :  90 000 – 200 000
  Finance & Comptabilité : 120 000 – 280 000
  Ressources Humaines    : 120 000 – 250 000
  Commercial & Marketing : 100 000 – 220 000
  Informatique           : 150 000 – 350 000
  Sécurité               :  75 000 – 130 000

Mobile Money enregistré par employé :
  50 % Wave · 30 % MTN MoMo · 20 % Orange Money (numéros CI fictifs cohérents)

payrollRules : 16 rubriques CI préconfigurées (voir paie-mobile-money-ia.md)
payPeriods : 6 mois (juil–déc 2024), status = "closed"
paySlips : 80 employés × 6 mois = 480 bulletins, status = "generated"
  → netPayable calculé selon moteur CI (CNPS + ITS) pour chaque employé
  → Vérification SMIG 75 000 FCFA respectée pour tous

cnps_declarations : 6 déclarations mensuelles générées (juil–déc 2024)
  → Export e-CNPS CSV généré pour chaque mois
disa_records : DISA 2024 générée pour les 80 employés

absenceTypes : CP | Maladie | Maternité | Paternité | Deuil familial | Sans solde | Formation
absenceBalances pour tous (cohérents : 2,2 j/mois × ancienneté)
absences : historique 12 mois, mix statuts
  → Kouassi Jean-Paul (employe@) : 2 approuvées + 1 en attente + 1 rejetée

expense_reports pour Kouassi Jean-Paul :
  3 notes (1 approuvée avec paiement Mobile Money, 1 soumise, 1 brouillon)
  Brouillon : 2 lignes (repas 8 500 FCFA + taxi 3 500 FCFA)

trainings : 10 formations catalogue (dont 4 agréées FDFP)
  (Sécurité routière, RGPD CI/ARTCI, Leadership, Excel, Gestion RH, …)
training_sessions : 5 sessions planifiées
training_enrollments : Kouassi inscrit à 2 formations

recruitment_jobs : 3 offres actives (Chauffeur senior, Technicien auto, RH officer)
applications : 12 candidatures (pipeline kanban)

career_skills : 12 compétences (techniques transport + soft skills)
employee_skills : 8 compétences par employé
evaluations : 1 entretien annuel 2024 par employé (modèle CI)

hr_events : embauche + au moins 1 événement (promotion/augmentation) par employé

mobile_money_payments :
  Campagne décembre 2024 : 80 virements
  → 40 Wave (success) + 24 MTN (success) + 14 Orange (success) + 2 (failed)
```

### Tenant 2 — Cabinet Expertise CI SARL (validation isolation)

```
slug        : cabinet-expertise-ci | schema : tenant_cabinet_expertise_ci
Secteur     : Services (audit, conseil) | Taux AT CNPS : 2,00 %
Ville       : Abidjan (Plateau)
Plan        : starter | status : active
primaryColor : #1D4ED8 | logo : initiales "CE"

Utilisateurs (mots de passe → .credentials-local.md / SEED_DEMO_PASSWORD) :
  admin@cabinet-expertise.ci    → admin
  employe2@cabinet-expertise.ci → employee

25 employés (auditeurs, comptables, juristes, assistants)
3 mois de bulletins CI complets
Données absences, formations, frais : minimales mais fonctionnelles
```

### Tenant 3 — OpenLab Consulting

```
slug        : openlab-consulting | schema : tenant_openlab_consulting
Secteur     : Services | Taux AT CNPS : 2,00 % | Ville : Abidjan
Plan        : business | status : active | thème violet #7C3AED
Utilisateur : coulwao@gmail.com → admin
```

Tenant créé via le portail (il valide le parcours de création depuis le super_admin).

### Tenant 4 — WOYAA SARL (scénario de paie joué en vrai)

```
slug : woyaa | schema : tenant_woyaa
Secteur : conseil stratégique (services) → taux AT 2 % | Abidjan
Effectif : 7 (CEO, DRH, RH Manager, directeur commercial, 3 agents de maîtrise)
Utilisateurs : admin@woyaa.ci → admin · sec.self@woyaa.ci → employee (secrétaire, maternité)
```

Ce tenant n'est pas un jeu de données décoratif : les salaires sont donnés en **net** et le brut
est trouvé par « gross-up » avec le **moteur réel** `calculatePayrollCI`. Hypothèses posées :
célibataire sans enfant (crédit ITS = 0), aucune prime sauf mention.

Deux événements y sont joués de bout en bout :
- **congé maternité** de la secrétaire de direction à partir du 16/03/2026 (14 semaines = 98 j),
  avec paiement des CP acquis jamais pris (ICP) sur le bulletin de mars ;
- **accident du travail** de l'informaticien le 05/06/2026, arrêt de deux semaines.

Son seed est **non bloquant** : un échec n'interrompt pas le reste du seed
(`seedWoyaa({ drop: false })`, `catch` avec avertissement).

Exécution isolée : `pnpm --filter @nexusrhci/api exec tsx src/scripts/scenario-woyaa.ts`

---

### Cabinet de recrutement — hors tenant

Le cabinet **Talents CI** vit dans le schéma `platform` (tables `agency_*`) et accède aux tenants
qu'il gère par **re-scoping de token**. L'insert `platform.agency_users` ne crée que **deux
identifiants** : `owner@cabinet-talents.ci` (agency_owner) et `recruteur@cabinet-talents.ci`
(agency_member), en `ON CONFLICT (email) DO UPDATE SET is_active = true` — **sans** réinitialiser
le hash, donc un mot de passe cabinet changé survit au re-seed. `contact@` et
`recrutement@cabinet-talents.ci` sont des adresses de contact / d'expédition, pas des comptes.
Détail → `docs/GUIDE-CABINET-RECRUTEMENT.md`.

---

### Modules du cycle de vie des talents

`seedTalentLifecycleBulk` (`apps/api/src/db/seed-talent-lifecycle.ts`) est appelé pour **SOTRA,
Cabinet Expertise et OpenLab**. Il peuple les modules récents : disciplinaire, offboarding,
climat social, plans de succession, référentiel de compétences, calibrage et mobilités —
sans quoi ces pages s'ouvriraient vides.

---

### Comportement en production — préservation

Le seed bascule en **mode préservation** quand **deux** conditions sont réunies :

1. `NODE_ENV=production` **ou** `SEED_PRESERVE=true`, et
2. au moins un des schémas de `TENANT_SCHEMAS` existe déjà.

Dans ce cas : **aucun DROP, aucun re-seed** — comptes et données actifs intacts, migrations de
schéma appliquées à la volée par `ensureSchemaMigrated`. Toute reprise de données passe par
`apps/api/src/utils/schema-migrations.ts`, jamais par le seed.

> ⚠ **Échappatoire explicite : `SEED_FORCE_RESET=true`** désactive la préservation, même en
> production. Ce n'est donc pas une garantie absolue mais un garde-fou qu'on peut lever
> délibérément. Le filet suivant est l'empreinte des identifiants prise avant/après le seed au
> déploiement : tout écart déclenche un `rollout undo`
> (voir `docs/MAINTENANCE.md` → Garde-fous du déploiement).

### Commandes

| Commande | Effet |
|---|---|
| `pnpm --filter api run db:seed` | Seed complet (platform + 4 tenants + cabinet) |
| `pnpm --filter api run db:seed-pme-test` | Jeu de données PME de test |
| `pnpm --filter api run db:migrate-tenants` | Migration des schémas tenants (`--dry-run` disponible) |
