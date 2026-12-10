// Pure: free launch args of a claude session as an argv, and its rendering for the shell that still runs the line.
//
// A token is a run of adjacent segments: bare characters, "double quoted" or 'single quoted'. Nothing is
// expanded or escaped inside a segment and a backslash is an ordinary character, so a dollar sign, a brace
// or a parenthesis reaches the program as itself.

export type ShellDialect = 'posix' | 'powershell'

export type ArgvParse = { ok: true; argv: string[] } | { ok: false; reason: string }

export type SessionCommand =
  | { kind: 'argv'; program: string; args: string[] }
  | { kind: 'shell'; line: string }

const BARE_TOKEN = /^[A-Za-z0-9._=:-]+$/
const WHITESPACE = /[ \t\r\n]/

function isControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f
}

export function parseArgvText(text: string): ArgvParse {
  for (let i = 0; i < text.length; i++) {
    if (isControl(text.charCodeAt(i))) return { ok: false, reason: 'contain a control character' }
  }
  const argv: string[] = []
  let current = ''
  let open = false
  let i = 0
  while (i < text.length) {
    const ch = text.charAt(i)
    if (WHITESPACE.test(ch)) {
      if (open) {
        if (current === '') return { ok: false, reason: 'contain an empty argument' }
        argv.push(current)
        current = ''
        open = false
      }
      i++
      continue
    }
    open = true
    if (ch === '"' || ch === "'") {
      const end = text.indexOf(ch, i + 1)
      if (end === -1) return { ok: false, reason: 'contain an unterminated quote' }
      current += text.slice(i + 1, end)
      i = end + 1
      continue
    }
    current += ch
    i++
  }
  if (open) {
    if (current === '') return { ok: false, reason: 'contain an empty argument' }
    argv.push(current)
  }
  return { ok: true, argv }
}

/** Tokens the Deck owns, checked on the parsed argv so a spelling built by quote concatenation is caught. */
export function reservedArgvIssue(argv: readonly string[], opts: { sandboxed: boolean }): string | undefined {
  if (argv.includes('--')) return 'contain a bare option separator'
  if (opts.sandboxed && argv.some((t) => t === '--plugin-dir' || t.startsWith('--plugin-dir='))) {
    return 'contain a plugin-dir flag that is managed by the Deck'
  }
  if (argv.some((t) => t === '--settings' || t.startsWith('--settings='))) {
    return 'contain a settings flag that is managed by the Deck'
  }
  return undefined
}

const POWERSHELL_UNPASSABLE_BACKSLASH =
  'contain an argument with whitespace that ends with a backslash, which PowerShell does not pass to the program intact'

// The configured program may be a .cmd shim: cmd.exe then re-reads every token PowerShell hands it.
const CMD_METACHARACTER = /[|&<>^%\r\n]/

/** What the destination shell cannot hand to the program unchanged, whatever the quoting. */
export function dialectArgvIssue(argv: readonly string[], dialect: ShellDialect): string | undefined {
  if (dialect !== 'powershell') return undefined
  for (const token of argv) {
    if (token === '') return 'contain an empty argument, which PowerShell drops'
    if (token === '--' || token === '--%') return 'contain a token that PowerShell drops: -- or --%'
    if (token.includes('"')) return 'contain a double quote, which PowerShell does not pass to the program intact'
    if (WHITESPACE.test(token) && token.endsWith('\\')) return POWERSHELL_UNPASSABLE_BACKSLASH
    if (CMD_METACHARACTER.test(token)) {
      return 'contain a character that cmd.exe reads as syntax: | & < > ^ % or a line break'
    }
  }
  return undefined
}

// clodex's wrapper starts a .cmd claude with shell: true, so cmd.exe re-reads the joined arguments.
const CLODEX_RELAY_ISSUES: ReadonlyArray<[string, string]> = [
  [' ', 'contain a space, which clodex on Windows splits into separate arguments through cmd.exe'],
  ['\t', 'contain a tab, which clodex on Windows splits into separate arguments through cmd.exe'],
  ['!', 'contain an exclamation mark, which clodex on Windows hands to cmd.exe, where it can expand a variable']
]

/** What clodex cannot hand to claude unchanged on Windows, on top of the powershell refusals. */
export function clodexRelayArgvIssue(argv: readonly string[]): string | undefined {
  for (const token of argv) {
    const found = CLODEX_RELAY_ISSUES.find(([character]) => token.includes(character))
    if (found) return found[1]
  }
  return undefined
}

// PowerShell closes a single-quoted string on any of these four characters, not only on U+0027.
const POWERSHELL_APOSTROPHES = ["'", ...[0x2018, 0x2019, 0x201a, 0x201b].map((code) => String.fromCharCode(code))]

/** One argument as a single-quoted string, inert for the dialect's shell. */
export function quoteArgvToken(token: string, dialect: ShellDialect): string {
  if (dialect === 'posix') return `'${token.replace(/'/g, "'\\''")}'`
  const doubled = [...token].map((ch) => (POWERSHELL_APOSTROPHES.includes(ch) ? ch + ch : ch)).join('')
  return `'${doubled}'`
}

export function renderArgvForShell(argv: readonly string[], dialect: ShellDialect): string {
  const issue = dialectArgvIssue(argv, dialect)
  if (issue) throw new Error(`argument list ${issue}`)
  return argv.map((token) => (BARE_TOKEN.test(token) ? token : quoteArgvToken(token, dialect))).join(' ')
}

/** A command line: PowerShell needs the call operator in front of a program it had to quote. */
export function renderCommandForShell(argv: readonly string[], dialect: ShellDialect): string {
  const line = renderArgvForShell(argv, dialect)
  const program = argv[0]
  return dialect === 'powershell' && program !== undefined && !BARE_TOKEN.test(program) ? `& ${line}` : line
}
