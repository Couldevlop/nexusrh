# Specs fonctionnelles CI — Authentification, Dashboards, Modules, Portail, Thématisation, Ordre de génération, Plans

> Référence détaillée. Chargée à la demande depuis `nexusrh_ci/CLAUDE.md`.

---

## AUTHENTIFICATION — MFA OBLIGATOIRE & PARCOURS D'ENRÔLEMENT

> Livré par les PR #206/#207 (`d6e7b77`, `0155aed`). **En production, la MFA est obligatoire pour tout le monde.**

### Politique

Deux drapeaux de `platform_settings`, tous deux à `true` en production :

| Drapeau | Portée |
|---|---|
| `mfa_required_super_admin` | comptes plateforme (`super_admin`) |
| `mfa_required_tenant_users` | **tous** les utilisateurs de tenant, quel que soit le rôle (admin → employee) |

### Parcours de première connexion

```
/login  →  mot de passe OK, mais aucune MFA enrôlée
        →  l'API délivre un token RESTREINT (claim `mfaPending`)
        →  le front redirige vers /mfa-setup
        →  QR code (+ secret manuel) à scanner dans l'app d'authentification
        →  POST /auth/mfa/verify avec le premier code TOTP
        →  10 codes de secours affichés UNE SEULE FOIS (à conserver par l'utilisateur)
        →  déconnexion + reconnexion AUTOMATIQUES
        →  /login  →  code TOTP  →  token de session complet  →  dashboard du rôle
```

**Points structurants :**

- **Token restreint.** Un token portant `mfaPending` est refusé en **403** par **toutes** les routes métier. Seul `/auth/me` répond — juste de quoi afficher la page d'enrôlement.
- **Le token ne se « débloque » pas en place.** Après `/auth/mfa/verify`, le token courant **reste** `mfaPending` : il faut se déconnecter et se reconnecter pour obtenir un token de session complet. Le parcours `/mfa-setup` enchaîne ces étapes automatiquement — c'est voulu, pas un bug.
- **Route hors layouts gardés.** `/mfa-setup` est accessible à **tous les rôles** (y compris `employee` et `super_admin`) et ne dépend d'aucun layout protégé, sinon un compte non enrôlé ne pourrait jamais atteindre sa propre page d'enrôlement.
- **Pas de contournement par URL.** Un **garde central** vérifie le claim `mfaPending` dans les **6 gardes** de `RoleGuard.tsx` **et** dans `RootRedirect` : taper `/dashboard` (ou toute autre route) directement renvoie sur `/mfa-setup`.

### Codes de secours

- **10 codes** de **10 caractères**, générés à l'enrôlement, **affichés une seule fois** (stockés hachés en base, usage unique).
- Un code de secours se saisit **à la place du code TOTP, dans le même champ** du formulaire de connexion.
- Il fonctionne **indépendamment de l'horloge** — c'est le recours quand le téléphone est perdu ou l'horloge désynchronisée.

### Déblocage administrateur

Un utilisateur qui a perdu son second facteur **et** ses codes de secours est bloqué. Un administrateur le débloque via l'**endpoint admin de reset MFA** (`23d0434`) : la MFA est remise à zéro et l'utilisateur repasse par `/mfa-setup` à sa prochaine connexion.

> Identifiants de démo (mots de passe, secret TOTP, codes de secours) → **`nexusrh_ci/.credentials-local.md`**, fichier local non versionné. Aucune de ces valeurs ne doit apparaître dans `docs/`.

### Expiration du mot de passe

Politique **plateforme** (et non par tenant) : `password_max_age_days` dans
`platform.platform_settings`, table **singleton**. **30 jours par défaut**
(`apps/api/src/services/security-policy.service.ts`). Un mot de passe échu donne au login un
token **restreint à `/auth/change-password`** et une redirection vers **`/change-password`** —
page accessible aussi aux super_admin et aux cabinets.

