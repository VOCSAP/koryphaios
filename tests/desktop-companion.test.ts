// PLAN MB1/MB2: companion protocol invariants (manifest coverage, channel
// uniqueness, tier completeness), the LAN-only guard, the frame parser, and
// the pairing/lockout lifecycle. All pure — no electron, no sockets, no
// desktop/node_modules dependency (this file runs in CI before desktop
// deps are installed, see the source-scan test near the bottom for why).

import { test, expect } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractBracedBody } from './_braced-body'
import {
  CHANNEL_TIERS,
  COMPANION_LOCKOUT_THRESHOLD,
  COMPANION_MANIFEST,
  COMPANION_MAX_PAYLOAD_BYTES,
  CompanionAuth,
  DEEP_LINK_APPROVAL_ID_MAX,
  isPrivateAddress,
  LIGHT_MODE_BLOCKED_EVENTS,
  parseClientFrame,
  parseDeepLinkApproval,
  REMOTE_BLOCKED_CHANNELS,
  REMOTE_BLOCKED_EVENTS,
  shouldForwardEvent
} from '../desktop/src/shared/companion.ts'
import {
  COMPANION_PAIRING_BUDGET,
  COMPANION_QR_MAX_CHARS,
  COMPANION_QR_MAX_ENDPOINTS,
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

test('channels are unique within each transport kind', () => {
  // A channel MAY serve both an invoke and an event (e.g. broker:status,
  // workspace:current) — the frame type disambiguates. But two invokes, or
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

test('blocked channels all exist in the manifest', () => {
  // Positive side-effect (review round, correction 8): because
  // REMOTE_BLOCKED_CHANNELS is the union of EXPLICIT_REMOTE_BLOCKED_CHANNELS
  // and every tier>=3 CHANNEL_TIERS entry, this loop transitively forces
  // every tier>=3 channel into the manifest too, not just the hand-picked
  // explicit floor -- a tier>=3 channel with no manifest entry fails HERE,
  // not just in the regHandle-coverage test below.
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

// approvals:reply, decline, ack and allow release a stopped agent directly,
// unlike inbox:reply where the recipient keeps judgement -- a remote companion
// answering here manufactures the consent that was the only thing stopping
// the agent.
// All four are tier 2, below the tier>=3 threshold REMOTE_BLOCKED_CHANNELS
// auto-unions, so they are blocked only because
// EXPLICIT_REMOTE_BLOCKED_CHANNELS hand-lists them; another channel with this
// property must be added to both by hand.
test('the approval channels that release a stopped agent stay on the remote-block floor', () => {
  expect(REMOTE_BLOCKED_CHANNELS.has('approvals:reply')).toBe(true)
  expect(REMOTE_BLOCKED_CHANNELS.has('approvals:decline')).toBe(true)
  expect(REMOTE_BLOCKED_CHANNELS.has('approvals:ack'), 'approvals:ack releases a waiting agent').toBe(true)
  expect(REMOTE_BLOCKED_CHANNELS.has('approvals:allow'), 'approvals:allow renders a verdict').toBe(true)
})

test('a paired phone reads the pending list it is already pushed, and still cannot answer it', () => {
  expect(CHANNEL_TIERS['approvals:pending-list']).toBe(0)
  expect(REMOTE_BLOCKED_CHANNELS.has('approvals:pending-list'), 'a deep-linked phone must read the list').toBe(false)
  expect(shouldForwardEvent('approvals:pending', 'full'), 'the read returns nothing the push withholds').toBe(true)
  expect(REMOTE_BLOCKED_CHANNELS.has('approvals:allow')).toBe(true)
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
  expect(parseClientFrame('{"t":"hello","token":"x"}')).toEqual({ t: 'hello', token: 'x', cred: undefined })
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

test('pairing token is single-use and mints a credential', () => {
  let n = 0
  const auth = new CompanionAuth(() => 0)
  auth.arm('secret-token')
  const first = auth.hello('10.0.0.2', { token: 'secret-token' }, () => `cred-${++n}`)
  expect(first.result).toBe('paired')
  const cred = first.result === 'paired' ? first.cred : ''
  // Token now dead.
  expect(auth.hello('10.0.0.2', { token: 'secret-token' }, () => 'x').result).toBe('denied')
  // But the minted credential resumes.
  expect(auth.hello('10.0.0.2', { cred }, () => 'x').result).toBe('resumed')
})

test('re-arming invalidates prior credentials', () => {
  const auth = new CompanionAuth(() => 0)
  auth.arm('t1')
  const v = auth.hello('10.0.0.2', { token: 't1' }, () => 'cred-1')
  const cred = v.result === 'paired' ? v.cred : ''
  auth.arm('t2') // new app-run token
  expect(auth.hello('10.0.0.2', { cred }, () => 'x').result).toBe('denied')
})

test('lockout after repeated failures', () => {
  let now = 0
  const auth = new CompanionAuth(() => now)
  auth.arm('good')
  for (let i = 0; i < COMPANION_LOCKOUT_THRESHOLD; i++) {
    expect(auth.hello('10.0.0.9', { token: 'bad' }, () => 'x').result).toBe('denied')
  }
  expect(auth.isLocked('10.0.0.9')).toBe(true)
  // Even the correct token is refused while locked.
  expect(auth.hello('10.0.0.9', { token: 'good' }, () => 'x').result).toBe('denied')
  now += 11 * 60_000
  expect(auth.isLocked('10.0.0.9')).toBe(false)
})

// Card 45c1999e: an unauthenticated attacker who NEVER sends a well-formed
// hello (only garbage the server can't parse) must still trip the same
// lockout — recordFailure() is the counter companion-server.ts's message
// handler calls on an unparsable frame from an unauthenticated socket. If
// this test only asserted CompanionAuth's shape, it would miss a parallel
// counter; asserting it shares the budget with hello()'s denied path is
// what proves there is no separate, unbounded path.
test('unparsable frames alone (never a hello) trip the same lockout as bad hellos', () => {
  const auth = new CompanionAuth(() => 0)
  for (let i = 0; i < COMPANION_LOCKOUT_THRESHOLD - 1; i++) {
    auth.recordFailure('10.0.0.7')
  }
  expect(auth.isLocked('10.0.0.7')).toBe(false) // one short of the threshold
  auth.recordFailure('10.0.0.7')
  expect(auth.isLocked('10.0.0.7')).toBe(true)
})

test('recordFailure and a bad hello share one counter, not two', () => {
  const auth = new CompanionAuth(() => 0)
  auth.arm('good')
  for (let i = 0; i < COMPANION_LOCKOUT_THRESHOLD - 1; i++) {
    auth.recordFailure('10.0.0.8')
  }
  expect(auth.isLocked('10.0.0.8')).toBe(false)
  // The threshold-th failure via the OTHER path (a rejected hello) still
  // locks — proving both paths increment the same budget.
  expect(auth.hello('10.0.0.8', { token: 'bad' }, () => 'x').result).toBe('denied')
  expect(auth.isLocked('10.0.0.8')).toBe(true)
})

test('COMPANION_MAX_PAYLOAD_BYTES is pinned to 1 MiB', () => {
  expect(COMPANION_MAX_PAYLOAD_BYTES).toBe(1024 * 1024)
})

// Card 45c1999e review round: neither the maxPayload option value nor the
// recordFailure() call live in a module this suite can import (companion-
// server.ts pulls in electron transitively via api-registry.ts), so nothing
// here proves those CALL SITES exist — only that CompanionAuth/the exported
// constant behave correctly in isolation, which the tests above already
// cover. This is the weakest guard tier (CLAUDE.md's "source scan" case):
// it bites pure deletion and constant-renaming, NOTHING ELSE — it does not
// prove the option's value is actually consumed by the WebSocketServer
// instance, nor that recordFailure's return value or side effect is used
// correctly. Do not read a pass here as proof of wiring.
test('companion-server.ts source still wires maxPayload and recordFailure (weak guard, see comment)', () => {
  const src = readFileSync(join(import.meta.dir, '..', 'desktop', 'src', 'main', 'companion-server.ts'), 'utf8')
  expect(src).toContain('maxPayload: COMPANION_MAX_PAYLOAD_BYTES')
  expect(src).toContain('this.auth.recordFailure(addr)')
})

// Same weak tier, same warning: shouldForwardEvent is pure and tested above,
// but nothing here proves the server's outbound path really consults it -- the
// event push runs inside a WebSocket connection this file never opens. What
// the scan does bite: the call being deleted, and a SECOND, unaudited decision
// path reappearing next to it (a bare membership test on either set).
test('companion-server.ts source still routes every outbound event through shouldForwardEvent (weak guard, see comment)', () => {
  const src = readFileSync(join(import.meta.dir, '..', 'desktop', 'src', 'main', 'companion-server.ts'), 'utf8')
  expect(src).toContain('shouldForwardEvent(channel, ctx.mode)')
  expect(src).not.toContain('LIGHT_MODE_BLOCKED_EVENTS.has(')
  expect(src).not.toContain('REMOTE_BLOCKED_EVENTS.has(')
})

// ----- Lot 2: device list + revoke -----

// Pairing is single-use per arm and re-arming wipes prior creds, so at most one
// device is paired at a time in the current model — the list/revoke API stays
// general (supports N) but is exercised here against that reality.
test('listDevices exposes the paired device with a non-secret id; resume updates lastSeen', () => {
  let now = 100
  const auth = new CompanionAuth(() => now)
  auth.arm('tok-a')
  const a = auth.hello('10.0.0.2', { token: 'tok-a' }, () => 'cred-1')
  const credA = a.result === 'paired' ? a.cred : ''

  const devices = auth.listDevices()
  expect(devices).toHaveLength(1)
  // The id is non-secret and never equal to the credential.
  expect(devices[0].id).not.toBe(credA)
  expect(/^d\d+$/.test(devices[0].id)).toBe(true)
  expect(devices[0].addr).toBe('10.0.0.2')
  expect(devices[0].pairedAt).toBe(100)

  // Resume bumps lastSeenAt and updates the address without adding a device.
  now = 300
  expect(auth.hello('10.0.0.9', { cred: credA }, () => 'x').result).toBe('resumed')
  const again = auth.listDevices()
  expect(again).toHaveLength(1)
  expect(again[0].lastSeenAt).toBe(300)
  expect(again[0].addr).toBe('10.0.0.9')
})

test('revoke removes the device and returns its credential; the cred then fails to resume', () => {
  const auth = new CompanionAuth(() => 0)
  auth.arm('tok')
  const v = auth.hello('10.0.0.2', { token: 'tok' }, () => 'cred-1')
  const cred = v.result === 'paired' ? v.cred : ''
  const id = auth.listDevices()[0].id

  expect(auth.revoke(id)).toBe(cred)
  expect(auth.credCount).toBe(0)
  // The revoked credential cannot resume — this is the lost-phone kill switch.
  expect(auth.hello('10.0.0.2', { cred }, () => 'x').result).toBe('denied')
  // Revoking an unknown id is a no-op.
  expect(auth.revoke('nope')).toBeNull()
})

test('revokeAll clears the device set and returns the revoked credentials', () => {
  const auth = new CompanionAuth(() => 0)
  auth.arm('t1')
  const a = auth.hello('10.0.0.2', { token: 't1' }, () => 'cred-1')
  const cred = a.result === 'paired' ? a.cred : ''
  expect(auth.revokeAll()).toEqual([cred])
  expect(auth.credCount).toBe(0)
  expect(auth.listDevices()).toEqual([])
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
