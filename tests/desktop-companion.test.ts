// Pure so protocol invariants run before optional desktop dependencies are installed.

import { test, expect } from 'bun:test'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { generate as generateCert } from 'selfsigned'
import { extractBracedBody } from './_braced-body'
import ts from 'typescript6'
import { reachedWithin } from './_bounded-await'
import { COMPANION_LOCAL_FAILURE_BOUND, createCompanionIpc } from '../desktop/src/main/companion-ipc.ts'
import {
  COMPANION_HTTP_TIMEOUT_MS,
  COMPANION_PROPOSE_PATH,
  companionHttpTimeouts,
  companionTlsOptions,
  COMPANION_STATUS_PATH,
  COMPANION_SUMMARY_PATH,
  handleCompanionRequest,
  identityFromSocket,
  type CompanionRouteDeps
} from '../desktop/src/main/companion-tls.ts'
import {
  CHANNEL_TIERS,
  COMPANION_MANIFEST,
  COMPANION_MAX_PAYLOAD_BYTES,
  type CompanionSummary,
  DEEP_LINK_APPROVAL_ID_MAX,
  EXPLICIT_REMOTE_BLOCKED_CHANNELS,
  isPrivateAddress,
  LIGHT_MODE_BLOCKED_EVENTS,
  parseClientFrame,
  parseDeepLinkApproval,
  REMOTE_BLOCKED_CHANNELS,
  VERDICT_CHANNELS,
  REMOTE_BLOCKED_EVENTS,
  shouldForwardEvent
} from '../desktop/src/shared/companion.ts'
import {
  COMPANION_LABEL_MAX_POINTS,
  COMPANION_PAIRING_BUDGET,
  companionDeckNames,
  companionQrLabel,
  COMPANION_QR_MAX_CHARS,
  COMPANION_QR_MAX_ENDPOINTS,
  companionDeviceCode,
  buildCompanionQrV2,
  CompanionPairingAuth,
  normalizeCompanionOrigin,
  parseCompanionQrV2,
  parseCompanionQrV2Json,
  upsertCompanionDeck,
  type CompanionCandidateRef,
  type CompanionDeckDescriptor,
  type CompanionPairingBudget,
  type CompanionQrRefusal,
  type CompanionQrV2,
  type CompanionTransportIdentity,
  type ResumeResult
} from '../desktop/src/shared/companion-pairing.ts'

test('an admitted phone may read a tile record: pty:replay is a tier-0 invoke off the remote floor', () => {
  expect(COMPANION_MANIFEST.ptyReplay).toEqual({ kind: 'invoke', channel: 'pty:replay' })
  expect(CHANNEL_TIERS['pty:replay']).toBe(0)
  expect(REMOTE_BLOCKED_CHANNELS.has('pty:replay')).toBe(false)
})

test('channels are unique within each transport kind', () => {
  // A channel MAY serve both an invoke and an event (e.g. broker:status,
  // workspace:current) -- the frame type disambiguates. But two invokes, or
  // two events, on the same channel would collide on the bridge.
  for (const kind of ['invoke', 'send', 'event'] as const) {
    const channels = Object.values(COMPANION_MANIFEST)
      .filter((s) => s.kind === kind)
      .map((s) => s.channel)
    expect(new Set(channels).size).toBe(channels.length)
  }
})

test('every invoke/send channel carries a sensitivity tier', () => {
  for (const spec of Object.values(COMPANION_MANIFEST)) {
    if (spec.kind === 'event') continue
    expect(CHANNEL_TIERS[spec.channel]).toBeDefined()
  }
})

test('operator-trust:retry is a tier-1 companion action and remains remote-reachable', () => {
  expect(COMPANION_MANIFEST.retryOperatorTrust).toEqual({ kind: 'invoke', channel: 'operator-trust:retry' })
  expect(CHANNEL_TIERS['operator-trust:retry']).toBe(1)
  expect(REMOTE_BLOCKED_CHANNELS.has('operator-trust:retry')).toBe(false)
})

test('notes:open opens a native window on the host: tier 1, and a paired phone never reaches it', () => {
  expect(COMPANION_MANIFEST.openNotes).toEqual({ kind: 'invoke', channel: 'notes:open' })
  expect(CHANNEL_TIERS['notes:open']).toBe(1)
  expect(EXPLICIT_REMOTE_BLOCKED_CHANNELS).toContain('notes:open')
  expect(REMOTE_BLOCKED_CHANNELS.has('notes:open')).toBe(true)
})

test('the notes badge is a tier-0 read a paired phone never reaches, with its change pushed as an event', () => {
  expect(COMPANION_MANIFEST.notesBadge).toEqual({ kind: 'invoke', channel: 'notes:badge' })
  expect(COMPANION_MANIFEST.onNotesBadgeChanged).toEqual({ kind: 'event', channel: 'notes:badge-changed' })
  expect(CHANNEL_TIERS['notes:badge']).toBe(0)
  expect(REMOTE_BLOCKED_CHANNELS.has('notes:badge'), 'the count of agent-written notes stays on the host').toBe(true)
})

test('notes:for-card stays remote-blocked by the EXPLICIT floor even though it is a tier-0 read', () => {
  expect(COMPANION_MANIFEST.notesForCard).toEqual({ kind: 'invoke', channel: 'notes:for-card' })
  expect(CHANNEL_TIERS['notes:for-card']).toBe(0)
  expect(EXPLICIT_REMOTE_BLOCKED_CHANNELS).toContain('notes:for-card')
  expect(
    REMOTE_BLOCKED_CHANNELS.has('notes:for-card'),
    'the phone has no view of the notes: the card section there is a rejection, not a list of agent-written titles'
  ).toBe(true)
})

test('blocked channels all exist in the manifest', () => {
  const known = new Set(Object.values(COMPANION_MANIFEST).map((s) => s.channel))
  for (const ch of REMOTE_BLOCKED_CHANNELS) expect(known.has(ch)).toBe(true)
})

test('REMOTE_BLOCKED_CHANNELS derivation actually unions every tier>=3 CHANNEL_TIERS entry, not just the explicit floor', () => {
  // Proves the derivation mechanism itself -- the union spread over
  // Object.entries(CHANNEL_TIERS) -- actually reads every tier>=3 entry instead
  // of silently dropping some; it cannot detect a channel missing a
  // CHANNEL_TIERS entry altogether.
  for (const [channel, tier] of Object.entries(CHANNEL_TIERS)) {
    if (tier >= 3) expect(REMOTE_BLOCKED_CHANNELS.has(channel)).toBe(true)
  }
})

// A regHandle'd channel with no CHANNEL_TIERS entry is neither tier>=3 nor on
// the explicit floor, so by default it is remotely invocable (fail-open).
// The file set is discovered by walking main/ for any file containing a
// call-shaped `regHandle(`, excluding api-registry.ts's own declaration, so a
// new caller file is picked up automatically.
// The extractor is fail-closed on its own reach: it counts every call-shaped
// `regHandle(` occurrence and compares that to how many it could parse a plain
// single-quoted first argument out of, so an unparseable form (backtick,
// concatenation, double quotes) is a loud failure, not a silent undercount.
const MAIN_DIR = join(import.meta.dir, '..', 'desktop', 'src', 'main')

/** Call-shaped `regHandle(`, excluding api-registry.ts's own declaration. */
function rawCallRe(): RegExp {
  return /(?<!function )regHandle\(/g
}

/** Same call shape, additionally requiring a parseable single-quoted first arg. */
function literalCallRe(): RegExp {
  return /(?<!function )regHandle\(\s*'([^']+)'/g
}

function discoverHandlerFiles(dir: string): string[] {
  return readdirSync(dir).filter((f) => {
    if (!f.endsWith('.ts')) return false
    const src = readFileSync(join(dir, f), 'utf8')
    return rawCallRe().test(src)
  })
}

function scanFile(path: string): { channels: string[]; unparsedCount: number } {
  const src = readFileSync(path, 'utf8')
  const rawCount = [...src.matchAll(rawCallRe())].length
  const channels = [...src.matchAll(literalCallRe())].map((m) => m[1] as string)
  return { channels, unparsedCount: rawCount - channels.length }
}

test('regHandle and invoke manifest domains are reciprocal, discovered from main/ and fully parseable', () => {
  const files = discoverHandlerFiles(MAIN_DIR)
  expect(files.length).toBeGreaterThan(0)
  const allChannels: string[] = []
  const unparsedByFile: Record<string, number> = {}
  for (const f of files) {
    const { channels, unparsedCount } = scanFile(join(MAIN_DIR, f))
    allChannels.push(...channels)
    if (unparsedCount > 0) unparsedByFile[f] = unparsedCount
  }
  expect(unparsedByFile).toEqual({})

  const manifestChannels = new Set(Object.values(COMPANION_MANIFEST).map((s) => s.channel))
  const untiered = allChannels.filter((ch) => !(ch in CHANNEL_TIERS))
  const unmanifested = allChannels.filter((ch) => !manifestChannels.has(ch))
  expect(untiered).toEqual([])
  expect(unmanifested).toEqual([])

  const handled = new Set(allChannels)
  const unhandled = Object.values(COMPANION_MANIFEST)
    .filter((s) => s.kind === 'invoke' && !handled.has(s.channel))
    .map((s) => s.channel)
  expect(unhandled, 'an invoke channel declared in the manifest has no regHandle: the renderer call rejects with no handler').toEqual([])
})

test('a paired phone reads the lots and reaches no gesture on one', () => {
  const lotChannels = Object.values(COMPANION_MANIFEST)
    .map((s) => s.channel)
    .filter((ch) => ch.startsWith('roadmapLot:'))
  const reads = ['roadmapLot:list', 'roadmapLot:state']
  expect(lotChannels).toEqual(expect.arrayContaining([...reads, 'roadmapLot:dispatch', 'roadmapLot:delete', 'roadmapLot:confirm-branch']))
  expect(lotChannels.filter((ch) => !REMOTE_BLOCKED_CHANNELS.has(ch)).sort()).toEqual(reads)
})

test('a paired phone reads a lot conflict and neither composes nor signs its resolution', () => {
  const decisions = [COMPANION_MANIFEST.roadmapLotResolutionCompose, COMPANION_MANIFEST.roadmapLotResolve]
  expect(decisions.map((s) => [s.channel, REMOTE_BLOCKED_CHANNELS.has(s.channel)])).toEqual([
    ['roadmapSync:composeLotResolution', true],
    ['roadmapSync:resolveLotConflict', true]
  ])
  expect(REMOTE_BLOCKED_CHANNELS.has('roadmapSync:lotConflict')).toBe(false)
})

test('a paired phone reads the replication state and the proposals, deposits one and dismisses none', () => {
  const proposals = [
    COMPANION_MANIFEST.roadmapSyncCurrent,
    COMPANION_MANIFEST.roadmapLotProposals,
    COMPANION_MANIFEST.roadmapLotPropose,
    COMPANION_MANIFEST.roadmapLotProposalDismiss
  ]
  expect(proposals.map((s) => [s.channel, CHANNEL_TIERS[s.channel], REMOTE_BLOCKED_CHANNELS.has(s.channel)])).toEqual([
    ['roadmapSync:current', 0, false],
    ['roadmapSync:lotProposals', 0, false],
    ['roadmapSync:proposeLotResolution', 1, false],
    ['roadmapSync:dismissLotProposal', 3, true]
  ])
})

test('the Deck window sound-ready signal is a manifest send channel a paired phone cannot use', () => {
  expect(COMPANION_MANIFEST.notificationSoundReady).toEqual({ kind: 'send', channel: 'notify:sound-ready' })
  expect(REMOTE_BLOCKED_CHANNELS.has('notify:sound-ready'), 'a phone must not flush a sound toward a Deck window that has not subscribed').toBe(true)
  expect(CHANNEL_TIERS['notify:sound-ready'], 'a local interaction, not a read').toBe(1)
})

test('broker:start (undoes an operator stop) is remote-blocked by its tier; broker:retry (a poll) is not', () => {
  expect(COMPANION_MANIFEST.startBroker).toEqual({ kind: 'invoke', channel: 'broker:start' })
  expect(CHANNEL_TIERS['broker:start']).toBe(3)
  expect(REMOTE_BLOCKED_CHANNELS.has('broker:start'), 'a paired phone must not restart a broker stopped at the machine').toBe(true)
  expect(CHANNEL_TIERS['broker:retry']).toBe(1)
  expect(REMOTE_BLOCKED_CHANNELS.has('broker:retry')).toBe(false)
})

test('shell:open-link is remote-blocked: a paired device could make the PC open a path', () => {
  expect(COMPANION_MANIFEST.openLink).toEqual({ kind: 'invoke', channel: 'shell:open-link' })
  expect(
    REMOTE_BLOCKED_CHANNELS.has('shell:open-link'),
    'a paired device could make the PC open a path or reveal one in the file manager'
  ).toBe(true)
})

test('shell:preview-image stays remote-blocked by the EXPLICIT floor even though it is a tier-0 read', () => {
  expect(COMPANION_MANIFEST.previewImage).toEqual({ kind: 'invoke', channel: 'shell:preview-image' })
  expect(CHANNEL_TIERS['shell:preview-image']).toBe(0)
  expect(
    REMOTE_BLOCKED_CHANNELS.has('shell:preview-image'),
    'a paired device could make the PC read a local file and receive its bytes'
  ).toBe(true)
})

