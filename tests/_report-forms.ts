// A reportError message built at run time can carry an error's text past the sink's sort, so
// each such form is listed in BUILT_MESSAGES.
// A scan of the text: an alias such as `const report = reportError` is not followed.

/** Index one past the quoted or template text opening at `open`. */
function textEnd(source: string, open: number): number {
  const quote = source[open]!;
  let i = open + 1;
  while (i < source.length) {
    if (source[i] === "\\") i += 2;
    else if (source[i] === quote) return i + 1;
    else if (quote === "`" && source.startsWith("${", i)) i = readArguments(source, i + 2).end;
    else i++;
  }
  throw new Error(`unclosed text at ${source.slice(open, open + 60)}`);
}

/** The top-level arguments from `start` to the closing bracket, and the index one past it. */
function readArguments(source: string, start: number): { args: string[]; end: number } {
  const args: string[] = [];
  let depth = 0;
  let current = "";
  let i = start;
  while (i < source.length) {
    const c = source[i]!;
    if (source.startsWith("//", i)) {
      i = source.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (source.startsWith("/*", i)) {
      i = source.indexOf("*/", i) + 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const end = textEnd(source, i);
      current += source.slice(i, end);
      i = end;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) {
        if (current.trim()) args.push(current.trim());
        return { args, end: i + 1 };
      }
      depth--;
    }
    if (c === "," && depth === 0) {
      args.push(current.trim());
      current = "";
    } else current += c;
    i++;
  }
  throw new Error(`unclosed call at ${source.slice(start, start + 60)}`);
}

const LITERAL = /^\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\$]|\\.|\$(?!\{))*`)\s*/;

/** Quoted texts and templates without interpolation, alone or concatenated. */
function isLiteral(expression: string): boolean {
  let rest = expression;
  for (;;) {
    const piece = LITERAL.exec(rest);
    if (!piece) return false;
    rest = rest.slice(piece[0].length);
    if (rest === "") return true;
    if (!rest.startsWith("+")) return false;
    rest = rest.slice(1);
  }
}

// `reportError(scope, message, error?)` is the log's own; an injected `reportError(message, error?)` has no scope.
function messageOf(args: string[]): string {
  const scoped =
    args.length === 3 || (args.length === 2 && (/^['"][\w:-]+['"]$/.test(args[0]!) || /\bscope\b/.test(args[0]!)));
  return scoped ? args[1]! : args[0]!;
}

/** Whitespace and comments, which may separate a name from its parenthesis. */
const GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*`;
const CALL = new RegExp(String.raw`\breportError${GAP}(?:\?\.${GAP})?\(`, "g");

/** `file: message` for each reportError call whose message is not made of literals alone. */
export function builtMessages(file: string, source: string): string[] {
  const text = source.split("\r\n").join("\n");
  return [...text.matchAll(CALL)].flatMap((call) => {
    const { args } = readArguments(text, call.index + call[0].length);
    // A signature declares typed parameters; it is not a call.
    if (args.length === 0 || /^\w+\??:\s/.test(args[0]!)) return [];
    const message = messageOf(args);
    return isLiteral(message) ? [] : [`${file}: ${message.replace(/\s+/g, " ")}`];
  });
}

/** Both directions of the difference, each entry counted as many times as it occurs. */
export function compareForms(found: readonly string[], known: readonly string[]): { added: string[]; gone: string[] } {
  const gone = [...known];
  const added = found.filter((entry) => {
    const at = gone.indexOf(entry);
    if (at < 0) return true;
    gone.splice(at, 1);
    return false;
  });
  return { added, gone };
}

