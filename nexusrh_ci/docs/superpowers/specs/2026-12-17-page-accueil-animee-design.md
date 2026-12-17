# Page d'accueil animée pour le lancement — conception

Date : 17/12/2026 · Statut : en attente d'approbation · Périmètre : `apps/web` (page publique) + `apps/api` (offres publiques)

## 1. Intention

NexusRH se lance commercialement. La page d'accueil publique (`apps/web/src/pages/public/HomePage.tsx`) doit
convaincre des visiteurs qui ne connaissent pas encore le produit et les amener à **demander une démo ou un devis**.
Aujourd'hui la page décrit le produit (cartes statiques) ; elle doit le **montrer en action**, à la manière des
pages produit animées de concurrents locaux (référence citée par l'utilisateur : dc-knowing.com, dont on reprend
les *procédés* — visite guidée au défilement, mini-interfaces animées, menu « Modules » — jamais le texte ni le visuel).

Deux messages doivent passer :
1. **NexusRH couvre toute la vie RH** d'une entreprise, de l'embauche au départ, autour d'un dossier unique.
2. **NexusRH règle les points brûlants des RH ivoiriennes** : paie fausse, échéances ratées, questions de congés,
   jour de paie pénible, avalanche de CV, solde de tout compte contesté.

## 2. Référence visuelle validée

Les maquettes HTML validées par l'utilisateur le 17/12/2026 sont la **référence de comportement et de rendu** :

- `page-complete-v4.html` — page assemblée (référence principale)
- sources par lot : `animations-v1.html`, `cycle-vie-v2.html`, `points-brulants-v3.html`

Elles sont aujourd'hui dans `D:/OPENLAB/nexusrh/.superpowers/brainstorm/2153-1797471736/content/`, hors dépôt (la
racine `nexusrh/` n'est pas versionnée) : elles sont **copiées** dans
`nexusrh_ci/docs/superpowers/specs/assets/2026-12-17-page-accueil/` dans le même commit que ce document.
Durées, couleurs, ordres d'apparition et textes français s'y lisent directement.

## 3. Objectifs, non-objectifs, anti-objectifs

**Objectifs**
- Réécrire en composants React les blocs animés validés et les insérer dans `HomePage.tsx`, dans l'ordre du § 4.
- Ajouter une section **Offres** dont les prix sont **administrables par le super_admin** sans redéploiement.
- Garder ce que la page fait bien : pré-rendu SEO, FR/EN, accessibilité, JSON-LD, FAQ, formulaire de démo.

**Non-objectifs**
- Mur de logos clients : **exclu** tant qu'aucun client réel n'a donné son accord (les tenants seedés sont des
  démos ; les présenter comme clients serait trompeur). À ajouter plus tard, hors de ce lot.
- Calculateur de prix au nombre de salariés : exclu (pas de grille publique).
- Refonte du haut de page (accroche + vidéo) et du contenu des sections conservées : inchangés.

**Anti-objectifs** (échec même si « ça marche »)
- Contenu invisible sans JavaScript ou absent du HTML pré-rendu : le référencement régresse.
- Chiffre légal faux, ou non vérifié par un test contre le pack législatif (voir § 6).
- Animation qui bloque le défilement, provoque un saut de mise en page ou ignore `prefers-reduced-motion`.
- Faux témoignages, faux clients, fausses statistiques de marché.

## 4. Ordre de la page

