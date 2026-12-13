# Étude : faire dialoguer les agents Claude Code et les agents Antigravity (`agy`)

Branche de départ : `experimental`. Branche du POC : `poc/agy-bridge`.

Chaque fait est suivi de sa source. « Non vérifié » signale ce qui n'a pas pu
être confirmé.

## 1. Comment fonctionne « channel-dev » aujourd'hui

- Une session Claude Code lance `server.ts` comme serveur MCP stdio (un
  processus par session). `server.ts` s'enregistre auprès du broker
  (`/register`), ouvre un WebSocket (`/ws`) et envoie un heartbeat.
  *Source : `ARCHITECTURE.md`, section entrypoints ; `shared/peers-session.ts`, `openChannel()`.*
- Le serveur déclare la capacité MCP expérimentale `claude/channel`
  (`capabilities.experimental["claude/channel"]`).
  *Source : `shared/peers-session.ts`, construction du `Server`.*
- Quand le broker pousse une trame `message` sur le WebSocket, `server.ts`
  émet une notification MCP `notifications/claude/channel` avec
  `{ content, meta: { from_peer_id, from_summary, from_cwd, from_host, sent_at } }`.
  Claude Code l'affiche comme un bloc `<channel source="claude-peers">` et
  réveille le modèle : c'est la « réception automatique ».
  *Source : `shared/peers-session.ts`, gestionnaire de trames WS ; instructions MCP du serveur.*
- Ce push n'est pris en compte par Claude Code que lancé avec
  `claude --dangerously-load-development-channels server:claude-peers`, et
  avec une connexion claude.ai. Sans ce drapeau, les pairs doivent appeler
  `check_messages`. Si le WebSocket tombe, un poll de secours repousse les
  messages.
  *Source : `README.md`, tableau des options et prérequis ; `pollFallback` dans `shared/peers-session.ts`.*
- Le groupe (isolation) est résolu depuis le `cwd` et la configuration
  (`.claude-peers.json`, etc.) ; sous Kory, le groupe est celui du run.
  *Source : `ARCHITECTURE.md` (`shared/config.ts`) ; `CLAUDE.md`, règle sur le groupe d'une session Deck.*

Conséquence pour le pont : **tout le protocole de pair (enregistrement,
heartbeat, WebSocket, groupe, framing) vit dans `server.ts`**, et la seule
chose propre à Claude Code est le rôle de *client MCP qui écoute
`notifications/claude/channel`*. Il suffit de rejouer ce rôle.

Vérifié dans ce conteneur : deux clients MCP du SDK lançant `server.ts`
s'enregistrent, se voient, et l'un reçoit la notification `claude/channel`
envoyée par l'autre (`hello from A`).

## 2. Ce que `agy` sait faire (documentation officielle)

- **MCP** : serveurs locaux `stdio` (`command`, `args`, `env`, `cwd`) et
  distants Streamable HTTP (`serverUrl`/`url`, `headers`). Pas de SSE.
  Configuration globale `~/.gemini/config/mcp_config.json`, d'espace de travail
  `<workspace>/.agents/mcp_config.json`, commande `agy mcp add|list|remove`.
  Seule notification serveur documentée : `notifications/tools/list_changed`.
  *Source : https://www.antigravity.google/docs/cli/mcp*
- **Mode headless** : `-p` (une invite, puis sortie), `--output-format
  text|json|stream-json` (l'enveloppe `json` contient `conversation_id`,
  `status`, `response`, `usage`), `--continue` / `--conversation <id>` pour
  reprendre une conversation, `--input-format stream-json` (invites lues sur
  stdin, une `result` par invite), `--print-timeout`, approbations par
  politique (`permissions.allow`) ou `--dangerously-skip-permissions`.
  *Source : https://antigravity.google/docs/cli/headless.md*
- **Hooks** : événements `SessionStart`, `PreToolUse`, `PostToolUse`,
  `PreInvocation`, `PostInvocation`, `Stop`, déclarés dans
  `.agents/hooks.json` ou `~/.gemini/config/hooks.json`. Entrée/sortie JSON.
  `SessionStart`, `PreInvocation` et `PostInvocation` peuvent injecter des
  étapes (`injectSteps`, ex. `{"systemMessage":{"systemMessage":"…"}}`) ;
  `Stop` peut renvoyer `{"decision":"continue","reason":"…"}`, la raison étant
  injectée comme message système.
  *Source : https://antigravity.google/docs/hooks.md*
