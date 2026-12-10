import { expect, test } from "bun:test";

import {
  clodexRelayArgvIssue,
  dialectArgvIssue,
  parseArgvText,
  quoteArgvToken,
  renderArgvForShell,
  renderCommandForShell,
  reservedArgvIssue,
  type ShellDialect
} from "../desktop/src/main/session-argv.ts";

const chr = (code: number): string => String.fromCharCode(code);

function parsed(text: string): string[] {
  const result = parseArgvText(text);
  if (!result.ok) throw new Error(`"${text}" was refused: ${result.reason}`);
  return result.argv;
}

const GRAMMAR_TABLE: Array<[string, string, string[]]> = [
  ["empty text", "", []],
  ["blank text", "  \t\r\n ", []],
  ["bare words", "--agent reviewer --verbose", ["--agent", "reviewer", "--verbose"]],
  ["double quotes group a value", `--agent "x y"`, ["--agent", "x y"]],
  ["single quotes group a value", `--agent 'x y'`, ["--agent", "x y"]],
  ["a quote after an equals sign stays in the token", `--flag="x y"`, ["--flag=x y"]],
  ["adjacent segments concatenate", `a"b c"'d e'f`, ["ab cd ef"]],
  ["a backslash is an ordinary character", String.raw`C:\x\y --p C:\z`, [String.raw`C:\x\y`, "--p", String.raw`C:\z`]],
  ["a newline outside quotes separates", "a\nb", ["a", "b"]],
  ["a newline inside quotes stays", `"a\nb"`, ["a\nb"]],
  ["the other quote is literal inside a quote", `"it's" 'say "hi"'`, ["it's", `say "hi"`]],
  ["a dollar, brace and parenthesis are literal", "$HOME {a,b} (x) `y` %PATH%", ["$HOME", "{a,b}", "(x)", "`y`", "%PATH%"]]
];

test.each(GRAMMAR_TABLE)("closed grammar: %s", (_name, text, argv) => {
  expect(parsed(text)).toEqual(argv);
});

test.each([
  ["a double quote left open", `--x "a b`, "contain an unterminated quote"],
  ["a single quote left open", `--x 'a b`, "contain an unterminated quote"],
  ["an empty double-quoted argument", `--x ""`, "contain an empty argument"],
  ["an empty single-quoted argument", `'' --x`, "contain an empty argument"],
  ["a NUL byte", `--x a${chr(0)}b`, "contain a control character"],
  ["an ESC byte inside quotes", `--x "a${chr(27)}b"`, "contain a control character"],
  ["a DEL byte", `--x a${chr(127)}`, "contain a control character"]
])("closed grammar refuses %s", (_name, text, reason) => {
  const result = parseArgvText(text);
  expect(result.ok, text).toBe(false);
  expect(result.ok ? "" : result.reason).toBe(reason);
});

test("the three reviewer probes reach the program as literal values, none of them a bare option separator", () => {
  expect(parsed("$'--'")).toEqual(["$--"]);
  expect(parsed("{-,-}{-,-}")).toEqual(["{-,-}{-,-}"]);
  expect(parsed("([string][char]45 + [char]45)")).toEqual(["([string][char]45", "+", "[char]45)"]);
  for (const probe of ["$'--'", "{-,-}{-,-}", "([string][char]45 + [char]45)"]) {
    expect(parsed(probe), probe).not.toContain("--");
    expect(reservedArgvIssue(parsed(probe), { sandboxed: false }), probe).toBeUndefined();
  }
});

test("a reserved token spelled by quote concatenation is refused after parsing, not before", () => {
  for (const text of [`'-'-`, `"-""-"`, `-'-'`, `'--settings'`, `"--"set"tings"`, `--sett"ings=x"`]) {
    expect(reservedArgvIssue(parsed(text), { sandboxed: false }), text).toBeDefined();
  }
});

test("reserved tokens: the option separator and the Deck settings flag, exactly", () => {
  expect(reservedArgvIssue(["--"], { sandboxed: false })).toBe("contain a bare option separator");
  expect(reservedArgvIssue(["--agent", "x", "--"], { sandboxed: false })).toBe("contain a bare option separator");
  for (const argv of [["--settings"], ["--settings=x.json"], ["--agent", "x", "--settings", "y"]]) {
    expect(reservedArgvIssue(argv, { sandboxed: false }), argv.join(" ")).toBe("contain a settings flag that is managed by the Deck");
  }
});

