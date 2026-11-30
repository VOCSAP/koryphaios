// The scripts a shell command hands to cmd or PowerShell, so that the built-in
// guard rules can judge each of them like a command of its own.
//
// Pure module: no import, one pass per level over a bounded input. The first
// level is read as bash (the Bash tool), a launcher's script in the grammar of
// that launcher.

/** Levels of launcher inside launcher that are read exactly. */
export const MAX_LAUNCHER_DEPTH = 2
/** Launcher scripts read exactly in one command. */
export const MAX_LAUNCHER_SCRIPTS = 32

type Grammar = 'bash' | 'cmd' | 'ps'

interface Script {
  text: string
  grammar: 'cmd' | 'ps'
}

interface Reading {
  commands: string[][]
  /** False when a quote is still open at the end of the text. */
  closed: boolean
}

const SEPARATORS: Record<Grammar, string> = { bash: ';&|(){}`\n', cmd: '&|()\n', ps: ';&|(){}\n' }
const ESCAPE: Record<Grammar, string> = { bash: '\\', cmd: '^', ps: '`' }
const MENTIONS_LAUNCHER = /cmd|powershell|pwsh/i
const COMMAND_PREFIX = /^(?:then|do|else|exec|command|time|nohup|sudo|env|\w{1,64}=[\s\S]*)$/
const LAUNCHER = /^(cmd|powershell|pwsh)(?:\.exe)?$/i
const CMD_SCRIPT_FLAG = /^\/\/?[ck]/i
const PS_SCRIPT_FLAG = /^(?:-c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?|\/\/?c)$/i
/** -EncodedCommand and -File: what they run is not on the command line. */
const PS_OPAQUE_FLAG = /^-(?:e|ec|en[a-z]*|f|fi|fil|file)$/i
const PS_VALUED_FLAG =
  /^-(?:ex|ep|executionpolicy|w|windowstyle|if|inputformat|o|of|outputformat|v|version|configurationname|wd|workingdirectory|psconsolefile|settingsfile)$/i
const HEREDOC = /^<<-?[ \t]{0,16}(['"]?)([A-Za-z_][\w.-]{0,63})\1/

/** The lines after `from` up to the one holding `delimiter` alone, and where that line ends. */
function heredocBody(text: string, from: number, delimiter: string): { body: string; end: number } {
  let start = from
  while (start < text.length) {
    const nl = text.indexOf('\n', start)
    const end = nl < 0 ? text.length : nl
    if (text.slice(start, end).trim() === delimiter) return { body: text.slice(from, start), end }
    start = end + 1
  }
  return { body: text.slice(from), end: text.length }
}

/** The simple commands of `text`, each a list of words with their quoting removed. */
function read(text: string, grammar: Grammar, heredocs: boolean): Reading {
  const commands: string[][] = []
  let closed = true
  let words: string[] = []
  let word = ''
  let open = false
  let redirected = false
  let pending: string[] = []
  const endWord = (): void => {
    if (!open) return
    if (!redirected) words.push(word)
    redirected = false
    word = ''
    open = false
  }
  const endCommand = (): void => {
    endWord()
    if (words.length > 0) commands.push(words)
    words = []
    redirected = false
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === ' ' || c === '\t' || c === '\r') endWord()
    else if (c === '"' || (c === "'" && grammar !== 'cmd')) {
      open = true
      let terminated = false
      for (i++; i < text.length; i++) {
        const q = text[i]!
        if (q === c) {
          if (grammar === 'ps' && text[i + 1] === c) i++
          else {
            terminated = true
            break
          }
        } else if (c === '"') {
          const next = text[i + 1] ?? ''
          const escapes =
            grammar === 'bash'
              ? q === '\\' && next !== '' && '"\\$`\n'.includes(next)
              : (q === '\\' && next === '"') || (grammar === 'ps' && q === '`' && next !== '')
          if (escapes) i++
        }
        word += text[i]
      }
      if (!terminated) closed = false
    } else if (c === ESCAPE[grammar] || (grammar !== 'bash' && c === '\\' && text[i + 1] === '"')) {
      const next = text[++i] ?? ''
      if (next !== '\n' && next !== '\r') {
        word += next
        open = true
      }
    } else if (c === '#' && !open && grammar !== 'cmd') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else if (c === '<' || c === '>') {
      // A digit stuck to the redirection is its file descriptor, not an argument.
      if (/^\d+$/.test(word)) {
        word = ''
        open = false
      } else endWord()
      const heredoc = heredocs && c === '<' && text[i + 2] !== '<' ? HEREDOC.exec(text.slice(i, i + 96)) : null
      if (heredoc) {
        pending.push(heredoc[2]!)
        i += heredoc[0].length - 1
      } else {
        while (i + 1 < text.length && '<>&|'.includes(text[i + 1]!)) i++
        redirected = true
      }
    } else if (SEPARATORS[grammar].includes(c)) {
      endCommand()
      if (c !== '\n') continue
      // Each heredoc body is read on its own, so a quote in it cannot swallow what follows.
      for (const delimiter of pending) {
        const { body, end } = heredocBody(text, i + 1, delimiter)
        for (const command of read(body, grammar, false).commands) commands.push(command)
        i = end
      }
      pending = []
    } else {
      word += c
      open = true
    }
  }
  endCommand()
  return { commands, closed }
}

/** cmd keeps the quoting of its arguments: a word holding a space stays one word. */
const requote = (words: string[]): string => words.map((w) => (/\s/.test(w) ? `"${w}"` : w)).join(' ')

/** The scripts one simple command hands to a launcher, none when it launches nothing readable. */
function scriptsOf(words: string[]): Script[] {
  let at = 0
  while (at < words.length && COMMAND_PREFIX.test(words[at]!)) at++
  const name = LAUNCHER.exec(words[at] ?? '')?.[1]?.toLowerCase()
  if (name === undefined) return []
  const args = words.slice(at + 1)
  if (name === 'cmd') {
    const flag = args.findIndex((a) => CMD_SCRIPT_FLAG.test(a))
    if (flag < 0) return []
    const rest = [args[flag]!.replace(CMD_SCRIPT_FLAG, ''), ...args.slice(flag + 1)].filter((w) => w !== '')
    if (rest.length === 0) return []
    if (rest.length === 1) return [{ text: rest[0]!, grammar: 'cmd' }]
    const texts = [requote(rest)]
    // A quoted script followed by more arguments is also read on its own.
    if (/\s/.test(rest[0]!)) texts.push(rest[0]!)
    return texts.map((text) => ({ text, grammar: 'cmd' }))
  }
  const from = (i: number): Script[] => (i < args.length ? [{ text: args.slice(i).join(' '), grammar: 'ps' }] : [])
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (PS_SCRIPT_FLAG.test(a)) return from(i + 1)
    if (PS_OPAQUE_FLAG.test(a)) return []
    if (PS_VALUED_FLAG.test(a)) i++
    else if (!a.startsWith('-')) {
      // The first plain argument is the script, unless it is the value of an
      // option this table does not hold and -Command comes later: both are read.
      const later = args.findIndex((b, j) => j > i && PS_SCRIPT_FLAG.test(b))
      return later < 0 ? from(i) : [...from(i), ...from(later + 1)]
    }
  }
  return []
}

