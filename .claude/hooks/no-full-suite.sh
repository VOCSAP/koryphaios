#!/bin/bash
# PreToolUse gate on Bash: refuses the FULL bun test suite unless the caller is
# sequencing commits. Project-scoped (koryphaios), registered in
# .claude/settings.json -- deliberately NOT in the global settings, because the
# cost being avoided is specific to this suite (long wall-clock, large output;
# TESTING.md, "Cost budget").
#
# Rationale: workers do not commit, so they must run only a targeted test file.
# The full gate is run ONCE by whoever sequences the commits. See TESTING.md,
# "Who runs what", and CLAUDE.md.
#
# Exit 0 = allow, exit 2 = block (stderr is shown to the agent).
#
# SHAPE: allow-list, not deny-list. The rule is "a test invocation must name a
# test FILE", not "these spellings are forbidden". An unrecognised invocation
# therefore fails CLOSED (refused, surfaces the same second) rather than open.
#
# EXEMPTION: staged content in the hook's cwd. That is the only signal the
# caller cannot fake cheaply -- on this shared 8-session checkout, a worker who
# stages in order to unlock the suite has committed a LOUDER violation, visible
# to every other session in `git status`. Identity was not available: no field
# of the PreToolUse payload carries the agent or subagent name (measured
# 2026-08-04 against every hook in ~/.claude/hooks).

set -uo pipefail

INPUT=$(cat)

# --- Fast bail -------------------------------------------------------------
# This hook fires on EVERY Bash call, so the common case must cost nothing.
# If the raw payload does not even mention a candidate spelling, allow without
# spawning a parser. Plain ASCII, so a substring test on the raw JSON is safe.
case "$INPUT" in
  *bun*test*|*npm*test*) ;;
  *) exit 0 ;;
esac

# --- Parse -----------------------------------------------------------------
# Only now do we pay for a real JSON parse. Emits tool_name, then one line per
# segment: the command split on ; | & and newline outside quotes, so
# `cd desktop && bun test` is caught while `grep 'bun test' x` and `-t "a|b"` are
# not. What the splitter cannot follow (a substitution, a quote left open) is
# split everywhere instead: a command can then only be refused more, never less.
PARSED=$(printf '%s' "$INPUT" | python3 -c '
import sys, json, re
# The console code page cannot encode every character: without this the print
# below raises, the parse comes back empty and the command passes unjudged.
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
print(d.get("tool_name", ""))
s = (d.get("tool_input") or {}).get("command", "")
SQ, DQ = chr(39), chr(34)
EVERYWHERE = r"&&|;|\||&|\n"
opaque = any(t in s for t in ("$(", chr(96), "<(", ">("))
segs, cur, quote, ansi, i = [], [], "", False, 0
while i < len(s) and not opaque:
    c = s[i]
    if c == "\\" and i + 1 < len(s) and (quote != SQ or ansi):
        cur.append(" " if s[i + 1] == "\n" else s[i:i + 2])
        i += 2
        continue
    if quote:
        if c == quote:
            quote = ""
    elif c == SQ or c == DQ:
        quote, ansi = c, c == SQ and i > 0 and s[i - 1] == "$"
    elif c in ";|\n" or (c == "&" and s[i + 1:i + 2] != ">" and s[i - 1:i] not in ("<", ">")):
        segs.append("".join(cur))
        cur = []
        i += 1
        continue
    cur.append(" " if c == "\n" else c)
    i += 1
if quote or opaque:
    segs = re.split(EVERYWHERE, s)
else:
    segs.append("".join(cur))
for seg in segs:
    print(seg)
' 2>/dev/null)
PARSE_RC=$?
PARSED=${PARSED//$'\r'/}

# A payload that names a test spelling and cannot be parsed is refused, not
# waved through: the matcher is Bash, so no other tool reaches this point.
if [ "$PARSE_RC" -ne 0 ] || [ -z "$PARSED" ]; then
  cat >&2 <<EOF
BLOCKED: this Bash call mentions a test command but its payload could not be parsed (python3 missing from PATH, or failing: exit ${PARSE_RC}), so it cannot be judged.

Fix python3, or run only the test file you touched: bun test tests/<your-file>.test.ts
EOF
  exit 2
fi

TOOL_NAME=${PARSED%%$'\n'*}
case "$PARSED" in
  *$'\n'*) SEGMENTS=${PARSED#*$'\n'} ;;
  *) SEGMENTS="" ;;
esac

[ "$TOOL_NAME" = "Bash" ] || exit 0
[ -n "$SEGMENTS" ] || exit 0

is_test_file() {
  # `for tok in $seg` below is plain IFS word-splitting on an already-
  # extracted string, never a real shell re-parse -- a quoted path like
  # "tests/x.test.ts" therefore arrives here with its quote characters still
  # attached, and a trailing quote after the extension used to break the
  # suffix match below (a caller who quoted its path got refused as a
  # full-suite invocation; card 4602d79e). Strip one layer of a MATCHING
  # pair of surrounding quotes first, so a quoted and an unquoted spelling
  # of the same file behave identically. Only a token whose first AND last
  # character are the same quote char is touched -- an unquoted directory
  # token, or a bare `bun test` with no token at all, is unaffected.
  local t="$1"
  case "$t" in
    \"*\") t="${t#\"}"; t="${t%\"}" ;;
    \'*\') t="${t#\'}"; t="${t%\'}" ;;
  esac
  case "$t" in
    *.test.ts|*.test.tsx|*.spec.ts|*.spec.tsx) return 0 ;;
    *) return 1 ;;
  esac
}

