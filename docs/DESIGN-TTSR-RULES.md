# Règles à la demande (TTSR) : règles Kory, règles globales, règles de dépôt

Conception et plan d'implémentation, 2026-09-25. Aucun code de production écrit
dans ce lot.

Origine : analyse d'[oh-my-pi](https://github.com/can1357/oh-my-pi) (omp),
mécanisme « Time Traveling Stream Rules » (`docs/ttsr-injection-lifecycle.md`
chez eux). Des autres pistes d'omp examinées dans la même analyse (rapports
typés de sous-agents, compaction des sorties d'outils, intercepteur bash),
aucune n'a été retenue : pas de plus-value suffisante face à l'existant.

## 1. Intention

Une règle n'est payée en tokens que le jour où elle sert. Au lieu de porter une
consigne dans CLAUDE.md (relue à chaque tour), un hook compare l'entrée d'un
outil à un motif et, s'il correspond, bloque l'appel ou injecte le texte de la
règle. Tant que rien ne se déclenche, le coût en contexte est nul.

Différence assumée avec omp : Kory pilote Claude Code et ne maîtrise pas son
flux de génération. La détection porte donc sur les **appels d'outils**
(`PreToolUse`, `PostToolUse`), jamais sur le texte en cours de génération.

Critère d'éligibilité d'une règle : un motif **mécanique, détectable par regex
sur l'entrée (ou la sortie Bash) d'un outil**. Les règles de jugement (« keyed
by what », les cinq entrées hostiles, la canonicalisation des chemins) restent
dans CLAUDE.md : elles guident la conception avant l'écriture, le TTSR
n'intervient qu'au moment d'écrire.

## 2. Trois sources de règles

| Source | Où | Qui écrit | Activation | Préfixe d'id |
|---|---|---|---|---|
| Kory (fixes) | constantes de code, `desktop/src/shared/ttsr-builtin.ts` | le code | actives par défaut, désactivables une à une | `kory/` |
| Globales | `<globalConfigDir>/ttsr-rules.json` | l'opérateur, via le Deck | case « Actif » | `user/` |
| Dépôt | `<projectDir>/.claude/koryphaios/rules.json`, sinon l'ancien `<projectDir>/.claude/claude-peers/rules.json` (jamais de repli après un JSON invalide) | un agent (via la skill) ou un humain | **approbation opérateur**, puis case « Actif » | `repo/` |

Les préfixes sont posés par le chargeur, pas écrits dans les fichiers : un
même id dans deux sources ne peut pas se masquer.

Les règles Kory s'appliquent à toute session, dans n'importe quel dépôt : elles
doivent rester génériques. Tout ce qui est propre à un dépôt (ex. « pas
d'emoji dans l'UI du Deck ») est une règle de dépôt.

### 2.1 Règles Kory livrées

Toutes `PreToolUse`, mode `deny`.

| id | Outils / champ | Motif (esquisse, à affiner en P1) |
|---|---|---|
| `empty-catch` | Edit, MultiEdit, Write / texte ajouté | `catch\s*(\([^)]*\))?\s*\{\s*\}` et `\.catch\(\s*\(\)\s*=>\s*\{\s*\}\s*\)` |
| `control-byte` | Edit, MultiEdit, Write / texte ajouté | octet `\x00`, `\x07` ou `\x1b` brut |
| `git-add-all` | Bash / commande | `git add` avec `-A`, `--all`, `.` ou `:/` |
| `git-no-verify` | Bash / commande | `--no-verify` sur une commande git qui lance des hooks, ou `-n` sur `git commit` |
| `git-force-push` | Bash / commande | `git push` avec `--force`, `-f` ou `+<ref>` ; `--force-with-lease` et `--force-if-includes` sont permis |
| `secret-literal` | Edit, MultiEdit, Write / texte ajouté | `sk-ant-`, `ghp_`, `AKIA[0-9A-Z]{16}`, `-----BEGIN [A-Z ]*PRIVATE KEY` |

**Lanceurs.** Les règles Kory sur la commande (`deny` et `warn`) jugent la
commande entière, puis chaque script qu'elle confie à un lanceur. Les règles
globales et les règles de dépôt ne jugent que la commande entière.