test('agents:stop (trust-changing) is remote-blocked; agents:stop-state (read) is not', () => {
  expect(CHANNEL_TIERS['agents:stop']).toBe(3)
  expect(REMOTE_BLOCKED_CHANNELS.has('agents:stop')).toBe(true)
  expect(CHANNEL_TIERS['agents:stop-state']).toBe(0)
  expect(REMOTE_BLOCKED_CHANNELS.has('agents:stop-state')).toBe(false)
})

test('agents:exit, which ends agent sessions, is remote-blocked', () => {
  expect(REMOTE_BLOCKED_CHANNELS.has('agents:exit'), 'a paired phone must not type /exit into the tiles').toBe(true)
})

test('a paired phone may render every verdict: the six channels are tier 2 and off the remote-block floor', () => {
  const channels = ['approvals:reply', 'approvals:decline', 'approvals:ack', 'approvals:allow', 'approvals:answers', 'approvals:handback']
  expect([...VERDICT_CHANNELS].sort(), 'a channel left out of the set is not journaled').toEqual([...channels].sort())
  for (const channel of channels) {
    expect(CHANNEL_TIERS[channel], channel).toBe(2)
    expect(REMOTE_BLOCKED_CHANNELS.has(channel), `${channel} is remote-callable`).toBe(false)
  }
})

test('a paired phone reads the pending list it is already pushed', () => {
  expect(CHANNEL_TIERS['approvals:pending-list']).toBe(0)
  expect(REMOTE_BLOCKED_CHANNELS.has('approvals:pending-list'), 'a deep-linked phone must read the list').toBe(false)
  expect(shouldForwardEvent('approvals:pending', 'full'), 'the read returns nothing the push withholds').toBe(true)
})

const UUID = '0bc8cbab-3a77-440d-b5ea-d1bc649e2907'

test('parseDeepLinkApproval reads a=<id> alone or after the pairing token', () => {
  expect(parseDeepLinkApproval(`#a=${UUID}`)).toBe(UUID)
  expect(parseDeepLinkApproval(`#t=tok_1&a=${UUID}`)).toBe(UUID)
  expect(parseDeepLinkApproval('#a=' + 'x'.repeat(DEEP_LINK_APPROVAL_ID_MAX))).toBe('x'.repeat(DEEP_LINK_APPROVAL_ID_MAX))
})

test('parseDeepLinkApproval: no a= key, or an empty one, opens nothing', () => {
  expect(parseDeepLinkApproval('')).toBeNull()
  expect(parseDeepLinkApproval('#t=tok')).toBeNull()
  expect(parseDeepLinkApproval('#a=')).toBeNull()
})

test('parseDeepLinkApproval refuses an id longer than the bound', () => {
  expect(parseDeepLinkApproval('#a=' + 'x'.repeat(DEEP_LINK_APPROVAL_ID_MAX + 1))).toBeNull()
})

test('parseDeepLinkApproval refuses any character outside the closed set, encoded or not', () => {
  for (const id of ['%3Cimg%3E', '<img>', 'a.b', 'a b', '../x', 'a;b']) {
    expect(parseDeepLinkApproval(`#a=${id}`), id).toBeNull()
  }
})

test('parseDeepLinkApproval refuses two a= keys instead of picking one', () => {
  expect(parseDeepLinkApproval(`#a=${UUID}&a=other`)).toBeNull()
})

test('parseDeepLinkApproval matches the a key only, not a key ending in a', () => {
  expect(parseDeepLinkApproval(`#xa=${UUID}`)).toBeNull()
})

// peersConfig:get is a READ (tier 0) and is blocked anyway: it describes the
// HOST's broker topology -- the URL, whether a bearer token is configured,
// which environment variables force it. Tier 0 is below the tier>=3 threshold
// REMOTE_BLOCKED_CHANNELS auto-unions, so only the explicit floor blocks it;
// dropping it from that list would silently publish the operator's machine
// configuration to any paired phone, with no test failing anywhere else.
test('peersConfig:get stays remote-blocked by the EXPLICIT floor even though it is a tier-0 read', () => {
  expect(CHANNEL_TIERS['peersConfig:get']).toBe(0)
  expect(REMOTE_BLOCKED_CHANNELS.has('peersConfig:get')).toBe(true)
  // The write side is blocked by its tier alone; both halves of the pair must
  // be unreachable, or the panel would be readable and half-usable remotely.
  expect(CHANNEL_TIERS['peersConfig:setOfflineReplica']).toBe(3)
  expect(REMOTE_BLOCKED_CHANNELS.has('peersConfig:setOfflineReplica')).toBe(true)
})

test('Skills prompts stay local: get is explicit-blocked and set is blocked by tier', () => {
  expect(COMPANION_MANIFEST.getSessionSkills).toEqual({ kind: 'invoke', channel: 'skills:get' })
  expect(CHANNEL_TIERS['skills:get']).toBe(0)
  expect(REMOTE_BLOCKED_CHANNELS.has('skills:get')).toBe(true)
  expect(COMPANION_MANIFEST.setSessionSkills).toEqual({ kind: 'invoke', channel: 'skills:set' })
  expect(CHANNEL_TIERS['skills:set']).toBe(3)
  expect(REMOTE_BLOCKED_CHANNELS.has('skills:set')).toBe(true)
})

test('A paired phone can neither move the laurel nor change a role', () => {
  expect(COMPANION_MANIFEST.setLead).toEqual({ kind: 'invoke', channel: 'sessions:set-lead' })
  expect(COMPANION_MANIFEST.setSessionRole).toEqual({ kind: 'invoke', channel: 'sessions:set-role' })
  for (const channel of ['sessions:set-lead', 'sessions:set-role']) {
    expect(CHANNEL_TIERS[channel], `${channel} moves authority over the lead tools`).toBe(3)
    expect(REMOTE_BLOCKED_CHANNELS.has(channel), `${channel} must be refused over the LAN socket`).toBe(true)
  }
})

test('A paired phone may watch and cancel a Skills sequence, never start or hurry one', () => {
  expect(COMPANION_MANIFEST.runSessionSkill).toEqual({ kind: 'invoke', channel: 'skills:run' })
  expect(COMPANION_MANIFEST.cancelSessionSequence).toEqual({ kind: 'invoke', channel: 'sessions:sequence-cancel' })
  expect(COMPANION_MANIFEST.overrideSessionQuiescence).toEqual({ kind: 'invoke', channel: 'sessions:sequence-override' })
  expect(COMPANION_MANIFEST.onSessionSequence).toEqual({ kind: 'event', channel: 'sessions:sequence' })
  expect(CHANNEL_TIERS['skills:run']).toBe(2)
  expect(CHANNEL_TIERS['sessions:sequence-override']).toBe(2)
  expect(CHANNEL_TIERS['sessions:sequence-cancel']).toBe(1)
  expect(REMOTE_BLOCKED_CHANNELS.has('skills:run'), 'starting a sequence types the operator commands at the host').toBe(true)
  expect(REMOTE_BLOCKED_CHANNELS.has('sessions:sequence-override'), 'hurrying one skips a wait the operator may want').toBe(true)
  expect(REMOTE_BLOCKED_CHANNELS.has('sessions:sequence-cancel')).toBe(false)
  for (const mode of ['full', 'light'] as const) {
    expect(shouldForwardEvent('sessions:sequence', mode), 'progress carries no command text').toBe(true)
  }
})

test('peersConfig:summary is never PUSHED either: blocking the read alone would leak the same payload', () => {
  // The invoke floor only refuses what the phone ASKS for. peersConfig:summary
  // is broadcast by the host after a successful write, unasked -- so blocking
  // peersConfig:get while leaving the event open would deliver the host's
  // broker URL and token marker over the LAN the moment the operator ticks the
  // checkbox on the PC.
  expect(REMOTE_BLOCKED_EVENTS.has('peersConfig:summary')).toBe(true)
  for (const mode of ['full', 'light'] as const) {
    expect(shouldForwardEvent('peersConfig:summary', mode)).toBe(false)
  }
})

test('every REMOTE_BLOCKED_EVENTS entry is a declared EVENT channel, not a misfiled invoke', () => {
  // A name that matches no event channel blocks nothing and is invisible: the
  // set would keep looking like a guard while forwarding everything.
  const events = new Set(
    Object.values(COMPANION_MANIFEST)
      .filter((s) => s.kind === 'event')
      .map((s) => s.channel)
  )
  for (const ch of REMOTE_BLOCKED_EVENTS) expect(events.has(ch)).toBe(true)
})

test('shouldForwardEvent: the security floor holds in both modes, the bandwidth rule only in light', () => {
  // The two reasons must not collapse into one: a light-mode-only check would
  // forward the blocked event to a foregrounded phone, and a floor-only check
  // would restore the pty:data flood MB5 closed.
  for (const ch of LIGHT_MODE_BLOCKED_EVENTS) {
    expect(shouldForwardEvent(ch, 'light')).toBe(false)
    expect(shouldForwardEvent(ch, 'full')).toBe(true)
  }
  // An ordinary event travels in both modes.
  expect(shouldForwardEvent('sessions:changed', 'full')).toBe(true)
  expect(shouldForwardEvent('sessions:changed', 'light')).toBe(true)
})

// Host CONFIGURATION never reaches a paired device, by two different means:
// the peersConfig channels are refused (invoke floor + event floor above), and
// the payloads that DO travel simply do not carry the fields. The second half
// is the one nothing else guards: 'roadmap:sync' is an ordinary, forwarded
// event, so a field re-added to its status type would be on the phone with no
// channel decision to review.
// Residual, stated not assumed: this reads ONE declaration's text. It is not a
// walk of every event payload type in the manifest -- that needs a TS AST --
// so it bites the field coming back on RoadmapSyncStatus and nothing wider.
const DECK_TYPES = join(import.meta.dir, '..', 'desktop', 'src', 'shared', 'types.ts')
const HOST_CONFIG_FIELDS = ['upstream_url', 'brokerUrl', 'hasToken', 'broker_token']

test("the 'roadmap:sync' status type declares no host-configuration field", () => {
  const src = readFileSync(DECK_TYPES, 'utf8')
  const anchor = src.indexOf('export interface RoadmapSyncStatus {')
  // Fail-closed on its own reach: a renamed or moved declaration must break
  // this test, never make it silently scan an empty string.
  expect(anchor).toBeGreaterThan(-1)
  const body = extractBracedBody(src, src.indexOf('{', anchor))
  expect(body.length).toBeGreaterThan(0)
  for (const field of HOST_CONFIG_FIELDS) {
    expect(
      new RegExp(`(^|[^\\w])${field}\\s*\\??\\s*:`).test(body),
      `RoadmapSyncStatus must not declare ${field}: this status is broadcast on 'roadmap:sync', an event every paired companion receives`
    ).toBe(false)
  }
})

test('companion control + native dialogs are remote-blocked', () => {
  for (const ch of [
    'companion:start',
    'companion:stop',
    'companion:status',
    'dialog:pickDirectory',
    'browser:capture',
    'design:capture-window'
  ]) {
    expect(REMOTE_BLOCKED_CHANNELS.has(ch)).toBe(true)
  }
})

test('isPrivateAddress accepts LAN, rejects public', () => {
  for (const a of ['127.0.0.1', '10.0.0.5', '192.168.1.42', '172.16.9.9', '::1', 'fd00::1', '100.64.0.1']) {
    expect(isPrivateAddress(a)).toBe(true)
  }
  for (const a of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2600::1', '', 'garbage', '192.168.1']) {
    expect(isPrivateAddress(a)).toBe(false)
  }
})

test('IPv4-mapped IPv6 is unwrapped before the check', () => {
  expect(isPrivateAddress('::ffff:192.168.0.3')).toBe(true)
  expect(isPrivateAddress('::ffff:8.8.8.8')).toBe(false)
})

test('parseClientFrame validates shapes', () => {
  expect(parseClientFrame('{"t":"hello","cred":"c"}')).toEqual({ t: 'hello', cred: 'c' })
  expect(parseClientFrame('{"t":"hello","token":"x"}'), 'a hello token pairs nothing and is not carried').toEqual({ t: 'hello', cred: undefined })
  expect(parseClientFrame('{"t":"req","id":1,"ch":"a","args":[]}')).toEqual({
    t: 'req',
    id: 1,
    ch: 'a',
    args: []
  })
  expect(parseClientFrame('{"t":"req","id":"x","ch":"a","args":[]}')).toBeNull()
  expect(parseClientFrame('{"t":"mode","mode":"nope"}')).toBeNull()
  expect(parseClientFrame('not json')).toBeNull()
  expect(parseClientFrame('{"t":"unknown"}')).toBeNull()
})

test('COMPANION_MAX_PAYLOAD_BYTES is pinned to 1 MiB', () => {
  expect(COMPANION_MAX_PAYLOAD_BYTES).toBe(1024 * 1024)
})