| # | Bloc | Source maquette | Ancre |
|---|------|-----------------|-------|
| 1 | Barre collante + menu « Modules » déroulant (survol **et** focus clavier) | v4 en-tête | — |
| 2 | Haut de page actuel (accroche, vidéo, 4 chiffres) | existant | `#produit` |
| 3 | **Cycle de vie RH** : orbite autour de NexusRH | v2 | `#cycle` |
| 4 | **« Le 25 du mois »** : sans / avec NexusRH | v3-A | — |
| 5 | **Six cartes problème → solution** | v3-B | `#problemes` |
| 6 | **Trois raisons** en onglets auto-avançants + mini-interfaces | v1-1 | `#avantages` |
| 7 | **Visite guidée par module** au défilement (écran collant) | v1-2 | `#tour` |
| 8 | **Comparateur de bulletin** avant / après (poignée glissante) | v3-C | — |
| 9 | **Flux en direct** : schéma + journal | v1-3 | — |
| 10 | **Offres** (prix administrables, « Sur devis » par défaut) | v1-4 | `#offres` |
| 11 | Sections conservées, dans leur ordre actuel : signature double plafond, publics, conformité, déploiement, versement, multi-filiales, IA, sécurité, confiance, FAQ, démo | existant | existantes |

La grille statique « six domaines » fait doublon avec les blocs 3 et 7 : **son rendu** est retiré. Ses **données et
textes** (`HOME_DOMAINS`, clés i18n `domains.*` / `modules.*`) sont **conservés** : ils alimentent le JSON-LD
`featureList` (`prerender/entry.tsx`) et `llms-full.txt`, qui ne doivent pas régresser *(choix de l'assistant)*.

Ancres *(choix de l'assistant)* : le bloc 7 porte `id={HOME_ANCHORS.modules}` (= `modules`, valeur inchangée, pour que
la barre, le pied de page et `home-page.test.tsx` restent valides) ; la colonne « Ancre » du tableau donne le **nom
logique**. Les nouvelles ancres (`cycle`, `problemes`, `avantages`, `offres`) sont ajoutées à `HOME_ANCHORS` ; le menu
« Modules » pointe vers `HOME_ANCHORS.modules`. Les autres sections restent.

La barre actuelle de la page est **conservée et enrichie** du menu « Modules » (elle ne devient pas celle de la
maquette) ; ses liens existants restent.

## 5. Comportement des blocs (résumé ; le détail fait foi dans la maquette)

- **Cycle de vie (3)** — noyau central « NexusRH · Un seul dossier » avec ondes ; anneau intérieur de 9 étapes
  (Recrutement, Intégration, Contrat, Paie, Congés, Formation, Évaluation, Mobilité, Départ) parcouru par un salarié
  toutes les 4,2 s ; anneau extérieur de 15 modules transverses en rotation lente (60 s/tour), ceux de l'étape
  en cours s'allument. Carte latérale : texte, 3 points, modules utilisés, barre de progression, Précédent / Pause /
  Suivant, clic sur une étape. Pause au survol. Tuiles : 9 étapes · nombre de modules · « CI — Code du travail
  ivoirien intégré » (§ 6).
- **Le 25 du mois (4)** — bascule automatique (8 s chaos / 6,5 s calme) et interrupteur manuel. Chaos : tableur
  aux cellules erronées qui clignotent, 4 messages qui arrivent, compte à rebours CNPS J-2 → J-0, tampon
  « Majoration de retard ». Calme : 5 contrôles cochés, anneau 84 / 84, « prête ✓ ». Démarre à l'entrée dans l'écran.
- **Cartes (5)** — 6 cartes, micro-animation du problème au recto, retournement 3D vers la solution l'une après
  l'autre (2,6 s) ; survol, focus ou clic retourne manuellement et suspend l'automatisme.
- **Trois raisons (6)** — onglets auto-avançants (7 s, barre de progression), panneau animé : bulletin, échéances,
  habilitations. Clic = sélection manuelle.
- **Visite guidée (7)** — 4 étapes (Paie & CNPS, Absences & congés, Recrutement, Mobile Money) ; le texte défile,
  l'écran reste collant et change de scène ; pastilles qui surgissent ; points de navigation latéraux.
- **Comparateur (8)** — poignée glissante (souris, tactile, **clavier : flèches gauche/droite**) ; oscille seule
  tant que personne n'y a touché.
- **Flux (9)** — étincelle qui relie 4 nœuds (Absence → Paie → CNPS → Mobile Money) et journal qui s'alimente.
- **Offres (10)** — voir § 7.

**Règles transverses**
- Toute animation démarre quand le bloc entre dans l'écran et s'arrête (minuteries, `requestAnimationFrame`)
  quand il en sort ou que l'onglet est masqué.
- `prefers-reduced-motion: reduce` → état final statique lisible, aucune boucle, onglets et cartes manipulables.
- **Pré-rendu** : chaque bloc rend côté serveur un état statique complet et lisible (le texte de toutes les étapes,
  cartes et scènes est dans le HTML) ; l'animation ne fait que l'enrichir après hydratation. Aucun accès à `window`
  pendant le rendu (le hook `useReveal` existant de `HomePage.tsx` montre le patron).
- Accessibilité : contrôles réels (`button`, `role="tablist"`), focus visible, `aria-live="polite"` pour la carte du
  cycle, textes alternatifs ; rien d'essentiel transmis par la seule couleur.
- Mobile (< 900 px) : orbite réduite sans libellés d'anneau, visite guidée en empilement (scènes à la suite, sans
  écran collant), notifications du bloc 4 masquées.

