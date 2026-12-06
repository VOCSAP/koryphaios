# Playbook: activer les lots hors ligne sur un principal et ses repliques

Ce document couvre **l'activation, la verification et le retour arriere** du
drapeau des lots hors ligne (`CLAUDE_PEERS_LOT_OFFLINE`, cle `lot_offline` du
fichier de reglages global). Public: l'operateur d'un broker principal et de ses
repliques hors ligne. Le fonctionnement interne est dans `ARCHITECTURE.md`
("Offline lot facts" et les sections qui suivent); la table des reglages est
dans `README.md`.

Ce que le drapeau change, en une phrase: une replique qui l'a execute des lots
nommes sans le principal (creer, ordonner, demarrer, envoyer), journalise ses
gestes et ses faits, et le principal les juge et les compose au retour. Sans lui,
une replique lit les lots et les refuse en ecriture.

Le drapeau est **eteint par defaut**. Rien dans ce document ne change ce defaut.

Chaque fait porte une etiquette:

- **DEDUIT** -- lu dans une source primaire du depot, fichier et fonction (ou
  constante) cites.
- **NON MESURE** -- non verifie de bout en bout. Une verification est donnee a la
  place. **Ne jamais substituer une valeur devinee a un NON MESURE.**

Marqueurs de substitution:

| Marqueur | Sens |
|---|---|
| `<principal>` | URL du broker principal (celui qui a `serve_replicas`) |
| `<replique>` | URL du broker local d'une replique (boucle locale du poste nomade) |
| `<token>` | le `broker_token` partage; ne jamais le laisser dans un historique de shell ou un depot |
| `<project_key>` | cle du projet, en minuscules |

---

## 1. Prerequis

Sur le **principal**:

- `serve_replicas: true` (ou `CLAUDE_PEERS_SERVE_REPLICAS=1`) **et** un
  `broker_token`. Sans l'un des deux, le principal refuse les routes de
  replication, chacune avec un message distinct. DEDUIT `broker.ts`
  (`handleRoadmapSyncLotConflicts`: `refuseWhenReplica`, `requireServeReplicas`,
  `requireBrokerToken`).
- Le drapeau n'a d'effet de principal que si `serve_replicas` est vrai et que le
  broker n'est pas en mode replique. DEDUIT `broker.ts` (constante
  `LOT_OFFLINE_UPSTREAM`).

Sur chaque **replique**:

- `broker_url` (le principal), `offline_replica: true`, le meme `broker_token`.
- Le drapeau n'a d'effet de replique que si le broker est en mode replique.
  DEDUIT `broker.ts` (constante `LOT_OFFLINE_REPLICA`).

## 2. Ou poser le drapeau pour qu'il survive aux relances

Le drapeau est lu **une seule fois, au demarrage du broker**: `broker.ts` appelle
`loadConfig(process.env)` (`shared/config.ts`) au chargement du module et en
derive des constantes (`LOT_OFFLINE_UPSTREAM`, `LOT_OFFLINE_REPLICA`). Il faut
donc relancer le broker apres tout changement. DEDUIT. Deux endroits valent:

1. **Le fichier de reglages global**, cle `"lot_offline": true`
   (Windows `%APPDATA%\claude-peers\config.json`; Linux et macOS
   `$XDG_CONFIG_HOME/claude-peers/config.json`, par defaut
   `~/.config/claude-peers/config.json`). Ce chemin ne depend que de la plateforme
   et de l'environnement du broker (`settingsFilePath`,
   `shared/broker-config.ts`): aucun fichier d'un depot clone n'est lu pour cette
   cle. Seul le booleen `true` allume. C'est le choix qui tient quel que soit le
   chemin de lancement du broker.
2. **L'environnement du broker lui-meme** (`CLAUDE_PEERS_LOT_OFFLINE=1` dans le
   conteneur, l'unite ou la commande qui lance `broker.ts`).

**Priorite**: une valeur reconnue de la variable l'emporte sur le fichier, dans
les deux sens (`1/true/yes/on` allume, `0/false/no/off` eteint; casse et espaces
ignores). Toute autre valeur, y compris vide, laisse la valeur du fichier
(`parseBooleanFlag`). DEDUIT `shared/config.ts` (`loadConfig`), `shared/broker-config.ts`
(`parseBooleanFlag`). Seul `loadConfig` applique la variable a `lot_offline`:
`loadBrokerConfig`, que lisent d'autres outils, rend la cle du fichier telle
quelle, sans la variable.