Prévention : un bandeau (`PasswordExpiryBanner`) apparaît à **J-7**, **J-2**, **J-1**, puis à
l'**échéance** ; rien n'est affiché au-delà de 7 jours. Le palier « échu » n'est pas théorique :
un token d'accès vit 7 jours et peut donc survivre à l'expiration. Des rappels par email sont
envoyés par le worker (`apps/worker/src/jobs/password-expiry-notice.ts`).

> **Piège.** `POST /auth/change-password` **périme la session courante** (révocation globale) :
> la suite des appels rend 401. Tout formulaire intégré doit forcer la reconnexion.
>
> Un blocage général des connexions après une mise en production peut venir de cette politique
> plutôt que du déploiement. Avant d'incriminer un rollout, vérifier les dates d'expiration —
> et après chaque rollout, tester une connexion réelle. Voir `docs/MAINTENANCE.md`.

---

## DASHBOARDS PAR RÔLE (AFFICHAGE DIFFÉRENCIÉ — CRITIQUE)

### Dashboard super_admin → `/platform/dashboard`

```
Redirection automatique depuis "/" si rôle = super_admin.
Sidebar : Tenants | Logs | Paramètres plateforme (UNIQUEMENT)

Contenu :
  KPI Cards : [Tenants actifs] [En trial] [Total employés] [MRR estimé FCFA]
  Tableau tenants : nom, plan, nb users, nb employés, ville, status, actions
  Graphique : croissance tenants (12 mois, LineChart)
  Alertes : trials expirant sous 7 jours, déclarations CNPS à risque
  Actions : [+ Créer un tenant] [Voir logs]
```

### Dashboard admin / hr_manager / hr_officer → `/dashboard`

```
Sidebar complète avec tous les modules RH.

Contenu :
  KPI Cards : [Effectifs actifs] [Masse salariale FCFA] [Cotisations CNPS/mois] [Postes ouverts]
  Alertes critiques : CNPS à déclarer avant le 15 | DISA à produire | Essais qui expirent
  Graphiques : évolution effectifs (LineChart), répartition departments (BarChart)
  Insights IA : alertes rétention + absentéisme anormal + pics CNPS
  Panneaux : absences du jour | anniversaires du mois | entrées/sorties
  Widget Mobile Money : statut dernier virement salaire
```

### Dashboard manager → `/dashboard`

```
Sidebar : Tableau de bord | Mon équipe | Absences | Notes de frais | Formations

Contenu :
  KPI Cards : [Mon équipe] [Absences aujourd'hui] [Demandes à valider] [Formations en cours]
  Liste équipe directe avec statuts
  Demandes d'absence à approuver (badge rouge si en attente)
  Notes de frais à valider
```

### Dashboard employee → `/mon-espace` (SIDEBAR RÉDUITE)

```
Sidebar uniquement :
  Mon espace | Mes absences | Mes bulletins | Mes notes de frais
  Ma formation | Mon profil

Contenu dashboard :
  Soldes congés (CP, congé maladie) — barres de progression
  Prochain bulletin disponible (badge "Nouveau" si non consulté)
  Mes 3 dernières absences + statut
  Mes 3 dernières notes de frais + statut
  Mon numéro Mobile Money enregistré (Wave/MTN/Orange)
  Formations recommandées (2 cards)

AUCUN accès à : employés autres, paie globale, recrutement, reporting, IA avancée.
```

---

## MODULES SPÉCIFIQUES CI

### Module CNPS & Déclarations

```
GET    /cnps/declarations           → liste des déclarations mensuelles
POST   /cnps/declarations/:month/generate → génère déclaration e-CNPS
GET    /cnps/declarations/:id/export → export compatible plateforme e-CNPS
POST   /cnps/disa/generate          → génère DISA annuelle pour tous les employés
GET    /cnps/disa/:year/export      → export fichier DISA (CSV/XML)
GET    /cnps/employers/certificate  → attestation de conformité CNPS
```

### Module OHADA / Contrats CI

