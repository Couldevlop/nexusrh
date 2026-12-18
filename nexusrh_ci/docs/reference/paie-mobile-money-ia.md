# Moteur de paie CI, Mobile Money, Assistant IA — détail

> Référence détaillée. Chargée à la demande depuis `nexusrh_ci/CLAUDE.md`.
> Les valeurs légales chiffrées (const `CI_LEGAL_CONSTANTS_2024`) restent dans le cœur `CLAUDE.md`.

---

## CONFORMITÉ IVOIRIENNE — DÉTAIL EXPLICATIF

### CNPS — Caisse Nationale de Prévoyance Sociale

```
Branche                       Part salariale   Part patronale   Plafond/mois
──────────────────────────────────────────────────────────────────────────────
Retraite                          6,30 %           7,70 %       3 375 000 FCFA
Prestations familiales + Mat.      0,00 %           5,75 %          75 000 FCFA
  dont Allocations familiales      0,00 %           5,00 %
  dont Assurance maternité         0,00 %           0,75 %
Accidents du travail (AT)         0,00 %         2,00–5,00 %        75 000 FCFA

PLAFOND MENSUEL AT/PF/Maternité : 75 000 FCFA (900 000 FCFA/an) — = SMIG
PLAFOND MENSUEL RETRAITE        : 3 375 000 FCFA — 45 × SMIG
  En vigueur au 01/01/2023 (communiqué CNPS « Nouveau plafond des cotisations
  sociales », décret n° 2022-986). Anciens plafonds (avant 2023) : 70 000 / 1 647 315.

CMU (Couverture Maladie Universelle, loi n° 2014-131) — hors bases CNPS et ITS
  1 000 FCFA / mois / bénéficiaire : salarié + conjoint SANS EMPLOI (salarié marié, case
  « Conjoint sans emploi » cochée ; non renseignée = non compté, signalé « à vérifier »)
  + enfants de moins de 21 ans couverts (loi n° 2014-131 ; CLEISS 2025).
  Jusqu'au 6e enfant : 500 F salarié (ligne 2200) + 500 F employeur (ligne 3400).
  Enfants au-delà du 6e : 1 000 F entièrement à la charge du salarié (ligne 2200).
  Fiche salarié : cmu_spouse_covered (nullable : oui / non / non renseigné), cmu_children_covered
  (vide = nombre d'enfants à charge).

Taux AT par secteur :
  Commerce, services, tertiaire   : 2,00 %
  BTP, transports                 : 3,00 %
  Industrie, manufacture          : 4,00 %
  Extraction, mines               : 5,00 %

Date limite déclaration e-CNPS : avant le 15 du mois M+1
```

### ITS — Impôt sur les Traitements et Salaires (réforme 2024)

```
Ordonnance n° 2023-719 du 13/09/2023, en vigueur au 01/01/2024.
L'ITS remplace les anciens IS, CN et IGR. Il s'applique sur 100 % du
revenu brut imposable : AUCUN abattement forfaitaire (l'ancien 15 % est
supprimé) et les cotisations CNPS salariales ne sont PAS déduites.

Barème progressif (tranches mensuelles en FCFA) :

Tranche mensuelle              Taux
──────────────────────────────────────
0 – 75 000                      0 %
75 001 – 240 000               16 %
240 001 – 800 000              21 %
800 001 – 2 400 000            24 %
2 400 001 – 8 000 000          28 %
> 8 000 000                    32 %

Réduction d'impôt pour charges de famille (RICF), imputée sur l'impôt brut :
  Parts   1   1,5    2      2,5    3      3,5    4      4,5    5
  RICF    0   5 500  11 000 16 500 22 000 27 500 33 000 38 500 44 000  (FCFA/mois)
  (5 500 FCFA par demi-part au-delà de 1 part, plafond 5 parts)

Nombre de parts :
  Célibataire / divorcé / veuf sans enfant          : 1
  Marié                                              : 2 (+ 0,5 par enfant à charge)
  Célibataire / divorcé / veuf avec ≥ 1 enfant      : 1,5 + 0,5 par enfant
  Plafond                                            : 5 parts

Exemples (célibataire, 0 enfant) :
  brut 200 000    → (200 000 − 75 000) × 16 %                 =  20 000
  brut 450 000    → 26 400 + (450 000 − 240 000) × 21 %       =  70 500
  brut 1 500 000  → 26 400 + 117 600 + (1 500 000 − 800 000) × 24 % = 312 000
```