**Ce qui ne marche pas**: poser la variable dans l'environnement d'une session
Claude. Le demon MCP ne transmet au broker qu'il lance que les noms de
`BROKER_ENV_NAMES` et le prefixe `CLAUDE_PEERS_DELEGATION_`; `CLAUDE_PEERS_LOT_OFFLINE`
n'en fait pas partie. Le broker part de l'environnement propre du demon (purge des
variables de session par `scrubSessionEnv`), et si un broker repond deja, le
demon n'en lance pas un second: la valeur d'une session ne devient jamais celle
du broker partage. Seule une valeur presente dans l'environnement du demon
lui-meme passerait, selon qui l'a lance en premier. DEDUIT `shared/broker-ensure.ts`
(`BROKER_ENV_NAMES`, `pickBrokerVars`, `brokerEnv`, `run`),
`shared/mcp-daemon-lifecycle.ts` (`scrubSessionEnv`). Un broker lance
directement, par le Deck depuis son propre environnement ou le `env` de son
entree MCP `claude-peers` (`desktop/src/main/broker-spawn.ts`), ou par une session
`server.ts` en stdio (`Bun.spawn` sans `env`, donc `process.env` herite), lit bien
sa propre variable. DEDUIT.

## 3. Ordre d'activation

1. **Deployer les binaires partout d'abord**, drapeau eteint: le principal et
   toutes les repliques. Une replique ne doit jamais tourner sur un binaire plus
   ancien que son principal. Le fait de depart d'une execution porte maintenant
   `started_at` dans sa charge utile. Un broker d'avant ce changement n'admet que
   la cle `epoch` dans cette charge: un principal ancien qui recoit un depart date
   le refuse en `lot_fact_invalid` (400, a l'envoi de la replique), et une replique
   ancienne qui lit un depart date dans une page de lots refuse la page entiere
   ("unreadable lot page"). Une montee de version avec le drapeau deja allume n'est
   pas supportee. DEDUIT `shared/roadmap-lot-sync.ts` (`PAYLOAD_KEYS.start`,
   `exactly`, la lecture d'une page de lots), `broker.ts` (`readSyncFact`), et la
   version precedente de `PAYLOAD_KEYS.start` (`["epoch"]` seul, lue dans l'historique
   git). **NON MESURE** de bout en bout avec deux binaires de versions differentes.
2. **Allumer ensuite le drapeau sur le principal et sur chaque replique
   ensemble** (section 2), puis relancer chaque broker. Pas de replique oubliee:
   voir la section 5.
3. **Verifier** (section 4) avant d'ouvrir le travail hors ligne.

Un principal allume dont une replique est eteinte reste utilisable (section 5),
mais cette replique ne partage pas ses lots.

## 4. Verifier, avec un controle negatif

**Principal.** `/health` n'exige pas le jeton:

```bash
curl -s <principal>/health
```

Attendu: `"serve_replicas": true` et `"lot_offline_protocol": 1`. Le champ est
**absent** quand le drapeau est eteint ou que `serve_replicas` ne l'est pas;
c'est le controle negatif: sur un principal laisse eteint, la cle n'apparait pas.
DEDUIT `broker.ts` (la reponse de `/health`, champ `lot_offline_protocol`
conditionne par `LOT_OFFLINE_UPSTREAM`; la route est exemptee du jeton).

**Replique.** Deux lectures, avec le jeton du broker local:

```bash
curl -s -X POST <replique>/roadmap/sync/status \
  -H "Authorization: Bearer <token>" -H "content-type: application/json" -d '{}'

curl -s -X POST <replique>/roadmap/lot/list \
  -H "Authorization: Bearer <token>" -H "content-type: application/json" \
  -d '{"project_key":"<project_key>"}'
```

Attendu, replique allumee et reliee a un principal allume: dans le premier
resultat `lot_offline.sharing` vaut `"supported"`; dans le second `"writable":
true`. DEDUIT `broker.ts` (`lotOfflineStatus`, `replicaRefusesLotWrite`).

Controle negatif, replique laissee eteinte: la cle `lot_offline` est **absente**
du statut, et `/roadmap/lot/list` rend `"writable": false`. Une replique allumee
qui ne voit pas encore un principal allume (premiere lecture jamais faite,
principal ancien ou eteint) rend `"sharing": "unsupported"`: ses gestes restent
au journal et rien ne part. DEDUIT `broker.ts` (`lotOfflineStatus`: `sharing`
depend de `lot_upstream_broker_id` et de `lotPlacesWithheld`).

Le Deck n'a pas de reglage propre: il lit `writable`. Sur une replique allumee,
la voie des lots n'affiche plus "Lecture seule".

## 5. Effet sur une replique laissee eteinte

| Principal | Replique | Effet |
|---|---|---|
| allume | allumee | partage complet |
| allume | eteinte | la replique lit et refuse toute ecriture de lot (`lot_replica_read_only`, `writable: false`); elle n'envoie aucun fait. Un changement du travail d'une carte d'un lot nomme, pousse sans la structure du lot, revient du principal en conflit de carte `reason: coordination`. DEDUIT `broker.ts` (poussee d'une carte: branche `LOT_OFFLINE_UPSTREAM` et `lotStructureHolds`) |
| eteint ou ancien | allumee | les gestes de lot restent au journal, `sharing: unsupported`, rien n'est envoye |
| eteint | eteinte | comportement d'avant: lots en lecture seule sur la replique |

Binaires melanges avec le drapeau allume: non supporte (section 3).

## 6. Retour arriere

**Avant tout, exporter.** Sur chaque poste, avant d'eteindre:

```bash
bun cli.ts roadmap-export <project_key> > /chemin/roadmap-<date>-<projet>.json
```

et verifier le decompte, pas la seule presence du fichier (voir
`runbooks/broker-db-migration.md`, section 7). L'export porte `lots[]`.

**Eteindre le principal.** Retirer la cle (ou mettre `false`), relancer. Les
routes de faits, de `queue-delta` version 3 et de conflits de lot repondent
alors comme sur un broker sans la fonction (`lot_offline_unsupported`, version
inconnue, "replique seulement"); `/health` n'annonce plus `lot_offline_protocol`.
Les lignes deja ecrites (faits, conflits, revisions) restent dans la base et ne
sont plus servies. DEDUIT `broker.ts` (le refus `lot_offline_unsupported` des
routes de faits et de resolutions, garde par `LOT_OFFLINE_UPSTREAM`).

**Eteindre une replique.** Retirer la cle, relancer. Ses gestes de lot
redeviennent refuses. **Avec un journal non vide** (gestes hors ligne pas encore
confirmes par le principal): les entrees restent dans `roadmap_queue_outbox`, ne
sont plus envoyees et ne retiennent plus les fermetures de cartes; le pull
reecrit alors les lots et les places comme sur toute replique, donc ce qui n'avait
pas ete partage n'est plus visible. DEDUIT des tests `broker-roadmap-replica-offline`
"with the flag off the pull overwrites lots and places..." et "with the flag off a
lot entry left in the journal holds no closure back". **NON MESURE** de bout en
bout sur une base reelle: avant d'eteindre une replique dont le journal est
non vide, verifier `lot_offline.unshared` (statut avec `project_key`) et, si
possible, laisser le principal les recevoir d'abord (relancer allume, attendre
`unshared` vide).