```
Types de contrats supportés :
  CDI (Contrat à Durée Indéterminée)
  CDD (Contrat à Durée Déterminée — max 2 ans, 2 renouvellements)
  Contrat saisonnier
  Contrat d'apprentissage (FDFP)
  Stage conventionné
  Mise à disposition

Clauses OHADA obligatoires :
  Lieu de travail | Convention collective applicable
  Période d'essai (durée légale CI) | Rémunération FCFA
  Affiliation CNPS | NNI salarié | Numéro CNPS employeur
```

### Module Mobile Money Paiements

```
GET    /payroll/mobile-money/campaigns     → campagnes de virement
POST   /payroll/mobile-money/campaigns     → créer campagne virement salaires
POST   /payroll/mobile-money/campaigns/:id/execute → déclencher les virements
GET    /payroll/mobile-money/campaigns/:id/status  → statut détaillé + callbacks
POST   /payroll/mobile-money/verify-number → vérifier numéro actif avant virement
```

### Module Formation / FDFP

```
FDFP = Fonds de Développement de la Formation Professionnelle (CI)
  Contribution patronale obligatoire : 0,4 % masse salariale (entreprises > 10 sal.)
  Agrément formations : seules formations agréées FDFP sont remboursables

Routes supplémentaires :
  POST /training/fdfp/request     → demande de remboursement FDFP
  GET  /training/fdfp/eligible    → liste formations éligibles remboursement
```

### Photos d'employés (PII — tenant-scopé)

> Durci par la PR #205 (`5f7bf94`, finding A08-2). **Ne plus servir les photos depuis le bucket public.**

```
GET /employees/:id/photo   → photo de l'employé — AUTHENTIFIÉ, RBAC aligné sur GET /employees/:id
```

