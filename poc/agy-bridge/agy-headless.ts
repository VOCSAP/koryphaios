import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type PtyMode = "auto" | "on" | "off";

export interface AgyHeadlessOptions {
  bin: string;
  cwd: string;
  model?: string;
  /** agy duration syntax, e.g. "10m". */
  printTimeout: string;
  pty: PtyMode;
  skipPermissions: boolean;
  /** Resume this conversation on the first turn (`--conversation`). */
  conversationId?: string;
}

export interface AgyTurn {
  response: string;
  status: string;
  conversationId: string | null;
  exitCode: number;
  raw: string;
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

/** POSIX single-quote, for the one command line `script -c` takes. */
export function shQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function usePty(mode: PtyMode, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return false;
  return mode !== "off";
}

/**
 * `agy -p` hangs without a TTY (agy#318) and drops piped stdout (agy#76), so on
 * Unix the command runs under `script`, which allocates a pseudo-terminal.
 */
export function wrapForPty(argv: string[], platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "darwin" || platform === "freebsd") return ["script", "-q", "/dev/null", ...argv];
  return ["script", "-qec", argv.map(shQuote).join(" "), "/dev/null"];
}

/** The `--output-format json` envelope, found in output a PTY may have decorated. */
export function parseEnvelope(output: string): Record<string, unknown> | null {
  const text = output.replace(ANSI, "").replace(/\r/g, "");
  const end = text.lastIndexOf("}");
  if (end < 0) return null;
  for (let i = text.indexOf("{"); i >= 0 && i < end; i = text.indexOf("{", i + 1)) {
    try {
      const v = JSON.parse(text.slice(i, end + 1));
      if (v && typeof v === "object" && ("response" in v || "conversation_id" in v || "status" in v)) return v;
    } catch {
      // Not the start of the envelope: try the next brace.
    }
  }
  return null;
}

/**
 * One agy conversation driven turn by turn: each peer message is one `agy -p`
 * process resuming the same conversation with `--conversation <id>`.
 */
export class AgyHeadless {
  conversationId: string | null;

  constructor(private readonly opts: AgyHeadlessOptions) {
    this.conversationId = opts.conversationId ?? null;
  }

  buildArgv(promptFile: string, promptDir: string): string[] {
    const argv = [
      this.opts.bin,
      "-p",
      `Read the file ${promptFile} and do what it says. Its content is your whole task for this turn.`,
      "--add-dir",
      promptDir,
      "--output-format",
      "json",
      "--print-timeout",
      this.opts.printTimeout,
    ];
    if (this.conversationId) argv.push("--conversation", this.conversationId);
    if (this.opts.model) argv.push("--model", this.opts.model);
    if (this.opts.skipPermissions) argv.push("--dangerously-skip-permissions");
    return usePty(this.opts.pty) ? wrapForPty(argv) : argv;
  }

  async run(prompt: string, hardTimeoutMs: number): Promise<AgyTurn> {
    // The prompt travels by file, never on the command line (visible in ps, length-capped).
    const dir = mkdtempSync(join(tmpdir(), "kory-agy-turn-"));
    const file = join(dir, "peer-message.md");
    writeFileSync(file, prompt, { mode: 0o600 });
    try {
      const proc = Bun.spawn(this.buildArgv(file, dir), {
        cwd: this.opts.cwd,
        // A pipe kept open: `script` ends the session when its stdin reaches EOF.
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), hardTimeoutMs);
      const [out, err, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      try {
        proc.stdin.end();
      } catch {
        // Already closed with the process.
      }
      const env = parseEnvelope(out) ?? parseEnvelope(err);
      const conversationId = typeof env?.conversation_id === "string" ? env.conversation_id : null;
      if (conversationId) this.conversationId = conversationId;
      return {
        response: typeof env?.response === "string" ? env.response.trim() : "",
        status: typeof env?.status === "string" ? env.status : env ? "UNKNOWN" : "NO_ENVELOPE",
        conversationId,
        exitCode,
        raw: env ? "" : `${out}\n${err}`.slice(-2000),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