**Apres des donnees autonomes** (lots crees ou executions faites sur une
replique et deja partages): elles vivent maintenant sur le principal. Eteindre le
drapeau ne les supprime pas. Pour repartir d'un etat connu, restaurer l'export
du principal avec `bun cli.ts roadmap-import <fichier> --by <nom>` (`--force`
pour une carte verrouillee), contre le principal, comme dans la section
"Replique: les revisions amont par lot" de `runbooks/broker-db-migration.md`. Un
lot dont l'identifiant a ete purge (clos depuis plus de
`CLAUDE_PEERS_CLOSED_LOT_TTL_DAYS` jours) est refuse en bloc par l'import
(`lot_purged`, 409); la force (`--force` de la CLI, `force` du corps) le recree
**clos** sur le principal, et une replique le refuse meme force. DEDUIT
`broker.ts` (l'import de lots: refus `lot_purged`, condition `!force ||
LOT_OFFLINE_REPLICA`).

**Redescendre les binaires** apres avoir allume le drapeau n'est pas supporte:
un broker plus ancien n'admet pas `started_at` dans un fait de depart et le
refuse (section 3). DEDUIT `shared/roadmap-lot-sync.ts` (`PAYLOAD_KEYS.start`).
**NON MESURE** avec deux binaires.

**Le trigger de tombstone reste.** Le trigger qui ecrit la pierre tombale d'un
lot clos supprime tourne **quelle que soit la valeur du drapeau**, ainsi que le
refus d'import `lot_purged` (hors force) et le jugement de `expected_broker_id`.
Eteindre le drapeau ne les retire pas, et un retour a un binaire plus ancien sur
la meme base doit les laisser en place. DEDUIT `broker.ts` (trigger
`roadmap_lot_tombstone_ad`, cree sans condition au demarrage; l'import de lots;
`refuseOtherBroker`). Le reste de ce qui survit a l'extinction est decrit dans
`ARCHITECTURE.md` ("Offline lot facts", "Closed lot retention"); non reverifie
ici.
