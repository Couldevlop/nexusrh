# Facturation des abonnements NexusRH — étape 1 (conception)

> Date : 17/12/2026 · Statut : soumis à validation · Étape 1 sur 3 du système de revenus
> (1. facturation et relances · 2. inscription en ligne et essai · 3. espace cabinet revendeur).

## Pourquoi

OpenLab est une TPE (SARLU) sans équipe commerciale : le fondateur est seul. Aujourd'hui NexusRH
ne facture rien : aucun compteur, aucune facture, aucune relance, et la fin d'essai
(`platform.tenants.trial_ends_at`) n'est qu'une alerte du tableau de bord plateforme, rien ne
bloque. Chaque franc encaissé dépend donc d'un geste manuel.

L'étape 1 rend l'encaissement **automatique sauf un geste** : le système calcule, émet, envoie et
relance les factures, et restreint le compte en cas d'impayé ; le fondateur ne fait qu'une chose,
cliquer « Payé » quand un virement arrive sur son compte.

**Réussite** : un client créé par le super_admin reçoit sa facture annuelle, ses rappels, passe en
lecture seule s'il ne paie pas, et se débloque à la seconde où le paiement est pointé — sans autre
intervention.

## Décisions de l'utilisateur

- **Approche** : un module « Facturation » intégré à NexusRH (pas d'outil externe, pas de bouton
  manuel par facture).
- **Prix annuel, fonction du nombre de salariés.**
- **Paiement par virement bancaire uniquement**, coordonnées bancaires imprimées sur la facture
  émise automatiquement. Pas de Mobile Money, pas de paiement en ligne.
- **OpenLab n'est pas assujettie à la TVA** (TPE, SARLU) : un seul montant net, sans ligne de TVA.
- **Cabinets** : ils paieront en gros pour leurs clients (une facture groupée remisée) — c'est
  l'étape 3, hors de ce document.

## Propositions validées par l'utilisateur (non contestées)

- Tranches de salariés modifiables par le super_admin ; complément au prorata si un client change de
  tranche en cours d'année ; jamais de remboursement à la baisse.
- Paiement de l'année en une fois, ou en 4 trimestres avec une majoration paramétrable.
- Essai de 30 jours ; à l'échéance sans paiement, **lecture seule** (données conservées, jamais
  supprimées).
- Référence unique par facture, à reporter dans le libellé du virement.
- Import de relevé bancaire : plus tard, hors étape 1.

## Approches étudiées

| | Approche | Verdict |
|---|---|---|
| 1 | Module « Facturation » intégré (PDF, e-mail, tâches planifiées, blocage existants réutilisés) | **Retenue** : tout automatique, aucun abonnement tiers |
| 2 | Logiciel externe (Zoho Invoice, Invoice Ninja) relié par API | Écartée : le comptage des salariés, l'essai et la lecture seule restent à programmer ; deux outils et un abonnement pour un paiement par virement qui n'en tire rien |
| 3 | Bouton « Générer la facture » réservé au super_admin | Écartée : chaque facture repasse par le fondateur, contraire à « je suis seul » |

## Objectifs

1. **Grille annuelle = les offres existantes.** Les tranches sont les plafonds de salariés déjà en
   place (`PLAN_OFFER_LIMITS` / `PLAN_DEFAULTS`) : Starter ≤ 30, Business ≤ 150, Entreprise au-delà ;
   Secteur public (≤ 500) est une offre attribuée à la main, pas une tranche de taille. Le prix de
   chaque offre, déjà éditable dans « Offres publiques » (`platform.plan_offers`), devient un **prix
   annuel** : nouvelle unité `per_year`. La page d'accueil affiche donc le prix annuel sans
   nouveau réglage. Une seule grille, un seul écran.
2. **Abonnement par entreprise** : offre, date de début, échéance annuelle (date anniversaire),
   modalité (annuelle ou trimestrielle), e-mail de facturation, état.