FULL_SUITE_FORM=""

while IFS= read -r seg; do
  # Tokens, so that several spaces or a tab between the words still match.
  read -ra toks <<< "$seg"
  case "${toks[0]:-} ${toks[1]:-}" in
    "bun test"|"npm test") ;;
    "bun run"|"npm run") [ "${toks[2]:-}" = test ] || continue ;;
    *) continue ;;
  esac

  # A recognised test invocation. Allow it ONLY if some argument names an
  # actual test file. A DIRECTORY (`bun test tests/`) contains a slash but is
  # not a file, which is why the check requires an extension and not a slash.
  named_a_file=0
  for tok in $seg; do
    if is_test_file "$tok"; then named_a_file=1; break; fi
  done

  if [ "$named_a_file" -eq 0 ]; then
    FULL_SUITE_FORM="$seg"
    break
  fi
done <<< "$SEGMENTS"

[ -n "$FULL_SUITE_FORM" ] || exit 0

# --- Sequencer exemption ---------------------------------------------------
# `git diff --cached --quiet` exits 1 when staged content EXISTS, 0 when the
# index is clean, and 128 when this is not a repository. Anything that is not a
# clean "1" refuses: git missing, cwd outside a repo, or any unexpected code
# must fail CLOSED, never allow by accident.
if command -v git >/dev/null 2>&1; then
  git diff --cached --quiet >/dev/null 2>&1
  rc=$?
  if [ "$rc" -eq 1 ]; then
    exit 0
  fi
fi

cat >&2 <<EOF
BLOCKED: that runs the FULL test suite (long wall-clock and large output, see TESTING.md "Cost budget").

  refused: ${FULL_SUITE_FORM}

If you do NOT commit, run only the file you touched:

  bun test tests/<your-file>.test.ts

The full gate (bun test + smoke build + desktop typecheck) is run ONCE, by
whoever sequences the commits, and this hook allows it as soon as anything is
staged. Do NOT stage merely to unlock it: on this shared checkout, staging is
itself a violation and every other session sees it in \`git status\`.

Suspect a cross-file breakage? Report it as an open item instead of running
the full suite to find out. See TESTING.md, "Who runs what".
EOF
exit 2