test("a token that only mentions settings is not reserved", () => {
  for (const text of [
    `--append-system-prompt "voir my-settings"`,
    "-settings",
    "--setting-sources user",
    "--settingsfile x",
    "my-settings",
    "--append-system-prompt=--settings-are-nice"
  ]) {
    expect(reservedArgvIssue(parsed(text), { sandboxed: false }), text).toBeUndefined();
  }
});

test("the plugin-dir flag is reserved for a sandboxed launch only, in both spellings", () => {
  const plugin = "contain a plugin-dir flag that is managed by the Deck";
  for (const argv of [["--plugin-dir", "/p"], ["--plugin-dir=/p"]]) {
    expect(reservedArgvIssue(argv, { sandboxed: true }), argv.join(" ")).toBe(plugin);
    expect(reservedArgvIssue(argv, { sandboxed: false }), argv.join(" ")).toBeUndefined();
  }
  expect(reservedArgvIssue(["--plugin-directory", "x"], { sandboxed: true })).toBeUndefined();
});

const CMD_SYNTAX = "contain a character that cmd.exe reads as syntax: | & < > ^ % or a line break";

test.each([
  ["a double quote inside a token", ["say", `a"b`], "contain a double quote, which PowerShell does not pass to the program intact"],
  ["a double quote alone", [`"`], "contain a double quote, which PowerShell does not pass to the program intact"],
  ["the stop-parsing token", ["--%"], "contain a token that PowerShell drops: -- or --%"],
  ["the option separator", ["--"], "contain a token that PowerShell drops: -- or --%"],
  ["an empty token", [""], "contain an empty argument, which PowerShell drops"],
  ["a space then a final backslash", ["C:\\x y\\"],"contain an argument with whitespace that ends with a backslash, which PowerShell does not pass to the program intact"],
  ["a tab then a final backslash", [`a${chr(9)}b\\`], "contain an argument with whitespace that ends with a backslash, which PowerShell does not pass to the program intact"],
  ["a newline then a final backslash", ["a\nb\\"], "contain an argument with whitespace that ends with a backslash, which PowerShell does not pass to the program intact"],
  ["a pipe", ["x|hostname"], CMD_SYNTAX],
  ["an ampersand", ["a&hostname"], CMD_SYNTAX],
  ["a less-than sign", ["a<b"], CMD_SYNTAX],
  ["a greater-than sign", ["a>b"], CMD_SYNTAX],
  ["a caret", ["a^b"], CMD_SYNTAX],
  ["a percent sign", ["50%PATH%"], CMD_SYNTAX],
  ["a carriage return", ["a\rb"], CMD_SYNTAX],
  ["a line feed", ["a\nb"], CMD_SYNTAX]
])("the powershell dialect refuses %s", (_name, argv, issue) => {
  expect(dialectArgvIssue(argv, "powershell")).toBe(issue);
  expect(dialectArgvIssue(argv, "posix")).toBeUndefined();
  expect(() => renderArgvForShell(argv, "powershell")).toThrow(issue);
});

test("the powershell dialect passes every other measured token", () => {
  const delivered = [
    "$'--'", "{-,-}{-,-}", "([string][char]45", "+", "[char]45)", "a'b", "'", "''", "[1m]",
    "$HOME", "`x", "a;b", "(a)", String.raw`C:\x y\z`, String.raw`a\b`, String.raw`a\ b`, "C:\\xy\\",
    "\\", "-", "---", "--=", "-a:b", "--x", `tab${chr(9)}here`, "0x10", "1.50", "1e3", "007", "1kb", ".5",
    `${chr(0xe9)}${chr(0x20ac)}`
  ];
  expect(dialectArgvIssue(delivered, "powershell")).toBeUndefined();
});