3. **Factures émises automatiquement** :
   - à l'activation (fin d'essai payante, ou création par le super_admin d'un client payant) ;
   - au renouvellement, 30 jours avant la date anniversaire, échéance = date anniversaire ;
   - en trimestriel : 4 échéances, chacune émise 30 jours avant son trimestre ;
   - **complément** quand le nombre de salariés actifs dépasse le plafond de l'offre : l'abonnement
     passe à l'offre supérieure et une facture de différence est émise au prorata des jours restants
     (arrondi à l'entier FCFA). En trimestriel, les échéances restantes sont recalculées à la place.
   - au renouvellement, l'offre est recalculée sur le nombre de salariés actifs du jour (une baisse
     ne s'applique qu'à ce moment-là).
4. **Contenu de la facture (PDF)** : identité d'OpenLab (raison sociale, adresse, RCCM, compte
   contribuable), client (raison sociale, adresse), numéro, date, période couverte, offre et nombre de
   salariés comptés, montant net en FCFA entiers, **mention fiscale paramétrable** (défaut : « TVA non
   applicable »), **coordonnées bancaires paramétrables** (banque, titulaire, RIB/IBAN, SWIFT), et la
   consigne « Indiquez la référence NX-AAAA-NNNN dans le libellé de votre virement ».
5. **Numérotation légale** : chronologique, continue, sans trou, par année (`NX-2027-0001`…). Une
   facture émise est **immuable** ; une erreur se corrige par un **avoir** numéroté à part
   (`AV-2027-0001`) qui l'annule, puis une nouvelle facture.
6. **Envoi et rappels par e-mail** (SMTP plateforme, jamais celui du tenant) : à l'émission, puis
   J-7 avant l'échéance, le jour J, J+7. Délais paramétrables.