`shared/ttsr-launchers.ts` extrait ces scripts. Le premier niveau est lu comme
du bash, un script de lanceur avec les guillemets et l'échappement de ce
lanceur. Sont des lanceurs, en position de commande : `cmd` avec `/c` ou `/k`
(`//c` compris) ; `powershell` et `pwsh` avec `-c` à `-Command`, `/c`, ou un
premier argument sans drapeau. Les motifs s'appliquent à chaque script : un
`echo` ne les déclenche pas tant qu'aucun séparateur ne précède la commande
affichée (`cmd /c "echo git push --force"` est permis,
`cmd /c "echo x; git add -A"` est refusé, `;` comptant aussi dans un script
`cmd`).

Au-delà de deux lanceurs imbriqués, de 32 scripts, ou avec un guillemet resté
ouvert, la commande est aussi lue largement : guillemets retirés, chaque
lanceur et chaque drapeau ouvrant une ligne. Une commande interdite visible est
alors refusée. Une règle `deny` dont l'évaluation échoue refuse l'appel.

Non vus :

- un contenu construit à l'exécution (`cmd /c "$CMD"`, `$(…)`) ;
- un lanceur placé dans l'argument entre guillemets d'une autre commande
  (`bash -c "…"`, `echo "$(cmd /c …)"`) ;
- `-EncodedCommand`, `-File`, `-c:"..."`, l'entrée standard ;
- un lanceur donné par chemin, ou derrière une enveloppe (`xargs`, `timeout`) ;
- `call` ou `@` devant une commande d'un script `cmd`.

Les lignes d'un heredoc sont lues comme des commandes.

Déjà couvert ailleurs, donc absent : le garde « pas de suite complète »
(`.claude/hooks/no-full-suite.sh`).

### 2.2 Exemples de règles de dépôt pour Koryphaios

Ce sont des exemples, pas des livrables : ils serviront de jeu d'essai à la
skill et au CLI (P3).

| id | Outils / chemins | Motif | Mode |
|---|---|---|---|
| `bun-not-node` | Bash, hors `desktop/` | `^(npm\|npx\|node\|yarn\|pnpm)\b` | deny |
| `no-emoji-ui` | Edit, Write sur `desktop/src/renderer/**` | `\p{Extended_Pictographic}` (flag `u`) | deny |
| `no-new-chantier-id` | Edit | `//.*\b(C\d+\|MB\d+\|TS\d+\|GX\d+\|CT\d+\|SBX\d+)\b` | warn |
| `no-history-comment` | Edit | `//.*\b(previously\|used to\|see [\w/.-]+\.(md\|ts))` | warn |
| `console-error-not-trace` | Edit sur `desktop/src/main/**` | `console\.error\(` | warn |
| `gitignored-doc-name` | Write / `file_path` | nom de base dans la liste `.gitignore` de CLAUDE.md | warn |

## 3. Format d'un fichier de règles

Même format pour les règles globales et les règles de dépôt.

```json
{
  "version": 1,
  "rules": [
    {
      "id": "no-emoji-ui",
      "event": "PreToolUse",
      "tools": ["Edit", "MultiEdit", "Write"],
      "field": "added",
      "paths": ["desktop/src/renderer/**"],
      "pattern": "\\p{Extended_Pictographic}",
      "flags": "u",
      "mode": "deny",
      "message": "No emoji in the Deck UI: use a Greek SVG glyph from components/icons.tsx."
    }
  ]
}
```

| Champ | Valeurs | Remarque |
|---|---|---|
| `id` | kebab-case, unique dans le fichier | préfixé par la source au chargement |
| `event` | `PreToolUse` \| `PostToolUse` | |
| `tools` | sous-ensemble de `Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `Bash` | `PostToolUse` : `Bash` seulement en v1 |
| `field` | `added` \| `command` \| `file_path` \| `output` | `added` = `new_string` (Edit), chaque `edits[].new_string` (MultiEdit), `content` (Write), `new_source` (NotebookEdit) ; `command` = Bash ; `output` = `stdout` + `stderr` de Bash, `PostToolUse` seulement |
| `paths` | globs relatifs à la racine du projet, optionnel | sans `..`, sans chemin absolu |
| `pattern` / `flags` | regex JS, flags parmi `i`, `m`, `s`, `u` | |
| `mode` | `deny` \| `warn` | `deny` interdit en `PostToolUse` |
| `message` | texte non vide, ≤ 400 caractères | c'est ce que l'agent reçoit : consigne + remède |

Tout champ inconnu est une **erreur**, pas un avertissement : une faute de
frappe (`"patern"`) ne doit pas produire une règle qui ne se déclenche jamais.

## 4. Architecture

```
 Deck main                                   session (host ou sandbox)
 ┌──────────────────────────────┐            ┌─────────────────────────────┐
 │ builtins + ttsr-rules.json   │  compile   │ ttsr-hook.mjs (deck-plugin) │
 │ + rules.json du dépôt        │ ─────────▶ │ lit $CLAUDE_PEERS_TTSR_FILE │
 │   (si hash approuvé)         │  fichier   │ → deny / additionalContext  │
 │ + toggles « Actif »          │  effectif  └─────────────────────────────┘
 └──────────────────────────────┘  par tuile
          ▲ watcher sur rules.json du dépôt
