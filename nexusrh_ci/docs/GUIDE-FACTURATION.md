# Guide d'exploitation — Facturation des abonnements

> Public : **super_admin** de la plateforme (équipe OpenLab Consulting).
> Règles détaillées : `docs/reference/specs-fonctionnelles.md` § Facturation des abonnements.
> Conception : `docs/superpowers/specs/2026-12-17-facturation-abonnements-design.md`.

Le système calcule, émet, envoie et relance les factures. Le geste quotidien du super_admin est un seul :
**pointer les virements reçus**. Tout le reste (activation, prix, corrections) est occasionnel.

Tarification **annuelle, payée avant la consommation** : chaque facture est émise avant la période qu'elle couvre et
son échéance est le premier jour de cette période. Montants en **FCFA entiers**, **sans TVA** (mention « TVA non applicable » par défaut, modifiable),
paiement **par virement bancaire uniquement**.

---

## 1. Avant la première facture : les réglages

Menu **Facturation** (`/platform/billing`), onglet **Paramètres** :

| Bloc | Champs | Pourquoi |
|---|---|---|
| Identité de l'éditeur | RCCM, compte contribuable (NCC) | imprimés en tête de chaque facture PDF |
| Coordonnées bancaires | banque, titulaire du compte, RIB, IBAN, SWIFT/BIC | affichées au client sur la facture et dans son espace |
| Mentions | mention fiscale (défaut « TVA non applicable »), note de certification | pied de facture |
| Délais et majoration | voir ci-dessous | calendrier de toutes les factures |

Valeurs par défaut des délais (toutes modifiables, entiers) :