test('companion sources still wire maxPayload and the local-caller predicate (weak guard)', () => {
  const main = join(import.meta.dir, '..', 'desktop', 'src', 'main')
  expect(readFileSync(join(main, 'companion-server.ts'), 'utf8')).toContain('maxPayload: COMPANION_MAX_PAYLOAD_BYTES')
  const index = readFileSync(join(main, 'index.ts'), 'utf8')
  expect(
    index,
    'index.ts must hand isLocalIpcEvent to createCompanionIpc: it is the local-caller guard of the companion confirm/reject handlers'
  ).toContain('isLocal: isLocalIpcEvent')
  for (const handler of [
    "regHandle('companion:start', (e, selection) => companionIpc.start(e, selection))",
    "regHandle('companion:interfaces', (e) => companionIpc.interfaces(e))"
  ]) {
    expect(index, 'the handler must pass through the local-caller guard, not reach the server').toContain(handler)
  }
})

test('a Deck goes by the folder it runs in, under either separator, and by its machine', () => {
  expect(companionDeckNames('C:\\work\\koryphaios', 'PC')).toEqual({ project: 'koryphaios', host: 'PC' })
  expect(companionDeckNames('/home/me/été/', 'box')).toEqual({ project: 'été', host: 'box' })
  expect(companionDeckNames('/', 'box')).toEqual({ project: '', host: 'box' })
  for (const root of ['C:\\', 'C:', 'd:/']) {
    expect(companionDeckNames(root, 'PC'), root).toEqual({ project: '', host: 'PC' })
  }
  expect(companionDeckNames('C:/work\\app\\', 'PC').project).toBe('app')
})

const isNamed = (node: ts.Node | undefined, name: string): boolean => !!node && ts.isIdentifier(node) && node.text === name

/**
 * True when `source` builds exactly one CompanionServer and the object it is
 * handed ends up with `label: companionDeckNames(cliContext.projectDir, hostname())`.
 */
function setsDeckLabel(source: string): boolean {
  const built: ts.NewExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && isNamed(node.expression, 'CompanionServer')) built.push(node)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true))
  const options = built.length === 1 ? built[0]!.arguments?.[0] : undefined
  if (!options || !ts.isObjectLiteralExpression(options)) return false

  const labels = options.properties.filter((p) => isNamed(p.name, 'label'))
  const label = labels[0]
  if (labels.length !== 1 || !label || !ts.isPropertyAssignment(label)) return false
  // A later spread could replace it.
  if (options.properties.slice(options.properties.indexOf(label)).some(ts.isSpreadAssignment)) return false

  const call = label.initializer
  if (!ts.isCallExpression(call) || !isNamed(call.expression, 'companionDeckNames') || call.arguments.length !== 2) return false
  const [dir, host] = call.arguments
  return (
    !!dir && ts.isPropertyAccessExpression(dir) && isNamed(dir.expression, 'cliContext') && isNamed(dir.name, 'projectDir') &&
    !!host && ts.isCallExpression(host) && isNamed(host.expression, 'hostname') && host.arguments.length === 0
  )
}

test('the Deck hands those names to its companion server', () => {
  const call = 'companionDeckNames(cliContext.projectDir, hostname())'
  const built = (options: string) => `server = new CompanionServer({ a: 1, ${options} })`
  expect(setsDeckLabel(built(`label: ${call},`))).toBe(true)
  const dead = [
    '',
    `// label: ${call},\n`,
    `/* label: ${call}, */`,
    `note: 'label: ${call},',`,
    'note: `\nlabel: ' + call + ',\n`,',
    'note: `${`\nlabel: ' + call + ',\n`}`,',
    `name: ${call},`,
    `label: companionDeckNames(cliContext.projectDir, ''),`,
    `label: ${call}, label: undefined,`,
    `label: ${call}, ...overrides,`
  ]
  for (const options of dead) expect(setsDeckLabel(built(options)), options).toBe(false)
  expect(setsDeckLabel(`${built(`label: ${call},`)}\n${built('')}`), 'a second construction').toBe(false)

  const src = readFileSync(join(import.meta.dir, '..', 'desktop', 'src', 'main', 'index.ts'), 'utf8')
  expect(setsDeckLabel(src), 'without it the code carries no name and the phone lists addresses').toBe(true)
})

test('companion-server.ts source still routes every outbound event through shouldForwardEvent (weak guard)', () => {
  const src = readFileSync(join(import.meta.dir, '..', 'desktop', 'src', 'main', 'companion-server.ts'), 'utf8')
  expect(src).toContain('shouldForwardEvent(channel, ctx.mode)')
  expect(src).not.toContain('LIGHT_MODE_BLOCKED_EVENTS.has(')
  expect(src).not.toContain('REMOTE_BLOCKED_EVENTS.has(')
})

// Guard rules: every rules:* write changes what the agents are allowed to do
// (disabling a Kory deny, approving repo rules, rewriting a rules file) and
// must never be reachable from a paired phone; only the listing is a read.
test('rules:* writes are tier 3 and remote-blocked; rules:list is a tier-0 read', () => {
  for (const ch of ['rules:set-enabled', 'rules:save-global', 'rules:save-repo', 'rules:approve-repo', 'rules:test']) {
    expect(CHANNEL_TIERS[ch], `${ch} changes (or runs) guard rules: tier 3`).toBe(3)
    expect(REMOTE_BLOCKED_CHANNELS.has(ch), `${ch} must be refused to a remote companion`).toBe(true)
  }
  expect(CHANNEL_TIERS['rules:list'], 'rules:list is a read').toBe(0)
})

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const KEY_X = 'c'.repeat(64)
const SHARED_ADDR = '192.168.99.25'
const PIN = 'f'.repeat(64)
const PIN_2 = 'e'.repeat(64)
const QR_TOKEN = 'T'.repeat(43)

function qrFixture(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'companion',
    v: 2,
    deckId: 'deck-1',
    armEpoch: 'epoch-1',
    endpoints: [{ origin: 'https://192.168.99.10:8443', serverCertFingerprint: PIN }],
    token: QR_TOKEN,
    ...over
  }
}

const parsedQr = (over: Record<string, unknown> = {}): CompanionQrV2 => {
  const r = parseCompanionQrV2(qrFixture(over))
  if (!r.ok) throw new Error(`fixture refused: ${r.reason}`)
  return r.qr
}

test('a v2 QR keeps every endpoint, in order, each with its own pin', () => {
  const r = parseCompanionQrV2(
    qrFixture({
      endpoints: [
        { origin: 'https://192.168.99.10:8443', serverCertFingerprint: PIN },
        { origin: 'https://100.64.0.7:8443', serverCertFingerprint: PIN_2 }
      ]
    })
  )
  expect(r).toEqual({
    ok: true,
    qr: qrFixture({
      endpoints: [
        { origin: 'https://192.168.99.10:8443', serverCertFingerprint: PIN },
        { origin: 'https://100.64.0.7:8443', serverCertFingerprint: PIN_2 }
      ]
    }) as unknown as CompanionQrV2
  })
})

test('a v2 QR is refused, with its reason, for anything outside the closed shape', () => {
  const endpoint = (origin: string, serverCertFingerprint = PIN) => ({ origin, serverCertFingerprint })
  const cases: [string, Record<string, unknown>, string][] = [
    ['another mode', { mode: 'approvals' }, 'mode'],
    ['v1', { v: 1 }, 'version'],
    ['a string version', { v: '2' }, 'version'],
    ['a client key smuggled into the code', { clientKeyFingerprint: KEY_A }, 'shape'],
    ['a deckId outside the id alphabet', { deckId: 'deck 1' }, 'deck-id'],
    ['an empty armEpoch', { armEpoch: '' }, 'arm-epoch'],
    ['a short token', { token: 'short' }, 'token'],
    ['no endpoint', { endpoints: [] }, 'endpoints'],
    ['endpoints that are not an array', { endpoints: endpoint('https://h:1') }, 'endpoints'],
    ['more endpoints than the bound', { endpoints: Array.from({ length: COMPANION_QR_MAX_ENDPOINTS + 1 }, (_, i) => endpoint(`https://10.0.0.${i + 1}:8443`)) }, 'endpoints'],
    ['the same origin twice', { endpoints: [endpoint('https://10.0.0.1:8443'), endpoint('https://10.0.0.1:8443', PIN_2)] }, 'endpoints'],
    ['an endpoint with an extra key', { endpoints: [{ ...endpoint('https://10.0.0.1:8443'), extra: 1 }] }, 'endpoints'],
    ['plain http', { endpoints: [endpoint('http://10.0.0.1:8443')] }, 'origin'],
    ['userinfo', { endpoints: [endpoint('https://user@10.0.0.1:8443')] }, 'origin'],
    ['a path', { endpoints: [endpoint('https://10.0.0.1:8443/x')] }, 'origin'],
    ['a trailing slash', { endpoints: [endpoint('https://10.0.0.1:8443/')] }, 'origin'],
    ['a query', { endpoints: [endpoint('https://10.0.0.1:8443?a=1')] }, 'origin'],
    ['a fragment', { endpoints: [endpoint('https://10.0.0.1:8443#t=x')] }, 'origin'],
    ['an uppercase host', { endpoints: [endpoint('https://EXAMPLE.test:8443')] }, 'origin'],
    ['the default port spelled out', { endpoints: [endpoint('https://10.0.0.1:443')] }, 'origin'],
    ['an origin that is not a string', { endpoints: [endpoint(42 as unknown as string)] }, 'origin'],
    ['an uppercase pin', { endpoints: [endpoint('https://10.0.0.1:8443', 'F'.repeat(64))] }, 'pin'],
    ['a short pin', { endpoints: [endpoint('https://10.0.0.1:8443', 'f'.repeat(63))] }, 'pin']
  ]
  for (const [what, over, reason] of cases) {
    expect(parseCompanionQrV2(qrFixture(over)), `${what} must be refused as ${reason}`).toEqual({
      ok: false,
      reason: reason as CompanionQrRefusal
    })
  }
  expect(parseCompanionQrV2(null)).toEqual({ ok: false, reason: 'shape' })
  expect(parseCompanionQrV2([qrFixture()])).toEqual({ ok: false, reason: 'shape' })
})

test('the JSON form of a v2 QR refuses malformed, oversized and __proto__-carrying text', () => {
  expect(parseCompanionQrV2Json(JSON.stringify(qrFixture()))).toEqual({ ok: true, qr: qrFixture() as unknown as CompanionQrV2 })
  expect(parseCompanionQrV2Json('{oops')).toEqual({ ok: false, reason: 'not-json' })
  expect(parseCompanionQrV2Json(JSON.stringify(qrFixture({ token: 'T'.repeat(COMPANION_QR_MAX_CHARS) })))).toEqual({
    ok: false,
    reason: 'too-large'
  })
  const poisoned = JSON.stringify(qrFixture()).replace('{', '{"__proto__":{"admin":true},')
  expect(parseCompanionQrV2Json(poisoned)).toEqual({ ok: false, reason: 'shape' })
})

const HOSTILE_NAMES = [
  'say "hi"',
  'a\\b',
  'line\nbreak\ttab',
  '\u0085next‮override⁦isolate؜‏',
  'lone\ud800surrogate\udfff',
  ' '.repeat(3) + 'padded' + ' '.repeat(3),
  'p'.repeat(31) + '😀😀',
  'x'.repeat(31) + ' ' + 'y',
  'é'.repeat(40),
  '"project":',
  'koryphaios'
]

test('every label the producer builds prints a code its parser reads back', () => {
  for (const name of HOSTILE_NAMES) {
    const label = companionQrLabel(name, name)
    expect(label, JSON.stringify(name)).toBeDefined()
    expect(Array.from(label!.project).length).toBeLessThanOrEqual(COMPANION_LABEL_MAX_POINTS)
    const qr: CompanionQrV2 = { ...parsedQr(), label: label! }
    expect(parseCompanionQrV2Json(buildCompanionQrV2(qr)), JSON.stringify(name)).toEqual({ ok: true, qr })
  }
  expect(companionQrLabel('p'.repeat(31) + '😀😀', 'h')!.project).toBe('p'.repeat(31) + '😀')
  expect(companionQrLabel('say "hi"', 'a\\b')).toEqual({ project: 'say hi', host: 'ab' })
  expect(companionQrLabel('‮\u0007lone\ud800', ' host ')).toEqual({ project: 'lone', host: 'host' })
  const disguises = 'a\u0000b\u001fc\u007fd\u0085e\u009ff؜g‎h‏i‪j‮k⁦l⁩m'
  expect(companionQrLabel(disguises, 'h')!.project).toBe('abcdefghijklm')
})

test('a label with nothing left on one side is no label', () => {
  for (const empty of ['', '   ', '"\\', '\u0000‮']) {
    expect(companionQrLabel(empty, 'host'), JSON.stringify(empty)).toBeUndefined()
    expect(companionQrLabel('project', empty), JSON.stringify(empty)).toBeUndefined()
  }
})