/** The script as its shell runs it: an escape outside quotes disappears. */
function unescaped({ text, grammar }: Script): string {
  const re = grammar === 'cmd' ? /("[^"]*")|\^([\s\S])/g : /("(?:`[\s\S]|[^"`])*"|'[^']*')|`([\s\S])/g
  return text.replace(re, (_match, quoted: string | undefined, escaped: string | undefined) => quoted ?? escaped ?? '')
}

/**
 * The reading of a command that cannot be read exactly: quoting is dropped and
 * every launcher name and script flag opens a new line, so a command hidden
 * behind them still sits in command position.
 */
const widely = (command: string): string =>
  command
    .replace(/["'^`]/g, '')
    .replace(/(?:cmd|powershell|pwsh)(?:\.exe)?(?![\w-])|(?:\/\/?[ck]|-c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?)(?![\w-])/gi, '\n')

/**
 * Every script `command` hands to a launcher, in the order met. A command that
 * nests deeper than MAX_LAUNCHER_DEPTH, holds more than MAX_LAUNCHER_SCRIPTS
 * scripts or leaves a quote open also yields its wide reading.
 */
export function launcherPayloads(command: string): string[] {
  if (!MENTIONS_LAUNCHER.test(command)) return []
  const out: string[] = []
  let found = 0
  let unreadable = false
  const walk = (text: string, grammar: Grammar, depth: number): void => {
    const { commands, closed } = read(text, grammar, grammar === 'bash')
    if (!closed) unreadable = true
    for (const words of commands) {
      for (const script of scriptsOf(words)) {
        if (depth >= MAX_LAUNCHER_DEPTH || found >= MAX_LAUNCHER_SCRIPTS) {
          unreadable = true
          return
        }
        found++
        const runs = unescaped(script)
        out.push(runs)
        // A script wholly wrapped in quotes is also read without them.
        const bare = runs.trim()
        if (bare.length > 1 && (bare[0] === '"' || bare[0] === "'") && bare.endsWith(bare[0]!)) out.push(bare.slice(1, -1))
        walk(script.text, script.grammar, depth + 1)
      }
    }
  }
  walk(command, 'bash', 0)
  if (unreadable) out.push(widely(command))
  return out
}
