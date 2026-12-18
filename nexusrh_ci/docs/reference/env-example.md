# Variables d'environnement

> Référence détaillée, chargée à la demande depuis `nexusrh_ci/CLAUDE.md`.
>
> **Sources de vérité, dans cet ordre :**
> 1. `apps/api/src/config.ts` — schéma Zod : la liste **exhaustive** des variables, leur type,
>    leur défaut, leur caractère obligatoire et les refus au démarrage. C'est lui qui tranche.
> 2. `nexusrh_ci/.env.example` — le gabarit à copier en `.env`, commentaire par commentaire.
>
> Cette page **ne recopie plus** le gabarit : la copie avait divergé (elle annonçait encore les
> ports 3000/4000/9000/7700 et ignorait `ENCRYPTION_KEY`). Elle documente ce qui se lit mal dans
> un fichier de configuration : ce qui est obligatoire, ce qui échoue, et ce qui ne sert plus.

---

## Mise en route minimale

```bash
cp .env.example .env
```

Trois variables suffisent en local :

| Variable | Pourquoi |
|---|---|
| `DATABASE_URL` | **Sans défaut** : l'API refuse de démarrer sans elle. |
| `JWT_SECRET` | **Sans défaut** non plus, et ≥ 32 caractères. La valeur d'exemple est **refusée en production**. |
| `ENCRYPTION_KEY` | 64 caractères hex. Facultative en dev, **fatale en production** si absente. |

```bash
# Générer les deux secrets
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"  # JWT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"     # ENCRYPTION_KEY
```

L'IA est optionnelle : sans `MISTRAL_API_KEY`, `ANTHROPIC_API_KEY` ni `AI_LOCAL_API_URL`,
seul le module `ai` reste inerte — le reste de l'application fonctionne.

---

## Ce qui fait échouer le démarrage

| Condition | Conséquence |
|---|---|
| `DATABASE_URL` absente | Échec immédiat, quel que soit l'environnement. |
| `JWT_SECRET` < 32 car. ou valeur d'exemple en production | Refus au démarrage. |
| `ENCRYPTION_KEY` absente **en production** | **Fatale.** Une API qui démarre sans pouvoir chiffrer rend 500 à la première création d'employé. |
| `ENCRYPTION_KEY` faible (tout à zéro) en production | Refus au démarrage. |
| `TRUST_PROXY` numérique sous Fastify 5 | Échec-fermé : un nombre de sauts ne valide pas le pair immédiat. |

---

## Sécurité — les quatre variables à ne pas improviser

**`ENCRYPTION_KEY` / `ENCRYPTION_KEY_PREVIOUS` — rotation à deux clés.**
`ENCRYPTION_KEY_PREVIOUS` **déchiffre** l'existant et ne **chiffre jamais**. L'ordre n'est pas
négociable : poser la nouvelle clé et l'ancienne ensemble → déployer → réécrire les valeurs
chiffrées → retirer `ENCRYPTION_KEY_PREVIOUS`. Roter sans elle ferait disparaître en silence les
NNI, IBAN, secrets TOTP et mots de passe SMTP des tenants. Mode opératoire complet →
`docs/MAINTENANCE.md`. Implémentation → `packages/shared/src/crypto.ts`.