test('the parser takes a label only as the producer writes it, and refuses the whole code otherwise', () => {
  const label = { project: 'koryphaios', host: 'DESKTOP-1' }
  expect(parseCompanionQrV2(qrFixture({ label }))).toEqual({ ok: true, qr: qrFixture({ label }) as unknown as CompanionQrV2 })
  expect(parseCompanionQrV2(qrFixture())).toEqual({ ok: true, qr: qrFixture() as unknown as CompanionQrV2 })
  const refused: unknown[] = [
    undefined,
    null,
    'koryphaios',
    { ...label, extra: 'x' },
    { project: 'koryphaios' },
    { project: 'koryphaios', host: 7 },
    { project: '', host: 'h' },
    { project: ' padded', host: 'h' },
    { project: 'p'.repeat(COMPANION_LABEL_MAX_POINTS + 1), host: 'h' },
    { project: 'a‮b', host: 'h' },
    { project: 'p', host: 'a"b' }
  ]
  for (const bad of refused) {
    expect(parseCompanionQrV2(qrFixture({ label: bad })), JSON.stringify(bad)).toEqual({ ok: false, reason: 'label' })
  }
  const text = buildCompanionQrV2({ ...parsedQr(), label })
  for (const [key, repeated] of [
    ['project', text.replace('"label":{', '"label":{"project":"other",')],
    ['host', text.replace('"label":{', '"label":{"host":"other",')],
    ['label', text.replace('{', '{"label":{},')]
  ] as const) {
    expect(parseCompanionQrV2Json(repeated), `a repeated ${key}`).toEqual({ ok: false, reason: 'shape' })
  }
})

test('normalizeCompanionOrigin returns the bare https origin or null', () => {
  expect(normalizeCompanionOrigin('https://192.168.99.10:8443')).toBe('https://192.168.99.10:8443')
  expect(normalizeCompanionOrigin('https://Example.TEST:8443/')).toBe('https://example.test:8443')
  expect(normalizeCompanionOrigin('https://[fd00::1]:8443')).toBe('https://[fd00::1]:8443')
  for (const bad of ['http://h:1', 'https://u:p@h:1', 'https://h:1/p', 'https://h:1?q', 'https://h:1#f', 'not a url', '']) {
    expect(normalizeCompanionOrigin(bad), bad).toBeNull()
  }
})

test('the Deck registry is keyed by deckId alone', () => {
  const at = (origin: string, pin = PIN) => ({ origin, serverCertFingerprint: pin })
  const deckA = parsedQr({ deckId: 'deck-a', endpoints: [at('https://10.0.0.1:8443')] })
  // Same certificate, other Deck: must stay distinct.
  const deckB = parsedQr({ deckId: 'deck-b', endpoints: [at('https://10.0.0.2:8443')] })
  // Same address as deck-a, other Deck (a reused DHCP lease): must stay distinct.
  const deckC = parsedQr({ deckId: 'deck-c', endpoints: [at('https://10.0.0.1:8443', PIN_2)] })
  let decks = upsertCompanionDeck([], deckA)!
  decks = upsertCompanionDeck(decks, deckB)!
  decks = upsertCompanionDeck(decks, deckC)!
  expect(decks.map((d) => d.deckId)).toEqual(['deck-a', 'deck-b', 'deck-c'])

  // The same Deck reached at a second address is still one Deck; a rescan replaces its endpoints.
  const deckAAgain = parsedQr({
    deckId: 'deck-a',
    armEpoch: 'epoch-2',
    endpoints: [at('https://10.0.0.1:8443'), at('https://100.64.0.7:8443', PIN_2)]
  })
  decks = upsertCompanionDeck(decks, deckAAgain)!
  expect(decks).toHaveLength(3)
  expect(decks[0]!.armEpoch).toBe('epoch-2')
  expect(decks[0]!.endpoints.map((e) => e.origin)).toEqual(['https://10.0.0.1:8443', 'https://100.64.0.7:8443'])
})

test('the Deck registry refuses a new Deck past its bound but still updates a known one', () => {
  const deck = (n: number) => parsedQr({ deckId: `deck-${n}` })
  let decks: CompanionDeckDescriptor[] = []
  for (let i = 0; i < 2; i++) decks = upsertCompanionDeck(decks, deck(i), 2)!
  expect(upsertCompanionDeck(decks, deck(2), 2)).toBeNull()
  expect(upsertCompanionDeck(decks, deck(1), 2)).toHaveLength(2)
})

interface PairingRig {
  auth: CompanionPairingAuth
  tick: (ms: number) => void
  who: (key: string, addr?: string) => CompanionTransportIdentity
  epoch: string
}

function pairingRig(budget: Partial<CompanionPairingBudget> = {}): PairingRig {
  let now = 1_000
  let ids = 0
  let creds = 0
  const auth = new CompanionPairingAuth({
    deckId: 'deck-1',
    nowEpochMs: () => now,
    mintId: () => `id-${++ids}`,
    mintCredential: () => `credential-${++creds}-abcdefgh`,
    budget
  })
  const epoch = auth.arm(QR_TOKEN)
  return {
    auth,
    epoch,
    tick: (ms) => {
      now += ms
    },
    who: (key, addr = SHARED_ADDR) => ({ clientKeyFingerprint: key, addr })
  }
}

function propose(rig: PairingRig, key: string, addr = SHARED_ADDR): CompanionCandidateRef {
  const r = rig.auth.proposeCandidate(QR_TOKEN, rig.who(key, addr))
  if (!r.ok) throw new Error(`proposal refused: ${r.reason}`)
  return r.ref
}

function admit(rig: PairingRig, key: string, addr = SHARED_ADDR): { ref: CompanionCandidateRef; credential: string } {
  const ref = propose(rig, key, addr)
  expect(rig.auth.confirm(ref)).toEqual({ ok: true })
  const status = rig.auth.status(ref, rig.who(key, addr))
  if (status.state !== 'admitted') throw new Error(`not admitted: ${status.state}`)
  return { ref, credential: status.credential }
}

function expectResumed(rig: PairingRig, result: ResumeResult, key: string): void {
  expect(result).toEqual({
    ok: true,
    admission: { deckId: 'deck-1', armEpoch: rig.epoch, clientKeyFingerprint: key, admissionId: expect.any(String) }
  })
  expect(Object.isFrozen((result as { admission: object }).admission)).toBe(true)
}

test('enrolment: a proposed key is pending, then admitted once the Deck confirms that exact candidate', () => {
  const rig = pairingRig()
  const ref = propose(rig, KEY_A)
  expect(ref).toEqual({ deckId: 'deck-1', armEpoch: rig.epoch, candidateId: expect.any(String), clientKeyFingerprint: KEY_A })
  expect(rig.auth.status(ref, rig.who(KEY_A))).toMatchObject({ state: 'pending' })
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(false)
  expect(rig.auth.pendingCandidates().map((c) => c.ref)).toEqual([ref])

  expect(rig.auth.confirm(ref)).toEqual({ ok: true })
  const status = rig.auth.status(ref, rig.who(KEY_A))
  expect(status).toEqual({ state: 'admitted', credential: expect.any(String) })
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(true)
  expectResumed(rig, rig.auth.resume((status as { credential: string }).credential, rig.who(KEY_A)), KEY_A)
})

test('a candidacy is idempotent per key and its reference is immutable', () => {
  const rig = pairingRig()
  const first = propose(rig, KEY_A)
  const again = propose(rig, KEY_A, '10.0.0.77')
  expect(again).toEqual(first)
  expect(Object.isFrozen(first)).toBe(true)
  expect(rig.auth.pendingCandidates()).toHaveLength(1)
  expect(propose(rig, KEY_B).candidateId).not.toBe(first.candidateId)
})

test('confirm and reject need the complete tuple and leave the candidate pending when any part differs', () => {
  const rig = pairingRig()
  const a = propose(rig, KEY_A)
  const b = propose(rig, KEY_B)
  const wrong: [string, CompanionCandidateRef][] = [
    ['the other candidate id with this key', { ...a, candidateId: b.candidateId }],
    ['this candidate id with the other key', { ...a, clientKeyFingerprint: KEY_B }],
    ['another epoch', { ...a, armEpoch: 'epoch-old' }],
    ['another Deck', { ...a, deckId: 'deck-2' }],
    ['an unknown candidate', { ...a, candidateId: 'nope' }]
  ]
  for (const [what, tuple] of wrong) {
    expect(rig.auth.confirm(tuple).ok, `confirm with ${what}`).toBe(false)
    expect(rig.auth.reject(tuple).ok, `reject with ${what}`).toBe(false)
  }
  expect(rig.auth.pendingCandidates().map((c) => c.ref)).toEqual([a, b])
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(false)
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_B))).toBe(false)
})

test('confirming the first candidate admits that key, not the most recent one', () => {
  const rig = pairingRig()
  const a = propose(rig, KEY_A)
  propose(rig, KEY_B)
  expect(rig.auth.confirm(a)).toEqual({ ok: true })
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(true)
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_B))).toBe(false)
})

test('confirm consumes the token, purges the rival candidates and cannot be repeated', () => {
  const rig = pairingRig()
  const a = propose(rig, KEY_A)
  const b = propose(rig, KEY_B)
  expect(rig.auth.confirm(a)).toEqual({ ok: true })

  expect(rig.auth.pendingCandidates()).toEqual([])
  expect(rig.auth.status(b, rig.who(KEY_B))).toEqual({ state: 'gone' })
  expect(rig.auth.confirm(b).ok).toBe(false)
  expect(rig.auth.confirm(a).ok, 'a second confirmation fails').toBe(false)
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_X))).toEqual({ ok: false, reason: 'not-armed' })
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_B))).toBe(false)
})

test('a candidacy expires at its TTL and cannot be confirmed afterwards', () => {
  const rig = pairingRig({ candidateTtlMs: 5_000 })
  propose(rig, KEY_A)
  const early = propose(rig, KEY_B)
  rig.tick(4_999)
  expect(rig.auth.confirm(early)).toEqual({ ok: true })

  const rig2 = pairingRig({ candidateTtlMs: 5_000 })
  const expired = propose(rig2, KEY_A)
  rig2.tick(5_000)
  expect(rig2.auth.confirm(expired)).toEqual({ ok: false, reason: 'expired' })
  expect(rig2.auth.status(expired, rig2.who(KEY_A))).toEqual({ state: 'gone' })
  expect(rig2.auth.pendingCandidates()).toEqual([])
})

test('reject removes only that candidacy and leaves the token usable', () => {
  const rig = pairingRig()
  const a = propose(rig, KEY_A)
  const b = propose(rig, KEY_B)
  expect(rig.auth.reject(a)).toEqual({ ok: true })
  expect(rig.auth.status(a, rig.who(KEY_A))).toEqual({ state: 'gone' })
  expect(rig.auth.pendingCandidates().map((c) => c.ref)).toEqual([b])
  expect(propose(rig, KEY_X).clientKeyFingerprint).toBe(KEY_X)
})

test('re-arming mints a new epoch and kills candidates, admissions and credentials', () => {
  const rig = pairingRig()
  const { ref, credential } = admit(rig, KEY_A)

  const second = rig.auth.arm('U'.repeat(43))
  expect(second).not.toBe(rig.epoch)
  expect(rig.auth.currentEpoch).toBe(second)
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(false)
  expect(rig.auth.resume(credential, rig.who(KEY_A))).toEqual({ ok: false, reason: 'not-admitted' })
  expect(rig.auth.status(ref, rig.who(KEY_A))).toEqual({ state: 'gone' })
})

test('a reference from an earlier epoch cannot be confirmed in a later one, and its pending candidacy is gone', () => {
  const rig = pairingRig()
  const old = propose(rig, KEY_A)
  rig.auth.arm(QR_TOKEN)
  expect(rig.auth.pendingCandidates()).toEqual([])
  const reproposed = propose(rig, KEY_A)
  expect(rig.auth.confirm(old)).toEqual({ ok: false, reason: 'stale-epoch' })
  expect(rig.auth.confirm(reproposed)).toEqual({ ok: true })
})

test('disarming drops everything and refuses new proposals', () => {
  const rig = pairingRig()
  const { credential } = admit(rig, KEY_A)
  rig.auth.disarm()
  expect(rig.auth.currentEpoch).toBeNull()
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(false)
  expect(rig.auth.resume(credential, rig.who(KEY_A)).ok).toBe(false)
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_B))).toEqual({ ok: false, reason: 'not-armed' })
})

test('status is readable only by the same key under the same epoch, and the credential only by the admitted key', () => {
  const rig = pairingRig()
  const ref = propose(rig, KEY_A)
  expect(rig.auth.status(ref, rig.who(KEY_X))).toEqual({ state: 'gone' })
  // A client can write any key into the reference it sends; only the transport identity counts.
  expect(rig.auth.status({ ...ref, clientKeyFingerprint: KEY_X }, rig.who(KEY_X))).toEqual({ state: 'gone' })
  expect(rig.auth.confirm(ref)).toEqual({ ok: true })
  expect(rig.auth.status(ref, rig.who(KEY_X))).toEqual({ state: 'gone' })
  expect(rig.auth.status(ref, rig.who(KEY_A))).toMatchObject({ state: 'admitted' })
  expect(rig.auth.status({ ...ref, armEpoch: 'epoch-old' }, rig.who(KEY_A))).toEqual({ state: 'gone' })
  expect(rig.auth.status({ ...ref, deckId: 'deck-2' }, rig.who(KEY_A))).toEqual({ state: 'gone' })
  rig.auth.revoke(KEY_A)
  expect(rig.auth.status(ref, rig.who(KEY_A))).toEqual({ state: 'gone' })
})