test.each([
  ["a space", ["--append-system-prompt", "x -- y"], "contain a space, which clodex on Windows splits into separate arguments through cmd.exe"],
  ["a tab", ["--append-system-prompt", `x${chr(9)}--${chr(9)}y`], "contain a tab, which clodex on Windows splits into separate arguments through cmd.exe"],
  ["an exclamation mark", ["--append-system-prompt", "!PATH!"], "contain an exclamation mark, which clodex on Windows hands to cmd.exe, where it can expand a variable"]
])("the clodex relay refuses a token holding %s", (_name, argv, issue) => {
  expect(clodexRelayArgvIssue(argv)).toBe(issue);
  expect(clodexRelayArgvIssue(["--verbose", "server:claude-peers", "a'b", "$HOME"])).toBeUndefined();
});

test("posix accepts and quotes the characters cmd.exe reads as syntax", () => {
  const tokens = ["x|hostname", "a&hostname", "a<b", "a>b", "a^b", "50%PATH%", "%PATH% y", "a\rb", "a\nb", "a\r\nb"];
  expect(dialectArgvIssue(tokens, "posix")).toBeUndefined();
  expect(renderArgvForShell(tokens, "posix")).toBe(tokens.map((token) => quoteArgvToken(token, "posix")).join(" "));
});

const APOSTROPHES = [0x2018, 0x2019, 0x201a, 0x201b].map(chr);

test("powershell quoting doubles the ASCII apostrophe and the four typographic ones that close a string", () => {
  expect(quoteArgvToken("a'b", "powershell")).toBe("'a''b'");
  for (const apostrophe of APOSTROPHES) {
    expect(quoteArgvToken(`l${apostrophe}item`, "powershell"), `U+${apostrophe.charCodeAt(0).toString(16)}`).toBe(`'l${apostrophe}${apostrophe}item'`);
  }
});

test("posix quoting is inert: apostrophe, dollar, backtick, brace, bracket, newline", () => {
  expect(quoteArgvToken("a'b", "posix")).toBe(String.raw`'a'\''b'`);
  expect(quoteArgvToken("$HOME `x` {a,b} [1m]\nz", "posix")).toBe("'$HOME `x` {a,b} [1m]\nz'");
  expect(quoteArgvToken(`l${APOSTROPHES[1]}item`, "posix")).toBe(`'l${APOSTROPHES[1]}item'`);
});

test("only a plain token stays unquoted, in both dialects", () => {
  const dialects: ShellDialect[] = ["posix", "powershell"];
  for (const dialect of dialects) {
    expect(renderArgvForShell(["--agent", "reviewer", "--model=opus", "--max-turns", "10", "a.b_c-d", "server:claude-peers"], dialect)).toBe(
      "--agent reviewer --model=opus --max-turns 10 a.b_c-d server:claude-peers"
    );
    expect(renderArgvForShell(["--x", "a b", "$HOME", "{-,-}", "/usr/x", "a,b", "a@b"], dialect)).toBe(
      `--x ${quoteArgvToken("a b", dialect)} ${quoteArgvToken("$HOME", dialect)} ${quoteArgvToken("{-,-}", dialect)} ${quoteArgvToken("/usr/x", dialect)} ${quoteArgvToken("a,b", dialect)} ${quoteArgvToken("a@b", dialect)}`
    );
  }
});

test("a rendered line parses back to the same argv (tokens without an apostrophe)", () => {
  const argv = ["--agent", "x y", "$HOME", "{-,-}{-,-}", "[1m]", String.raw`C:\x y\z`, "($x)"];
  for (const dialect of ["posix", "powershell"] as ShellDialect[]) {
    expect(parsed(renderArgvForShell(argv, dialect)), dialect).toEqual(argv);
  }
  const cmdSyntax = [...argv, "a\nb", "%PATH%", "a&b"];
  expect(parsed(renderArgvForShell(cmdSyntax, "posix"))).toEqual(cmdSyntax);
});

test("a command line puts the call operator before a quoted program, for powershell only", () => {
  const program = "C:\\Program Files (x86)\\Claude\\claude.exe";
  expect(renderCommandForShell(["claude", "--x"], "powershell")).toBe("claude --x");
  expect(renderCommandForShell(["clodex-claude", "server:claude-peers"], "powershell")).toBe("clodex-claude server:claude-peers");
  expect(renderCommandForShell([program, "--x"], "powershell")).toBe("& 'C:\\Program Files (x86)\\Claude\\claude.exe' --x");
  expect(renderCommandForShell([program, "--x"], "posix")).toBe("'C:\\Program Files (x86)\\Claude\\claude.exe' --x");
});
