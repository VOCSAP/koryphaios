import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { approve, commandHash, isApproved } from './launch-approval'
import { logWarn, reportError } from './log'
import { resolveWithin } from './explorer-service'
import { electProjectEntry } from '../shared/project-dirs'
import { fileIdentity, readBounded } from '../shared/ttsr-fs'

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/
const SERVE_CONFIG_MAX_BYTES = 256 * 1024

export const SERVE_CONFIG_FIELD_NAMES = {
  root: ['version', 'name', 'actions', 'primary'],
  action: ['name', 'cwd', 'command', 'port', 'url', 'health', 'readyTimeoutSec', 'env', 'inheritEnv']
} as const

type ServeActionFieldName = (typeof SERVE_CONFIG_FIELD_NAMES.action)[number]

// Exclude only fields that cannot alter the executed process or its environment.
export const SERVE_OUTSIDE_APPROVAL_FIELDS = ['name', 'url', 'health', 'readyTimeoutSec'] as const satisfies readonly ServeActionFieldName[]

function deriveServeApprovalFields(): ServeActionFieldName[] {
  const fields = SERVE_CONFIG_FIELD_NAMES.action
  const outsideApproval = new Set<ServeActionFieldName>(SERVE_OUTSIDE_APPROVAL_FIELDS)
  if (outsideApproval.size !== SERVE_OUTSIDE_APPROVAL_FIELDS.length || [...outsideApproval].some((field) => !fields.includes(field))) {
    throw new Error('serve outside-approval fields must be declared action fields')
  }
  return fields.filter((field) => !outsideApproval.has(field))
}

export const SERVE_APPROVAL_FIELDS = deriveServeApprovalFields()

export interface ServeAction {
  name: string
  cwd: string
  command: string
  port: 'auto' | number
  url: string
  health: string
  readyTimeoutSec: number
  env: Record<string, string>
  inheritEnv: string[]
}

export interface ServeConfig {
  version: 1
  name?: string
  actions: [ServeAction]
  primary?: string
}

/** `path` is the real serve.json path, contained in the project: the file shown to the operator is the one read. */
export type ServeConfigReadResult = { config: ServeConfig; path: string } | { error: string }

declare const APPROVED: unique symbol

/** Minted only by resolveApprovedServeConfig, so a serve.json action reaches a spawn only after the operator approved it. */
export type ApprovedServeAction = ServeAction & { readonly [APPROVED]: true }

const minted = new WeakSet<object>()

/** The type brand is erased at runtime; this is the check a consumer must make before acting on the action. */
export function isMintedServeAction(action: unknown): action is ApprovedServeAction {
  return typeof action === 'object' && action !== null && minted.has(action)
}

function mint(action: ServeAction): ApprovedServeAction {
  Object.freeze(action.env)
  Object.freeze(action.inheritEnv)
  minted.add(Object.freeze(action))
  return action as ApprovedServeAction
}

export interface ServeApprovalPrompt {
  command: string
  cwd: string
  env: Record<string, string>
  inheritEnv: string[]
  port: 'auto' | number
}

export type ServeApprovalResult =
  | { config: ServeConfig; action: ApprovedServeAction; prompted: boolean }
  | { error: 'refused'; prompted: true }

class ServeConfigValidationError extends Error {
  constructor(readonly field: string, message: string) {
    super(`${field}: ${message}`)
  }
}

function reject(field: string, message: string): never {
  throw new ServeConfigValidationError(field, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) reject(field, 'must be an object')
  return value
}

/**
 * A newline or a bidi override would hide the end of a command or a value in the
 * approval dialog, and a non-ASCII space (NBSP, EM, ideographic) would pad it out
 * of sight; the plain ASCII space is the only separator kept.
 */
const HIDDEN_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u

function assertVisibleText(value: string, field: string, subject: string): void {
  if (HIDDEN_TEXT.test(value)) reject(field, `${subject} contains a control, format or non-ASCII space character`)
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) reject(field, 'must be a non-empty string')
  return value
}

function assertKnownFields(value: Record<string, unknown>, fields: readonly string[]): void {
  const allowed = new Set<string>(fields)
  for (const field of Object.keys(value)) {
    if (!allowed.has(field)) reject(field, 'unknown field')
  }
}

