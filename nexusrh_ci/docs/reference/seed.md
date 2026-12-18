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
payPeriods : les 6 derniers mois clos à la date du seed (lastClosedMonths(6) —
  dates RELATIVES, la démo reste actuelle quel que soit le jour du seed),
  status = "closed", clôturées par rh@sotra.ci
paySlips : 80 employés × 6 mois = 480 bulletins, status = "generated", payment_status = "paid"
  → netPayable calculé selon moteur CI (CNPS + ITS) pour chaque employé
  → Vérification SMIG 75 000 FCFA respectée pour tous

cnps_declarations : une déclaration par TRIMESTRE couvert par ces 6 mois
  (seedCnpsDeclarationsFromPayslips) ; les trimestres passés sont « submitted »,
  le plus récent reste « draft » pour dérouler le workflow Valider → Exporter
disa_records : une DISA par année civile couverte par ces 6 mois (une ou deux selon
  la date du seed), agrégée depuis les bulletins, status = "generated"

absenceTypes : CP | Maladie | Maternité | Paternité | Deuil familial | Sans solde | Formation
absenceBalances pour tous (cohérents : 2,2 j/mois × ancienneté)
absences : historique sur dates relatives, mix statuts
  → Kouassi Coulibaly (employe@sotra.ci) : 2 approuvées + 1 en attente

expense_reports pour Kouassi Coulibaly (mois relatifs) :
  3 notes (1 approuvée de 34 500 FCFA, 1 soumise, 1 brouillon)
  Brouillon : 2 lignes (repas 8 500 FCFA + taxi 3 000 FCFA)

trainings : 10 formations catalogue (dont 4 agréées FDFP)
  (Sécurité routière, RGPD CI/ARTCI, Leadership, Excel, Gestion RH, …)
training_sessions : 5 sessions planifiées
training_enrollments : Kouassi inscrit à 2 formations

recruitment_jobs : 5 offres ouvertes — 3 publiées à l'externe (Chauffeur Bus Senior,
  Technicien Mécanique Auto — aussi visible en interne —, Chargé(e) RH) + 2 réservées à la
  mobilité interne (Chef d'équipe Exploitation,
  Responsable Administratif)
applications : 12 candidatures (10 externes réparties sur les 3 offres externes, dont 4 avec
  scoring IA pré-rempli, + 2 candidatures internes de salariés de l'Exploitation)

career_skills : 12 compétences (techniques transport + soft skills)
employee_skills : 8 compétences par employé
evaluations : 1 entretien annuel de l'année en cours par employé (modèle CI) + 1 entretien
  de mi-année en brouillon

hr_events : embauche + au moins 1 événement (promotion/augmentation) par employé

mobile_money_payments (seedMobileMoneyCampaign) :
  Campagne du dernier mois clos : 1 paiement par bulletin du mois (80), opérateur repris
  de la fiche salarié ; environ 95 % « completed », quelques « failed » (numéro invalide)
  et « pending » pour illustrer tous les statuts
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
Bulletins CI complets sur les 3 derniers mois clos à la date du seed (lastClosedMonths(3))
1 offre avec 7 candidatures réparties sur le pipeline (seedApplicationsForJob)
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
Bulletins sur les 3 derniers mois clos à la date du seed (`lastClosedMonths(3)`), une offre
avec 7 candidatures, puis le **parcours de recrutement complet** décrit ci-dessous.

### Parcours de recrutement complet (`seed-recruitment-journey.ts`)

`seedRecruitmentJourney` produit une chaîne cohérente, de l'offre publiée au collaborateur
intégré, en passant par les **vrais** services de l'application : moteur de pré-tri
(`evaluateScreening`), générateur et PDF des propositions de contrat, service d'embauche
(`hireApplication` : fiche salarié, contrat versé au dossier, parcours d'intégration),
contrat au registre avec demande de signature électronique, étapes d'onboarding avancées selon
l'ancienneté de l'arrivée.

Il est appelé à deux endroits :

- dans `seed.ts` pour **OpenLab Consulting** ;
- dans `seed-demo.ts` (`seedDemoTenant`) pour **tout tenant de démonstration** créé par le
  provisioning — sans `catch` muet : un échec remonte au journal du provisioning.

Volumes codés (table `JOBS`, facteur de volume 1 par défaut) :

| Élément | Volume |
|---|---|
| Offres | 12 (10 ouvertes, 1 en pause — réservée à l'interne —, 1 clôturée), références `<SLUG>-DEMO-001` à `-012`, fiche APEC et critères de pré-tri |
| Candidatures | 287 au total (de 9 à 34 par offre, minimum 4), extraction IA et verdict calculé par le moteur de pré-tri, une partie laissée « à trier » |
| Embauches visées | 13 au plus (de 0 à 2 par offre), chacune avec proposition de contrat, signature électronique et parcours d'intégration |
| Propositions de contrat supplémentaires | au plus 1 par offre pour 8 offres (dossiers restés au stade proposition) |
| Modèles de parcours d'intégration | 3 (standard par défaut, force de vente et terrain, cadre et management) |

Le jeu est **déterministe** (générateur pseudo-aléatoire à graine fixe : deux exécutions
donnent le même jeu) et **idempotent** (rien n'est fait si l'offre `<SLUG>-DEMO-001` existe
déjà). Les données sont 100 % fictives ; les e-mails des candidats sont en `@example.com`
(domaine réservé, aucun envoi possible vers un tiers réel). Le nombre exact d'embauches peut
être inférieur à 13 : un dossier n'est embauché que s'il est assez ancien dans le pipeline.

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
| `pnpm --filter api run db:seed` | Seed complet (platform + 4 tenants + cabinet). Les 4 schémas sont ceux de `TENANT_SCHEMAS` (`tenant_sotra`, `tenant_cabinet_expertise_ci`, `tenant_openlab_consulting`, `tenant_woyaa`) ; aucun autre tenant n'est seedé |
| `pnpm --filter api run db:seed-pme-test` | Jeu de données PME de test |
| `pnpm --filter api run db:migrate-tenants` | Migration des schémas tenants (`--dry-run` disponible) |