7. **Lecture seule** à J+15 après l'échéance (paramétrable) et à la fin d'un essai non converti.
8. **Pointage du paiement** par le super_admin : liste des factures en attente (filtrable par
   référence et montant), bouton « Payé » avec date de réception, montant reçu et note. Paiement
   partiel accepté (la facture reste due jusqu'au solde). Le solde réglé lève la lecture seule
   immédiatement.
9. **Côté client** : une page « Abonnement et factures » pour l'admin du tenant : offre, période,
   salariés comptés, prochaine échéance, factures téléchargeables, coordonnées bancaires, état.
   Bandeau d'avertissement dans l'application à J-7, et bandeau permanent en lecture seule.
10. **Traçabilité** : chaque émission, envoi, avoir, pointage, changement d'offre et blocage est
    écrit au journal d'audit plateforme (`auditPlatform`).

## Non-objectifs (étape 1)

- Paiement en ligne, Mobile Money, prélèvement.
- Import ou rapprochement automatique de relevé bancaire.
- Facture groupée et remise des cabinets (étape 3) ; inscription en ligne (étape 2).
- TVA, multi-devise (FCFA uniquement — les pays de l'UEMOA utilisent aussi le XOF).
- Certification de la facture par la DGI (facture normalisée) : le pied de facture prévoit un champ
  libre pour reporter un numéro de certification si le comptable l'exige.

## Anti-objectifs (échec même si « ça marche »)

- **Couper l'accès aux données** : un client en impayé doit toujours pouvoir consulter et exporter
  ses données (bulletins, déclarations, exports). La lecture seule bloque les écritures, jamais les
  lectures ni les exports.
- **Facturer les tenants existants par surprise** : les tenants déjà en base (SOTRA, Cabinet
  Expertise, OpenLab, Woyaa, et tout client actuel) sont **exemptés** par défaut ; le super_admin
  active la facturation entreprise par entreprise.
- **Émettre une facture fausse en silence** : un montant nul ou un prix d'offre non renseigné
  n'émet rien et signale l'anomalie au super_admin (tableau de bord + e-mail).
- **Doubler une facture** : toutes les tâches sont idempotentes (une période = au plus une facture
  hors avoir).

## Contraintes

- Multi-tenant : toutes les tables de facturation vivent dans le schéma `platform` ; le super_admin
  n'accède toujours à aucune donnée RH — le comptage des salariés est un `COUNT(*)` des salariés
  actifs (`is_active = true AND deleted_at IS NULL`) du schéma du tenant, rien d'autre n'en sort.
- FCFA entiers partout (`integer`/`bigint`), jamais de décimales.
- PDF stockés en `bytea` (règle du projet), générés avec PDFKit comme les bulletins.
- Tâche quotidienne dans le worker BullMQ existant (même mécanique que `password-expiry-notice`,
  `platform-report`).
- Lecture seule appliquée côté API (source de vérité, OWASP A01) **et** signalée côté web.
- RBAC : pointage, avoirs, paramètres = `super_admin` ; page « Abonnement et factures » = `admin`
  du tenant uniquement.
- Les nouvelles routes entrent dans le balayage d'autorisation et le contrat UI↔API (tests garde-fous).

## Ce qui est réutilisé

| Besoin | Existant |
|---|---|
| Grille de prix éditable | `platform.plan_offers` + onglet « Offres publiques » (ajout de l'unité `per_year`) |
| Plafonds de tranche | `PLAN_OFFER_LIMITS` (shared) / `PLAN_DEFAULTS` (API) |
| Identité légale d'OpenLab | `platform_settings.legal_name`, `legal_address` (+ RCCM, compte contribuable, banque à ajouter) |
| Blocage d'un tenant | hook `onRequest` hors-ligne de `app.ts` + cache `offline-status.service.ts` (à étendre d'un état « lecture seule ») |
| PDF | PDFKit (`payslip-pdf.ts`, `hr-document-pdf.ts`) |
| E-mail | `services/email.ts` (transporteur plateforme) |
| Tâches planifiées | `apps/worker` (BullMQ, files répétables) |
| Durée d'essai | `platform_settings.default_trial_days` (30) + `tenants.trial_ends_at` |

## Lecture seule — comportement attendu

- Requêtes `GET`/`HEAD` : autorisées. Exports et téléchargements (y compris s'ils sont en `POST`,
  ex. génération d'un export) : autorisés — liste blanche explicite.
- Autres méthodes : refusées en `402 { billingLocked: true, message }` ; les routes d'auth, la page
  « Abonnement et factures » et le téléchargement des factures restent ouverts.
- Le web affiche un bandeau rouge permanent (« Compte en lecture seule — facture NX-… impayée »,
  lien vers la page factures) et intercepte le `402` par un message clair au lieu d'une erreur.
- Distinct du « hors ligne » existant (503, tout bloqué) : les deux coexistent, le hors-ligne prime.

## Offre Entreprise : paliers au-delà de 150 salariés (décision de l'utilisateur)

L'offre Entreprise n'a pas un prix unique : elle est découpée en **paliers à prix annuel fixe**,
par défaut **151–500, 501–1 000, plus de 1 000** salariés. Bornes et prix sont éditables par le
super_admin dans l'onglet « Offres publiques » (ajout, suppression, modification de palier ;
contrôle : paliers contigus, sans chevauchement, le premier commence à 151, le dernier est ouvert).
Le passage d'un palier à l'autre suit exactement la règle d'un changement d'offre (complément au
prorata, reclassement à la baisse seulement au renouvellement). La page d'accueil affiche
« à partir de » le prix du premier palier. Un devis particulier reste possible : le super_admin peut
fixer un **prix négocié** sur un abonnement, qui prime sur la grille (et suspend le reclassement
automatique de cet abonnement).

## Précisions (revue de conception)

Choix du concepteur, marqués comme tels, sauf mention « décision de l'utilisateur ».

- **Unité de prix** *(choix du concepteur)* : `per_year` **remplace** `per_month` et
  `per_employee_month` (contrainte `CHECK` et type `PlanPriceUnit` mis à jour). Les prix de
  production sont vides (« Sur devis ») : aucune conversion de données. Le calcul de revenu du
  tableau de bord plateforme devient « revenu annuel facturé » (somme des factures de l'année) ;
  l'estimation mensuelle `estimatedMrr` = revenu annuel des abonnements actifs ÷ 12.
- **Plafond de salariés** *(constat)* : `max_employees` n'est appliqué nulle part à la création
  d'un salarié ; le dépassement est donc possible et c'est la tâche quotidienne qui le détecte.
- **Comptage** *(choix du concepteur)* : tâche quotidienne, `COUNT(*)` des salariés
  actifs (`is_active = true AND deleted_at IS NULL`) ; pas de déclenchement à la création.
- **Secteur public** *(choix du concepteur)* : pas d'échelle automatique ; prix fixe de l'offre,
  jamais de complément ni de reclassement automatique ; au-delà de 500 salariés, alerte au super_admin.
- **Complément au prorata** *(choix du concepteur)* : base = jours restants jusqu'à la date
  anniversaire. Exemple annuel : Starter 300 000, Business 900 000, passage le jour 146 d'une année
  de 365 jours → 219 jours restants → (900 000 − 300 000) × 219 / 365 = **360 000 FCFA**. En
  trimestriel : le trimestre en cours reçoit un complément calculé de même sur ses jours restants
  (différence des quarts majorés), les trimestres suivants sont émis au nouveau prix.
- **Fin d'essai** *(choix du concepteur, dans le cadre validé)* : à l'étape 1, l'essai d'un client
  dont la facturation est active se convertit automatiquement ; la facture de la première année est
  émise 15 jours avant `trial_ends_at`, sur l'offre correspondant au nombre de salariés actifs ce
  jour-là, période démarrant à `trial_ends_at`, échéance = `trial_ends_at`. Sans paiement, la lecture
  seule s'applique **dès la fin de l'essai** (décision de l'utilisateur : « à l'échéance sans
  paiement, lecture seule »), sans le délai de 15 jours des renouvellements.
- **Lecture seule** *(choix du concepteur)* : liste blanche des `POST` qui ne sont que des lectures
  (recherche, assistant IA, génération d'exports et de rapports) en plus des `GET`. Le cache de
  statut existant (≤ 30 s par instance) suffit : le pointage invalide le cache de l'instance qui le
  reçoit, les autres suivent en 30 s au plus.
- **Activation d'un tenant exempté** *(choix du concepteur)* : période démarrant le jour de
  l'activation, jamais rétroactive. Le tenant `tenant_openlab_consulting` et les tenants de
  démonstration restent exemptés en permanence (drapeau, modifiable).
- **Numérotation** *(choix du concepteur)* : l'année du numéro est celle de **l'émission** ; les
  avoirs ont leur propre séquence annuelle.
- **Paiements partiels** *(choix du concepteur)* : la facture reste due — rappels et lecture seule
  continuent jusqu'au solde. Un trop-perçu est enregistré et signalé au super_admin, sans report
  automatique.
- **Destinataire** *(choix du concepteur)* : e-mail de facturation de l'abonnement, à défaut celui de
  l'admin du tenant ; sans aucun des deux, alerte au super_admin et rien n'est envoyé.

## Laissé au constructeur

- Noms exacts des tables et colonnes (ex. `platform.subscriptions`, `platform.invoices`,
  `platform.invoice_payments`, compteur de numérotation par année verrouillé en transaction).
- Mise en page du PDF (sobre, aux couleurs NexusRH) et rédaction des e-mails (français).
- Liste blanche précise des routes d'export autorisées en lecture seule.
- Valeur par défaut de la majoration trimestrielle (proposition : 5 %).