```

### 4.1 Module partagé (source unique)

`desktop/src/shared/ttsr-rules.ts`, sans dépendance Electron, importé par le
hook, le CLI et le Deck main :

- `parseRulesFile(text): { ok: true, rules } | { ok: false, errors[] }` : le
  validateur (§5) ;
- `extractField(payload, field): string[]` : les chaînes testées par outil ;
- `evaluate(rules, payload, projectDir): { denies[], warns[] }` : le moteur ;
- `rulesHash(text)` : sha256 des octets du fichier.

Un validateur a tous ses chemins d'appel énumérés : hook (défensif, sur le
fichier effectif), CLI (`check`), Deck main (chargement global et dépôt,
approbation, sauvegarde depuis l'UI). Les trois passent par `parseRulesFile`,
et un test le fait respecter.

### 4.2 Fichier effectif par tuile

Le Deck main compile, pour chaque tuile, l'ensemble des règles **actives et
autorisées** dans `<userData>/<APP_STATE_SUBDIR>/ttsr/<def.id>.json`, et passe
ce chemin dans `CLAUDE_PEERS_TTSR_FILE`, à côté de `CLAUDE_PEERS_DESK_SESSION`
(`session-service.ts`).

- **Pourquoi par tuile** (« keyed by what, et s'il y en a deux ? ») : deux
  worktrees du même projet peuvent porter deux versions de `rules.json` ; une
  clé par projet ferait gagner la dernière écrite, sans bruit.
- Le hook ne voit **jamais** de contenu de dépôt non approuvé : la confiance
  est tranchée côté Deck, le hook reste trivial.
- Réécrit à la création de la tuile, à chaque changement de toggle, de règle
  globale ou d'approbation, et quand le watcher voit changer le `rules.json`
  du dépôt ; supprimé à la fermeture de la tuile.
- Écriture via `atomic-write.ts` : le hook ne doit jamais lire un fichier à
  moitié écrit.
- Superviseur : son bloc d'env omet volontairement `CLAUDE_PEERS_DESK_SESSION`.
  Décision à prendre en P2 : règles Kory seules, ou aucune.

### 4.3 Le hook `desktop/hooks/ttsr-hook.ts`

Compilé en `deck-plugin/hooks/ttsr-hook.mjs` par `build:hook`. Entrées dans
`hooks.json` :

- `PreToolUse`, matcher `Edit|MultiEdit|Write|NotebookEdit|Bash` ;
- `PostToolUse`, matcher `Bash`.

Comportement :

1. Pas de `CLAUDE_PEERS_TTSR_FILE`, fichier absent ou aucune règle pour cet
   événement et cet outil : sortie immédiate, code 0, rien sur stdout.
2. Chemins : `file_path` arrive absolu ; le filtre `paths` le relativise à la
   racine du projet après `canonicalPath` des deux côtés (règle CLAUDE.md).
3. Texte testé plafonné (ex. 256 Kio par champ) avant la regex : borne le coût
   d'un motif pathologique.
4. Sortie :
   - au moins un `deny` → `permissionDecision: "deny"`, avec les messages
     concaténés (plafonnés) dans `permissionDecisionReason` ;
   - sinon, au moins un `warn` → `additionalContext` seul.
5. **Un `warn` n'émet jamais `permissionDecision: "allow"`** : « allow »
   sauterait l'invite de permission de l'opérateur. C'est la garantie de
   sécurité centrale du hook ; un test la fait respecter avec un message qui
   nomme ce qu'il protège.
6. Échec interne : fail-open (code 0, pas de décision), **avec une trace**. Ne
   pas recopier le `.catch(() => {})` de `roadmap-guard-hook.ts`. Sink à
   choisir avec la skill `error-reporting` (fichier journal dont le chemin
   passe par l'env, ou back-channel).
7. Chaque appel de regex a un budget (`TTSR_REGEX_BUDGET_MS`, 50 ms) : sous
   JavaScriptCore, un motif catastrophique est coupé à sa limite d'états et
   rend « pas de correspondance » sans lever. Une non-correspondance hors
   budget compte comme un `deny` pour une règle `deny` (message suffixé) et
   n'applique pas une règle `warn` ; les deux sont tracées (`overBudget`).
   Une règle `deny` dont l'évaluation lève (regex, chemin, lecture du fichier
   existant) refuse par défaut ; une `warn` reste non évaluée.
8. Une évaluation entière a une échéance (`TTSR_EVALUATE_DEADLINE_MS`, 2 s),
   contrôlée avant chaque texte d'une règle, loin du timeout de 10 s du
   hook au-delà duquel Claude Code laisse passer l'appel. Passé l'échéance,
   chaque règle `deny` restante vaut `deny` et les `warn` restantes ne
   s'appliquent pas, tracées de la même façon.

Précédence documentée par Claude Code entre hooks : `deny` > `defer` > `ask` >
`allow`. Un `deny` TTSR l'emporte donc sur les hooks de l'opérateur (AiDex
compris) ; l'inverse est vrai aussi.

### 4.4 Approbation des règles de dépôt

Le fichier de dépôt est un « cloned-repo value » (entrée hostile n°1). Il ne
passe pas par un shell, mais une règle peut bloquer l'agent (un `deny` trop
large rend la session inutilisable), injecter du texte, ou être affaiblie par
l'agent qui l'a écrite. D'où :

- **Store** : `<userData>/<APP_STATE_SUBDIR>/ttsr-approvals.json`, de la forme
  `{ [project_key]: sha256[] }`. C'est un **ensemble** de hashes, pas une valeur
  unique comme `launch-approval.ts` : deux worktrees aux versions différentes
  sont approuvables sans se désapprouver l'un l'autre. Taille bornée (ex. les
  20 derniers).
- **Unité d'approbation** : le fichier entier, par son hash. Une modification,
  même d'un caractère, remet le fichier en attente et retire ses règles du
  fichier effectif au prochain passage du watcher.
- **Fichier invalide** : il est rejeté en bloc, aucune règle chargée, et
  l'erreur est visible dans les Réglages. Jamais de sous-ensemble chargé en
  silence (audit de couverture d'un garde : un chargement partiel serait un
  échec ouvert invisible).
- Lecture défensive du store : contrairement à `readApprovals`, pas de
  `catch {}` qui renvoie `{}` sans trace.

### 4.5 Réglages : catégorie « Règles »

Nouvelle entrée dans `CATEGORIES` de `SettingsView.tsx`. Tableau à quatre
colonnes :

| Nom | Hook | Définition | Actif |
|---|---|---|---|
| id + badge de source (Kory / Global / Dépôt) | événement + outils | bouton *Voir* (Kory, lecture seule) ou *Éditer* (Global, Dépôt) | case à cocher |

- Règles de dépôt : regroupées par projet des tuiles vivantes. Un fichier en
  attente affiche le badge « à approuver » et un bouton *Approuver* ; sa case
  « Actif » reste désactivée tant qu'il n'est pas approuvé.
- *Éditer* ouvre une modale de formulaire (les champs du §3) avec une zone
  « Tester » (texte d'essai → correspond / ne correspond pas), qui passe par le
  moteur partagé via IPC. L'édition d'une règle de dépôt depuis le Deck écrit
  le fichier du dépôt, ce qui change son hash : ré-approbation implicite par
  l'opérateur au moment de l'enregistrement.
- Canaux IPC (chaîne `add-deck-view`) : `rules:list`, `rules:setEnabled`,
  `rules:saveGlobal`, `rules:saveRepo`, `rules:approveRepo`, `rules:test`.
  - Tout argument `projectDir` est revalidé côté main contre l'ensemble des
    répertoires de travail autorisés (`requireWorkDir`, entrée hostile n°3).
  - Proposition de tier : les canaux qui modifient un garde-fou
    (`setEnabled`, `save*`, `approveRepo`) ne sont pas joignables par le
    companion.
- Visuel : `DESIGN.md` + skill `deck-design` ; aucun contrôle natif, aucun
  emoji. Clés i18n dans toutes les locales (parité).
- Toggles des règles Kory : liste `ttsrDisabled: string[]` dans la config
  globale, pour qu'une règle Kory ajoutée plus tard soit active par défaut.
  Toggles des règles globales et de dépôt : `ttsrEnabled`, clés préfixées par
  la source.

## 5. Le CLI `kory-rules`

`desktop/cli/kory-rules.ts`, compilé en `deck-plugin/bin/kory-rules.mjs`
(nouvelle cible dans le script de build). Il s'exécute dans la session de
l'agent, avec `bun`, sur le fichier du dépôt courant par défaut.

| Commande | Effet | Code de sortie |
|---|---|---|
| `check [fichier]` | valide le format (règles ci-dessous) ; liste toutes les erreurs, pas seulement la première | 0 si valide, 1 sinon |
| `list` | règles du fichier + statut lu dans `$CLAUDE_PEERS_TTSR_FILE` : `active`, `en attente d'approbation`, `désactivée` | 0 |
| `test <id> --text "…"` / `--file <chemin>` | simule l'entrée d'outil et affiche correspond / ne correspond pas | 0 si le résultat attendu (`--expect match\|none`) est obtenu, 1 sinon |
| `scan <id>` | compte les correspondances dans `git ls-files` restreint aux `paths` de la règle | 0 ; avertissement si une règle `deny` sur `Write` touche du code existant |