- Stockage : table **tenant** `employee_photos` (et non plus `platform.brand_assets`, qui est un bucket **public et cross-tenant**).
- `UNIQUE(employee_id)` + UPSERT → **une seule photo par employé** (le re-upload remplace, il n'empile plus).
- `GET /public/brand/:id` reste en accès public mais **uniquement pour les logos** de tenant/cabinet. Toute doc ou tout code qui y sert encore une photo d'employé est **périmé**.

---

## MODULES — PRÉFIXES D'API ET PÉRIMÈTRE

> Source de vérité : **`URL_PREFIX_TO_MODULE`** et `MODULE_KEYS` dans
> `apps/api/src/services/tenant-modules.service.ts`. C'est cette carte — et non la liste des
> `fastify.register(…, { prefix })` — qui décide quel préfixe d'URL relève de quel module.
>
> Un module désactivé renvoie `403 { moduleDisabled: true, module }` (hook `preHandler` global
> de `app.ts`) et disparaît de la sidebar. **Trois exemptions** : requête non authentifiée (la
> route gère son 401), contexte plateforme / `super_admin`, et webhooks signés
> `/mobile-money/webhooks/*` (pas de JWT).
>
> Des préfixes exposés par `app.ts` ne sont **pas** dans la carte et échappent donc au hook :
> `/approvals`, `/bank-transfer`, `/employees`, `/settings`, `/habilitations`, `/referentiels`,
> `/agency`, `/platform/*`, `/public/*`.

### Socle RH

| Clé | Préfixe API | Objet |
|---|---|---|
| `contracts` | `/contracts` | Contrats OHADA ; proposition éditable RH vs PDF signé déposé |
| `absences` | `/absences` | Congés et absences |
| `attendance` | `/attendance` | Badgeuse / pointage, lien vers la paie (`payroll_link`) — **opt-in** |
| `expenses` | `/expenses` | Notes de frais |
| `payroll` | `/payroll`, `/payroll-workflow`, `/raf` | Moteur de paie CI, clôture, bulletins, impact 2023, préparation RAF |
| `cnps` | `/cnps` | Déclarations CNPS, e-CNPS, DISA |
| `mobile_money` | `/mobile-money` | Paiements Mobile Money (webhooks `/mobile-money/webhooks/*` **exemptés** du hook : pas de JWT) |
| `recruitment` | `/recruitment` | Offres, candidatures, pré-tri de CV |
| `onboarding` | `/onboarding` | Parcours d'intégration (kanban) |
| `training` | `/training` | Formation et FDFP |
| `careers` | `/careers` | Carrières, compétences, entretiens |
| `reporting` | `/reporting` | Tableaux de bord et exports |
| `integrations` | `/integrations` | Webhooks sortants (HMAC), clés API entrantes |
| `ai` | `/ai` | Assistante IA (Mistral / Claude / modèle local) |

### Cycle de vie des talents

| Clé | Préfixe API | Objet |
|---|---|---|
| `org_chart` | `/org-chart` | Organigramme, **lecture seule dérivée** de `departments`/`employees` (zéro table) |
| `discipline` | `/discipline` | Gestion disciplinaire / sanctions — donnée de **niveau 4**, accès RH restreint |
| `offboarding` | `/offboarding` | Processus de sortie + solde de tout compte |
| `climate` | `/climate` | Enquêtes de climat social — réponses confidentielles, résultats **agrégés** |
| `succession` | `/succession` | Plans de succession et viviers de talents |
| `competencies` | `/competencies` | Référentiel postes & compétences (taxonomie de Bloom 1–6) |
| `calibration` | `/calibration` | Sessions de calibrage 9-box (performance × potentiel) |
| `mobility` | `/mobility` | Mobilités : passerelles selon compétences + workflow de validation |
| `interview_sim` | `/interview-sim` | Simulations d'entretien (interne self-service ; `/public/interview-sim` est public, hors hook) — **opt-in** |
| `employer_brand` | `/employer-brand` | Marque employeur : attractivité, recrutement, rétention |

### Conformité, sécurité, pilotage

| Clé | Préfixe API | Objet |
|---|---|---|
| `classification` | `/classification` | Classification des données à **4 niveaux** (politique d'accès / export) |
| `signature` | `/signature` | Signature électronique de documents RH (signataires + audit) |
| `security` | `/security` | SSO/AD (OIDC, SAML, LDAP) + export SIEM — **admin du tenant uniquement** |
| `sage` | `/sage` | Interface SAGE : export amont-paie CSV paramétrable, **complément** du moteur natif |
| `dg_view` | `/dg` | Vue DG 360° — **opt-in**, activable seulement par le super_admin |

### Habilitations RH — transverse (pas une clé de module)

`/habilitations` expose quatre jeux de routes : **structure** (grille fonction × action par
sous-groupe), **fiche** (habilitation d'un agent, chaîne N+1/N+2), **délégations**, et **piste
d'audit** (export CSV, y compris les **causes de refus**). Hors périmètre = **404**, jamais 403 :
l'existence d'une ressource hors périmètre ne doit pas fuiter. Le masquage des données sensibles
est appliqué à la lecture.

---

## PORTAIL SUPER ADMIN — GESTION DES TENANTS

### Pages `/platform/*`

```
/platform/dashboard          ← KPIs globaux plateforme (en FCFA)
/platform/tenants            ← Tableau paginé (+ ville CI + secteur d'activité)
/platform/tenants/new        ← Wizard 3 étapes (+ taux AT secteur + ville)
/platform/tenants/:id        ← Détail + onglets paramétrage (dont les utilisateurs du tenant)
/platform/ai-usage           ← Consommation de l'IA par tenant
/platform/logs               ← Logs d'activité
/platform/settings           ← Paramètres globaux (onglets : général, sécurité, notifications,
                               IA, mentions légales, store de lois, multi-législation,
                               sourcing IA, « Offres publiques » = prix annuels des offres
                               et paliers Entreprise affichés sur la vitrine)
/platform/legal-watch        ← Veille réglementaire
/platform/legislation        ← Packs législatifs (16 pays, surcharges)
/platform/agencies           ← Cabinets de recrutement
/platform/agencies/:id       ← Détail d'un cabinet
/platform/billing            ← Facturation des abonnements (super_admin)
```

Il n'existe pas de page `/platform/tenants/:id/users` : la gestion des utilisateurs d'un tenant
se fait depuis la fiche `/platform/tenants/:id`. Source de vérité : `apps/web/src/App.tsx`.

### Vitrine publique

- **Page d'accueil animée** (`apps/web/src/pages/public/HomePage.tsx` et ses scènes dans
  `pages/public/home/` : jour de paie, flux en direct, cycle de vie, comparaison de bulletins,
  offres…), accessible sans connexion.
- **`GET /public/plans`** (`modules/platform/plan-offers.routes.ts`, sans authentification,
  cache 5 min) : renvoie les offres publiées avec leur **prix annuel** en FCFA, payé avant la
  période. Un prix vide s'affiche **« Sur devis »**. Les prix se saisissent dans l'onglet
  « Offres publiques » de `/platform/settings` (`/platform/plan-offers`, super_admin).
- **`GET /public/demo/captcha`** puis **`POST /public/demo/request`**
  (`modules/public/demo.routes.ts`) : formulaire « Demander une démo », qui transmet **l'offre
  choisie** par le visiteur (champ `plan`). Défenses : limitation de débit (30 défis et
  5 demandes par heure et par IP), captcha arithmétique signé à usage unique, champ piège à
  robots, schéma Zod strict. La demande est conservée 24 mois au plus dans
  `platform.demo_requests` et envoyée par e-mail à l'équipe commerciale.

### Wizard création tenant (3 étapes)

```
Étape 1 : Infos société
  Nom entreprise | Slug | Plan | Secteur d'activité (commerce/industrie/BTP/services…)
  Ville (Abidjan/Bouaké/San-Pédro/Daloa/Man/Yamoussoukro)
  Numéro CNPS employeur | Numéro DGI | RCCM
  Taux AT CNPS (2–5% selon secteur) → pré-rempli selon secteur sélectionné

Étape 2 : Admin principal
  Email | Prénom | Nom | Téléphone (+225 XXXXXXXX)

Étape 3 : Apparence
  Couleur primaire | Couleur secondaire | Logo upload
  Prévisualisation live

→ API exécute :
  a. INSERT INTO platform.tenants
  b. CREATE SCHEMA tenant_{slug}
  c. Drizzle migrate sur ce schema
  d. INSERT INTO tenant_{slug}.users (role: admin)
  e. INSERT rubriques paie CI préconfigurées
  f. INSERT types absences CI (CP, Maladie, Maternité, Paternité, Deuil, Sans solde)
  g. Email d'invitation (Nodemailer) + tempPassword retourné dans la réponse
```

### Facturation des abonnements (`/platform/billing`, `/billing/*`)

**Principe** : le système calcule, émet, envoie et relance ; le super_admin ne fait qu'un geste, **pointer le virement reçu**.
Tarif **annuel, payé avant la consommation** (facture émise avant la période, échéance = premier jour de la période) par offre (Starter ≤ 30 salariés, Business ≤ 150, Entreprise au-delà, découpée en paliers **151–500 / 501–1 000 / 1 001+**,
bornes et prix éditables) ; Secteur public = offre attribuée à la main, jamais reclassée. Un **prix négocié** par abonnement prime sur la grille.
Les prix sont **vides par défaut** (« Sur devis ») : tant qu'un prix n'est pas renseigné, aucune facture n'est émise et une alerte est levée.
Salariés comptés : `COUNT(*)` des salariés actifs (`is_active = true AND deleted_at IS NULL`) du tenant, une fois par jour.

**Écran super_admin** (`PlatformBilling.tsx`) : abonnements (activation, offre, cycle, e-mail de facturation, prix négocié), factures
(pointage d'un paiement avec date, montant, note ; avoir ; PDF), alertes (résolution), réglages (identité vendeur, RCCM, compte contribuable,
banque/RIB/IBAN/SWIFT, mention fiscale, délais, majoration trimestrielle). Côté client : onglet **Abonnement et factures** des paramètres
(`BillingTab.tsx`, `admin` du tenant uniquement) et bandeau `BillingBanner.tsx` (avertissement à J-7, bandeau rouge permanent en lecture seule).

**Cycle de vie d'une facture** (numérotation `NX-AAAA-NNNN`, année d'émission, séquence continue sans trou ; avoirs `AV-AAAA-NNNN`) :

| Étape | Règle (défaut paramétrable) |
|---|---|
| Émission | 30 j avant l'échéance ; 15 j avant `trial_ends_at` pour la 1re facture d'un essai ; échéance = premier jour de la période facturée (paiement d'avance) ; seule exception, la 1re facture d'un abonnement activé sans essai en cours : échéance = date d'émission + délai de grâce (`firstInvoiceSchedule`) |
| Trimestriel | 4 échéances, chacune émise 30 j avant son trimestre, majoration 5 % |
| Dépassement de tranche | facture `upgrade` au prorata des jours restants ; reclassement à la baisse seulement au renouvellement |
| Rappels e-mail | émission, puis J-7, J, J+7 (par seuil atteint, jamais en double) ; SMTP plateforme |
| Lecture seule | échéance + 15 j ; **dès l'échéance** pour la 1re facture d'un essai |
| Paiement | partiel accepté (la facture reste due jusqu'au solde) ; paiement d'une facture annulée ou d'un avoir → `409` |
| Correction | **avoir** (annule la facture, refusé si un paiement existe), puis **réémission** (`/subscriptions/:id/reissue`) |

Une facture émise est immuable. **Aucune TVA** (mention `TVA non applicable` par défaut), **virement bancaire uniquement** ; la référence
`NX-AAAA-NNNN` est à reporter dans le libellé du virement. Job `billing-daily` du worker : **06:00 Africa/Abidjan** (`BILLING_DAILY_CRON`),
idempotent (rejouable sans doublon de facture ni d'e-mail) ; il envoie aussi un récapitulatif quotidien des alertes ouvertes aux super_admin.

**Lecture seule** (`billing-lock.service.ts`, hook `onRequest`) : `GET`/`HEAD`/`OPTIONS` toujours permis (consultation et exports : bulletins,
DISA, CNPS), plus une liste blanche de `POST` de lecture (IA, simulations, aperçus) et la **génération des obligations déclaratives**
(`POST /cnps/disa/generate`, `POST /cnps/declarations/generate` : export « en POST » au sens de la spec, l'écriture se limite à la
déclaration du client) ; toute autre écriture → `402 { billingLocked: true }`.
Restent ouverts : `/auth/*`, `/platform/*`, `/public/*`, `/billing/*`, `/agency/*`. Le hors-ligne (503) prime. Statut mis en cache 30 s par instance.
**Déblocage** : pointage du solde, avoir sur la facture impayée, ou désactivation de la facturation de l'abonnement (tracé `billing.unlock`).

**Périmètre** : les tenants existants sont **exemptés** (`billing_enabled = false`) ; le super_admin active la facturation entreprise par
entreprise (période démarrant le jour de l'activation, jamais rétroactive). Tenants créés par le super_admin : facturation activée ;
tenants créés par un cabinet : désactivée. Toute action (émission, envoi, avoir, pointage, changement d'offre, verrouillage,
déverrouillage) est tracée à l'audit plateforme. Conception complète : `docs/superpowers/specs/2026-12-17-facturation-abonnements-design.md` · mode opératoire super_admin : `docs/GUIDE-FACTURATION.md`.

**Règles d'exploitation à connaître** :
- **Première facture** (`firstInvoiceSchedule`, partagée par `/activate` et le worker) : essai en cours → période et échéance à la fin
  d'essai ; essai absent ou **déjà échu** → période à partir du jour même, échéance = jour + délai de grâce (jamais de facture antidatée).
- **Client payant hors essai** créé par le super_admin : l'abonnement reste `pending` tant que « Activer » n'a pas été utilisé ; le worker
  lève alors une alerte `pending_activation` (une seule ouverte par tenant).
- **Avoir sans remplacement impossible** sur un renouvellement ou une trimestrialité : le worker en réémet une le lendemain ; pour arrêter
  la facturation, **désactiver la facturation** de l'abonnement.
- **Tenants suspendus** : ils restent facturés et relancés (le statut du tenant n'est lu que pour l'essai).
- **Trimestrialités 2 à 4** : valorisées au **prix de la grille du jour** de leur émission (une hausse en cours d'année s'applique au
  trimestre suivant), pas au prix de l'ouverture de la période.
- **Paliers Entreprise** : tant qu'un abonnement Entreprise facturé est `active` ou `locked`, le nombre et les bornes des paliers ne
  peuvent plus changer (`409`, les prix restent modifiables) — l'abonnement désigne son palier par sa position.
- **Suppression d'un tenant facturé** : refusée (`409`) dès qu'il a une facture (pièces comptables conservées) ; désactiver sa facturation
  et le mettre hors ligne à la place.

---

## THÉMATISATION DYNAMIQUE PAR TENANT

```
Au login, l'API retourne dans la réponse :
  { user, token, tenantConfig: { primaryColor, secondaryColor, logoUrl, name, slug, city } }

authStore stocke tenantConfig.

App.tsx à l'initialisation :
  document.documentElement.style.setProperty('--primary', tenantConfig.primaryColor)
  document.documentElement.style.setProperty('--secondary', tenantConfig.secondaryColor)

Sidebar : logo tenant (fallback initiales colorées) + nom entreprise + ville CI
LoginPage : logo tenant centré + couleur primaire sur le bouton + mention ville
```

---

## ORDRE DE GÉNÉRATION (référence scaffolding — projet déjà généré)

```
ÉTAPE 1 — Infrastructure
  docker-compose.yml · docker-compose.prod.yml · .env.example
  package.json (root) · pnpm-workspace.yaml · turbo.json · tsconfig.base.json

ÉTAPE 2 — Package shared
  types/tenant.ts · user.ts · employee.ts · payroll-ci.ts
  types/contract-ci.ts · absence-ci.ts · expense.ts · api.ts
  types/cnps.ts · mobile-money.ts · disa.ts
  validators/* (Zod) · constants/ci/* (smig, taux CNPS, barème ITS, jours fériés CI,
  villes CI, secteurs, conventions collectives CI, taux AT par secteur)

ÉTAPE 3 — Schémas Drizzle
  db/platform/schema.ts
  db/tenant/schema/ (toutes les tables + cnps_declarations + disa_records + mobile_money_payments)
  db/client.ts · db/provisioning.ts (createTenantSchema + migrations + seed rubriques CI)
  drizzle.config.ts

ÉTAPE 4 — API Backend
  config.ts · utils/ (errors, logger, helpers, fcfa-formatter)
  plugins/auth.ts · plugins/tenant.ts · plugins/cors.ts
  plugins/swagger.ts · plugins/rateLimit.ts · plugins/multipart.ts
  services/email.ts · services/pdf-ci.ts · services/storage.ts
  services/mobile-money.ts (Wave + MTN + Orange)
  services/cnps.ts (calcul + export e-CNPS + DISA)
  services/its-dgi.ts (calcul ITS selon barème DGI)
  services/ai-ci.ts (Claude calibré CI)
  modules/platform/ (tenants CRUD + provisionnement CI)
  modules/auth/ (login unifié, MFA, OAuth2, refresh)
  modules/employees/ (CRUD + numéro CNPS + NNI + Mobile Money)
  modules/contracts/ (CDI/CDD OHADA, PDF, workflow)
  modules/payroll/ (moteur CI, bulletins PDF, CNPS, ITS, Mobile Money)
  modules/absences/ (workflow, soldes CI, planning)
  modules/recruitment/ (ATS, IA scoring, contrat OHADA embauche)
  modules/training/ (FDFP, catalogue, sessions, attestations)
  modules/expenses/ (OCR reçus, barème DGI, Mobile Money remboursement)
  modules/careers/ (9-box, compétences, entretiens annuels CI)
  modules/cnps/ (déclarations mensuelles, DISA, certificats)
  modules/mobile-money/ (campagnes virement, callbacks, statuts)
  modules/reporting/ (KPIs en FCFA, masse salariale, CNPS analytique)
  modules/ai/ (chat SSE calibré CI, génération docs OHADA, scoring rétention CI)
  app.ts · index.ts · db/seed.ts · Dockerfile

ÉTAPE 5 — Worker (BullMQ)
  queues.ts · jobs/payroll-ci · jobs/cnps-declaration · jobs/disa-annual
  jobs/mobile-money-callback · jobs/email · jobs/ai-scoring-ci
  jobs/cleanup · index.ts · Dockerfile

ÉTAPE 6 — Frontend React
  lib/ (axios interceptors, queryClient, fcfaFormatter)
  stores/ (authStore avec tenantConfig CI, uiStore, aiStore)
  guards/ (RoleGuard, TenantGuard, PlatformGuard)
  components/layout/ (Sidebar adaptative, SidebarEmployee, SidebarPlatform)
  components/payroll-ci/ (BulletinCI, RubriquesCI, CNPS widget)
  components/mobile-money/ (PaymentStatus, BulkPaymentCampaign)
  components/cnps/ (DeclarationForm, DISAExport)
  pages/platform/ · pages/auth/ · pages/dashboard/
  pages/mon-espace/ (self-service — 5 sous-pages)
  pages/employees/ · pages/payroll/ · pages/absences/
  pages/recruitment/ · pages/training/ · pages/expenses/
  pages/careers/ · pages/cnps/ · pages/reporting/ · pages/settings/
  App.tsx · main.tsx · Dockerfile

ÉTAPE 7 — Tests
  payroll-ci.engine.test.ts (SMIG, CNPS, ITS, heures supp)
  cnps.declaration.test.ts · auth.service.test.ts · rbac.test.ts
  e2e/auth.spec.ts · e2e/employee-selfservice.spec.ts
  e2e/tenant-creation-ci.spec.ts · e2e/payroll-ci.spec.ts
  e2e/cnps-declaration.spec.ts

ÉTAPE 8 — CI/CD
  .github/workflows/ci.yml · deploy.yml · README.md
```

---

## PLANS & TARIFICATION (FCFA)

**Tarification annuelle, payée avant la consommation** : chaque offre a un **prix annuel forfaitaire**
(pas de prix au mois ni par salarié), facturé avant le début de la période et payable d'avance par virement,
en FCFA, **sans TVA**. Option trimestrielle : quatre échéances payées chacune avant leur trimestre, majorées
(5 % par défaut). Les prix sont publiés par le super_admin (Paramètres → Offres publiques) ; tant qu'un prix
n'est pas publié, l'offre s'affiche « Sur devis ».

```
Plan                Périmètre                              Tarif (annuel, payé d'avance)
──────────────────────────────────────────────────────────────────────────────────────
Essai               30 j gratuit · 10 users · 20 sal.      0 FCFA
Starter             ≤ 30 sal. · Paie + Congés + Portail    Prix annuel publié (Sur devis sinon)
Business            ≤ 150 sal. · Tous modules + IA + ATS   Prix annuel publié (Sur devis sinon)
Entreprise          151+ sal., par paliers · SLA premium   Prix annuel par palier (Sur devis sinon)
Secteur Public/ONG  Tarif préférentiel · OHADA inclus      Prix annuel fixe, sur convention

Toutes les offres incluent :
  → CNPS & ITS natifs mis à jour automatiquement
  → Génération e-CNPS & DISA
  → Support WhatsApp OpenLab Abidjan
  → Formation initiale (3h RH + 1h30 managers)
  → Accès API REST documentée
```

> Fonctionnement de la facturation (émission, rappels, lecture seule en cas d'impayé) : § Facturation des
> abonnements et `docs/GUIDE-FACTURATION.md`.

> `PLAN_DEFAULTS` (maxUsers/maxEmployees par plan) est dans le cœur `CLAUDE.md`.