function parsePort(value: unknown): 'auto' | number {
  if (value === undefined) return 'auto'
  if (value === 'auto') return value
  if (typeof value !== 'number') reject('port', 'must be "auto" or an integer')
  if (Number.isNaN(value)) reject('port', 'must not be NaN')
  if (!Number.isInteger(value) || value < 1024 || value > 65535) {
    reject('port', 'must be an integer from 1024 to 65535')
  }
  return value
}

function parseReadyTimeout(value: unknown): number {
  if (value === undefined) return 30
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isInteger(value)) {
    reject('readyTimeoutSec', 'must be an integer from 1 to 600')
  }
  if (value < 1 || value > 600) reject('readyTimeoutSec', 'must be an integer from 1 to 600')
  return value
}

function assertAllowedEnvName(name: string, field: string): void {
  if (!ENV_NAME.test(name)) reject(field, `invalid variable name: ${name}`)
  if (name === 'PORT' || name === 'HOST') reject(field, `reserved variable: ${name}`)
}

function parseEnv(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  const env = requireRecord(value, 'env')
  const result: Record<string, string> = {}
  for (const [name, entry] of Object.entries(env)) {
    assertAllowedEnvName(name, 'env')
    if (typeof entry !== 'string') reject('env', `value for ${name} must be a string`)
    assertVisibleText(entry, 'env', `value for ${name}`)
    result[name] = entry
  }
  return result
}

function parseInheritedEnv(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) reject('inheritEnv', 'must be an array')
  return value.map((name) => {
    if (typeof name !== 'string') reject('inheritEnv', 'must contain environment variable names')
    assertAllowedEnvName(name, 'inheritEnv')
    return name
  })
}