Règles de validation (`parseRulesFile`, partagé) :

- `version === 1` ; `rules` est un tableau de 50 éléments au plus ; fichier de
  64 Kio au plus ;
- `id` kebab-case et unique ; énumérations `event`, `tools`, `field` et `mode`
  respectées ; `field` compatible avec les outils et l'événement ; pas de
  `deny` en `PostToolUse` ;
- `pattern` compile avec les flags donnés ;
- **rejet d'un motif qui correspond à la chaîne vide** : une règle `deny` qui
  correspond à tout bloquerait l'agent sur chaque appel ;
- rejet heuristique des quantificateurs imbriqués (`(a+)+`, `(\w*)*`). Ce
  n'est pas une garantie contre le ReDoS : le moteur de regex JS n'a pas de
  délai d'exécution, le plafond de taille (§4.3) et le `timeout` du hook
  bornent le reste ;
- `paths` : globs relatifs, sans `..`, sans racine absolue ;
- `message` non vide, 400 caractères au plus ;
- champ inconnu = erreur.

Pas de commande `add` : l'agent édite le JSON avec Edit, puis lance `check`. Un
`add` à drapeaux serait plus long à écrire que l'édition elle-même.

## 6. La skill `repo-rules`

`desktop/deck-plugin/skills/repo-rules/SKILL.md`. Livrée dans le plugin
embarqué : présente dans les seules sessions Kory, projetée en sandbox avec le
reste du plugin (§8).