**`TRUST_PROXY` — ne jamais mettre `true`.**
`true` signifie « faire confiance à tous les intermédiaires » : `request.ip` devient l'entrée la
plus à gauche de `X-Forwarded-For`, entièrement choisie par le client. Le limiteur de débit
comptant par IP, un attaquant remet son compteur à zéro à chaque requête et neutralise les
protections anti-force-brute. Défaut `loopback, uniquelocal` : seules les adresses **privées**
(l'ingress) sont de confiance. Un simple nombre de sauts ne suffit pas, et Fastify 5 le refuse.

**`AUDIT_SIGNING_KEY` — sceau des exports de piste d'audit (HMAC-SHA256).**
Absente, l'export est tout de même produit mais son manifeste indique `sealed: false` : un export
qui se présenterait comme scellé sans l'être vaudrait moins que pas de sceau. Aucun défaut :
un secret public ne scelle rien.

**`CLAMAV_HOST` — analyse antivirale des dépôts de fichiers.**
Absente, l'analyse est **désactivée** (défaut dev). Renseignée, tout dépôt est analysé et un
fichier qui n'a **pas pu** être analysé est **refusé** (échec-fermé).

---

## Points où le gabarit surprend

| Variable | À savoir |
|---|---|
| `ENABLE_DOCS` | Swagger `/docs` n'est exposé que hors production. `true` force l'exposition. |
| `AI_DEFAULT_PROVIDER` | Repli **plateforme** (`claude` ou `mistral`). Clé et modèle sont aussi configurables **par tenant** (chiffrés en base) ; ces variables ne servent que de repli. ⚠ Hors préférence explicite, `selectChatProvider` essaie **Mistral avant Claude**. |
| `AI_LOCAL_API_URL` | Modèle local de **dernier recours** : il ne passe jamais devant une clé qui fonctionne. Vide = repli désactivé. |
| `AI_LOCAL_ALLOWED_HOSTS` | Anti-SSRF : hôtes internes déclarés par l'exploitant. L'hôte d'`AI_LOCAL_API_URL` y est joint d'office. Un tenant ne peut pas faire pointer l'IA vers un serveur à lui. |
| `MEILISEARCH_URL` / `MEILI_INDEX_DROIT_CI` | Recherche du référentiel juridique. **PostgreSQL reste la source de vérité** : l'index peut être vide, en retard ou absent sans perte de donnée. Peupler via `POST /referentiels/reindex` (super_admin). |
| `BILLING_DAILY_CRON` | Lue par le **worker** (pas par `config.ts`) : heure du job `billing-daily` (facturation des abonnements : émission, rappels, lecture seule, récapitulatif des alertes). Défaut `0 6 * * *`, **fuseau `Africa/Abidjan`** imposé par le code. Le job est idempotent : le relancer ne duplique ni facture ni e-mail. Les délais (émission, rappels, grâce) ne se règlent **pas** ici mais dans l'écran Facturation du super_admin. Les autres `*_CRON` du worker (`PASSWORD_EXPIRY_CRON`, `HABILITATIONS_DAILY_CRON`, `ATTENDANCE_CRON`…) suivent le même modèle, voir `apps/worker/src/index.ts`. |
| `SEED_*` | Mots de passe des comptes de démo (défauts fonctionnels dans `seed.ts`). Valeurs réelles → `.credentials-local.md`, fichier **local, non versionné**. |

---

## Variables présentes mais sans effet

Elles restent dans le gabarit (intention d'architecture, lisibilité du passé) mais **aucun code
ne les lit** — ne rien construire dessus sans décision explicite.

| Variable(s) | Pourquoi inerte |
|---|---|
| `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_REGION`, `S3_FORCE_PATH_STYLE` | Les fichiers (CV, documents salarié, contrats signés, logos, photos) sont stockés en `bytea` dans le schéma du tenant. `@aws-sdk/client-s3` est déclaré dans `apps/api/package.json` mais importé par **aucun** code applicatif, et ces variables ne figurent pas dans le schéma de `config.ts`. |
| `HOSTING_LOCATION` | Lue **nulle part** (vérifié toutes casses) : le basculement d'hébergement qu'elle annonçait n'existe pas dans le code. |
| `AI_SYSTEM_LOCALE` | La langue de l'IA vient du tenant et de l'UI. |
| `ECNPS_EXPORT_FORMAT` | Le format d'export e-CNPS est fixé dans le code. |
| `FEATURE_MULTI_SITES` | Le multi-filiales se paramètre par tenant, pas par variable d'environnement. |
| `ES_URL`, `ES_USER`, `ES_PASSWORD`, `ES_INDEX_DROIT_CI`, `ES_*_CERT` | **Supprimées.** Elasticsearch n'était déployé nulle part et chaque requête tombait dans le repli PostgreSQL ; la recherche est passée sur Meilisearch (commit `014da80`). |

Les autres drapeaux `FEATURE_*` (`FEATURE_AI_ASSISTANT`, `FEATURE_MOBILE_MONEY`,
`FEATURE_CNPS_AUTO_EXPORT`, `FEATURE_DISA_GENERATOR`, `FEATURE_FDFP_MODULE`,
`FEATURE_OHADA_CONTRACTS`, `FEATURE_OFFLINE_PWA`) sont validés par `config.ts`, mais l'activation
réelle des modules passe par **`platform.tenants.enabled_modules`** et `MODULE_KEYS`
(`apps/api/src/services/tenant-modules.service.ts`), pas par ces drapeaux.

---

## Services de `docker-compose.yml`

| Service | Port local | Requis ? |
|---|---|---|
| `postgres` | 5434 | **Oui** |
| `redis` | 6380 | **Oui** (jobs BullMQ) |
| `meilisearch` | 7701 | Recommandé (sinon repli plein texte PostgreSQL) |
| `minio` | 9002 / 9003 | **Non** — S3 n'est pas branché |
| `mailhog` | 1026 / 8026 | Non — pratique pour voir les emails en local |
| `elasticsearch` | 9201 | **Non** — supprimé du code |