### Autres obligations légales CI

```
SMIG mensuel                   : 75 000 FCFA (pack CIV-2024, depuis le 01/01/2023)
Congés annuels                 : 2,2 jours ouvrables / mois travaillé (CT art. 25.1)
Heures supplémentaires         :
  (décret n° 2024-898 du 16/10/2024, art. 25 — abroge le décret n° 96-203, mêmes taux)
  41e à 46e heure / semaine    : +15 %   (1400 HEURES_SUPP_NORM)
  Au-delà de la 46e heure      : +50 %   (1450 HEURES_SUPP_47)
  Heures de nuit               : +75 %   (1500 HEURES_SUPP_NUIT)
  Dimanche / férié de jour     : +75 %   (1520 HEURES_SUPP_DIM)
  Dimanche / férié de nuit     : +100 %  (1550 HEURES_SUPP_FERIE)
  Les montants sont saisis par la RH ; les libellés du bulletin sont dérivés du pack.
Période d'essai (CT art. 14) :
  Employé                      : 15 jours
  Cadre                        : 1 mois
Préavis (décret n° 96-200 du 7/03/1996, art. 18.4 CT / art. 34 CCI ;
         source de vérité = terminationRules du pack CIV-2024) :
  Catégories 1–5 payées au mois (cas par défaut) :
    ancienneté ≤ 6 ans         : 1 mois
    ancienneté ≤ 11 ans        : 2 mois
    ancienneté ≤ 16 ans        : 3 mois
    ancienneté > 16 ans        : 4 mois
  Catégories 1–5 non mensualisées (payées à l'heure, au jour, à la semaine
  ou à la quinzaine) :
    ancienneté ≤ 6 mois        : 8 jours
    ancienneté ≤ 1 an          : 15 jours
    au-delà                    : comme les mensualisés (1 / 2 / 3 / 4 mois)
  6e catégorie et au-delà (maîtrise, cadres) :
    ancienneté ≤ 16 ans        : 3 mois
    ancienneté > 16 ans        : 4 mois
Maternité                      : 14 semaines (6 avant + 8 après)
Paternité                      : 10 jours
Deuil familial                 : 3 jours (parents, conjoint, enfant)

DISA (Déclaration Individuelle Salaires Annuels) :
  Base légale  : Loi 99-477 du 2 août 1999
  Fréquence    : Annuelle (clôture janvier de l'année N+1)
  Contenu      : NNI, nom, prénom, salaire annuel brut, cotisations, ITS
  Dépôt        : CNPS + DGI
  Sanction     : Amende + intérêts de retard
```

---

## MOTEUR DE PAIE CI — LOGIQUE COMPLÈTE