| Réglage | Défaut |
|---|---|
| Émission (jours avant l'échéance) | 30 |
| Émission fin d'essai (jours avant) | 15 |
| Rappel avant l'échéance (jours) | 7 |
| Rappel après l'échéance (jours) | 7 |
| Délai avant lecture seule (jours) | 15 |
| Majoration trimestrielle (%) | 5 |

**Les prix** se règlent dans **Paramètres plateforme → Offres publiques** : prix **annuel** de Starter
(≤ 30 salariés), Business (≤ 150), Secteur public, et des **paliers Entreprise** (151–500, 501–1 000,
1 001 et plus — bornes éditables). Un prix vide s'affiche « Sur devis » sur la page d'accueil et
**bloque l'émission** : aucune facture n'est produite, une alerte « Prix manquant » est levée.

> Tant qu'un abonnement Entreprise facturé est actif ou verrouillé, le **nombre** et les **bornes**
> des paliers sont figés (refus `409`) ; leurs **prix** restent modifiables.

---

## 2. Activer la facturation d'un client

Onglet **Abonnements** → **Modifier** sur la ligne du client :

- **Facturation active** : cochée pour facturer. Les tenants existants avant la mise en service et ceux
  créés par un cabinet de recrutement sont **exemptés** (case décochée) ; ceux créés par le super_admin
  la reçoivent cochée.
- **E-mail de facturation** : destinataire des factures et rappels (à défaut, un administrateur actif du tenant).
- **Cycle** : annuel, ou trimestriel (4 échéances, majoration appliquée).
- **Prix négocié (FCFA/an)** : prime sur la grille pour ce client.
- **Secteur public** : offre attribuée à la main, jamais reclassée automatiquement.

Puis :

- **Client en essai** : rien à faire. La première facture part toute seule 15 jours avant la fin d'essai,
  échéance = fin d'essai.
- **Client payant (hors essai)** : cliquer **Activer et émettre la première facture**. La période démarre
  le jour de l'activation (jamais rétroactive), échéance = jour + délai de grâce. Tant que ce bouton n'est pas
  utilisé, l'abonnement reste « En attente d'activation » et l'alerte **Abonnement à activer** apparaît.
- **Essai déjà échu** (prix saisi ou facturation cochée après la fin d'essai) : la première facture démarre
  le jour même, échéance = jour + délai de grâce. Elle n'est jamais antidatée et le client n'est pas
  verrouillé au premier passage.

L'offre est déduite chaque jour du nombre de **salariés actifs** du client (fiches actives et non
supprimées). Un dépassement de tranche produit une facture **complémentaire** au prorata des jours
restants ; un reclassement à la baisse n'intervient qu'au renouvellement.

---

## 3. Le quotidien : pointer les virements

Onglet **Factures**, filtre **En attente** (recherche par référence ou montant) :

1. Retrouver la facture par la **référence `NX-AAAA-NNNN`** portée dans le libellé du virement.
2. **Payé** → saisir le **montant reçu**, la **date de réception** et une note éventuelle.
3. Un paiement partiel est accepté : la facture reste « En attente » jusqu'au solde. Un trop-perçu lève une
   alerte **Trop-perçu**.

Le pointage du solde **lève la lecture seule** du client (le statut est mis en cache 30 s au plus par instance).

---

## 4. Ce que le système fait seul (job `billing-daily`, 06:00 heure d'Abidjan)

- Émission : 30 j avant l'échéance (renouvellement, trimestrialité), 15 j avant la fin d'essai ; numéros
  `NX-AAAA-NNNN` continus, sans trou (avoirs `AV-AAAA-NNNN`).
- Rappels e-mail : à l'émission, puis J-7, J, J+7. Jamais deux fois le même.
- **Lecture seule** : à l'échéance + 15 j (dès l'échéance pour la première facture d'un essai).
- Récapitulatif quotidien des alertes ouvertes envoyé aux super_admin.

Le job est **idempotent** : le relancer ne duplique ni facture ni e-mail. Heure modifiable par
`BILLING_DAILY_CRON` (worker).

### Ce que voit un client en lecture seule

- Toute écriture est refusée (`402`) ; il garde la **consultation** et les **exports** (bulletins, états),
  et peut encore **générer la DISA et la déclaration e-CNPS** (obligations légales).
- Un bandeau rouge s'affiche pour tous ses utilisateurs ; seul son administrateur a le lien vers ses factures.
- Les sessions d'un cabinet de recrutement sur ce client se ferment normalement.

---

## 5. Corriger une facture

| Situation | Geste |
|---|---|
| Montant ou offre erronés | **Avoir** sur la facture (irréversible, refusé si un paiement est déjà pointé), puis **Réémettre la facture** sur l'abonnement |
| Avoir sur un renouvellement ou une trimestrialité | le job en réémet une **le lendemain** ; pour arrêter, **désactiver la facturation** |
| Client à débloquer sans paiement | avoir sur la facture impayée, ou désactivation de la facturation de l'abonnement |
| Arrêt définitif d'un client | **désactiver sa facturation** puis le mettre hors ligne |

> **Supprimer un tenant qui a des factures est refusé** (`409`) : ce sont des pièces comptables à
> conserver. Désactiver et mettre hors ligne à la place.

---

## 6. Les alertes (onglet **Alertes**)

| Alerte | Cause | Résolution |
|---|---|---|
| Prix manquant | offre ou palier sans prix | renseigner le prix (Offres publiques) ou un prix négocié |
| Montant nul | calcul à 0 FCFA, aucune facture émise | vérifier prix et prix négocié |
| Aucun destinataire | ni e-mail de facturation ni administrateur actif : rien n'a été envoyé | saisir l'e-mail de facturation |
| Secteur public au-delà du plafond | plus de 500 salariés actifs | renégocier, ajuster le prix |
| Trop-perçu | paiements supérieurs au montant | rembourser ou imputer, puis **Résolu** |
| Abonnement à activer | facturation active, client hors essai, jamais activé | **Activer et émettre la première facture** |

Une seule alerte ouverte par client et par type. **Résolu** la ferme ; elle est relevée au passage suivant
si la cause persiste.

---

## 7. Règles à connaître

- **Tenants suspendus** : toujours facturés et relancés (le statut du tenant ne sert qu'à l'essai).
- **Trimestrialités 2 à 4** : valorisées au prix de la grille **du jour de leur émission**.
- Toute action (émission, envoi, avoir, pointage, changement d'offre, verrouillage, déverrouillage) est
  tracée dans l'audit plateforme.
- Le super_admin ne voit **aucune donnée RH** : seul le nombre de salariés actifs sort du tenant.