const DEV_SERVER_HOSTS = new Set(['${HOST}', '127.0.0.1', 'localhost'])
const URL_AUTHORITY = /^https?:\/\/([^/?#]*)(?:[/?#]|$)/

/**
 * `health` is fetched by the Deck and neither url nor health is in the approval
 * hash, so both are held to the server the action starts: loopback host, its port.
 */
function assertDevServerUrl(value: string, field: 'url' | 'health', port: 'auto' | number): void {
  const authority = URL_AUTHORITY.exec(value)?.[1]
  const separator = authority?.lastIndexOf(':') ?? -1
  const host = authority?.slice(0, separator)
  const declaredPort = authority?.slice(separator + 1)
  const allowedPorts = port === 'auto' ? ['${PORT}'] : ['${PORT}', String(port)]
  if (separator < 0 || !DEV_SERVER_HOSTS.has(host ?? '') || !allowedPorts.includes(declaredPort ?? '')) {
    reject(field, `must be an http(s) URL on \${HOST}, 127.0.0.1 or localhost, port ${allowedPorts.join(' or ')}`)
  }
}

async function parseAction(value: unknown, projectDir: string): Promise<ServeAction> {
  const action = requireRecord(value, 'actions[0]')
  assertKnownFields(action, SERVE_CONFIG_FIELD_NAMES.action)
  const name = requireText(action.name, 'name')
  const declaredCwd = requireText(action.cwd, 'cwd')
  assertVisibleText(declaredCwd, 'cwd', 'the directory')
  if (isAbsolute(declaredCwd)) reject('cwd', 'must be relative to the project')
  let cwd: string
  try {
    cwd = await resolveWithin(projectDir, declaredCwd)
  } catch (error) {
    // The journal is readable by a paired phone and an fs error quotes the resolved path: only the errno code leaves this function.
    logWarn('serve-config', `serve.json cwd ${declaredCwd} could not be resolved`, error)
    const code = (error as NodeJS.ErrnoException).code
    reject('cwd', code ? `${declaredCwd} cannot be resolved (${code})` : error instanceof Error ? error.message : String(error))
  }
  const command = requireText(action.command, 'command')
  assertVisibleText(command, 'command', 'the command')
  const port = parsePort(action.port)
  const url = requireText(action.url, 'url')
  assertDevServerUrl(url, 'url', port)
  const health = action.health === undefined ? url : requireText(action.health, 'health')
  assertDevServerUrl(health, 'health', port)

  return {
    name,
    cwd,
    command,
    port,
    url,
    health,
    readyTimeoutSec: parseReadyTimeout(action.readyTimeoutSec),
    env: parseEnv(action.env),
    inheritEnv: parseInheritedEnv(action.inheritEnv)
  }
}

export async function validateServeConfig(raw: unknown, projectDir: string): Promise<ServeConfig> {
  const root = requireRecord(raw, 'root')
  assertKnownFields(root, SERVE_CONFIG_FIELD_NAMES.root)
  if (root.version !== 1) reject('version', 'must be 1')
  const name = root.name === undefined ? undefined : requireText(root.name, 'name')
  if (!Array.isArray(root.actions)) reject('actions', 'must be an array')
  if (root.actions.length !== 1) {
    reject('actions', root.actions.length > 1 ? 'compound actions are not supported' : 'exactly one action is required')
  }
  const action = await parseAction(root.actions[0], projectDir)
  const primary = root.primary === undefined ? undefined : requireText(root.primary, 'primary')
  if (primary !== undefined && primary !== action.name) {
    reject('primary', 'must name the only action')
  }
  return {
    version: 1,
    ...(name === undefined ? {} : { name }),
    actions: [action],
    ...(primary === undefined ? {} : { primary })
  }
}

export async function readServeConfig(projectDir: string): Promise<ServeConfigReadResult> {
  const elected = electProjectEntry(projectDir, 'serve.json')
  if (!elected) return { error: 'missing' }
  let path: string
  let text: string
  try {
    const leaf = await lstat(elected.path, { bigint: true })
    if (leaf.isSymbolicLink()) {
      logWarn('serve-config', `refusing serve.json: ${elected.path} is a link`)
      reportError('serve-config', 'refusing serve.json: it is a link, detail in the Deck log file')
      return { error: 'read' }
    }
    path = await resolveWithin(projectDir, elected.rel)
    const res = readBounded(path, { cap: SERVE_CONFIG_MAX_BYTES, expect: fileIdentity(leaf) })
    if (res.kind === 'absent') return { error: 'missing' }
    if (res.kind === 'refused') {
      reportError('serve-config', `could not read serve.json (${elected.rel}): ${res.reason}`)
      return { error: 'read' }
    }
    if (res.stat.nlink > 1) {
      reportError('serve-config', `could not read serve.json (${elected.rel}): ${res.stat.nlink} hard links`)
      return { error: 'read' }
    }
    text = res.bytes.toString('utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { error: 'missing' }
    }
    logWarn('serve-config', 'could not read serve.json', error)
    reportError('serve-config', 'could not read serve.json, detail in the Deck log file')
    return { error: 'read' }
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    reportError('serve-config', 'invalid serve.json: not valid JSON')
    return { error: 'invalid JSON' }
  }

  try {
    return { config: await validateServeConfig(raw, projectDir), path }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logWarn('serve-config', 'rejected serve.json', error)
    reportError('serve-config', 'rejected serve.json, detail in the Deck log file')
    return { error: message }
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function serveApprovalPayload(config: ServeConfig): string {
  const action = config.actions[0]
  return canonicalJson(Object.fromEntries(SERVE_APPROVAL_FIELDS.map((field) => [field, action[field]])))
}

export function serveApprovalHash(config: ServeConfig): string {
  return commandHash(serveApprovalPayload(config))
}

/**
 * Same approvals key and stored hash as the launch-command gate, so an approval
 * granted before the dialog became asynchronous stays valid. A refusal or a
 * failed dialog persists nothing.
 */
export async function resolveApprovedServeConfig(opts: {
  config: ServeConfig
  projectKey: string
  approvalsFile: string
  confirm: (details: ServeApprovalPrompt) => Promise<boolean>
}): Promise<ServeApprovalResult> {
  const action = structuredClone(opts.config.actions[0])
  const key = `${opts.projectKey}::serve`
  const payload = serveApprovalPayload({ ...opts.config, actions: [action] })
  if (isApproved(opts.approvalsFile, key, payload)) {
    return { config: opts.config, action: mint(action), prompted: false }
  }
  let granted: boolean
  try {
    granted = await opts.confirm({ command: action.command, cwd: action.cwd, env: action.env, inheritEnv: action.inheritEnv, port: action.port })
  } catch (error) {
    logWarn('serve-config', 'the serve.json approval dialog failed; nothing was approved', error)
    reportError('serve-config', 'the serve.json approval dialog failed; nothing was approved, detail in the Deck log file')
    granted = false
  }
  if (!granted) return { error: 'refused', prompted: true }
  approve(opts.approvalsFile, key, payload)
  return { config: opts.config, action: mint(action), prompted: true }
}