Frontmatter :

```yaml
---
name: repo-rules
description: Add or change a repo-specific guard rule (.claude/koryphaios/rules.json) that blocks or warns on a tool call matching a regex. Use when the same mechanical mistake recurs in this repo, or when the operator asks for a rule. Not for judgment rules.
allowed-tools: Bash(bun "${CLAUDE_PLUGIN_ROOT}/bin/kory-rules.mjs" *)
---
```

La description reste courte : c'est le seul coût payé à chaque tour. C'est
aussi ce qui informe l'agent que le mécanisme existe. Pas de ligne
`SessionStart`, pas d'outil MCP.

Contenu du corps :

1. **Quand créer une règle** : erreur mécanique récurrente, détectable sur
   l'entrée d'un outil. Contre-exemples : les règles de jugement (elles restent
   dans CLAUDE.md).
2. **Format** : le §3 en condensé, plus un exemple complet.
3. **Marche à suivre** : éditer le fichier, `check`, `test --expect match` sur
   un cas positif et `--expect none` sur un cas négatif, `scan`, puis
   **prévenir l'opérateur** qu'une approbation l'attend : la demande s'ouvre
   dans la fenêtre d'approbation Kory, où l'opérateur l'approuve après l'avoir
   lue en entier ; « Plus tard » laisse le fichier en attente.
   La règle est inactive tant qu'elle n'est pas approuvée ; ne pas le présenter
   comme fait.
4. **Interdits** :
   - ne jamais désactiver, supprimer ou élargir une règle existante sans
     demande de l'opérateur ;
   - pas de `deny` sur `Write` pour un motif déjà présent dans le code
     (`scan` le montre) ;
   - pas de règle de jugement ;
   - un `message` impératif, qui donne le remède, pas seulement l'interdit.

Le chemin `${CLAUDE_PLUGIN_ROOT}` est substitué dans le contenu d'une skill de
plugin et dans `allowed-tools` (doc Skills de Claude Code, vérifiée le
2026-09-25) : le CLI s'exécute sans invite de permission.

## 7. Phases

Chaque phase est livrable seule.

