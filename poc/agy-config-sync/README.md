# POC : convertir la config Claude Code d'un projet en config `agy`

Complément optionnel du POC `poc/agy-bridge` : un agent `agy` branché sur le
réseau de pairs garde les mêmes MCP, les mêmes interdits et les mêmes hooks que
les agents Claude Code du projet. Le pourquoi et les limites sont dans
`poc/agy-bridge/ETUDE.md`, section 7.

## Ce que fait le convertisseur

| Claude Code (lu) | agy (écrit) | Fidélité |
|---|---|---|
| `.mcp.json` → `mcpServers` | `.agents/mcp_config.json` | stdio copié tel quel ; HTTP : `url` devient `serverUrl` ; SSE ignoré |
| `.claude/settings*.json` → `permissions` | `.agents/agy-permissions.generated.json` | traduit règle par règle, voir le tableau ci-dessous |
| `.claude/settings*.json` → `hooks` | `.agents/hooks.json` | le script Claude est lancé **tel quel** par `hook-adapter.ts` |

agy lit `mcp_config.json` et `hooks.json` dans `.agents/` du projet. Les
permissions, elles, ne sont lues que dans le fichier global
`~/.gemini/antigravity-cli/settings.json`. Le script ne l'écrit jamais de
lui-même : il faut le lui nommer avec `--merge-permissions-into`, et il en fait
une copie de sauvegarde avant.

### Permissions

| Règle Claude | Règle agy |
|---|---|
| `Bash(git:*)`, `Bash(git *)` | `command(git)` (préfixe) |
| `Bash(npm test)` (exact) | `command(regex:npm test)` (reste exact) |
| `Bash` | `command(*)` |
| `Read(chemin)` | `read_file(chemin)` |
| `Edit(…)`, `Write(…)`, `MultiEdit(…)` | `write_file(…)` |
| `WebFetch(domain:x)` | `read_url(x)` |
| `mcp__srv__outil`, `mcp__srv` | `mcp(srv/outil)`, `mcp(srv/*)` |

Chemins : `//abs` → `/abs`, `~/x` → chemin absolu de ton home, `/x` → relatif à
la racine du projet, `dir/**` → le dossier `dir` (agy l'applique
récursivement). Un vrai glob (`**/*.pem`, `*.env`) n'a pas d'équivalent :
la règle est sautée et, si c'est un `deny`, le rapport le signale en `[warn]`
car l'interdit n'est **pas** appliqué côté agy.

### Hooks

Chaque hook Claude devient une entrée de `.agents/hooks.json` qui appelle
`hook-adapter.ts` avec la commande d'origine (encodée en base64). L'adaptateur
reconstruit l'entrée JSON au format Claude (`tool_name: "Bash"`,
`tool_input.command`, `session_id`…), lance la commande avec
`CLAUDE_PROJECT_DIR`, puis traduit la réponse (code 2, `permissionDecision`,
`updatedInput`, `decision: "block"`, contexte additionnel) au format agy.

| Événement Claude | Événement agy |
|---|---|
| `PreToolUse` | `PreToolUse` |
| `PostToolUse` | `PostToolUse` (sa réponse est ignorée par agy) |
| `SessionStart` | `SessionStart` |
| `Stop` | `Stop` |
| `UserPromptSubmit` | `PreInvocation`, seulement au premier appel du tour (approximation) |
| `Notification`, `SubagentStop`, `PreCompact`, `SessionEnd`… | aucun, signalé dans le rapport |

## Utilisation

Aperçu, sans rien écrire :

```bash
bun poc/agy-config-sync/sync.ts --project /chemin/du/projet
```

Écrire `.agents/` dans le projet :

```bash
bun poc/agy-config-sync/sync.ts --project /chemin/du/projet --write
```

Fusionner aussi les permissions dans la config globale d'agy (sauvegarde
`settings.json.bak-<date>` faite avant) :

```bash
bun poc/agy-config-sync/sync.ts --project /chemin/du/projet --write \
  --merge-permissions-into ~/.gemini/antigravity-cli/settings.json
```

Options : `--no-local` ignore `.claude/settings.local.json` ; `--adapter
<chemin>` change le chemin de `hook-adapter.ts` écrit dans `hooks.json`.

Les entrées déjà présentes dans `.agents/mcp_config.json` et
`.agents/hooks.json` sont gardées. Une relance remplace seulement les hooks
dont la clé commence par `claude-`.

## Test sans agy

```bash
bun poc/agy-config-sync/selftest.ts
```

40 vérifications : traduction, `sync.ts --write` sur un projet jetable (avec
fusion d'un faux fichier global), et l'adaptateur lancé en vrai processus. Le
test fait passer le hook réel du dépôt, `.claude/hooks/no-full-suite.sh`, par
un appel `run_command` au format agy : `bun test` est refusé, `bun test
tests/broker.test.ts` est accepté.

## Limites

- Rien n'a été testé contre un vrai `agy`.
- Les noms d'arguments des outils agy (`run_command`, `read_file`…) ne sont pas
  documentés. L'adaptateur essaie une liste de noms probables (`command`,
  `CommandLine`, `path`, `AbsolutePath`…) et transmet aussi tous les arguments
  bruts. Le premier essai réel dira lesquels sont les bons.
- `hooks.json` contient le chemin absolu de `hook-adapter.ts` : à régénérer sur
  chaque machine, ou à passer par `--adapter`.
- Les permissions d'agy sont globales : une règle d'un projet s'applique à tous
  les projets ouverts dans agy.
- `PostToolUse` : agy ne transmet pas le résultat de l'outil et ignore la
  réponse du hook. Un hook Claude qui bloque ou corrige après coup est sans
  effet.
- `env`, `enabledPlugins`, `model`, `statusLine` et les autres réglages Claude ne
  sont pas traduits (listés dans le rapport).
