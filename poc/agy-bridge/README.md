# POC : pont entre les agents Claude Code (claude-peers) et Antigravity (`agy`)

Ce dossier est un **proof of concept** isolé : il ne modifie ni `broker.ts`, ni
`server.ts`, ni `shared/`, ni `desktop/`. L'étude qui le motive est dans
[`ETUDE.md`](./ETUDE.md).

## Principe

```
 Claude Code ──MCP stdio── server.ts ──WS/HTTP──┐
 Claude Code ──MCP stdio── server.ts ──WS/HTTP──┤ broker (inchangé)
                                                │
 agy ◄── driver ── bridge.ts ──MCP stdio── server.ts ──WS/HTTP──┘
  │                   ▲
  └─MCP HTTP (peers_*)┘   (127.0.0.1, jeton Bearer)
```

`bridge.ts` lance le **même `server.ts`** que Claude Code et joue le rôle de
client MCP : il reçoit les `notifications/claude/channel` (le push du mode
`--dangerously-load-development-channels server:claude-peers`) et appelle les
outils `send_message` / `list_peers` / `whoami`. Pour les sessions Claude Code,
l'agent agy est donc un pair ordinaire du même groupe (résolu depuis `--cwd`,
comme une session lancée dans ce dossier).

Deux façons de livrer un message à agy :

| Driver | Usage | Réception | Réponse |
|---|---|---|---|
| `headless` (défaut) | agy comme coéquipier autonome | chaque message lance `agy -p` sur une conversation reprise (`--conversation`) | la réponse finale d'agy part automatiquement à l'expéditeur, sauf `NO_REPLY` |
| `hooks` | agy interactif, lancé par toi | les hooks `PreInvocation` / `PostInvocation` injectent les messages en attente, `Stop` garde agy actif s'il en reste | agy appelle l'outil `peers_send` |

Dans les deux cas, agy dispose des outils MCP `peers_whoami`, `peers_list`,
`peers_send`, `peers_inbox` via un serveur MCP Streamable HTTP local, sous la
**même identité de pair** que le pont.

## Essai sans compte Google

```bash
bun install
bun poc/agy-bridge/demo.ts            # agy simulé, sans PTY
bun poc/agy-bridge/demo.ts --pty on   # agy simulé, sous PTY (Linux/macOS)
```

`demo.ts` démarre un broker isolé (port et configuration temporaires), un pair
« Claude Code » (client MCP de `server.ts`), puis le pont avec `fake-agy.ts` à
la place d'agy, et vérifie : visibilité dans `list_peers`, aller-retour d'un
message, `NO_REPLY` sur un accusé de réception, envoi par `peers_send`, absence
de double réponse, jeton exigé, puis le driver `hooks` (injection, pas de
doublon, `Stop` → `continue`).

## Essai avec le vrai agy

Prérequis : `agy` installé et connecté, Bun, ce dépôt avec `bun install`.

### 1. Lancer le pont dans le dossier de travail des agents

```bash
bun poc/agy-bridge/bridge.ts --cwd /chemin/du/projet
```

Options utiles : `--model "Gemini 3 Pro (High)"`, `--print-timeout 15m`,
`--pty auto|on|off` (défaut `auto` : PTY via `script` sur Linux/macOS, aucun
sur Windows), `--dangerously-skip-permissions` (déconseillé), `--port 7911`,
`--conversation <id>` pour reprendre une conversation agy existante,
`--max-replies 6 --reply-window-sec 600` (garde-fou anti ping-pong),
`--verbose` (journal de `server.ts`).

Au démarrage, le pont affiche son `peer_id` et l'entrée MCP à copier.

### 2. Donner les outils `peers_*` à agy (une fois)

Copier l'entrée affichée dans `<projet>/.agents/mcp_config.json` (ou
`~/.gemini/config/mcp_config.json`) :

```json
{
  "mcpServers": {
    "kory-peers": {
      "serverUrl": "http://127.0.0.1:7911/mcp",
      "headers": { "Authorization": "Bearer <jeton affiché>" }
    }
  }
}
```

Le jeton est conservé entre deux lancements (fichier d'état en `0600` sous
`$XDG_STATE_HOME/kory-agy-bridge/`), donc cette entrée reste valable.

### 3a. Driver `headless`

Rien d'autre à faire. Depuis une session Claude Code du même groupe :
« envoie à `<peer_id agy>` : relis `src/app.ts` et liste les risques ».

### 3b. Driver `hooks`

```bash
bun poc/agy-bridge/bridge.ts --cwd /chemin/du/projet --driver hooks
```

puis `<projet>/.agents/hooks.json` :

```json
{
  "kory-peers": {
    "PreInvocation":  [{ "type": "command", "command": "bun /chemin/koryphaios/poc/agy-bridge/hook.ts" }],
    "PostInvocation": [{ "type": "command", "command": "bun /chemin/koryphaios/poc/agy-bridge/hook.ts" }],
    "Stop":           [{ "type": "command", "command": "bun /chemin/koryphaios/poc/agy-bridge/hook.ts", "timeout": 40 }]
  }
}
```

`KORY_AGY_STOP_WAIT_SEC=30` (dans l'environnement d'agy) fait attendre le hook
`Stop` jusqu'à 30 s qu'un message arrive avant de laisser agy s'arrêter.

## Fichiers

| Fichier | Rôle |
|---|---|
| `bridge.ts` | point d'entrée, boucle du driver headless |
| `peer-link.ts` | client MCP de `server.ts` (identité, push, outils) |
| `local-api.ts` | serveur HTTP loopback : MCP `peers_*` + `/hook/drain`, `/hook/wait` |
| `agy-headless.ts` | lancement de `agy -p` (fichier de prompt, PTY, enveloppe JSON) |
| `hook.ts` | commande de hook agy |
| `framing.ts` | prompts, `NO_REPLY`, budget de réponses |
| `inbox.ts`, `state.ts` | file de messages, fichier d'état |
| `fake-agy.ts`, `demo.ts` | agy simulé et vérification de bout en bout |

## Limites connues

Voir la section « Limites » de [`ETUDE.md`](./ETUDE.md). En bref : rien n'a été
exécuté contre le vrai `agy` (pas de compte Google ici), l'identité du pair
change à chaque redémarrage du pont, et un agy interactif inactif n'est pas
réveillé par un message (contrairement à une session Claude Code).