| Phase | Contenu | Sortie visible |
|---|---|---|
| **P0 : sondes** | (a) latence d'un hook bun par appel d'outil sur la machine cible ; (b) `additionalContext` sans décision en `PreToolUse` dans la version de Claude Code visée ; (c) livraison d'un fichier en sandbox (§8) ; (d) cohabitation avec les hooks AiDex de l'opérateur | mesures notées dans le corps du commit P1 |
| **P1 : noyau** | `ttsr-rules.ts` (validateur, extraction, moteur, hash) + `ttsr-builtin.ts` + tests | aucune |
| **P2 : hook** | `ttsr-hook.ts`, entrées `hooks.json`, cible de build, compilation du fichier effectif par tuile, env `CLAUDE_PEERS_TTSR_FILE`, `ttsrDisabled` dans la config | règles Kory actives |
| **P3 : CLI + skill** | `kory-rules` (`check`, `list`, `test`, `scan`), skill `repo-rules`, jeu d'essai §2.2 | un agent peut rédiger une règle (inactive) |
| **P4 : approbation** | store des approbations, watcher sur le `rules.json` du dépôt, recompilation | les règles de dépôt approuvées s'appliquent |
| **P5 : Réglages** | catégorie « Règles », tableau, modale Voir/Éditer + Tester, IPC, i18n | gestion complète depuis le Deck |
| **P6 : sandbox** | fichier effectif livré dans le conteneur et rafraîchi (§8) | parité host/sandbox |

Avant P5, l'opérateur approuve par un moyen minimal (dialogue au démarrage de
la tuile, sur le modèle de `launch-approval.ts`) pour que P4 soit utilisable
sans UI dédiée.

## 8. Points ouverts

1. **Sandbox.** Le plugin est copié dans le conteneur (`sandbox-service.ts`),
   mais le fichier effectif vit dans `userData` côté host. Il faut reprendre le
   mécanisme qui rend `CLAUDE_PEERS_APPROVAL_FILE` (`approval-runtime.ts`)
   utilisable dans une session sandbox, et le rafraîchissement à chaud
   (entrée hostile n°5 : copier, jamais monter). Non instruit dans ce lot.
2. **Superviseur** : règles Kory seules, ou aucune (§4.2).
3. **Latence** : un processus bun par appel d'outil ciblé. Aucune mesure
   disponible ; P0 tranche. Si c'est trop lent : une seule entrée `hooks.json`
   par événement (déjà le cas), et une sortie la plus précoce possible quand le
   fichier effectif est vide.
4. **Répétition des `warn`** : une règle `warn` se redéclenche à chaque appel
   correspondant, et coûte à chaque fois. Option v2 : `repeat: "once"` par
   session, avec un petit état dans le répertoire de la tuile.
5. **Faux positifs de `Write`** : une réécriture complète teste tout le
   fichier, code existant compris. Mitigation : `scan` dans la skill, et les
   règles `warn` ciblent de préférence `Edit`.

## 9. Tests (voir `TESTING.md`)

- **Validateur** : un cas par règle de rejet du §5, dont le motif qui
  correspond à la chaîne vide, le champ inconnu, l'id dupliqué et le `deny` en
  `PostToolUse`.
- **Moteur** : des fixtures de payload par outil (même logique que
  `tests/fixtures/roadmap-guard/`), dont MultiEdit à plusieurs éditions et le
  filtre `paths`.
- **Garantie « warn n'émet jamais allow »** : une assertion dont le message
  nomme l'invite de permission qu'elle protège.
- **Chemins** : filtre `paths` sous un préfixe symlinké construit par le test
  (section « Cross-platform tests »).
- **Approbations** : deux worktrees du même `project_key` avec deux hashes, les
  deux restent approuvés ; une modification du fichier le remet en attente ; un
  fichier invalide n'expose aucune règle.
- **Plugin** : un test qui vérifie que le chemin du CLI cité par la skill
  existe dans la sortie du build, sur le modèle de
  `tests/desktop-deck-plugin-agent-refs.test.ts`.
- **Locales** : parité des nouvelles clés i18n.

## 10. Hors périmètre

- Règles jugées par un modèle (`question` chez omp) et règles sur arbre
  syntaxique (`astCondition`).
- Interruption du flux de génération (impossible depuis les hooks de Claude
  Code).
- Règles de dépôt appliquées sans approbation, quelle que soit l'option.
- Outil MCP de gestion des règles : son coût par tour n'est pas justifié pour
  un usage aussi ponctuel.

## 11. Écarts entre ce brief et l'implémentation