```
PayrollEngineCi.calculate(ctx) :

ÉTAPE 1 — buildVariables()
  BRUT_MENSUEL = salaire brut mensuel contractuel (FCFA)
  BRUT_PRORATA = BRUT_MENSUEL * (jours_travaillés / jours_ouvrables_mois)
  SMIG = 75_000 FCFA  (vérification plancher)
  PLAFOND_CNPS_AT_PF = 75_000 FCFA / mois        (depuis le 01/01/2023)
  PLAFOND_CNPS_RETRAITE = 3_375_000 FCFA / mois  (depuis le 01/01/2023)
  ELEMENTS_SOUMIS = primes (ancienneté, rendement), heures supp., ICP,
                    gratifications, avantages en nature, excédent de la prime
                    de transport au-delà de 30 000 F (Abidjan) / 24 000 F
                    (Bouaké) / 20 000 F (autres villes)
                    — CGI art. 116 al. 10 ; arrêté n° 2020-012/MEPS/CAB
                    — traitement paramétrable par rubrique (pack ou tenant)
  BASE_AT_PF = min(BRUT_PRORATA + ELEMENTS_SOUMIS, PLAFOND_CNPS_AT_PF)
  BASE_RETRAITE = min(BRUT_PRORATA + ELEMENTS_SOUMIS, PLAFOND_CNPS_RETRAITE)
  Hors bases : remboursements de frais (ligne 6000), indemnité de licenciement
  dans la limite légale, indemnités maternité et accident du travail.

ÉTAPE 2 — Calcul cotisations CNPS
  cotisation_retraite_sal  = BASE_RETRAITE × 0.063
  cotisation_retraite_pat  = BASE_RETRAITE × 0.077
  cotisation_pf_mat_pat    = BASE_AT_PF × 0.0575
  cotisation_at_pat        = BASE_AT_PF × taux_at_secteur  (2-5%)
  total_cotisations_sal    = cotisation_retraite_sal
  total_cotisations_pat    = cotisation_retraite_pat + cotisation_pf_mat_pat + cotisation_at_pat
  cmu (hors CNPS)          = partagés = 1 + (marié ET conjoint_sans_emploi) + min(enfants_couverts, 6)
                             cmu_pat = partagés × 500 ; cmu_sal = partagés × 500 + 1 000 × enfants au-delà du 6e
                             net −= cmu_sal ; coût employeur += cmu_pat

ÉTAPE 3 — Calcul ITS (réforme 2024)
  brut_imposable           = BRUT_PRORATA + ELEMENTS_SOUMIS (+ indemnité
                             maladie) — 100 %, sans abattement,
                             cotisations CNPS salariales NON déduites
  its_brut                 = appliquer_bareme_ITS(brut_imposable)   [0/16/21/24/28/32 %]
  parts                    = nombre_de_parts(statut_marital, nb_enfants)  [plafond 5]
  ricf                     = 5 500 × (parts − 1) / 0,5             [0 → 44 000]
  ITS                      = max(0, its_brut - ricf)

ÉTAPE 4 — computeTotals()
  salaire_brut             = BRUT_PRORATA + primes + heures_supp + autres_gains
  total_retenues_sal       = total_cotisations_sal + ITS (+ avance, mutuelle,
                             avantage en nature repris en retenue)
  salaire_net              = salaire_brut - total_retenues_sal
  cout_employeur           = salaire_brut + total_cotisations_pat
  VÉRIFICATION             : salaire_net >= SMIG (75 000 FCFA) si temps plein

ÉTAPE 5 — Génération bulletin PDF
  Mentions légales CI obligatoires :
    - Numéro CNPS employeur | Numéro NNI salarié
    - Période de paie | Date de paiement
    - Toutes les rubriques détaillées (gains + retenues)
    - Net à payer en FCFA + mode de paiement (virement / Mobile Money)
    - Cumuls annuels salaire brut / cotisations / ITS
```

### Rubriques de paie CI préconfigurées