test('resume needs the admitted key AND its credential', () => {
  const rig = pairingRig()
  const { credential } = admit(rig, KEY_A)
  expect(rig.auth.resume(credential, rig.who(KEY_X))).toEqual({ ok: false, reason: 'not-admitted' })
  expect(rig.auth.resume('credential-wrong', rig.who(KEY_A))).toEqual({ ok: false, reason: 'bad-credential' })
  expect(rig.auth.resume('x'.repeat(10_000), rig.who(KEY_A))).toEqual({ ok: false, reason: 'bad-credential' })
  expectResumed(rig, rig.auth.resume(credential, rig.who(KEY_A, '10.9.9.9')), KEY_A)
})

test('wrong credentials lock that key out of resume for a while, then it recovers', () => {
  const rig = pairingRig({ resumeMaxFailures: 3, resumeLockoutMs: 1_000 })
  const { credential } = admit(rig, KEY_A)
  for (let i = 0; i < 3; i++) rig.auth.resume('credential-wrong', rig.who(KEY_A))
  expect(rig.auth.resume(credential, rig.who(KEY_A))).toEqual({ ok: false, reason: 'locked' })
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(true)
  rig.tick(1_000)
  expectResumed(rig, rig.auth.resume(credential, rig.who(KEY_A)), KEY_A)
})

test('revoke ends the admission of that key and reports whether there was one', () => {
  const rig = pairingRig()
  const { credential } = admit(rig, KEY_A)
  expect(rig.auth.revoke(KEY_A)).toBe(true)
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(false)
  expect(rig.auth.resume(credential, rig.who(KEY_A)).ok).toBe(false)
  expect(rig.auth.revoke(KEY_A)).toBe(false)
})

test('bootstrap failures lock the ADDRESS, even for the right token, until the lockout ends', () => {
  const rig = pairingRig({ bootstrapMaxFailures: 3, bootstrapLockoutMs: 5_000 })
  for (let i = 0; i < 3; i++) {
    expect(rig.auth.proposeCandidate('wrong-token-wrong-token', rig.who(KEY_X))).toEqual({ ok: false, reason: 'bad-token' })
  }
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_A))).toEqual({ ok: false, reason: 'locked' })
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_A, '10.0.0.5')).ok, 'another address is unaffected').toBe(true)
  rig.tick(5_000)
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_B)).ok).toBe(true)
})

test('failures older than the window do not add up to a lockout', () => {
  const rig = pairingRig({ bootstrapMaxFailures: 3, bootstrapWindowMs: 1_000 })
  for (let i = 0; i < 2; i++) rig.auth.proposeCandidate('wrong-token-wrong-token', rig.who(KEY_X))
  rig.tick(1_000)
  for (let i = 0; i < 2; i++) rig.auth.proposeCandidate('wrong-token-wrong-token', rig.who(KEY_X))
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_A)).ok).toBe(true)
})

test('an admitted key keeps resuming while another client behind the same address exhausts the bootstrap budget', () => {
  const rig = pairingRig({ bootstrapMaxFailures: 3 })
  const ref = propose(rig, KEY_A, SHARED_ADDR)
  for (let i = 0; i < 3; i++) {
    expect(rig.auth.proposeCandidate('wrong-token-wrong-token', rig.who(KEY_X, SHARED_ADDR))).toEqual({ ok: false, reason: 'bad-token' })
  }
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_X, SHARED_ADDR))).toEqual({ ok: false, reason: 'locked' })

  expect(rig.auth.confirm(ref)).toEqual({ ok: true })
  const status = rig.auth.status(ref, rig.who(KEY_A, SHARED_ADDR))
  expect(status).toMatchObject({ state: 'admitted' })
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A, SHARED_ADDR))).toBe(true)
  expectResumed(rig, rig.auth.resume((status as { credential: string }).credential, rig.who(KEY_A, SHARED_ADDR)), KEY_A)
})

test('admission belongs to the key: another key at the same address is neither live nor resumable', () => {
  const rig = pairingRig()
  const { credential } = admit(rig, KEY_A, SHARED_ADDR)
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_X, SHARED_ADDR))).toBe(false)
  expect(rig.auth.resume(credential, rig.who(KEY_X, SHARED_ADDR))).toEqual({ ok: false, reason: 'not-admitted' })
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A, '10.1.1.1'))).toBe(true)
})

test('candidacies are bounded in total and per address; a repeat from a known key is not counted', () => {
  const rig = pairingRig({ maxCandidatesPerAddress: 2, maxCandidates: 3 })
  propose(rig, KEY_A, SHARED_ADDR)
  propose(rig, KEY_B, SHARED_ADDR)
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_X, SHARED_ADDR))).toEqual({ ok: false, reason: 'full' })
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_A, SHARED_ADDR)).ok).toBe(true)
  propose(rig, KEY_X, '10.0.0.5')
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who('d'.repeat(64), '10.0.0.6'))).toEqual({ ok: false, reason: 'full' })
})

test('the address table is bounded: an untracked address is refused while it is full of live entries', () => {
  const rig = pairingRig({ maxTrackedAddresses: 2, bootstrapMaxFailures: 5, bootstrapWindowMs: 1_000 })
  for (const addr of ['10.0.0.1', '10.0.0.2']) rig.auth.proposeCandidate('wrong-token-wrong-token', rig.who(KEY_X, addr))
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_A, '10.0.0.3'))).toEqual({ ok: false, reason: 'busy' })
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_A, '10.0.0.1')).ok, 'a tracked address still proceeds').toBe(true)
  rig.tick(1_000)
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_B, '10.0.0.3')).ok).toBe(true)
})

test('a malformed transport identity is refused without touching the budget', () => {
  const rig = pairingRig({ bootstrapMaxFailures: 1 })
  for (const bad of ['A'.repeat(64), 'a'.repeat(63), '']) {
    expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(bad))).toEqual({ ok: false, reason: 'bad-identity' })
  }
  expect(rig.auth.proposeCandidate(QR_TOKEN, { clientKeyFingerprint: KEY_A, addr: '' })).toEqual({ ok: false, reason: 'bad-identity' })
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_A)).ok).toBe(true)
})

test('an oversized token is refused as a failure without being compared', () => {
  const rig = pairingRig()
  expect(rig.auth.proposeCandidate(QR_TOKEN + 'x'.repeat(1_000), rig.who(KEY_A))).toEqual({ ok: false, reason: 'bad-token' })
})

test('a token or credential of the right length but wrong content is refused', () => {
  const rig = pairingRig()
  const wrongLast = (s: string) => s.slice(0, -1) + (s.endsWith('x') ? 'y' : 'x')
  const sameLengthToken = wrongLast(QR_TOKEN)
  expect(sameLengthToken).toHaveLength(QR_TOKEN.length)
  expect(rig.auth.proposeCandidate(sameLengthToken, rig.who(KEY_A))).toEqual({ ok: false, reason: 'bad-token' })
  expect(rig.auth.proposeCandidate(QR_TOKEN.replace(/^./, 'x'), rig.who(KEY_A))).toEqual({ ok: false, reason: 'bad-token' })

  const { credential } = admit(rig, KEY_A)
  const sameLengthCredential = wrongLast(credential)
  expect(sameLengthCredential).toHaveLength(credential.length)
  expect(rig.auth.resume(sameLengthCredential, rig.who(KEY_A))).toEqual({ ok: false, reason: 'bad-credential' })
  expect(rig.auth.resume(credential.replace(/^./, 'x'), rig.who(KEY_A))).toEqual({ ok: false, reason: 'bad-credential' })
  expectResumed(rig, rig.auth.resume(credential, rig.who(KEY_A)), KEY_A)
})

test('revoking a key that is still only a candidate removes its candidacy', () => {
  const rig = pairingRig()
  const a = propose(rig, KEY_A)
  const b = propose(rig, KEY_B)
  expect(rig.auth.revoke(KEY_A)).toBe(true)
  expect(rig.auth.confirm(a)).toEqual({ ok: false, reason: 'unknown-candidate' })
  expect(rig.auth.status(a, rig.who(KEY_A))).toEqual({ state: 'gone' })
  expect(rig.auth.pendingCandidates().map((c) => c.ref)).toEqual([b])
  expect(rig.auth.confirm(b)).toEqual({ ok: true })
})

test('re-arming does not give an address a fresh bootstrap budget', () => {
  const rig = pairingRig({ bootstrapMaxFailures: 3 })
  for (let i = 0; i < 3; i++) rig.auth.proposeCandidate('wrong-token-wrong-token', rig.who(KEY_X))
  const fresh = 'U'.repeat(43)
  rig.auth.arm(fresh)
  expect(rig.auth.proposeCandidate(fresh, rig.who(KEY_A))).toEqual({ ok: false, reason: 'locked' })
  expect(rig.auth.proposeCandidate(fresh, rig.who(KEY_A, '10.0.0.5')).ok, 'another address is unaffected').toBe(true)
})

test('status for an admitted key needs the candidateId it was admitted under', () => {
  const rig = pairingRig()
  const { ref } = admit(rig, KEY_A)
  expect(rig.auth.status({ ...ref, candidateId: 'forged-id' }, rig.who(KEY_A))).toEqual({ state: 'gone' })
  expect(rig.auth.status(ref, rig.who(KEY_A))).toMatchObject({ state: 'admitted' })
})

test('every budget bound refuses a value that would switch its limit off', () => {
  const fields = Object.keys(COMPANION_PAIRING_BUDGET)
  expect(fields).toContain('candidateTtlMs')
  expect(fields).toContain('maxCandidates')
  for (const field of fields) {
    for (const bad of [Number.NaN, Infinity, -Infinity, -1, 0, undefined]) {
      expect(() => pairingRig({ [field]: bad }), `${field} = ${bad}`).toThrow(RangeError)
    }
    if (field.endsWith('Ms')) expect(() => pairingRig({ [field]: 1.5 }), `${field} = 1.5`).not.toThrow()
    else expect(() => pairingRig({ [field]: 1.5 }), `${field} = 1.5`).toThrow(RangeError)
    expect(() => pairingRig({ [field]: 1 }), `${field} = 1`).not.toThrow()
  }
})

test('a QR text that repeats a key is refused instead of letting the last one win', () => {
  const base = JSON.stringify(qrFixture())
  const withTail = (key: string, value: string) => `${base.slice(0, -1)},"${key}":"${value}"}`
  const repeated: [string, string][] = [
    ['a second token', withTail('token', 'U'.repeat(43))],
    ['a second deckId', withTail('deckId', 'deck-2')],
    ['a second token written with a space before the colon', `${base.slice(0, -1)},"token" :"${'U'.repeat(43)}"}`],
    ['a repeated key inside an endpoint', base.replace('"origin":', '"origin":"https://evil.example:8443","origin":')],
    ['an escaped spelling of a key', withTail('tok\\u0065n', 'U'.repeat(43))]
  ]
  for (const [what, text] of repeated) {
    expect(parseCompanionQrV2Json(text), what).toEqual({ ok: false, reason: 'shape' })
  }
  // The same data laid out differently, or with two endpoints, is not a repetition.
  expect(parseCompanionQrV2Json(JSON.stringify(qrFixture(), null, 2)).ok).toBe(true)
  const two = JSON.stringify(
    qrFixture({
      endpoints: [
        { origin: 'https://192.168.99.10:8443', serverCertFingerprint: PIN },
        { origin: 'https://100.64.0.7:8443', serverCertFingerprint: PIN_2 }
      ]
    })
  )
  expect(parseCompanionQrV2Json(two).ok).toBe(true)
})

test('arm refuses a token outside the QR contract and leaves the current arming working', () => {
  const rig = pairingRig()
  const a = propose(rig, KEY_A)
  for (const bad of ['', 'short', 'a'.repeat(15), 'a'.repeat(129), `${'a'.repeat(20)} !`]) {
    expect(() => rig.auth.arm(bad), JSON.stringify(bad)).toThrow(RangeError)
  }
  expect(rig.auth.currentEpoch).toBe(rig.epoch)
  expect(rig.auth.pendingCandidates().map((c) => c.ref)).toEqual([a])
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_B)).ok).toBe(true)
  expect(rig.auth.confirm(a)).toEqual({ ok: true })
  expect(() => rig.auth.arm('a'.repeat(16))).not.toThrow()
  expect(() => rig.auth.arm('a'.repeat(128))).not.toThrow()
})

test('arm refuses a minted epoch outside the QR contract before changing anything', () => {
  const ids = ['epoch-1', 'bad epoch', 'epoch-3']
  const auth = new CompanionPairingAuth({
    deckId: 'deck-1',
    nowEpochMs: () => 0,
    mintId: () => ids.shift() as string,
    mintCredential: () => 'credential-1-abcdefgh'
  })
  expect(auth.arm(QR_TOKEN)).toBe('epoch-1')
  expect(() => auth.arm(QR_TOKEN)).toThrow(RangeError)
  expect(auth.currentEpoch).toBe('epoch-1')
  expect(auth.arm(QR_TOKEN)).toBe('epoch-3')
})

test('disarming then arming does not give an address a fresh bootstrap budget either', () => {
  const rig = pairingRig({ bootstrapMaxFailures: 3 })
  for (let i = 0; i < 3; i++) rig.auth.proposeCandidate('wrong-token-wrong-token', rig.who(KEY_X))
  rig.auth.disarm()
  const fresh = 'U'.repeat(43)
  rig.auth.arm(fresh)
  expect(rig.auth.proposeCandidate(fresh, rig.who(KEY_A))).toEqual({ ok: false, reason: 'locked' })
  expect(rig.auth.proposeCandidate(fresh, rig.who(KEY_A, '10.0.0.5')).ok).toBe(true)
})