Le code livré s'écarte du brief sur les points suivants ; ce sont eux qui font
foi.

- **Toggles** : une seule liste `ttsrDisabled` (pas de `ttsrEnabled`), clés
  `kory/<id>`, `user/<id>`, `repo/<project_key>/<id>`. Une règle de dépôt est
  active dès que son fichier est approuvé, sauf désactivation ; deux projets
  portant le même id de règle ne partagent pas de toggle.
- **Fichier effectif** : `sessions/<groupId>/ttsr/<def.id>.json` (répertoire de
  session de la fenêtre), pas `userData` : `userData` est partagé entre
  fenêtres, et une tuile restaurée réutilise son `def.id`. La trace du hook
  (`CLAUDE_PEERS_TTSR_LOG`) est à côté, relue par le poller du Deck et versée
  dans `reportError('ttsr-hook', …)`.
- **Superviseur** : règles Kory seules (§8.2 tranché).
- **Sandbox** (§8.1 tranché) : copie dans le répertoire d'exécution du
  conteneur (`/kory-run/ttsr-<sessionId>.json`, montage déjà existant et
  possédé par le Deck), aucun nouveau montage ; rafraîchie à chaque
  recompilation, restaurée si le conteneur la modifie.
- **Racine du projet côté hook** : toplevel git de `CLAUDE_PROJECT_DIR`,
  calculé seulement quand une règle à `paths` a déjà correspondu, pour être
  cohérent avec le Deck et le CLI quand la session est lancée dans un
  sous-répertoire.
- **Vitesse des motifs** : le validateur synchrone ne suffit pas contre le
  ReDoS. Une sonde chronométrée (worker, budget par entrée, échéance dure)
  passe chaque motif sur des entrées adversariales construites à partir du
  motif (longues répétitions de ses caractères littéraux, des caractères de
  ses classes et propriétés Unicode, de graines par défaut, dont une
  majuscule, un chiffre et, avec le flag `u`, des caractères non ASCII) ;
  elle tourne dans `kory-rules check`, aux enregistrements depuis le Deck et
  à chaque chargement d'un fichier global ou de dépôt, avant toute
  compilation ou approbation. C'est une heuristique : elle écarte les
  explosions déclenchées par la répétition d'une graine ou d'une paire, pas
  tout motif lent (une entrée qui alterne trois classes, par exemple, peut
  lui échapper). La garantie tient ailleurs : le hook évalue les `deny`
  d'abord, règles Kory en tête, et s'arrête au premier, donc une règle lente
  peut retarder le hook mais ne peut plus annuler un blocage Kory. Le champ
  `command` est plafonné à 16 Kio.
- **Approbation par racine** : le magasin garde, en plus de l'ensemble des
  hashes approuvés par `project_key`, le hash appliqué par chaque racine
  canonique de projet. Toute autre version à cette racine, y compris une
  version antérieurement approuvée, repasse en attente ; une racine sans
  hash (nouveau worktree) applique et adopte un hash déjà approuvé pour sa
  clé. Un fichier appliqué qui change ou disparaît est tracé une fois. Le
  dialogue d'approbation montre tous les champs de toutes les règles en
  entier, ou renvoie vers Réglages > Règles quand c'est trop long ; au plus
  un dialogue ouvert par racine et un par minute.
- **`Write` et le code existant** (§8.5 tranché) : une règle `added` ne se
  déclenche sur un `Write` que si le nouveau contenu contient plus
  d'occurrences du motif que le fichier actuel sur disque. Seul ce que l'agent
  ajoute est jugé ; `Edit` et `MultiEdit` sont inchangés.
- **Règles Kory** : les commandes git ne sont reconnues qu'en position de
  commande (une mention dans un message de commit ou un motif de grep ne
  déclenche pas) ; `empty-catch` exclut le Markdown et accepte un catch dont
  le commentaire s'explique ; `secret-literal` exclut les valeurs d'exemple
  documentées. Un test parcourt `git ls-files` et vérifie qu'aucune règle
  Kory ne bloque la réécriture d'un fichier suivi.
- **Validation** : rejet aussi des motifs qui correspondent à un échantillon
  banal (`a`, `x y`, `\n`, `0`, `_`) et de `\p{…}` sans le flag `u` ;
  `rules:test` s'exécute dans un worker avec échéance, jamais sur le thread
  principal d'Electron ; `kory-rules check` et `test --file` refusent un
  fichier hors de la racine git.