## 6. Contenus et chiffres

- **Langues** : tout texte visible passe par i18n, namespace `home` (`apps/web/src/i18n/locales/{fr,en}/home.json`),
  FR **et** EN. Le test `home-i18n.test.ts` (parité des clés) reste vert. Le français de la maquette fait foi ;
  l'anglais est à rédiger.
- **Chiffres légaux** : même mécanisme que la section « signature » existante. Les valeurs vivent en constantes
  dans `home-content.ts` (comme `PROOF_CNPS`), et `seo/seo-content.test.ts` les compare au pack `CIV-2024` de l'API :
  un pack modifié sans report fait échouer la CI. Nouvelles constantes à vérifier ainsi :
  - bulletin d'exemple (blocs 6 et 8) : brut 450 000, célibataire 1 part, CNPS retraite 6,3 % = 28 350,
    ITS 70 500 (barème 2024 − RICF), CMU part salarié 500, **net 350 650** ;
  - côté « avant » (bloc 8) : l'erreur montrée est la **confusion des deux plafonds** (piège n° 1 de la paie CI) —
    l'ancien plafond **AT/PF** de 70 000 appliqué à la cotisation **retraite** : 70 000 × 6,3 % = 4 410 au lieu de
    28 350 ; et l'abattement ITS de 15 % supprimé au 01/01/2024 encore appliqué. Ce côté n'affiche **aucun** net chiffré
    (« faux »). Le pack `CIV-2024` ne porte pas de valeurs historiques : le test vérifie seulement que la valeur
    « juste » affichée en regard (28 350) correspond au pack, et que 4 410 = 70 000 × taux retraite du pack.