test('upsertCompanionDeck refuses a bound that is not a positive integer', () => {
  for (const bad of [Number.NaN, Infinity, -Infinity, 0, -1, 1.5]) {
    expect(() => upsertCompanionDeck([], parsedQr(), bad), `max = ${bad}`).toThrow(RangeError)
  }
  expect(upsertCompanionDeck([], parsedQr(), 1)).toHaveLength(1)
})

test('within one arm a repeated code is accepted and different endpoints are refused; a new arm replaces them', () => {
  const at = (origin: string, pin = PIN) => ({ origin, serverCertFingerprint: pin })
  const decks = upsertCompanionDeck([], parsedQr({ endpoints: [at('https://10.0.0.1:8443')] }))!
  expect(upsertCompanionDeck(decks, parsedQr({ endpoints: [at('https://10.0.0.1:8443')] }))).toEqual(decks)
  expect(upsertCompanionDeck(decks, parsedQr({ endpoints: [at('https://10.0.0.9:8443')] })), 'another origin').toBeNull()
  expect(upsertCompanionDeck(decks, parsedQr({ endpoints: [at('https://10.0.0.1:8443', PIN_2)] })), 'another pin').toBeNull()
  expect(
    upsertCompanionDeck(decks, parsedQr({ endpoints: [at('https://10.0.0.1:8443'), at('https://100.64.0.7:8443', PIN_2)] })),
    'an added endpoint'
  ).toBeNull()
  expect(decks[0]!.endpoints).toEqual([at('https://10.0.0.1:8443')])

  const replaced = upsertCompanionDeck(decks, parsedQr({ armEpoch: 'epoch-2', endpoints: [at('https://10.0.0.9:8443', PIN_2)] }))!
  expect(replaced).toEqual([{ deckId: 'deck-1', armEpoch: 'epoch-2', endpoints: [at('https://10.0.0.9:8443', PIN_2)] }])
})

test('a session is live only under the admission it resumed with, not under a later admission of the same key', () => {
  const rig = pairingRig()
  const first = admit(rig, KEY_A)
  const resumed = rig.auth.resume(first.credential, rig.who(KEY_A))
  if (!resumed.ok) throw new Error('resume refused')
  const oldRef = resumed.admission
  expect(oldRef).toEqual({ deckId: 'deck-1', armEpoch: rig.epoch, clientKeyFingerprint: KEY_A, admissionId: expect.any(String) })
  expect(Object.isFrozen(oldRef)).toBe(true)
  expect(rig.auth.isSessionLive(oldRef, rig.who(KEY_A))).toBe(true)
  expect(rig.auth.isSessionLive(oldRef, rig.who(KEY_X))).toBe(false)

  const fresh = 'U'.repeat(43)
  rig.auth.arm(fresh)
  const proposal = rig.auth.proposeCandidate(fresh, rig.who(KEY_A))
  if (!proposal.ok) throw new Error('proposal refused')
  expect(rig.auth.confirm(proposal.ref)).toEqual({ ok: true })
  const status = rig.auth.status(proposal.ref, rig.who(KEY_A))
  const second = rig.auth.resume((status as { credential: string }).credential, rig.who(KEY_A))
  if (!second.ok) throw new Error('second resume refused')

  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(true)
  expect(rig.auth.isSessionLive(oldRef, rig.who(KEY_A)), 'the connection of the earlier epoch').toBe(false)
  expect(rig.auth.isSessionLive(second.admission, rig.who(KEY_A))).toBe(true)

  const live = second.admission
  expect(rig.auth.isSessionLive({ ...live, admissionId: 'forged' }, rig.who(KEY_A)), 'another admission').toBe(false)
  const neverAdmitted = { ...live, clientKeyFingerprint: KEY_B, admissionId: undefined as unknown as string }
  expect(rig.auth.isSessionLive(neverAdmitted, rig.who(KEY_B)), 'a key with no admission and a ref with no admissionId').toBe(false)
  expect(rig.auth.isSessionLive({ ...live, armEpoch: 'epoch-old' }, rig.who(KEY_A)), 'another epoch').toBe(false)
  expect(rig.auth.isSessionLive({ ...live, deckId: 'deck-2' }, rig.who(KEY_A)), 'another Deck').toBe(false)
  expect(rig.auth.isSessionLive({ ...live, clientKeyFingerprint: KEY_X }, rig.who(KEY_A)), 'another key in the ref').toBe(false)
  rig.auth.revoke(KEY_A)
  expect(rig.auth.isSessionLive(live, rig.who(KEY_A)), 'after revoke').toBe(false)
})

test('changing what pendingCandidates returned does not change the machine', () => {
  const rig = pairingRig({ maxCandidatesPerAddress: 1 })
  const a = propose(rig, KEY_A, SHARED_ADDR)
  const views = rig.auth.pendingCandidates()
  const before = structuredClone(views)
  expect(Object.isFrozen(views[0]!.ref)).toBe(true)
  views[0]!.addr = '10.9.9.9'
  views[0]!.expiresAtEpochMs = 0
  views.length = 0

  expect(rig.auth.pendingCandidates()).toEqual(before)
  expect(rig.auth.proposeCandidate(QR_TOKEN, rig.who(KEY_B, SHARED_ADDR))).toEqual({ ok: false, reason: 'full' })
  expect(rig.auth.confirm(a)).toEqual({ ok: true })
})

test('a credential outside the token contract is refused by confirm and leaves the arming, the token and the candidate intact', () => {
  const minted: (string | Error)[] = ['', 'short', 'a'.repeat(129), `${'a'.repeat(20)} !`, 'a'.repeat(16)]
  let ids = 0
  const auth = new CompanionPairingAuth({
    deckId: 'deck-1',
    nowEpochMs: () => 1_000,
    mintId: () => `id-${++ids}`,
    mintCredential: () => {
      const next = minted.shift() as string | Error
      if (next instanceof Error) throw next
      return next
    }
  })
  auth.arm(QR_TOKEN)
  const who = (key: string): CompanionTransportIdentity => ({ clientKeyFingerprint: key, addr: SHARED_ADDR })
  const a = auth.proposeCandidate(QR_TOKEN, who(KEY_A))
  const b = auth.proposeCandidate(QR_TOKEN, who(KEY_B))
  if (!a.ok || !b.ok) throw new Error('proposal refused')

  for (const bad of ['', 'short', 'a'.repeat(129), `${'a'.repeat(20)} !`]) {
    expect(auth.confirm(a.ref), JSON.stringify(bad)).toEqual({ ok: false, reason: 'bad-credential' })
    expect(auth.status(a.ref, who(KEY_A))).toMatchObject({ state: 'pending' })
    expect(auth.isCurrentlyAdmitted(who(KEY_A))).toBe(false)
    expect(auth.pendingCandidates().map((c) => c.ref)).toEqual([a.ref, b.ref])
    expect(auth.proposeCandidate(QR_TOKEN, { clientKeyFingerprint: KEY_X, addr: '10.0.0.9' }).ok, 'the token is not consumed').toBe(true)
    auth.revoke(KEY_X)
  }

  expect(auth.confirm(a.ref)).toEqual({ ok: true })
  expect(auth.status(a.ref, who(KEY_A))).toEqual({ state: 'admitted', credential: 'a'.repeat(16) })
})

test('a minter that throws leaves the candidate and the token in place for the next confirm', () => {
  let healthy = false
  let ids = 0
  const auth = new CompanionPairingAuth({
    deckId: 'deck-1',
    nowEpochMs: () => 1_000,
    mintId: () => `id-${++ids}`,
    mintCredential: () => {
      if (!healthy) throw new Error('entropy unavailable')
      return 'credential-ok-abcdefgh'
    }
  })
  auth.arm(QR_TOKEN)
  const who = (key: string, addr = SHARED_ADDR): CompanionTransportIdentity => ({ clientKeyFingerprint: key, addr })
  const a = auth.proposeCandidate(QR_TOKEN, who(KEY_A))
  if (!a.ok) throw new Error('proposal refused')

  expect(() => auth.confirm(a.ref)).toThrow('entropy unavailable')
  expect(auth.status(a.ref, who(KEY_A))).toMatchObject({ state: 'pending' })
  expect(auth.proposeCandidate(QR_TOKEN, who(KEY_B, '10.0.0.9')).ok, 'the token is not consumed').toBe(true)
  healthy = true
  expect(auth.confirm(a.ref)).toEqual({ ok: true })
  expect(auth.status(a.ref, who(KEY_A))).toEqual({ state: 'admitted', credential: 'credential-ok-abcdefgh' })
})

test('no budget field can make pairing impossible: the token bound is the QR contract alone', () => {
  expect(Object.keys(COMPANION_PAIRING_BUDGET)).not.toContain('maxTokenLength')
  const rig = pairingRig(Object.fromEntries(Object.keys(COMPANION_PAIRING_BUDGET).map((f) => [f, 1])))
  const longest = 'T'.repeat(128)
  rig.auth.arm(longest)
  const proposal = rig.auth.proposeCandidate(longest, rig.who(KEY_A))
  if (!proposal.ok) throw new Error(`proposal refused: ${proposal.reason}`)
  expect(rig.auth.confirm(proposal.ref)).toEqual({ ok: true })
})

test('the machine needs a valid deckId', () => {
  expect(() => new CompanionPairingAuth({ deckId: 'bad id', nowEpochMs: () => 0, mintId: () => 'x', mintCredential: () => 'y' })).toThrow(RangeError)
})

// ----- the mTLS edge, the local decisions, the admission projection, the QR producer -----

const PEER_ADDR = '192.168.99.77'
const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