export const BUILT_MESSAGES: readonly string[] = [
  "approval-runtime.ts: `broker refused operator trust (${trust}); remote approvals are unavailable`",
  "approval-runtime.ts: `broker returned an invalid mandate expiry for ${callerRef}; it keeps its previous expiry`",
  "approval-runtime.ts: `broker returned an invalid mandate expiry for ${callerRef}; the mandate is refused`",
  "approval-runtime.ts: `could not mint the mandate of ${callerRef}`",
  "approval-runtime.ts: `could not renew the mandate of ${callerRef}; it keeps its previous expiry`",
  "approval-runtime.ts: `could not revoke the mandate of ${callerRef}; it ends with its run credential`",
  "approval-runtime.ts: `mandate for ${callerRef} already requested with another authority; kept as ${existing.authority}`",
  "approval-runtime.ts: `the mandate of ${callerRef} was not ready within ${MANDATE_WAIT_MS} ms`",
  "approval-store.ts: `settings unreadable (${file}) — using defaults`",
  "approval-window.ts: `${rejectedSuppressed} rejected senders suppressed`",
  "approval-window.ts: `Approval window did not show within ${APPROVAL_WINDOW_SHOW_TIMEOUT_MS} ms`",
  "approval-window.ts: `Rejected approval-window verdict: ${result.reason}`",
  "approval-window.ts: `approval-reader: ${dropped}${message}`",
  "approval-window.ts: message",
  "approval-window.ts: message",
  "atomic-write.ts: `left the temp file ${tmp} behind`",
  "avatar-appearance.ts: `appearance unreadable (${file})`",
  "avatar-appearance.ts: `avatar position ignored for screen ${JSON.stringify(screenId)}`",
  "avatar-appearance.ts: `cannot write ${file}`",
  "avatar-assembly.ts: message",
  "avatar-bubble-window.ts: `avatar-bubble renderer: ${dropped}${safeLine(args[0].slice(0, RENDERER_ERROR_MAX_CHARS))}`",
  "avatar-bubble-window.ts: message",
  "avatar-counters.ts: `invalid inbox unread count (${String(value)}), bounded before the Avatar snapshot`",
  "avatar-entry.ts: message",
  "avatar-entry.ts: message",
  "avatar-locale.ts: `cannot read the Deck locale from ${file}`",
  "avatar-registry.ts: `${file} has an invalid rendezvous record`",
  "avatar-registry.ts: `${file} is not valid JSON (${errorName})`",
  "avatar-registry.ts: `cannot read ${file}`",
  "avatar-registry.ts: `cannot release ${file}`",
  "avatar-settings.ts: `cannot write ${file}`",
  "avatar-settings.ts: `settings unreadable (${file})`",
  "avatar-tray.ts: `Avatar Tray icon missing or unreadable: ${iconPath}`",
  "avatar-window-controller.ts: `Avatar effect ${effect.kind} failed outside its failure path`",
  "avatar-window-controller.ts: effect.message",
  "avatar-window-controller.ts: message",
  "avatar-window.ts: `${suppressed} Avatar renderer errors suppressed; ${message}`",
  "avatar-window.ts: message",
  "companion-server.ts: `client ${ctx.addr} slow — dropping pty:data frames`",
  "companion-server.ts: `static serve failed for ${rel}`",
  "companion-server.ts: `ws error (${addr})`",
  "companion-server.ts: msg",
  "deck-control.ts: `demo spawn ${message}`",
  "deck-control.ts: `inbox ${request.op} by ${caller.callerId} failed`",
  "deck-control.ts: `inbox ${request.op} by ${caller.callerId} refused: ${tile.unavailable}`",
  "deck-control.ts: `invalid agent spawn cap (${String(value).slice(0, 40)}), applying ${SPAWN_CAP}`",
  "desk-session.ts: `desk-session back-channel for tile ${token} is not valid JSON`",
  "directive-run.ts: `context clear failed for \"${peerId}\"`",
  "directive-run.ts: `context clear failed for \"${peerId}\"`",
  "directive-run.ts: `context resume for \"${peerId}\" is pending until WebSocket reconnects`",
  "directive-run.ts: `context resume status unknown for \"${peerId}\"`",
  "directive-run.ts: `directive card \"${item.title}\" carries no valid command; skipped`",
  "directive-run.ts: `directive card \"${item.title}\": ${reason} for \"${peerId}\" has no card report entry; left out`",
  "directive-run.ts: message",
  "directive-run.ts: rotationObserved ? `context resume status unknown for \"${peerId}\"` : `context clear failed for \"${peerId}\"`",
  "dispatch.ts: `${what}, detail in the Deck log file`",
  "dispatch.ts: `${what}, detail in the Deck log file`",
  "dispatch.ts: `${what}, detail in the Deck log file`",
  "dispatch.ts: `could not post the unresolved-target note for \"${item.title}\"`",
  "dispatch.ts: `directive execution threw after done-upsert for \"${item.title}\"`",
  "dispatch.ts: `dispatch of ${tag} failed, detail in the Deck log file`",
  "dispatch.ts: `dispatch request ${req.id} could not be resolved`",
  "dispatch.ts: `dispatch request ${req.id} failed to dispatch`",
  "dispatch.ts: `stop notice for \"${written.item.title}\" failed after the card was released`",
  "dispatch.ts: `stop of \"${item.title}\" could not be written`",
  "dispatch.ts: `wave member \"${item.title}\" failed to unqueue, not tracked`",
  "dispatch.ts: message",
  "file-lock.ts: `${lockPath} is already held by this process`",
  "file-lock.ts: `cannot canonicalize the directory of ${lockPath}`",
  "file-lock.ts: `cannot close the lock database ${lockPath}`",
  "file-lock.ts: `cannot open the lock database ${lockPath}`",
  "file-lock.ts: `cannot release the lock ${lockPath}`",
  "file-lock.ts: `cannot take the lock ${lockPath}`",
  "image-preview-service.ts: message",
  "inbox-actions.ts: `${callerId} ${request.op}: the broker answered ${res.status} without JSON`",
  "inbox-actions.ts: `${line} (${outcome.cause})`",
  "inbox-store.ts: message",
  "index.ts: `\"${session?.name ?? id}\" had its \"needs you\" flag dismissed while approval ${pending} is still open remotely — an answer sent from a phone cannot be typed in until that session asks again`",
  "index.ts: `${subject} announce failed`",
  "index.ts: `append-system-prompt-file outside state dir, refusing to read: ${hostPromptPath}`",
  "index.ts: `append-system-prompt-file unreadable: ${hostPromptPath}`",
  "index.ts: `broker stop marker ${reading.problem}; the broker is treated as stopped`",
  "index.ts: `broker unreachable: ${status.lastError ?? 'unknown error'}`",
  "index.ts: `child process gone: ${details.type} (${details.reason}, exit ${details.exitCode})`",
  "index.ts: `clear_reload failure announce failed for \"${peerId}\"`",
  "index.ts: `failed to remove team-lead mcp config for ${callerId}`",
  "index.ts: `failed to sweep stale team-lead mcp config ${name}`",
  "index.ts: `failed to write composed append-system-prompt file for ${sessionId}`",
  "index.ts: `loopback broker did not start from ${outcome.script}`",
  "index.ts: `manual delete in the ${domain} Courrier failed for ${ids.length} id(s)`",
  "index.ts: `refused template path outside the allowed dirs: ${path}`",
  "index.ts: `refused to open a non-http(s) external link: ${url}`",
  "index.ts: `refused to open a non-http(s) external link: ${url}`",
  "index.ts: `refusing to compose append-system-prompt file: sessionId is not a uuid (${sessionId})`",
  "index.ts: `rejected config:set agentSpawnCap (${String(patch.agentSpawnCap).slice(0, 40)}), kept ${config.agentSpawnCap}`",
  "index.ts: `rejected config:set normalizeTerminalCopy (${String(patch.normalizeTerminalCopy).slice(0, 40)})`",
  "index.ts: `rejected config:set projectDir override (${patch.projectDir})`",
  "index.ts: `rejected config:set startSupervisorOnLaunch (${String(patch.startSupervisorOnLaunch).slice(0, 40)})`",
  "index.ts: `rejected config:set thalposAutostart (${String(patch.thalposAutostart).slice(0, 40)})`",
  "index.ts: `render process gone (${details.reason}, exit ${details.exitCode})`",
  "index.ts: `scope secret file unreadable: ${path}`",
  "index.ts: `session purge of the ${domain} Courrier failed (broker-side rows may stay)`",
  "index.ts: `statusLine script path cannot be quoted into a command (${hook}); tiles show no model or context fill`",
  "index.ts: `supervisor spawn plan refused: ${entries.length} display entr${entries.length === 1 ? 'y' : 'ies'} vs ${plan.length} raw plan entr${plan.length === 1 ? 'y' : 'ies'} -- misaligned, refusing rather than trusting an unreliable footprint`",
  "index.ts: `template file is missing or invalid: ${path}`",
  "index.ts: `the answer to \"${revealFormatChars(approval.title)}\" (from ${approval.answered_via}) reached no open tile \"${tile || 'none'}\". It is kept undelivered and typed in only if that tile comes back asking; otherwise answer it in the terminal.`",
  "index.ts: `the answer to \"${revealFormatChars(approval.title)}\" (from ${approval.answered_via}) was NOT typed into \"${live.name}\": ${reason}. Answer the dialog in the terminal.`",
  "index.ts: `the answer to \"${revealFormatChars(approval.title)}\" (from ${approval.answered_via}) was NOT typed into \"${live?.name ?? tile}\": ${match.reason}. Answer the dialog in the terminal.`",
  "index.ts: `the answer to \"${revealFormatChars(approval.title)}\" (from ${approval.answered_via}) was never typed into \"${live?.name ?? tile}\": the session stopped asking. Answer it in the terminal.`",
  "index.ts: `the answer to \"${revealFormatChars(approval.title)}\" could not be typed into \"${live?.name ?? tile}\": ${reason}`",
  "index.ts: m",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: message",
  "index.ts: notice",
  "index.ts: text",
  "index.ts: text",
  "index.ts: text",
  "index.ts: why",
  "ipc.ts: `agents:stop ${stopMode}: lock call failed`",
  "ipc.ts: `export to ${res.filePath} failed`",
  "ipc.ts: `inbox:reply received a malformed entry or text (entry ${typeof rawEntry}, text ${typeof text})`",
  "ipc.ts: `template:write ${name || '(unnamed)'}: multiple sessions had lead: true, kept only ` + `the first (demoted: ${parsed.demotedLeadNames.join(', ')})`",
  "ipc.ts: m",
  "ipc.ts: m",
  "ipc.ts: m",
  "ipc.ts: typeof message === 'string' ? message.slice(0, 2000) : String(message)",
  "link-opener.ts: `${what} (${detail}): ${path.slice(0, 200)}`",
  "link-opener.ts: `exclusion entry unreadable (${resolved.code}): ${entry.slice(0, 200)}`",
  "link-opener.ts: `link open failed: ${parsed.path.slice(0, 200)}`",
  "link-opener.ts: `link refused (${reason}): ${target.slice(0, 200)}`",
  "link-opener.ts: `link resolve failed: ${parsed.path.slice(0, 200)}`",
  "link-opener.ts: `openExternal failed: ${parsed.url.slice(0, 200)}`",
  "link-opener.ts: `openPath failed: ${failure}`",
  "link-opener.ts: `readlink failed: ${prefix.slice(0, 200)}`",
  "lot-gestures.ts: `lot ${what} failed${target}${status}, detail in the Deck log file`",
  "migrate-data-dir.ts: `could not copy legacy ${name} into ${destDir}`",
  "migrate-data-dir.ts: `could not write the \"${name}\" migration sentinel at ${file}; the migration will run again at the next launch and may restore files deleted since`",
  "peers-config-store.ts: `${path} is not a JSON object; refusing to overwrite it`",
  "peers-config-store.ts: `${path} is not valid JSON; refusing to overwrite it`",
  "peers-config-store.ts: `cannot create the directory of ${path}`",
  "peers-config-store.ts: `cannot read ${path}; the replica opt-in was not written`",
  "peers-config-store.ts: `cannot write ${path}; the replica opt-in was not saved`",
  "permission-lease-runtime.ts: `permission lease pulse failed for ${handle.tileId}`",
  "permission-lease-runtime.ts: `permission lease removal failed for ${handle.tileId}`",
  "permission-lease-runtime.ts: `permission lease temporary removal failed for ${handle.tileId}`",
  "process-failure-guard.ts: `cannot show startup failure (${kind})`",
  "process-failure-guard.ts: kind",
  "project-files.ts: refusal",
  "pty-manager.ts: `failed to kill retired PTY for tile ${retired.id} pid ${retired.pid}`",
  "pty-manager.ts: `failed to resize PTY for tile ${id}`",
  "pty-manager.ts: `kill not acknowledged for tile ${retired.id} pid ${retired.pid}`",
  "pty-manager.ts: `kory-job: tree kill disabled for tile ${id}`",
  "roadmap-service.ts: `${path}: no complete answer within ${timeoutMs} ms`",
  "roadmap-service.ts: `${route}: dropped ${dropped} conflict(s) missing a usable local or remote side`",
  "roadmap-service.ts: `${route}: dropped ${dropped} item(s) with no usable id/project_key`",
  "roadmap-service.ts: `${route}: facets.${dim} dropped ${dropped} malformed bucket(s)`",
  "roadmap-service.ts: `${route}: facets.${dim} was not an array; rejecting whole facets payload`",
  "roadmap-service.ts: `${route}: facets.triage is not the five roles counted once each; rejecting whole facets payload`",
  "roadmap-service.ts: `${route}: response item has no usable id/project_key`",
  "roadmap-service.ts: `${route}: response items was not an array; treated as empty`",
  "roadmap-service.ts: `${route}: response items was not an array; treated as empty`",
  "roadmap-service.ts: `${route}: response was not an object; treated as a non-replica broker`",
  "roadmap-service.ts: `atomic dispatch ${request.action} lost its answer`",
  "roadmap-service.ts: `atomic dispatch ${request.action}: answer ${res.status} is not a known outcome`",
  "roadmap-service.ts: `atomic dispatch ${request.action}: broker answered ${res.status}`",
  "roadmap-service.ts: `atomic dispatch ${request.action}: unreadable answer (${res.status})`",
  "safe-storage-cipher.ts: `safeStorage ${operation} failed`",
  "sandbox-copy.ts: `copy plan truncated at ${out.length} file(s)`",
  "sandbox-service.ts: `config projection chown failed: ${owned.stderr.trim().slice(0, 400)}`",
  "sandbox-service.ts: `config projection failed for ${entry.name}: ${res.stderr.trim()}`",
  "sandbox-service.ts: `config projection pre-clean failed: ${cleaned.stderr.trim().slice(0, 400)}`",
  "sandbox-service.ts: `create failed for ${this.containerName}: ${this.lastError}`",
  "sandbox-service.ts: `deck-plugin projection chown failed: ${owned.stderr.trim().slice(0, 400)}`",
  "sandbox-service.ts: `deck-plugin projection failed: ${res.stderr.trim()}`",
  "sandbox-service.ts: `deck-plugin projection pre-clean failed: ${cleaned.stderr.trim().slice(0, 400)}`",
  "sandbox-service.ts: `failed to clean mod staging for ${copy.plugin}`",
  "sandbox-service.ts: `failed to clean sandbox process group for tile ${tileId}`",
  "sandbox-service.ts: `failed to read sandbox pid for tile ${tileId}`",
  "sandbox-service.ts: `ignored-file copy failed: ${rel}`",
  "sandbox-service.ts: `mod verification failed for ${copy.plugin}`",
  "sandbox-service.ts: `orphaned mod stagings in ${containerId}: ${detail}`",
  "sandbox-service.ts: `projection remove failed: ${res.stderr.trim().slice(0, 400)}`",
  "sandbox-service.ts: `projection scrub failed: ${res.stderr.trim().slice(0, 400)}`",
  "sandbox-service.ts: `refusing invalid sandbox pid for tile ${tileId}`",
  "sandbox-service.ts: `sandbox cleanup skipped for tile ${tileId}: no active launch`",
  "sandbox-service.ts: `start failed for ${this.containerName}: ${this.lastError}`",
  "serve-config.ts: `could not read serve.json (${elected.rel}): ${res.reason}`",
  "serve-config.ts: `could not read serve.json (${elected.rel}): ${res.stat.nlink} hard links`",
  "serve-config.ts: `refusing serve.json: ${elected.path} is a link`",
  "serve-ipc.ts: `serve reveal refused (${reason}): ${message}, detail in the Deck log file`",
  "serve-ipc.ts: `serve reveal refused (${reason}): ${message}`",
  "serve-ipc.ts: `serve start refused (${reason}): ${message}`",
  "serve-service.ts: `Serve effect ${effect.kind} failed outside its failure path`",
  "serve-service.ts: `Serve lifecycle event ${event.kind} failed`",
  "serve-service.ts: `could not write serve log ${file}`",
  "serve-service.ts: `login shell ${this.shell ?? '(unset)'} is not an absolute path listed in /etc/shells; capturing the login environment with ${shell}`",
  "session-service.ts: `${field} value refused by the flag allow-list, ${outcome}: ${JSON.stringify(rejected.slice(0, 64))}`",
  "session-service.ts: `Claude launch ${argsIssue.replace(/^contain/, 'contains')}; tile not launched`",
  "session-service.ts: `a turn signal listener of tile ${id} threw`",
  "session-service.ts: `cleanup failed for \"${name}\"`",
  "session-service.ts: `clodex bridge removed from ${resolved.wrapperRemoved} for sandbox launch`",
  "session-service.ts: `close escalation failed for ${id}`",
  "session-service.ts: `failed to clear the stale status file of \"${def.name}\"`",
  "session-service.ts: `failed to read the status file of \"${def.name}\"`",
  "session-service.ts: `failed to remove session handoff draft ${launch.additionalDirectory}`",
  "session-service.ts: `failed to remove the status file of \"${def.name}\"`",
  "session-service.ts: `failed to remove the statusLine cache of \"${def.name}\"`",
  "session-service.ts: `failed to sweep a stale statusLine file (${file})`",
  "session-service.ts: `ignored invalid terminal dimensions for tile \"${id}\"`",
  "session-service.ts: `input dropped: session \"${name}\" has no live terminal`",
  "session-service.ts: `launch mod plan refused: ${refusal}; tile not launched`",
  "session-service.ts: `mod \"${copy.plugin}\" omitted: ${verified.reason}`",
  "session-service.ts: `mod \"${diagnostic.plugin}\" omitted: ${diagnostic.reason}`",
  "session-service.ts: `no turn signal subscription for tile ${id}`",
  "session-service.ts: `permission lease setup failed for \"${def.name}\"`",
  "session-service.ts: `sandboxed spawn refused for \"${def.name}\"`",
  "session-service.ts: `session handoff helper missing (${helperPath})`",
  "session-service.ts: `session handoff setup failed for \"${def.name}\"`",
  "session-service.ts: `skill sequence on tile ${id} failed`",
  "session-service.ts: `skills settings unreadable, no sequence started on tile ${id}`",
  "session-service.ts: `spawn failed for \"${def.name}\" (cwd: ${def.cwd})`",
  "session-service.ts: `status file of \"${def.name}\" refused (${read.reason})`",
  "session-service.ts: `team-lead deck-control bridge refused for ${def.name}: ${SANDBOX_BRIDGE_REFUSAL}`",
  "session-service.ts: `team-lead deck-control bridge refused for ${input.name?.trim() || 'unnamed session'}: ${SANDBOX_BRIDGE_REFUSAL}`",
  "session-service.ts: message",
  "session-service.ts: resolved.bridgeIssue",
  "session-service.ts: statusSilenceMessage(def.name)",
  "session-turn-runner.ts: `sequence on tile ${tileId}: injection of step ${step + 1} failed`",
  "session-turn-runner.ts: `sequence on tile ${tileId}: no turn signal subscription`",
  "session-turn-runner.ts: `sequence on tile ${tileId}: state observer failed`",
  "snippet-store.ts: `delete ${String(JSON.stringify(path)).slice(0, 300)} failed`",
  "store.ts: `invalid agentSpawnCap (${String(raw.agentSpawnCap).slice(0, 40)}) in config.json, using ${SPAWN_CAP}`",
  "store.ts: `write failed: ${file}`",
  "store.ts: message",
  "template-store.ts: `${path}: multiple sessions had lead: true, kept only the first ` + `(demoted: ${parsed.demotedLeadNames.join(', ')})`",
  "template-store.ts: `delete ${String(JSON.stringify(path)).slice(0, 300)} failed`",
  "tile-injector.ts: message",
  "ttsr-regex-worker.ts: message",
  "ttsr-regex-worker.ts: message",
  "ttsr-service.ts: `approval prompt failed for ${req.projectDir}`",
  "ttsr-service.ts: `cannot canonicalize ${dir}`",
  "ttsr-service.ts: `cannot read ${path}`",
  "ttsr-service.ts: `cannot stat ${path} (${sig.slice(6)}); its rules are not loaded`",
  "ttsr-service.ts: `compiled guard rules of tile ${tile.id} failed validation, falling back to the Kory rules: ${check.errors.slice(0, 3).join('; ')}`",
  "ttsr-service.ts: `could not delete the guard rules files of tile ${deskId}`",
  "ttsr-service.ts: `could not delete the sandbox guard rules of tile ${tile.id}`",
  "ttsr-service.ts: `could not record the applied guard rules of ${state.root}`",
  "ttsr-service.ts: `could not refresh the sandbox guard rules of tile ${tile.id}`",
  "ttsr-service.ts: `could not rewrite the guard rules of tile ${tile.id}`",
  "ttsr-service.ts: `could not rewrite the guard rules of tile ${tile.id}`",
  "ttsr-service.ts: `could not write the global guard rules ${path}`",
  "ttsr-service.ts: `could not write the repo guard rules of ${project.root}`",
  "ttsr-service.ts: `global guard rules rejected (${errors.length} error(s)), none loaded: ${path}: ${errors.slice(0, 3).join('; ')}`",
  "ttsr-service.ts: `guard rules file of tile ${tile.id} was modified or removed outside the Deck; rewritten`",
  "ttsr-service.ts: `guard rules not delivered to the sandbox for tile ${deskId}`",
  "ttsr-service.ts: `guard rules unavailable for tile ${spec.id}; it runs without them`",
  "ttsr-service.ts: `hook log ${log.path} of tile ${tile.id}: ${what}`",
  "ttsr-service.ts: `no guard rules for tile ${JSON.stringify(spec.id)}: its id is not a uuid`",
  "ttsr-service.ts: `no guard rules in the sandbox: session id ${JSON.stringify(sessionId)} is not a uuid`",
  "ttsr-service.ts: `no guard rules in the sandbox: tile ${deskId} has no compiled rules file`",
  "ttsr-service.ts: `repo guard rules ${other.path} are ignored: ${state.entry.path} is in force and wins`",
  "ttsr-service.ts: `repo guard rules not approved for ${req.projectDir}: the file is now ${res.reason}`",
  "ttsr-service.ts: `repo guard rules of ${project.root} saved but their approval could not be stored`",
  "ttsr-service.ts: `repo guard rules rejected (${snap.errors.length} error(s)), none loaded: ${state.entry.path}: ${snap.errors.slice(0, 3).join('; ')}`",
  "ttsr-service.ts: `sandbox guard rules of tile ${tile.id} were modified or removed; restored`",
  "ttsr-service.ts: `tile ${tile.id}: ${cut}`",
  "ttsr-service.ts: `tile ${tile.id}: (+${r.suppressed} more lines suppressed by the rate limit; full log in ${tile.log.path}${tile.sandbox ? ` and ${tile.sandbox.log.path}` : ''})`",
  "ttsr-service.ts: m",
  "ttsr-service.ts: m",
  "ttsr-service.ts: m",
  "ttsr-service.ts: text",
  "turn-signal-server.ts: message",
  "usage-service.ts: msg",
  "workspace-lock.ts: `${file} does not name an owner`",
  "workspace-lock.ts: `${file} is not valid JSON`",
  "workspace-lock.ts: `cannot close the refused workspace lock ${path}`",
  "workspace-lock.ts: `cannot read the workspace lock ${file}`",
  "workspace-lock.ts: `cannot remove the lock of workspace ${ref.id}`",
  "workspace-lock.ts: `rewriting the unreadable lock of workspace ${ref.id}`",
  "workspace-lock.ts: unusableLockMessage(ref)",
  "workspace-lock.ts: unusableLockMessage(ref)",
  "workspace-service.ts: `heartbeat failed for workspace ${id}`",
  "workspace-service.ts: `heartbeat lost ownership of workspace ${id}, stopping`",
  "workspace-service.ts: `releaseOnQuit skipped releaseLock for ${this.currentId}: on-disk lock owned by another identity`",
  "workspace-service.ts: `restore(${id}) could not release the workspace after application failure`",
  "workspace-service.ts: `rewriting the missing, unreadable or dead JSON lock of the owned workspace ${id}`",
  "workspace-service.ts: `rewriting the missing, unreadable or dead JSON lock of the owned workspace ${ref.id}`",
  "workspace-service.ts: `startNew() skipped releaseLock for ${this.currentId}: on-disk lock owned by another identity`",
  "workspace-service.ts: `workspace ${id} exists in both project folders, nothing is done with it`",
  "workspace-service.ts: `workspace ${ref.id} has a snapshot that is not the owned one, saving stopped until the extra copy is removed`",
  "workspace-store.ts: `locateWorkspace refused workspace id ${JSON.stringify(String(id).slice(0, 80))}`",
  "worktree-service.ts: `init '${cmd}' failed in ${worktreePath}`",
  "xterm-screen.ts: message",
];