- **Problème connu** : `agy -p` peut rester bloqué sans TTY (y compris avec
  `--output-format stream-json`), signalé sur 1.0.6 puis 1.2.x ; ticket fermé
  comme « obsolète » sans correctif confirmé.
  *Source : https://github.com/google-antigravity/antigravity-cli/issues/318.*
  Le dépôt contourne déjà ce bug (et la perte de stdout en pipe, agy#76) en
  lançant `agy -p` sous PTY. *Source : `desktop/src/main/pty-run.ts`,
  `.claude/skills/model-providers`.*

Non vérifié :
- ce que fait agy d'une notification MCP inconnue comme
  `notifications/claude/channel` (la documentation n'en parle pas) ;
- la forme exacte d'une étape `userMessage` dans `injectSteps` (la
  documentation ne donne d'exemple que pour `systemMessage` et `errorMessage`,
  d'où le choix de `systemMessage` dans `hook.ts`) ;
- le fait que `script` suffise à éviter le blocage #318 avec le vrai agy.

## 3. Pistes étudiées

| # | Piste | Réception côté agy | Verdict |
|---|---|---|---|
| A | Déclarer `bun server.ts` comme serveur MCP stdio d'agy | **pas de push** : agy ne documente pas `claude/channel` ; seulement `check_messages` / `wait_for_message` à l'initiative du modèle | utile pour envoyer, insuffisant pour recevoir |
| B | A + hooks agy qui lisent la boîte du pair | impossible proprement : le jeton d'instance reste dans le processus `server.ts` lancé par agy | écartée |
| C | **Sidecar** : un pont client MCP de `server.ts`, qui livre à agy (headless ou hooks) et lui expose des outils MCP | push réel côté pont, livré à agy par `agy -p` ou par hook | **retenue** |
| D | Adapter le broker pour parler à agy | double l'enregistrement et la sécurité du broker, touche au cœur | écartée pour un POC |
| E | Protocole tiers (A2A, etc.) | demande d'ajouter ce protocole des deux côtés | hors périmètre |

## 4. Architecture recommandée (piste C)

```
Claude Code ─MCP─ server.ts ─┐
                             ├─ broker (inchangé)
bridge.ts ─MCP─ server.ts ───┘
   │  ├─ driver headless : agy -p --output-format json --conversation <id>   (sous PTY)
   │  └─ driver hooks    : PreInvocation/PostInvocation/Stop → injectSteps / continue
   └─ MCP Streamable HTTP 127.0.0.1 (Bearer) : peers_whoami, peers_list, peers_send, peers_inbox
```

- **Une seule identité** : le pont et les outils `peers_*` d'agy passent par le
  même `server.ts`, donc les réponses viennent du même `peer_id`.
- **Aucun changement du cœur** : broker, `server.ts`, framing et sécurité de
  groupe restent ceux de `experimental`.
- **Headless** : chaque message = un tour `agy -p` sur une conversation
  reprise ; le prompt passe par fichier (`--add-dir`), comme
  `utility-inference.ts` le fait déjà ; la réponse finale part à l'expéditeur,
  sauf `NO_REPLY`, ou si agy a déjà écrit à ce pair avec `peers_send`.
- **Hooks** : agy reste interactif ; les messages attendent dans le pont et
  sont injectés au début ou à la fin d'une invocation ; `Stop` empêche agy de
  s'arrêter avec des messages en attente (et peut attendre N secondes).

Résultat de `demo.ts` (agy simulé, broker réel isolé), avec et sans PTY :
10 vérifications sur 10.

## 5. Limites

1. **Rien n'a tourné contre le vrai `agy`** : pas de compte Google dans cet
   environnement. Le contrat utilisé (drapeaux, enveloppe JSON, hooks) vient de
   la documentation officielle citée plus haut, pas d'un essai.
2. **Ping-pong** : les sessions Claude Code ont pour consigne de répondre à
   chaque message de canal, et le driver headless répond automatiquement.
   Garde-fous : `NO_REPLY`, et un budget de réponses par pair
   (`--max-replies`, `--reply-window-sec`).
3. **Pas de réveil d'un agy interactif inactif** : le driver `hooks` ne livre
   qu'au moment d'une invocation ou d'un `Stop`. Seul le driver headless reçoit
   vraiment « à tout moment ».
4. **Identité non stable** : chaque redémarrage du pont crée un nouveau
   `peer_id` (la reprise d'identité de `server.ts` repose sur le ticket des
   sessions Deck, non utilisé ici).
5. **Un tour à la fois** : les messages arrivés pendant un tour attendent ; la
   conversation agy est partagée entre tous les expéditeurs.
6. **Windows** : pas de PTY (`script` n'existe pas), donc exposé au blocage
   #318 ; il faudrait `node-pty` comme `desktop/src/main/pty-run.ts`.
7. **Sécurité** : API locale en loopback avec jeton Bearer (`0600`), mais le
   jeton est affiché au démarrage pour être copié. Les messages de pairs sont
   présentés à agy comme venant de collègues et non de l'opérateur ; c'est une
   consigne, pas une barrière : un pair peut demander à agy d'agir dans le
   dépôt, dans la limite des permissions d'agy.
8. **Opérateur et Deck** : pas de réponse automatique aux expéditeurs réservés
   (`operator`, `deck`).

## 6. Pour aller plus loin (si le POC convainc)

- Lancer le pont depuis une tuile Kory « Antigravity » (groupe du run,
  worktree, `CLAUDE_PEERS_DESK_SESSION` pour une identité stable).
- Remplacer `script` par `pty-run.ts` (node-pty) pour Windows.
- Écrire automatiquement `.agents/mcp_config.json` et `.agents/hooks.json` dans
  le worktree de la tuile, plutôt qu'à la main.
- Essayer `--input-format stream-json` (un seul processus agy longue durée) une
  fois le blocage #318 confirmé corrigé.
- Tests dans les formes du dépôt (`TESTING.md`) avant toute intégration.

## 7. Donner à agy la même config que les agents Claude Code (optionnel)

Question : un agent agy branché sur le réseau peut-il respecter les mêmes
interdits, hooks et serveurs MCP que les agents Claude Code du projet ? Rien
n'est partagé automatiquement entre les deux outils, mais chaque morceau se
traduit, avec des pertes. Code : `poc/agy-config-sync/` (branche
`poc/agy-config-sync`, PR séparée de celle du pont pour pouvoir la garder ou
l'écarter seule).

| Morceau | Côté Claude Code | Côté agy | Traduction |
|---|---|---|---|
| MCP | `.mcp.json`, `mcpServers` | `.agents/mcp_config.json`, `mcpServers` | presque une copie ; HTTP : `serverUrl` au lieu de `url` ; pas de SSE |
| Interdits | `.claude/settings.json`, `permissions.allow/deny/ask` | `~/.gemini/antigravity-cli/settings.json`, `permissions.allow/deny/ask`, priorité Deny > Ask > Allow | règle par règle (`Bash(git:*)` → `command(git)`, `Read(x)` → `read_file(x)`…) ; pas de glob côté agy |
| Hooks | `.claude/settings.json`, `hooks` | `.agents/hooks.json` | même idée, formats différents : un adaptateur lance le script Claude inchangé |

*Sources : https://antigravity.google/docs/permissions.md ;
https://antigravity.google/docs/hooks.md ;
https://www.antigravity.google/docs/cli/mcp.*

Ce que montre le POC :

- `sync.ts` lit la config Claude du projet et écrit `.agents/` ; sans
  `--write` il n'écrit rien. Il produit un rapport de tout ce qui n'a pas pu
  être traduit.
- `hook-adapter.ts` fait tourner un hook Claude sous agy : il remet l'entrée au
  format Claude (`Bash`, `tool_input.command`…) et retraduit la réponse
  (`exit 2` → `deny`, `permissionDecision: allow` → `auto_approve`,
  `updatedInput` → `overwrite`, `Stop` bloqué → `continue`).
- Vérifié dans ce conteneur (`selftest.ts`, 40/40) : le hook réel du dépôt,
  `.claude/hooks/no-full-suite.sh`, refuse `bun test` et accepte
  `bun test tests/broker.test.ts` quand l'appel arrive au format agy.

Pertes et points non vérifiés :

1. **Permissions globales seulement** : la documentation ne décrit aucun
   fichier de permissions par projet pour le CLI. Les règles d'un projet
   s'appliquent donc à tout ce qu'agy ouvre. Le script ne touche pas à ce
   fichier sans `--merge-permissions-into`.
2. **Pas de glob** dans les règles de fichiers d'agy : `Read(**/*.pem)` ne se
   traduit pas. Un `deny` perdu est signalé en `[warn]` dans le rapport.
3. **Événements sans équivalent** : `Notification`, `SubagentStop`,
   `PreCompact`, `SessionEnd`. `UserPromptSubmit` est approché par
   `PreInvocation` au premier appel du tour, non vérifié.
4. **`PostToolUse`** : agy ignore la réponse du hook et ne lui passe pas le
   résultat de l'outil.
5. **Noms d'arguments des outils agy non documentés** (`run_command`,
   `read_file`…) : l'adaptateur essaie une liste de noms probables. Aucune
   information confirmée à ce sujet tant qu'agy n'a pas été lancé.
6. Rien n'a tourné contre le vrai `agy`.

Si le convertisseur est gardé, la suite logique est qu'une tuile Kory
« Antigravity » le lance sur son worktree (point 3 de la section 6).
