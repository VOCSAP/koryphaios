import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionHandoffAllowedTools } from "../desktop/src/main/session-handoff.ts";

const PLUGIN_DIR = join(import.meta.dir, "..", "desktop", "deck-lead-plugin");
const MANIFEST_PATH = join(PLUGIN_DIR, ".claude-plugin", "plugin.json");
const SKILL_PATH = join(PLUGIN_DIR, "skills", "autonomous-mode", "SKILL.md");
const SESSION_SKILLS = ["kory-session-start", "kory-session-end", "kory-session-stop"];

function frontmatter(text: string): Record<string, unknown> {
  const lines = text.split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && line === "---");
  if (lines[0] !== "---" || end === -1) throw new Error("missing skill frontmatter");
  const parsed = Bun.YAML.parse(lines.slice(1, end).join("\n"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid skill frontmatter");
  return parsed as Record<string, unknown>;
}

test("deck-lead plugin has a stable Claude plugin namespace", () => {
  expect(JSON.parse(readFileSync(MANIFEST_PATH, "utf8"))).toMatchObject({
    name: "claude-peers-deck-lead"
  });
});

test("autonomous-mode is operator-only and keeps its complete Kory command contract", () => {
  const skill = readFileSync(SKILL_PATH, "utf8");
  expect(frontmatter(skill)).toMatchObject({
    name: "autonomous-mode",
    "disable-model-invocation": true
  });
  for (const required of [
    "start|stop",
    "verbose soft",
    "verbose hard",
    "Chaque invocation est confirmée",
    "whoami",
    "list_peers",
    "roadmap",
    "ask_operator",
    "needs-info",
    "roadmap_update",
    "directive `clear`",
    "clear_reload"
  ]) {
    expect(skill, required).toContain(required);
  }
});

test("autonomous-mode resumes from the handoff, reads its messages, and only then sends", () => {
  const skill = readFileSync(SKILL_PATH, "utf8");
  const resume = skill.slice(skill.indexOf("### Reprise"), skill.indexOf("## 8."));
  const steps = ["relis le handoff", "`check_messages`", "`send_message`"].map((step) => resume.indexOf(step));
  expect(Math.min(...steps), "a resume step is missing").toBeGreaterThan(-1);
  expect(steps).toEqual([...steps].sort((a, b) => a - b));
});

test("autonomous-mode clears itself and reloads a peer after its handoff, by the same workstream, with no deposit", () => {
  const skill = readFileSync(SKILL_PATH, "utf8");
  expect(skill).toContain('directive: "clear_reload", peer_ids: [<ton propre peer_id>], workstream })');
  expect(skill).not.toContain("workstream, context_deposit_id })");
  expect(skill).toContain("dernier handoff Kory du projet");
  const reload = skill.slice(skill.indexOf("### Recharger un peer"), skill.indexOf("### Reprise"));
  const steps = ["`send_message`", 'directive: "clear_reload", peer_ids: [<son peer_id>], workstream })', "point calme"].map((step) =>
    reload.indexOf(step)
  );
  expect(Math.min(...steps), "a reload step is missing").toBeGreaterThan(-1);
  expect(steps).toEqual([...steps].sort((a, b) => a - b));
  for (const sentence of [
    "sous ce workstream",
    "avec ce même workstream",
    "n'est pas un point calme",
    "la sortie NON VIDE de `kleos-cli space resolve`",
    "il s'arrête et te répond",
    "dans le même tour"
  ]) {
    expect(reload, sentence).toContain(sentence);
  }
  const invocations = reload.match(/deck_run_directive\(\{[^}]*\}\)/g) ?? [];
  expect(invocations.filter((call) => call.includes("clear_reload")).length, "a clear_reload invocation is missing").toBeGreaterThan(0);
  for (const call of invocations) expect(call, call).not.toContain("context_deposit_id");
  for (const alert of ["`Context alert (warn)`", "`Context alert (high)`", "`Context reminder (high)`", "`Critical context alert`"]) {
    expect(skill, alert).toContain(alert);
  }
});

test("autonomous-mode names only helper commands a lead tile has pre-approved", () => {
  const skill = readFileSync(SKILL_PATH, "utf8");
  const allowed = sessionHandoffAllowedTools("/tmp/handoff.md");
  const commands = skill.match(/"\$KORY_SESSION_HELPER" [^`]+/g) ?? [];
  expect(commands.length).toBeGreaterThanOrEqual(2);
  for (const command of commands) {
    const [helper, operation] = command.split(" ");
    expect(
      allowed.includes(`Bash(${command})`) || allowed.includes(`Bash(${helper} ${operation}:*)`),
      `${command} would raise a permission prompt`
    ).toBe(true);
  }
});

test("session lifecycle skills are operator-only plugin commands", () => {
  for (const name of SESSION_SKILLS) {
    const path = join(PLUGIN_DIR, "skills", name, "SKILL.md");
    expect(frontmatter(readFileSync(path, "utf8"))).toMatchObject({
      name,
      "disable-model-invocation": true
    });
  }
});

test("session lifecycle skills use only the quoted helper variable commands", () => {
  const start = readFileSync(join(PLUGIN_DIR, "skills", "kory-session-start", "SKILL.md"), "utf8");
  const end = readFileSync(join(PLUGIN_DIR, "skills", "kory-session-end", "SKILL.md"), "utf8");
  const stop = readFileSync(join(PLUGIN_DIR, "skills", "kory-session-stop", "SKILL.md"), "utf8");

  for (const skill of [start, end, stop]) {
    expect(skill).toContain('`"$KORY_SESSION_HELPER" <op>`');
    expect(skill).not.toContain("the pre-approved command is the literal path");
  }
  expect(start).toContain('`"$KORY_SESSION_HELPER" read latest`');
  for (const skill of [end, stop]) {
    expect(skill).toContain('"$KORY_SESSION_HELPER" publish');
    expect(skill).not.toContain("< <draft>");
  }
});