- **Compteurs** : modules = `CATALOG_MODULE_COUNT` (déjà vérifié par test contre `MODULE_KEYS`) ; 9 étapes = longueur
  de la liste des étapes. **Décision de l'utilisateur** : aucun compteur de pays (« 16 pays » est écarté, car seule la
  paie CIV est vérifiée) ; la troisième tuile affiche « CI + UEMOA — Côte d'Ivoire intégrée, extensible à l'UEMOA »,
  cohérent avec le positionnement actuel du site (« Côte d'Ivoire et UEMOA, extensible »).
- **Extension UEMOA** (demande de l'utilisateur, 17/12/2026 : « il faut aussi quelque part sur le site que chaque
  internaute sache que NEXUSRH est extensible à l'UEMOA ») : en plus du hero existant, la mention apparaît dans trois
  blocs nouveaux — tuile de l'orbite (ci-dessus), onglet « Conformité » des trois raisons (« Côte d'Ivoire intégrée,
  extensible aux pays de l'UEMOA ; chaque paramétrage revu avec votre expert paie local »), et chapeau des offres
  (« Pour une entreprise en Côte d'Ivoire ou dans l'UEMOA »). Formulation « extensible », jamais « conforme dans
  8 pays » : seule la paie CIV est vérifiée.
- **Titres et chapeaux** (demande de l'utilisateur) : chaque titre de section tient sur **une seule ligne** en
  bureau (≥ 1280 px) et chaque chapeau en une phrase courte ; espacements resserrés (sections ≈ 60 px, titres 34 px).
  Les textes de la maquette v4 font foi. Un test de rendu (Playwright, déjà installé) vérifie le nombre de lignes des
  titres à 1280 px. Sur mobile, le retour à la ligne est normal (`text-wrap: balance`).
- **Données des mini-interfaces** (versements, 84 bulletins, 37 CV, soldes, dates) : fictives, présentées comme
  illustration ; prénoms ivoiriens génériques, aucun nom de client ni de tenant de démo (pas « SOTRA »).
- Pas d'emoji dans le rendu final : icônes `lucide-react` (déjà dans le projet) à la place de ceux de la maquette.

## 7. Offres et prix administrables

**Décisions de l'utilisateur** : les offres sont publiées **sans prix** au lancement ; le super_admin peut **ajouter un
prix à tout moment** depuis l'administration ; les plafonds affichés sont **ceux qui existent déjà** (`PLAN_DEFAULTS`
de `tenant-provisioning.service.ts`), non modifiables depuis cet écran.

**Données** — nouvelle table plateforme `platform.plan_offers`, créée de façon idempotente par le provisioning
plateforme (même endroit que les autres tables `platform.*`) :

| Colonne | Type | Rôle |
|---|---|---|
| `plan_type` | text PK | `starter` · `business` · `enterprise` · `public_sector` (pas `trial`) |
| `price_fcfa` | integer NULL | prix en FCFA entiers ; NULL = « Sur devis » |
| `price_unit` | text NOT NULL | `per_month` ou `per_employee_month` |
| `is_published` | boolean NOT NULL | carte affichée ou non sur la page |
| `is_featured` | boolean NOT NULL | mise en avant (« Le plus choisi ») ; au plus une à la fois |
| `updated_at`, `updated_by` | timestamptz, uuid NULL | traçabilité |

Les 4 lignes sont insérées `ON CONFLICT DO NOTHING` (prix NULL, unité `per_month`, toutes publiées, `business` mis en
avant) : une ligne modifiée en production n'est jamais écrasée. Les accroches et listes de points sont des textes
i18n, pas en base, pour rester traduites.

**API**
- `GET /public/plans` (sans authentification, sous le préfixe `/public/` déjà exempté) : offres publiées avec
  `planType`, `priceFcfa`, `priceUnit`, `featured`, `maxUsers`, `maxEmployees` (ces deux derniers lus de
  `PLAN_DEFAULTS`). `Cache-Control: public, max-age=300` ; limiteur de débit public habituel.
- `GET` / `PUT /platform/plan-offers` (super_admin seulement) : lecture et mise à jour des 4 lignes. Validation Zod :
  prix entier ≥ 0 ou null, unité dans l'énumération, au plus une offre mise en avant. Chaque mise à jour écrit une
  entrée dans le journal d'audit plateforme existant.
- Le « revenu mensuel estimé » du tableau de bord plateforme (`platform.routes.ts`, constantes en dur
  `T_STARTER = 65000`, `T_BUSINESS_PER_EMP = 10000`) lit désormais `plan_offers` : `per_month` → prix ;
  `per_employee_month` → prix × `max_employees` du tenant ; prix NULL → 0. Les anciennes constantes ne sont **pas**
  reprises comme prix publics. Tant qu'**aucune** offre n'a de prix, la tuile du tableau de bord affiche
  « Non renseigné — saisir les prix dans Offres publiques » au lieu de « 0 FCFA », pour ne pas laisser croire à un
  revenu nul *(choix de l'assistant)* ; le commentaire « tarifs indicatifs (cf. CLAUDE.md) » est remplacé par un
  renvoi à `plan_offers`.

**Administration** — nouvel onglet « Offres publiques » dans `PlatformSettings.tsx` (à côté des onglets existants) :
tableau des 4 offres (prix vide = « Sur devis », unité, publiée, mise en avant), plafonds en lecture seule, bouton
Enregistrer, messages d'erreur personnalisés comme le reste de l'administration.

**Page** — le HTML pré-rendu affiche « Sur devis » ; après hydratation, la page appelle `GET /public/plans` et
remplace par « à partir de X FCFA / mois » (ou « / salarié / mois ») les offres qui ont un prix, formaté avec
`formatFCFA` (`apps/web/src/lib/api.ts`). Échec de l'appel : on garde « Sur devis », sans message d'erreur. Une offre
non publiée disparaît après hydratation (la grille se réorganise sans saut brutal).

**Devis** — « Recevoir un devis » / « Nous contacter » fait défiler vers le formulaire de démo existant (`#demo`) en
lui transmettant l'offre choisie (état React partagé, pas de paramètre d'URL) ; le formulaire affiche « Offre :
Business » avec possibilité de l'effacer. Le schéma `requestSchema` de
`apps/api/src/modules/public/demo.routes.ts` est `.strict()` : y ajouter `plan` optionnel (énumération des 4 offres),
et l'inclure dans l'e-mail de notification envoyé à l'éditeur.

## 8. Contraintes techniques

- Stack existante uniquement : React 18, Tailwind, `framer-motion` (déjà dépendance de `apps/web`) ou CSS ;
  aucune nouvelle dépendance.
- Couleurs, typographies et style « ombre orange décalée » = ceux de la page actuelle (`#C43C08`, `#F04E10`,
  `#0F1214`, `#0E7490`…).
- Un composant par bloc sous `apps/web/src/pages/public/home/` ; `HomePage.tsx` ne fait que les assembler.
- Performance : aucune image ajoutée (HTML/SVG) ; animations sur `transform`/`opacity` ; hauteurs réservées
  (pas de saut de mise en page).
- Qualité : `pnpm run typecheck`, `pnpm run lint`, tests Vitest verts ; TypeScript strict sans `any`.
- Multi-tenant : `plan_offers` vit dans `platform`, jamais dans un schéma tenant ; aucune donnée RH exposée.

## 9. Approches envisagées

| Approche | Pour | Contre | Retenue |
|---|---|---|---|
| **A. Composants React natifs dans `HomePage.tsx`** | pré-rendu SEO, FR/EN, chiffres vérifiés contre le pack, un seul code | travail de portage | **oui** |
| B. Insérer les maquettes HTML telles quelles (iframe ou HTML brut) | rapide | invisible pour les moteurs, pas de traduction, chiffres non vérifiés, code à maintenir à part | non |
| C. Remplacer par des vidéos / Lottie | rendu garanti | lourd sur mobile, intraduisible, non indexable, chaque changement = nouveau montage | non |

L'utilisateur a validé les écrans ; le choix A est une décision technique de l'assistant, exposée à l'utilisateur
sans objection.

## 10. Laissé au constructeur

- Découpage exact des composants et des hooks partagés (déclenchement à l'entrée dans l'écran, pause d'onglet masqué).
- Choix CSS pur ou `framer-motion` bloc par bloc.
- Formulation anglaise des textes.
- Tests : au minimum rendu sans erreur de chaque bloc (y compris rendu serveur), état `prefers-reduced-motion`,
  constantes du bulletin contre le pack, `GET /public/plans` (prix null → « Sur devis », offre non publiée absente),
  RBAC de `GET`/`PUT /platform/plan-offers` (super_admin seul, autres rôles 403), champ `plan` du formulaire de démo.