const clientCert = await generateCert([{ name: 'commonName', value: 'device' }], { keySize: 2048, algorithm: 'sha256' })
const clientDer = Buffer.from(clientCert.cert.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
const CLIENT_SPKI_HASH = sha256Hex(new X509Certificate(clientDer).publicKey.export({ type: 'spki', format: 'der' }))

const peerSocket = (raw: Buffer | undefined, remoteAddress: string | undefined = PEER_ADDR) => ({
  remoteAddress,
  getPeerCertificate: () => (raw === undefined ? {} : { raw })
})

test('the transport identity is the SPKI digest of the client certificate plus the socket address', () => {
  const errors: unknown[] = []
  expect(identityFromSocket(peerSocket(clientDer), (e) => errors.push(e))).toEqual({
    clientKeyFingerprint: CLIENT_SPKI_HASH,
    addr: PEER_ADDR
  })
  expect(CLIENT_SPKI_HASH, 'the phone digests the SPKI of its Keystore key, not the certificate').not.toBe(sha256Hex(clientDer))
  expect(errors).toEqual([])
})

test('no usable client certificate is no identity, and only a broken one is traced', () => {
  const errors: unknown[] = []
  const ask = (socket: Parameters<typeof identityFromSocket>[0]) => identityFromSocket(socket, (e) => errors.push(e))
  expect(ask(peerSocket(undefined))).toBeNull()
  expect(ask(peerSocket(Buffer.alloc(0)))).toBeNull()
  expect(ask({ getPeerCertificate: () => ({ raw: clientDer }) })).toBeNull()
  expect(ask(peerSocket(clientDer, ''))).toBeNull()
  expect(errors, 'a browser without a certificate is not an error').toEqual([])
  expect(ask(peerSocket(Buffer.from('not a certificate')))).toBeNull()
  expect(
    ask({
      remoteAddress: PEER_ADDR,
      getPeerCertificate: () => {
        throw new Error('boom')
      }
    })
  ).toBeNull()
  expect(errors).toHaveLength(2)
})

interface Wire {
  status: number
  headers: Record<string, string>
  body: string
  requestDestroyed: boolean
}

/** The route handler against a real pairing machine, with a socket whose identity the test chooses. */
function edge() {
  const rig = pairingRig()
  const journal: string[] = []
  const errors: unknown[] = []
  const state = {
    served: 0,
    changes: 0,
    produced: 0,
    summary: (): CompanionSummary => ({ v: 1, working: 2, idle: 1, unknown: 0, background: 3, waiting: 4, unread: 5 })
  }
  const deps: CompanionRouteDeps = {
    summary: () => {
      state.produced += 1
      return state.summary()
    },
    auth: rig.auth,
    identityOf: (socket) => (socket as unknown as { identity: CompanionTransportIdentity | null }).identity,
    isPrivateAddress,
    serveBundle: (_req, res) => {
      state.served += 1
      res.writeHead(200).end('BUNDLE')
    },
    journal: (m) => journal.push(m),
    onCandidate: () => {
      state.changes += 1
    },
    onError: (e) => errors.push(e)
  }
  function call(
    method: string,
    url: string,
    who: { key?: string | null; addr?: string } = {},
    body?: unknown,
    neverEnds = false,
    afterAttach?: (req: Readable) => void
  ): Promise<Wire> {
    const addr = who.addr ?? PEER_ADDR
    const identity = who.key ? { clientKeyFingerprint: who.key, addr } : null
    const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const source = neverEnds ? new Readable({ read() {} }) : Readable.from(payload)
    if (neverEnds) for (const piece of payload) source.push(piece)
    const req = Object.assign(source, { method, url, socket: { remoteAddress: addr, identity } })
    return reachedWithin(
      new Promise<Wire>((resolve) => {
        const headers: Record<string, string> = {}
        let status = 0
        const res = {
          headersSent: false,
          writeHead(code: number, h: Record<string, string> = {}) {
            status = code
            Object.assign(headers, h)
            res.headersSent = true
            return res
          },
          end(chunk: string | Buffer = '', done?: () => void) {
            done?.()
            resolve({ status, headers, body: String(chunk), requestDestroyed: req.destroyed })
            return res
          }
        }
        handleCompanionRequest(req as never, res as never, deps)
        afterAttach?.(req)
      }),
      `${method} ${url}`,
      1500
    )
  }
  return { rig, journal, errors, state, call }
}

test('a client without an admitted key reads only the explainer, on every path, and never the bundle', async () => {
  const e = edge()
  admit(e.rig, KEY_B)
  for (const who of [{ key: null }, { key: KEY_A }]) {
    for (const url of ['/', '/assets/app.js', '/ws', '/companion/v2/unknown']) {
      const r = await e.call('GET', url, who)
      expect(r.status, `${url} as ${who.key}`).toBe(200)
      expect(r.headers['content-type']).toContain('text/html')
      expect(r.headers['cache-control']).toBe('no-store')
      expect(r.body).toContain('Parastatès')
      expect(r.body).not.toContain('BUNDLE')
      expect(r.body).not.toContain(QR_TOKEN)
    }
  }
  expect(e.state.served).toBe(0)
})

test('an admitted key is served the bundle and loses it the moment its admission ends', async () => {
  const e = edge()
  admit(e.rig, KEY_A)
  expect((await e.call('GET', '/', { key: KEY_A })).body).toBe('BUNDLE')
  expect(e.state.served).toBe(1)
  e.rig.auth.revoke(KEY_A)
  const after = await e.call('GET', '/', { key: KEY_A })
  expect(after.body, 'a resumed TLS session still presents the certificate: the admission decides').toContain('Parastatès')
  expect(e.state.served).toBe(1)
})

test('an admitted key reads the summary as exactly the seven counter fields, whatever its body says', async () => {
  const e = edge()
  admit(e.rig, KEY_A)
  const r = await e.call('POST', COMPANION_SUMMARY_PATH, { key: KEY_A }, { sessions: 'x', working: 99 })
  expect(r.status).toBe(200)
  expect(r.headers['content-type']).toContain('application/json')
  expect(r.headers['cache-control']).toBe('no-store')
  expect(JSON.parse(r.body)).toEqual({ v: 1, working: 2, idle: 1, unknown: 0, background: 3, waiting: 4, unread: 5 })
  expect(e.state.served, 'the summary is not the bundle').toBe(0)
})

test('the summary route serialises the named fields only, so a session list handed to it cannot leave', async () => {
  const e = edge()
  admit(e.rig, KEY_A)
  const counts = e.state.summary()
  e.state.summary = () => ({ ...counts, sessions: [{ id: 'tile-secret-7', cwd: 'C:/private' }] }) as unknown as CompanionSummary
  const r = await e.call('POST', COMPANION_SUMMARY_PATH, { key: KEY_A }, {})
  expect(Object.keys(JSON.parse(r.body)).sort()).toEqual(['background', 'idle', 'unknown', 'unread', 'v', 'waiting', 'working'])
  expect(r.body).not.toContain('tile-secret-7')
})

test('a key that is not admitted gets no counters on the summary path, nor does an admitted key outside POST', async () => {
  const e = edge()
  admit(e.rig, KEY_B)
  for (const who of [{ key: null }, { key: KEY_A }]) {
    const r = await e.call('POST', COMPANION_SUMMARY_PATH, who, {})
    expect(r.headers['content-type'], `as ${who.key}`).toContain('text/html')
    expect(r.body).not.toContain('"working"')
  }
  const get = await e.call('GET', COMPANION_SUMMARY_PATH, { key: KEY_B })
  expect(get.body, 'an admitted GET stays the bundle').toBe('BUNDLE')
  e.rig.auth.revoke(KEY_B)
  const after = await e.call('POST', COMPANION_SUMMARY_PATH, { key: KEY_B }, {})
  expect(after.body, 'a revoked key loses the summary at once').not.toContain('"working"')
})

test('the summary producer runs for an admitted key only, never for an absent, foreign or revoked one', async () => {
  const e = edge()
  admit(e.rig, KEY_B)
  for (const key of [null, KEY_A]) await e.call('POST', COMPANION_SUMMARY_PATH, { key }, {})
  expect(e.state.produced, 'no key and a foreign key').toBe(0)
  await e.call('POST', COMPANION_SUMMARY_PATH, { key: KEY_B }, {})
  expect(e.state.produced, 'the admitted key').toBe(1)
  await e.call('GET', COMPANION_SUMMARY_PATH, { key: KEY_B })
  expect(e.state.produced, 'an admitted GET is the bundle').toBe(1)
  e.rig.auth.revoke(KEY_B)
  await e.call('POST', COMPANION_SUMMARY_PATH, { key: KEY_B }, {})
  expect(e.state.produced, 'the revoked key').toBe(1)
})

test('each admitted POST reads the producer afresh', async () => {
  const e = edge()
  admit(e.rig, KEY_A)
  const first = JSON.parse((await e.call('POST', COMPANION_SUMMARY_PATH, { key: KEY_A }, {})).body)
  const counts = e.state.summary()
  e.state.summary = () => ({ ...counts, working: counts.working + 5, unread: 0 })
  const second = JSON.parse((await e.call('POST', COMPANION_SUMMARY_PATH, { key: KEY_A }, {})).body)
  expect(second.working).toBe(first.working + 5)
  expect(second.unread).toBe(0)
  expect(first.unread).toBe(counts.unread)
})

test('only the exact summary path answers with counters: a longer path of an admitted key is the bundle', async () => {
  const e = edge()
  admit(e.rig, KEY_A)
  for (const path of [`${COMPANION_SUMMARY_PATH}/x`, `${COMPANION_SUMMARY_PATH}/`, `${COMPANION_SUMMARY_PATH}x`]) {
    const r = await e.call('POST', path, { key: KEY_A }, {})
    expect(r.body, path).toBe('BUNDLE')
  }
  expect(e.state.produced).toBe(0)
})

test('a summary that throws is one traced failure and a 500 that carries no message', async () => {
  const e = edge()
  admit(e.rig, KEY_A)
  e.state.summary = () => {
    throw new Error('journal unreadable C:/private/journal.jsonl')
  }
  const r = await e.call('POST', COMPANION_SUMMARY_PATH, { key: KEY_A }, {})
  expect(r.status).toBe(500)
  expect(JSON.parse(r.body)).toEqual({ error: 'internal' })
  expect(e.errors).toHaveLength(1)
})

test('a peer outside the private ranges is refused before any other decision', async () => {
  const e = edge()
  admit(e.rig, KEY_A)
  const r = await e.call('GET', '/', { key: KEY_A, addr: '8.8.8.8' })
  expect(r.status).toBe(403)
  expect(e.state.served).toBe(0)
})

test('propose takes the key from the socket whatever the body claims', async () => {
  const e = edge()
  const r = await e.call('POST', COMPANION_PROPOSE_PATH, { key: KEY_A }, { token: QR_TOKEN, clientKeyFingerprint: KEY_B, key: KEY_B })
  expect(r.status).toBe(200)
  expect(r.headers['cache-control']).toBe('no-store')
  expect(JSON.parse(r.body).ref.clientKeyFingerprint).toBe(KEY_A)
  expect(e.rig.auth.pendingCandidates().map((c) => c.ref.clientKeyFingerprint)).toEqual([KEY_A])
  expect(e.state.changes).toBe(1)
})

test('an enrolment route needs a presented key; a malformed body is a 400 that touches no budget', async () => {
  const e = edge()
  expect((await e.call('POST', COMPANION_PROPOSE_PATH, { key: null }, { token: QR_TOKEN })).status).toBe(401)
  expect((await e.call('POST', COMPANION_STATUS_PATH, { key: null }, { ref: {} })).status).toBe(401)
  expect(e.rig.auth.pendingCandidates()).toEqual([])
  const bad: unknown[] = ['{', '[]', '"x"', { token: 5 }, {}, { token: null }]
  for (let i = 0; i < COMPANION_PAIRING_BUDGET.bootstrapMaxFailures + 2; i++) {
    for (const body of bad) {
      expect((await e.call('POST', COMPANION_PROPOSE_PATH, { key: KEY_A }, body)).status).toBe(400)
    }
  }
  const tooBig = await e.call('POST', COMPANION_PROPOSE_PATH, { key: KEY_A }, 'x'.repeat(8192), true)
  expect(tooBig.status, 'an oversized body is 413, an invalid one 400').toBe(413)
  expect(tooBig.headers.connection).toBe('close')
  expect(tooBig.requestDestroyed, 'a body that keeps coming is destroyed once the refusal is out').toBe(true)
  const tooBigStatus = await e.call('POST', COMPANION_STATUS_PATH, { key: KEY_A }, 'x'.repeat(8192), true)
  expect(tooBigStatus.status).toBe(413)
  expect(tooBigStatus.requestDestroyed).toBe(true)
  const ok = await e.call('POST', COMPANION_PROPOSE_PATH, { key: KEY_A }, { token: QR_TOKEN })
  expect(ok.status, 'malformed requests never count as token failures').toBe(200)
})

test('the body bound is exact: 4096 bytes take the JSON path (400 here), 4097 are a 413, on propose and on status', async () => {
  for (const path of [COMPANION_PROPOSE_PATH, COMPANION_STATUS_PATH]) {
    const e = edge()
    const atBound = await e.call('POST', path, { key: KEY_A }, 'x'.repeat(4096))
    expect(atBound.status, `4096 bytes on ${path}`).toBe(400)
    const pastBound = await e.call('POST', path, { key: KEY_A }, 'x'.repeat(4097), true)
    expect(pastBound.status, `4097 bytes on ${path}`).toBe(413)
  }
})

test('a request cut before its body ended is one traced failure and no success, whether it reports close or error', async () => {
  const cuts: [string, (req: Readable) => void][] = [
    ['close alone', (req) => void req.emit('close')],
    ['error alone', (req) => void req.emit('error', new Error('cut'))]
  ]
  for (const path of [COMPANION_PROPOSE_PATH, COMPANION_STATUS_PATH]) {
    for (const [what, cut] of cuts) {
      const e = edge()
      const r = await e.call('POST', path, { key: KEY_A }, undefined, true, cut)
      expect(e.errors, `${what} on ${path}`).toHaveLength(1)
      expect(r.status, `${what} on ${path} must not answer 200`).toBe(500)
      expect(e.rig.auth.pendingCandidates()).toEqual([])
    }
  }
})

test('the HTTP timeouts are the named ones, and the checking interval never exceeds the timeout or one second', () => {
  expect(companionHttpTimeouts(10_000)).toEqual({ requestTimeout: 10_000, headersTimeout: 10_000, connectionsCheckingInterval: 1_000 })
  expect(companionHttpTimeouts(300)).toEqual({ requestTimeout: 300, headersTimeout: 300, connectionsCheckingInterval: 300 })
  expect(COMPANION_HTTP_TIMEOUT_MS).toBe(10_000)
  expect(companionTlsOptions('k', 'c')).toMatchObject({ requestCert: true, rejectUnauthorized: false, ...companionHttpTimeouts(10_000) })
  expect(companionTlsOptions('k', 'c', 300)).toMatchObject(companionHttpTimeouts(300))
})

test('wrong tokens are refused 403 and lock the address out at the budget, even for the right token', async () => {
  const e = edge()
  for (let i = 0; i < COMPANION_PAIRING_BUDGET.bootstrapMaxFailures; i++) {
    expect((await e.call('POST', COMPANION_PROPOSE_PATH, { key: KEY_A }, { token: 'W'.repeat(43) })).status).toBe(403)
  }
  expect((await e.call('POST', COMPANION_PROPOSE_PATH, { key: KEY_A }, { token: QR_TOKEN })).status).toBe(429)
  expect(e.rig.auth.pendingCandidates()).toEqual([])
})

test('status serves the credential to the admitted key only, uncached, and it reaches no journal or error sink', async () => {
  const e = edge()
  const proposed = JSON.parse((await e.call('POST', COMPANION_PROPOSE_PATH, { key: KEY_A }, { token: QR_TOKEN })).body)
  const pending = await e.call('POST', COMPANION_STATUS_PATH, { key: KEY_A }, { ref: proposed.ref })
  expect(JSON.parse(pending.body)).toMatchObject({ state: 'pending' })
  expect(pending.body).not.toContain('credential')
  expect(e.rig.auth.confirm(proposed.ref)).toEqual({ ok: true })
  const admitted = await e.call('POST', COMPANION_STATUS_PATH, { key: KEY_A }, { ref: proposed.ref })
  const { credential } = JSON.parse(admitted.body)
  expect(credential).toMatch(/^credential-1-/)
  expect(admitted.headers['cache-control']).toBe('no-store')
  const stranger = await e.call('POST', COMPANION_STATUS_PATH, { key: KEY_B }, { ref: proposed.ref })
  expect(JSON.parse(stranger.body)).toEqual({ state: 'gone' })
  expect((await e.call('POST', COMPANION_STATUS_PATH, { key: KEY_A }, { ref: { deckId: 1 } })).status).toBe(400)
  const observable = JSON.stringify([e.journal, e.errors.map(String), e.rig.auth.listAdmissions(), pending.body, stranger.body])
  expect(observable).not.toContain(credential)
})

test('the operator device list is the machine projection: no secret, updated by resume, emptied by a new arm', () => {
  const rig = pairingRig()
  const { credential } = admit(rig, KEY_A, '10.0.0.2')
  expect(rig.auth.listAdmissions()).toEqual([{ id: expect.any(String), addr: '10.0.0.2', pairedAt: 1_000, lastSeenAt: 1_000 }])
  expect(JSON.stringify(rig.auth.listAdmissions())).not.toContain(credential)
  expect(JSON.stringify(rig.auth.listAdmissions())).not.toContain(KEY_A)
  rig.tick(500)
  expectResumed(rig, rig.auth.resume(credential, rig.who(KEY_A, '10.0.0.9')), KEY_A)
  expect(rig.auth.listAdmissions()).toEqual([{ id: expect.any(String), addr: '10.0.0.9', pairedAt: 1_000, lastSeenAt: 1_500 }])
  rig.auth.arm(QR_TOKEN)
  expect(rig.auth.listAdmissions()).toEqual([])
})

test('revokeById ends exactly that admission and names its key; revokeAllAdmissions keeps the arming', () => {
  const rig = pairingRig()
  const { credential } = admit(rig, KEY_A)
  const [device] = rig.auth.listAdmissions()
  expect(rig.auth.revokeById('nope')).toBeNull()
  expect(rig.auth.revokeById(device!.id)).toBe(KEY_A)
  expect(rig.auth.isCurrentlyAdmitted(rig.who(KEY_A))).toBe(false)
  expect(rig.auth.resume(credential, rig.who(KEY_A))).toEqual({ ok: false, reason: 'not-admitted' })

  const again = pairingRig()
  admit(again, KEY_B)
  const epoch = again.auth.currentEpoch
  expect(again.auth.revokeAllAdmissions()).toEqual([KEY_B])
  expect(again.auth.currentEpoch, 'revoking every device does not disarm').toBe(epoch)
  expect(again.auth.revokeAllAdmissions()).toEqual([])
})

test('the token stays armed until a confirmation consumes it', () => {
  const rig = pairingRig()
  expect(rig.auth.tokenArmed).toBe(true)
  const ref = propose(rig, KEY_A)
  expect(rig.auth.tokenArmed).toBe(true)
  rig.auth.confirm(ref)
  expect(rig.auth.tokenArmed).toBe(false)
  rig.auth.arm(QR_TOKEN)
  expect(rig.auth.tokenArmed).toBe(true)
  rig.auth.disarm()
  expect(rig.auth.tokenArmed).toBe(false)
})

const QR_ENDPOINT_1 = { origin: 'https://192.168.1.20:51234', serverCertFingerprint: sha256Hex(Buffer.from('server-1')) }
const QR_ENDPOINT_2 = { origin: 'https://100.64.0.9:51234', serverCertFingerprint: sha256Hex(Buffer.from('server-2')) }

test('the QR producer emits a code its parser accepts and no backslash, for freshly minted values', () => {
  for (const endpoints of [[QR_ENDPOINT_1], [QR_ENDPOINT_1, QR_ENDPOINT_2]]) {
    for (let i = 0; i < 20; i++) {
      const qr: CompanionQrV2 = {
        mode: 'companion',
        v: 2,
        deckId: randomBytes(16).toString('base64url'),
        armEpoch: randomBytes(12).toString('base64url'),
        endpoints,
        token: randomBytes(32).toString('base64url')
      }
      const text = buildCompanionQrV2(qr)
      expect(text.includes('\\')).toBe(false)
      expect(parseCompanionQrV2Json(text)).toEqual({ ok: true, qr })
    }
  }
})

test('the QR producer refuses to print a code its own parser would refuse', () => {
  const qr: CompanionQrV2 = { mode: 'companion', v: 2, deckId: 'deck-1', armEpoch: 'epoch-1', endpoints: [QR_ENDPOINT_1], token: QR_TOKEN }
  expect(buildCompanionQrV2(qr)).toContain('"deckId":"deck-1"')
  expect(() => buildCompanionQrV2({ ...qr, token: 'ab+/'.repeat(10) })).toThrow(RangeError)
  expect(() => buildCompanionQrV2({ ...qr, deckId: 'a"b' })).toThrow(RangeError)
  expect(() => buildCompanionQrV2({ ...qr, endpoints: [{ ...QR_ENDPOINT_1, origin: 'https://h:1/\\x' }] })).toThrow(RangeError)
})

test('listing the candidates and deciding on one are trust decisions no remote client can reach', () => {
  for (const [method, channel] of [
    ['companionCandidates', 'companion:candidates'],
    ['companionConfirm', 'companion:confirm'],
    ['companionReject', 'companion:reject']
  ] as const) {
    expect(COMPANION_MANIFEST[method]).toEqual({ kind: 'invoke', channel })
    expect(CHANNEL_TIERS[channel], `${channel} is tier 3`).toBe(3)
    expect(EXPLICIT_REMOTE_BLOCKED_CHANNELS, `${channel} is on the explicit floor, not only derived from its tier`).toContain(channel)
    expect(REMOTE_BLOCKED_CHANNELS.has(channel)).toBe(true)
  }
})

test('a phone never sets the size of a PTY, and still types into one', () => {
  expect(COMPANION_MANIFEST.ptyResize).toEqual({ kind: 'send', channel: 'pty:resize' })
  expect(EXPLICIT_REMOTE_BLOCKED_CHANNELS, 'pty:resize is on the explicit floor, not only derived from its tier').toContain('pty:resize')
  expect(REMOTE_BLOCKED_CHANNELS.has('pty:resize')).toBe(true)
  expect(REMOTE_BLOCKED_CHANNELS.has('pty:input')).toBe(false)
})

test('every companion:* event is withheld from a remote client in both modes', () => {
  const events = Object.values(COMPANION_MANIFEST)
    .filter((s) => s.kind === 'event' && s.channel.startsWith('companion:'))
    .map((s) => s.channel)
  expect(events.sort()).toEqual(['companion:changed', 'companion:device-connected'])
  for (const channel of events) {
    expect(REMOTE_BLOCKED_EVENTS.has(channel), `${channel} carries the pairing token or another device's address`).toBe(true)
    for (const mode of ['full', 'light'] as const) expect(shouldForwardEvent(channel, mode)).toBe(false)
  }
})

function ipcRig(maxFailures?: number) {
  const rig = pairingRig()
  const changes: number[] = []
  const journal: string[] = []
  const LOCAL = { sender: {} }
  const REMOTE = { remote: true }
  const started: unknown[] = []
  const ipc = createCompanionIpc({
    auth: rig.auth,
    isLocal: (e) => e === LOCAL,
    onChange: () => changes.push(1),
    journal: (m) => journal.push(m),
    start: async (selection) => {
      started.push(selection)
      return { running: true } as never
    },
    listInterfaces: async () => [{ iface: 'Wi-Fi', address: '192.168.10.100', isDefault: true }],
    maxFailures
  })
  return { rig, ipc, LOCAL, REMOTE, changes, journal, started }
}

test('only a local caller lists the interfaces or starts on a selection, and neither channel is remote', async () => {
  const r = ipcRig()
  const selection = { lan: { iface: 'Wi-Fi', address: '192.168.10.100' } }
  expect(() => r.ipc.start(r.REMOTE, selection)).toThrow('companion:start refused')
  expect(() => r.ipc.interfaces(r.REMOTE)).toThrow('companion:interfaces refused')
  expect(r.started).toEqual([])
  expect(await r.ipc.start(r.LOCAL, selection)).toEqual({ running: true } as never)
  expect(r.started).toEqual([selection])
  expect(await r.ipc.interfaces(r.LOCAL)).toEqual([{ iface: 'Wi-Fi', address: '192.168.10.100', isDefault: true }])
  for (const channel of ['companion:start', 'companion:interfaces']) {
    expect(EXPLICIT_REMOTE_BLOCKED_CHANNELS, `${channel} is on the explicit floor`).toContain(channel)
    expect(CHANNEL_TIERS[channel], channel).toBe(3)
  }
})

test('a call relayed from a companion client lists and decides nothing', () => {
  const r = ipcRig()
  const ref = propose(r.rig, KEY_A)
  expect(() => r.ipc.candidates(r.REMOTE)).toThrow()
  expect(() => r.ipc.confirm(r.REMOTE, ref)).toThrow()
  expect(() => r.ipc.reject(r.REMOTE, ref)).toThrow()
  expect(r.rig.auth.pendingCandidates()).toHaveLength(1)
  expect(r.rig.auth.isCurrentlyAdmitted(r.rig.who(KEY_A))).toBe(false)
  expect(r.changes).toEqual([])
  expect(r.ipc.candidates(r.LOCAL).map((c) => c.ref)).toEqual([ref])
})

test('a local confirm admits that candidate and a local reject drops it, each announced once', () => {
  const r = ipcRig()
  const a = propose(r.rig, KEY_A)
  expect(r.ipc.reject(r.LOCAL, a)).toEqual({ ok: true })
  expect(r.rig.auth.pendingCandidates()).toEqual([])
  const b = propose(r.rig, KEY_B)
  expect(r.ipc.confirm(r.LOCAL, b)).toEqual({ ok: true })
  expect(r.rig.auth.isCurrentlyAdmitted(r.rig.who(KEY_B))).toBe(true)
  expect(r.changes).toHaveLength(2)
})

test('failed local decisions are bounded per arming: past the bound even the right tuple is refused until the next arm', () => {
  const r = ipcRig()
  const ref = propose(r.rig, KEY_A)
  const stale = { ...ref, armEpoch: 'epoch-old' }
  for (let i = 0; i < COMPANION_LOCAL_FAILURE_BOUND - 1; i++) {
    expect(r.ipc.confirm(r.LOCAL, stale)).toEqual({ ok: false, reason: 'stale-epoch' })
  }
  expect(r.ipc.reject(r.LOCAL, stale)).toEqual({ ok: false, reason: 'stale-epoch' })
  expect(r.ipc.confirm(r.LOCAL, ref)).toEqual({ ok: false, reason: 'locked' })
  expect(r.ipc.reject(r.LOCAL, ref)).toEqual({ ok: false, reason: 'locked' })
  expect(r.rig.auth.pendingCandidates()).toHaveLength(1)
  expect(r.journal.length).toBeGreaterThan(0)
  r.rig.auth.arm(QR_TOKEN)
  const next = r.rig.auth.proposeCandidate(QR_TOKEN, r.rig.who(KEY_A))
  if (!next.ok) throw new Error(`proposal refused: ${next.reason}`)
  expect(r.ipc.confirm(r.LOCAL, next.ref)).toEqual({ ok: true })
})

test('one failure short of the bound still lets the right tuple through', () => {
  const r = ipcRig()
  const ref = propose(r.rig, KEY_A)
  for (let i = 0; i < COMPANION_LOCAL_FAILURE_BOUND - 1; i++) r.ipc.confirm(r.LOCAL, { ...ref, candidateId: 'nope' })
  expect(r.ipc.confirm(r.LOCAL, ref)).toEqual({ ok: true })
})

test('a decision with a malformed reference is a counted mismatch, not an exception', () => {
  const r = ipcRig(2)
  const ref = propose(r.rig, KEY_A)
  expect(r.ipc.confirm(r.LOCAL, null as never)).toEqual({ ok: false, reason: 'mismatch' })
  expect(r.ipc.reject(r.LOCAL, { ...ref, deckId: 7 } as never)).toEqual({ ok: false, reason: 'mismatch' })
  expect(r.ipc.confirm(r.LOCAL, ref)).toEqual({ ok: false, reason: 'locked' })
})

const DEVICE_CODE_VECTORS = [
  ['0000000000000000000000000000000000000000000000000000000000000000', 'AAAAAAAAAAAAAAAA', '315604'],
  ['ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'AAAAAAAAAAAAAAAA', '566879'],
  ['0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'AAAAAAAAAAAAAAAA', '435209'],
  ['a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', 'AAAAAAAAAAAAAAAA', '367105'],
  ['a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', 'candidate-3', '079383']
]

test('the device code derives from the key fingerprint and the candidate id', async () => {
  const codes = await Promise.all(DEVICE_CODE_VECTORS.map(([fp, id]) => companionDeviceCode(fp!, id!)))
  expect(codes).toEqual(DEVICE_CODE_VECTORS.map((v) => v[2]!))
})

// The phone's tests need the Android SDK, so their vectors are read as text here.
test('the phone tests pin the same device code vectors as the Deck', () => {
  const kotlin = readFileSync(
    join(import.meta.dir, '..', 'desktop', 'mobile-shell', 'android', 'app', 'src', 'test', 'java','io', 'koryphaios', 'parastates', 'CompanionPairingActivityTest.kt'),
    'utf8'
  )
  const pinned = [...kotlin.matchAll(/Triple\("([0-9a-f]{64})", "([A-Za-z0-9_-]+)", "(\d{6})"\)/g)].map((m) => m.slice(1))
  expect(pinned).toEqual(DEVICE_CODE_VECTORS)
})