- **`kory-rules list`** : ne distingue pas « en attente » de « désactivée »
  (le fichier effectif ne contient que les règles actives) et l'annonce comme
  telle ; la skill demande à l'agent de ne pas relancer l'opérateur.
- **Poll, pas watcher** (§4.2, §7 P4) : le `rules.json` du dépôt, le fichier
  global et le magasin d'approbations sont relus toutes les 2 s
  (`TTSR_POLL_MS`, `ttsr-service.ts`) et re-hachés ; les tuiles concernées
  sont recompilées et `rules:changed` diffusé. Raison : le Deck n'a aucun
  `fs.watch` en service dont reprendre les garde-fous, et un poll voit les
  écritures faites depuis l'intérieur d'un conteneur sur `/work`, ce qu'un
  watcher hôte ne garantit pas selon le moteur et le système de fichiers.
  Conséquence : une modification met jusqu'à 2 s à retirer ses règles.
- **Canaux IPC** : noms en kebab (`rules:list`, `rules:set-enabled`,
  `rules:save-global`, `rules:save-repo`, `rules:approve-repo`,
  `rules:test`). `rules:list` est un canal de lecture (tier 0) ; les cinq
  autres sont tier 3 et refusés au companion, `rules:test` compris : il ne
  modifie rien, mais exécute une regex arbitraire, et un téléphone appairé ne
  doit pas pouvoir consommer du CPU hôte par ce biais.
- **Durcissements hors brief**, détaillés dans `DESKTOP.md` (« Guard rules ») :
  - tout fichier qu'un agent peut écrire (`rules.json` du dépôt, cible d'un
    `Write` côté hook, journal du hook en sandbox) est lu par `readBounded`
    (`shared/ttsr-fs.ts`) : une seule ouverture, taille plafonnée, contrôles
    sur le descripteur (`fstat`). Sur POSIX l'ouverture ne suit pas de lien et
    ne bloque pas (`O_NOFOLLOW`, `O_NONBLOCK`) ; sous Windows, où ces drapeaux
    n'existent pas, seuls le refus `lstat` préalable et les contrôles `fstat`
    s'appliquent, avec une fenêtre entre les deux ;
  - un `rules.json` ou un `.claude/` qui est un lien symbolique, ou qui se
    résout hors de la racine du projet, est refusé en lecture comme en
    écriture ;
  - le journal du hook (`CLAUDE_PEERS_TTSR_LOG`) est relu par le poller,
    caractères de contrôle neutralisés, lignes tronquées, au plus
    `TTSR_LOG_MINUTE_LINES` par minute et par tuile puis une ligne de synthèse ;
  - tout texte d'origine agent affiché dans le dialogue d'approbation passe
    par `displaySafe` (`ttsr-dialog.ts`) : sauts de ligne, caractères de
    contrôle, bidi et invisibles ne peuvent pas façonner le texte du Deck.
- **Ce que le TTSR n'est pas** : un contrôle de sécurité contre un agent
  sandboxé. `/kory-run` est monté en écriture dans le conteneur ; l'agent peut
  réécrire sa copie du fichier effectif entre deux passages du poll, qui la
  restaure et le trace, mais les appels d'outils émis dans cet intervalle ne
  sont pas gardés. Cette restauration ne se déclenche que sur un changement de
  signature stat (inode, type, taille, mtime) : une réécriture par fichier
  neuf puis renommage est détectée ; seule une réécriture en place qui
  conserve taille et mtime n'est ni restaurée ni tracée. Le TTSR est une aide à la discipline d'un agent coopératif
  (règles Kory, globales, de dépôt approuvées) ; l'isolement d'un agent
  supposé compromis relève de la sandbox elle-même (`desktop/docs/sandbox.md`),
  jamais d'un hook qu'il exécute lui-même.
- **Sondes P0** : (a) latence mesurée à ~33 ms par invocation sans règle et
  ~35 ms avec les six règles Kory, dominée par le démarrage de bun ;
  (c) couverte par la livraison sandbox ci-dessus ; (b) et (d) mesurées sur
  Claude Code 2.1.283, `claude -p` headless (haiku), plugin jetable :
  (b) OUI, un `warn` sans `permissionDecision` livre son `additionalContext`
  verbatim au modèle (mot de code reproduit) ; (d) OUI avec réserve, un `deny`
  TTSR tient au milieu de 14 hooks `PreToolUse` Bash, hooks globaux de
  l'opérateur compris, mais la précédence `deny` contre `deny` face à un autre
  hook qui décide à temps n'est pas mesurée (le hook global concurrent a
  expiré sans décider).