```
Code   Libellé                           Type              Formule/Taux
────────────────────────────────────────────────────────────────────────────────
1000   Salaire de base                   earning            BRUT_MENSUEL
1100   Prime d'ancienneté                earning            VAR:PRIME_ANCIENNETE
1200   Prime de rendement                earning            VAR:PRIME_RENDEMENT
1300   Prime de transport                earning            VAR:PRIME_TRANSPORT
1400   Heures supp. +15 % (41e–46e h)    earning            VAR:HEURES_SUPP_NORM
1450   Heures supp. +50 % (> 46e h)      earning            VAR:HEURES_SUPP_47
1500   Heures supp. de nuit (+75 %)      earning            VAR:HEURES_SUPP_NUIT
1520   Heures supp. dim./férié jour +75% earning            VAR:HEURES_SUPP_DIM
1550   Heures supp. dim./férié nuit +100% earning           VAR:HEURES_SUPP_FERIE
1600   Indemnité de congés payés         earning            VAR:ICP
2000   CNPS Retraite (salarié 6,3%)      employee_contrib   BASE_RETRAITE * 0.063
2100   ITS (Impôt Traitements Salaires)  employee_contrib   ITS
3000   CNPS Retraite (patronal 7,7%)     employer_contrib   BASE_RETRAITE * 0.077
3100   CNPS Prestations familiales 5%    employer_contrib   BASE_AT_PF * 0.050
3200   CNPS Assurance maternité 0,75%    employer_contrib   BASE_AT_PF * 0.0075
3300   CNPS Accidents du travail         employer_contrib   BASE_AT_PF * taux_at
2200   CMU — part salarié                employee_contrib   500 × partagés + 1 000 × enfants > 6
3400   CMU — part employeur              employer_contrib   500 × partagés
4000   Mutuelle/Assurance santé sal.     employee_contrib   VAR:MUTUELLE_SAL
4100   Mutuelle/Assurance santé pat.     employer_contrib   VAR:MUTUELLE_PAT
5000   Avance sur salaire                deduction          VAR:AVANCE
5100   Retenue absence non justifiée     deduction          VAR:RETENUE_ABSENCE
```

---

## MOBILE MONEY — INTÉGRATION CI

```
Opérateurs supportés :
  Wave          : API REST · /transfer · numéro +225 XXXXXXXX
  MTN MoMo      : USSD *133*166# (pour initiation) + API REST API
  Orange Money  : #144*453# + API Orange Money CI
  COFINA        : API REST partenaire (mode de paiement côté employé)
  CinetPay      : agrégateur — un seul contrat pour les trois opérateurs

  Configuration PAR TENANT : table mobile_money_config (secrets chiffrés) + onglet Settings.
  Les webhooks entrants sont authentifiés par HMAC (WAVE_WEBHOOK_SECRET,
  MTN_MOMO_WEBHOOK_SECRET, ORANGE_MONEY_WEBHOOK_SECRET) ; sans secret, pas de confiance.
  Les appels sortants utilisent `redirect: 'error'` (anti-SSRF par redirection).

Table mobile_money_payments :
  id | tenantId | employeeId | amount (FCFA) | currency='XOF'
  provider: wave|mtn_momo|orange_money|cofina|bank_transfer
  phoneNumber | reference | status: pending|success|failed|cancelled
  initiatedAt | confirmedAt | createdAt

Flux de paiement salaire :
  1. Clôture paie → génère les ordres de virement (table mobile_money_payments)
  2. Admin valide la campagne de paiement
  3. API Mobile Money déclenche les transferts (bulk)
  4. Callback webhook → mise à jour status
  5. En cas d'échec d'un virement, une notification interne (dans l'application) est
     créée pour les admins et RH (`notifyAdminsMmFailure`). Aucun SMS ni message
     WhatsApp n'est envoyé au salarié : aucun envoi de ce type n'existe dans le code.
  6. Bulletin PDF marqué "payé" avec référence de transaction

Note : En mode offline/réseau limité, la liste des paiements est mise en cache
et synchronisée dès la reconnexion (PWA + Service Worker).
```

---

## ASSISTANT IA — LOGIQUE CALIBRÉE CI

### Fournisseurs — trois, pas un

`selectChatProvider` (`apps/api/src/services/ai-credentials.service.ts`) choisit dans cet ordre
**exact** :

1. le fournisseur **préféré** (`preferredProvider`) s'il a une clé — `mistral` puis `claude` ;
2. sinon **Mistral** si une clé Mistral existe ;
3. sinon **Claude** si une clé Claude existe ;
4. sinon le **modèle local** (API compatible OpenAI, `AI_LOCAL_API_URL`) ;
5. sinon `null` — l'IA est indisponible.

⚠ Hors préférence explicite, **Mistral passe avant Claude**. La clé et le modèle sont
configurables **par tenant** (chiffrés en base) ; les variables d'environnement ne servent que de
repli plateforme. Le modèle local ne passe **jamais** devant une clé qui fonctionne.

Le modèle auto-hébergé n'est pas présenté comme un service équivalent : il tourne chez
l'exploitant, sans quota externe, et l'écran a le droit de le dire.

### Outils (tool use) — l'IA lit les données du tenant

`ai-tools.ts` expose des outils bornés par le rôle (`buildToolsForRole`) :
`get_payroll_status`, `count_absences_today`, `get_pending_requests`, `get_headcount`,
`get_employees_at_risk`, `get_recruitment_pipeline`. L'exécution est **côté serveur**
(`executeAiTool`), dans le périmètre RH du demandeur (`apps/api/src/utils/hr-scope.ts`), avec masquage des données
sensibles.

Le masquage suit partout la même forme : `isMasked(await requestSensitiveCtx(request))`.
`requestSensitiveCtx` **construit le contexte**, `isMasked` **décide** — au point de lecture.
Garder cette séparation : déplacer la décision dans la construction du contexte la rendrait
invisible sur les chemins qui lisent sans la demander.

### Diffusion (SSE)

Trois précautions, toutes dans `ai.routes.ts`, et toutes nées d'une coupure réelle :

1. **`X-Accel-Buffering: no`** dans les en-têtes — sans quoi nginx accumule le flux et la
   réponse n'arrive qu'une fois le modèle terminé.
2. **Un commentaire SSE écrit tout de suite** (`: ouverture du flux`). `writeHead` n'écrit
   **rien** sur la socket : en Node les en-têtes ne partent qu'au premier `write`. Tant que le
   modèle n'a pas produit son premier mot, la passerelle ne voit aucun octet et coupe en 504.
   Ce n'est pas une ligne `data:` : l'écran l'ignore, et une bascule de fournisseur reste
   possible après lui.
3. **Un signe de vie toutes les 10 s** (`: en cours`). Le délai de la passerelle s'applique
   **entre deux lectures**, pas seulement au premier octet. Le minuteur est `unref()` : un
   minuteur qui survit à la requête écrirait sur un flux clos.

> Une bascule de fournisseur n'est honnête que tant que **rien** n'est parti au navigateur
> (`texteEmis`). Après le premier mot, rejouer la requête collerait deux réponses bout à bout.

```
streamChat(messages, context) : SSE (Claude, Mistral ou modèle local)
  System prompt CI :
    "Tu es un expert RH et droit social ivoirien. Tu connais parfaitement le Code du Travail
     de Côte d'Ivoire, la réglementation CNPS 2024, les barèmes ITS/DGI, le droit OHADA.
     Tu réponds TOUJOURS en français. Tu cites les articles du Code du Travail CI, les
     circulaires CNPS et les textes DGI pertinents. Tes réponses sont adaptées au contexte
     ivoirien (SMIG 75 000 FCFA, FCFA comme devise, Mobile Money, FDFP…).
     Contexte tenant : {name} · {ville} · {secteur} · CCN applicable : {convention}"

Exemples de questions CI :
  "Combien de jours de congés pour 8 mois de travail ?" → 17,6 jours ouvrables (8 × 2,2)
  "Quel est le taux AT pour une entreprise BTP ?" → 3 %
  "Comment calculer la DISA ?" → guide pas à pas
  "Notre salarié a été absent 5 jours. Impact sur la CNPS ?" → calcul prorata

generateHRDocument(type, data) — Types CI :
  cdi_ci | cdd_ci | contrat_apprentissage | contrat_stage | avenant
  lettre_embauche | avertissement | mise_en_demeure | lettre_licenciement
  rupture_conventionnelle_ci | certificat_travail | attestation_emploi
  attestation_cnps_employeur | reçu_solde_tout_compte

analyzeRetentionRisk(data) — calibré CI :
  Facteurs CI : ancienneté < 18 mois | salaire = SMIG depuis > 6 mois
  | absences maladie > 5j/trimestre | aucune formation depuis > 12 mois
  | score engagement < 3/5 | retard de paiement salaire
  Output : { score, risk: low|medium|high, factors[], recommendations[] }
```
