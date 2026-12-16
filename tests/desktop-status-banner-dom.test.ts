import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness"; // type-only: erased, no runtime resolution
import { mockStore, storeMockStubs } from "./_store-mock";
import * as sharedStatusBanner from "../desktop/src/shared/status-banner.ts";
import * as sharedUsage from "../desktop/src/shared/usage.ts";
import * as sharedWorktreeCount from "../desktop/src/shared/worktree-count.ts";
import type { HostRoadmapMcpStatus, OperatorTrustStatusEvent, RoadmapSyncStatus } from "../desktop/src/shared/types.ts";

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

interface FakeDeckState {
  dict: Record<string, string>;
  brokerStatus: {
    up: boolean;
    since: number;
    lastError: string | null;
    manualStop?: { stopped_at: string | null } | null;
  } | null;
  operatorTrustStatus: OperatorTrustStatusEvent;
  offlineBannerDismissed: number | null;
  dismissOfflineBanner(): void;
  roadmapSync: { status: RoadmapSyncStatus; conflicts: unknown[] };
  setView(view: string): void;
  mobile: boolean;
  openRoadmapConflictsFilter(): void;
  operatorTrustRetrying: boolean;
  openOperatorTrustDialog(open: boolean): void;
  retryOperatorTrust(): Promise<unknown>;
  hostRoadmapMcp: HostRoadmapMcpStatus | null;
  hostRoadmapMcpRetrying: boolean;
  retryHostRoadmapMcp(): Promise<void>;
  sessions: { cwd: string; status: string }[];
}

function initialFakeState(): FakeDeckState {
  return {
    // Untranslated keys resolve to the key itself (i18n.ts's `translate`), so
    // the assertions below match on the literal key strings.
    dict: {},
    brokerStatus: { up: true, since: 0, lastError: null },
    operatorTrustStatus: { state: "compatible" },
    offlineBannerDismissed: null,
    dismissOfflineBanner: () => {},
    roadmapSync: { status: { mode: "local" }, conflicts: [] },
    setView: () => {},
    mobile: false,
    openRoadmapConflictsFilter: () => {},
    operatorTrustRetrying: false,
    openOperatorTrustDialog: () => {},
    retryOperatorTrust: async () => null,
    hostRoadmapMcp: null,
    hostRoadmapMcpRetrying: false,
    retryHostRoadmapMcp: async () => {},
    sessions: [],
  };
}

const fakeUseDeck = create<FakeDeckState>(() => initialFakeState());

mockStore({
  useDeck: fakeUseDeck,
  ...storeMockStubs,
  roadmapConflictCount: (s: FakeDeckState): number => s.roadmapSync.conflicts.length,
});

// The `@shared/*` tsconfig-only alias is not resolved by bun test from the repo
// root: the REAL modules, imported above by a relative path, stand in for it.
mock.module("@shared/status-banner", () => sharedStatusBanner);
mock.module("@shared/usage", () => sharedUsage);
mock.module("@shared/worktree-count", () => sharedWorktreeCount);

const { StatusBanner } = await import("../desktop/src/renderer/src/components/StatusBanner");
const { NavRail } = await import("../desktop/src/renderer/src/components/NavRail");
const { MobileNav } = await import("../desktop/src/renderer/src/components/MobileNav");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fakeUseDeck.setState(initialFakeState(), true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function mountBanner(): void {
  act(() => {
    root.render(React.createElement(StatusBanner));
  });
}

function replicaOffline(overrides: Partial<RoadmapSyncStatus> = {}): RoadmapSyncStatus {
  return { mode: "replica", online: false, pending_push: 3, last_error: null, ...overrides };
}

test.each([
  ["unconfigured", "banner.operatorUnconfigured"],
  ["not-trusted", "banner.operatorNotTrusted"],
  ["incompatible", "banner.operatorIncompatible"],
  ["identity-unreadable", "banner.operatorIdentityUnreadable"],
  ["invalid", "banner.operatorInvalid"],
  ["unreachable", "banner.operatorUnreachable"],
] as const)("operator trust state %s renders its dedicated banner", (state, textKey) => {
  fakeUseDeck.setState({ operatorTrustStatus: { state } });
  mountBanner();
  expect(container.textContent).toContain(textKey);
});

function bannerButton(label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".status-banner-action")].find(
    (b) => b.textContent === label
  );
  expect(button, `the operator trust banner must carry a "${label}" action`).toBeDefined();
  return button!;
}

test.each(["unconfigured", "not-trusted", "incompatible", "identity-unreadable", "invalid", "unreachable"] as const)(
  "operator trust state %s offers Details and Retry, and nothing else",
  (state) => {
    fakeUseDeck.setState({ operatorTrustStatus: { state, fingerprint: "b".repeat(64) } });
    mountBanner();
    const labels = [...container.querySelectorAll(".status-banner > *")].map((el) =>
      el.tagName === "BUTTON" ? `button:${el.textContent}` : el.className
    );
    expect(labels).toEqual(["status-banner-text", "button:banner.operatorDetails", "button:banner.retry"]);
  }
);

test("the fingerprint lives in the dialog, never in the truncated banner line", () => {
  const fingerprint = "b".repeat(64);
  fakeUseDeck.setState({ operatorTrustStatus: { state: "not-trusted", fingerprint } });
  mountBanner();
  expect(container.textContent).not.toContain(fingerprint);
});

test("Details opens the operator trust dialog", () => {
  const calls: unknown[] = [];
  fakeUseDeck.setState({
    operatorTrustStatus: { state: "not-trusted" },
    openOperatorTrustDialog: (open) => calls.push(open),
  });
  mountBanner();
  act(() => bannerButton("banner.operatorDetails").click());
  expect(calls).toEqual([true]);
});

test("Retry runs the store re-check, and is disabled with its own label while one is in flight", () => {
  let retries = 0;
  fakeUseDeck.setState({
    operatorTrustStatus: { state: "unreachable" },
    retryOperatorTrust: async () => {
      retries++;
      return null;
    },
  });
  mountBanner();
  act(() => bannerButton("banner.retry").click());
  expect(retries).toBe(1);

  act(() => fakeUseDeck.setState({ operatorTrustRetrying: true }));
  const busy = bannerButton("operatorTrust.retrying");
  expect(busy.disabled).toBe(true);
});

test.each([
  ["missing", "banner.hostRoadmapMissing"],
  ["wrong-scope", "banner.hostRoadmapWrongScope"],
] as const)("host roadmap verdict %s renders its own sentence and a single Retry action", (verdict, textKey) => {
  fakeUseDeck.setState({ hostRoadmapMcp: verdict });
  mountBanner();
  expect(container.textContent).toContain(textKey);
  expect(container.querySelector(".status-banner-text")?.getAttribute("title"), "a line cut by the ellipsis stays readable on hover").toBe(textKey);
  expect(container.querySelector(".status-banner")?.className).toContain("status-banner-warn");
  const labels = [...container.querySelectorAll(".status-banner > *")].map((el) =>
    el.tagName === "BUTTON" ? `button:${el.textContent}` : el.className
  );
  expect(labels).toEqual(["status-banner-text", "button:banner.retry"]);
});

test.each(["registered", "unknown", null] as const)("host roadmap verdict %s renders no banner", (verdict) => {
  fakeUseDeck.setState({ hostRoadmapMcp: verdict });
  mountBanner();
  expect(container.querySelector(".status-banner")).toBeNull();
});

test("the host roadmap Retry runs the store re-probe, and is disabled with its own label while one runs", () => {
  let retries = 0;
  fakeUseDeck.setState({
    hostRoadmapMcp: "missing",
    retryHostRoadmapMcp: async () => {
      retries++;
    },
  });
  mountBanner();
  act(() => bannerButton("banner.retry").click());
  expect(retries).toBe(1);

  act(() => fakeUseDeck.setState({ hostRoadmapMcpRetrying: true }));
  expect(bannerButton("operatorTrust.retrying").disabled).toBe(true);
});

test("an unconfigured trust policy uses the neutral information tone", () => {
  fakeUseDeck.setState({ operatorTrustStatus: { state: "unconfigured" } });
  mountBanner();
  expect(container.querySelector(".status-banner")?.className).toContain("status-banner-info");
});

test("a transport failure (no reason, or 'transport') renders the original wording", () => {
  fakeUseDeck.setState({ roadmapSync: { status: replicaOffline({ offline_reason: "transport" }), conflicts: [] } });
  mountBanner();
  expect(container.textContent).toContain("banner.replicaOffline");
  expect(container.textContent).not.toContain("banner.replicaStale");
  expect(container.textContent).not.toContain("banner.replicaRefused");
});

test("offline_reason 'stale_upstream' renders its OWN wording, not the generic one", () => {
  fakeUseDeck.setState({
    roadmapSync: { status: replicaOffline({ offline_reason: "stale_upstream" }), conflicts: [] },
  });
  mountBanner();
  expect(container.textContent).toContain("banner.replicaStale");
  expect(container.textContent).not.toContain("banner.replicaOffline");
});

test("offline_reason 'refused' renders its OWN wording, not the generic one", () => {
  fakeUseDeck.setState({ roadmapSync: { status: replicaOffline({ offline_reason: "refused" }), conflicts: [] } });
  mountBanner();
  expect(container.textContent).toContain("banner.replicaRefused");
  expect(container.textContent).not.toContain("banner.replicaOffline");
});

test("an absent offline_reason (an older broker) falls back to the generic wording", () => {
  fakeUseDeck.setState({ roadmapSync: { status: replicaOffline(), conflicts: [] } });
  mountBanner();
  expect(container.textContent).toContain("banner.replicaOffline");
});

test("an undelivered queue renders its warn banner with the delivery failure as detail", () => {
  fakeUseDeck.setState({
    roadmapSync: {
      status: {
        mode: "replica",
        online: true,
        queue_outbox: { pending: 2, refused: [], last_failure: "HTTP 503 from upstream" },
      },
      conflicts: [],
    },
  });
  mountBanner();
  expect(container.textContent).toContain("banner.queueUndelivered");
  expect(container.querySelector(".status-banner-detail")?.textContent).toContain("HTTP 503 from upstream");
  expect(container.querySelector(".status-banner")?.className).toContain("status-banner-warn");
});

test("the undelivered-queue count is the pending reorders, not the refused ones", () => {
  const refusal = {
    project_key: "github.com/acme/app",
    mutation_id: "m",
    reason: "queue_rev",
    status: 409,
    message: "queue moved",
    at: "2026-11-20T10:00:00.000Z",
  } as const;
  fakeUseDeck.setState({
    dict: { "banner.queueUndelivered": "waiting={count}" },
    roadmapSync: {
      status: {
        mode: "replica",
        online: true,
        queue_outbox: { pending: 2, refused: [refusal, refusal, refusal], last_failure: "HTTP 503" },
      },
      conflicts: [],
    },
  });
  mountBanner();
  expect(container.textContent).toContain("waiting=2");
  expect(container.textContent).not.toContain("waiting=3");
});

test("a queue that is only waiting renders no banner at all", () => {
  fakeUseDeck.setState({
    roadmapSync: {
      status: { mode: "replica", online: true, queue_outbox: { pending: 2, refused: [], last_failure: null } },
      conflicts: [],
    },
  });
  mountBanner();
  expect(container.querySelector(".status-banner")).toBeNull();
});

test("the remote error detail is rendered regardless of which of the three causes fired -- the operator's actual discriminant for a grouped 'refused'", () => {
  fakeUseDeck.setState({
    roadmapSync: {
      status: replicaOffline({
        offline_reason: "refused",
        last_error: "replication routes require serve_replicas to be enabled on this broker",
      }),
      conflicts: [],
    },
  });
  mountBanner();
  expect(container.textContent).toContain(
    "replication routes require serve_replicas to be enabled on this broker"
  );
});

function clickConflictsButton(): void {
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "banner.openRoadmap"
  );
  expect(button, "the conflicts banner must carry its open-the-roadmap button").toBeDefined();
  act(() => {
    button!.click();
  });
}

test("desktop: the conflicts banner button opens the roadmap FILTERED on the conflicts, not the bare view", () => {
  const calls: string[] = [];
  fakeUseDeck.setState({
    roadmapSync: { status: { mode: "replica", online: true }, conflicts: [{}] },
    setView: (v) => calls.push(`setView:${v}`),
    openRoadmapConflictsFilter: () => calls.push("openRoadmapConflictsFilter"),
  });
  mountBanner();
  clickConflictsButton();
  expect(calls).toEqual(["openRoadmapConflictsFilter"]);
});

// ----- manual broker stop -----

type StartResult = { ok: true } | { ok: false; error: string };

function stubApi(startBroker: () => Promise<StartResult>): string[] {
  const calls: string[] = [];
  (window as unknown as { api: unknown }).api = {
    startBroker: () => {
      calls.push("startBroker");
      return startBroker();
    },
    retryBroker: async () => {
      calls.push("retryBroker");
    },
    reportError: (scope: string, message: string) => calls.push(`reportError:${scope}:${message}`),
  };
  return calls;
}

function stoppedStatus(over: { up?: boolean } = {}): FakeDeckState["brokerStatus"] {
  return { up: over.up ?? false, since: 5, lastError: "ECONNREFUSED", manualStop: { stopped_at: "2026-10-16T19:00:00.000Z" } };
}

afterEach(() => {
  delete (window as unknown as { api?: unknown }).api;
});

function startControl(): HTMLButtonElement {
  const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
  expect(buttons, "the stopped banner is ONE control, sentence and label together").toHaveLength(1);
  return buttons[0]!;
}

test("a manual stop shows its own banner as one Start control, with no Dismiss, over the outage it causes", () => {
  stubApi(async () => ({ ok: true }));
  fakeUseDeck.setState({ brokerStatus: stoppedStatus() });
  mountBanner();
  expect(container.textContent).not.toContain("banner.brokerDown");
  const control = startControl();
  expect(control.type).toBe("button");
  expect(control.textContent).toContain("banner.brokerStopped");
  expect(control.textContent).toContain("banner.brokerStart");
  expect(container.textContent).not.toContain("banner.dismiss");
});

test("clicking the sentence itself starts the broker", async () => {
  const calls = stubApi(async () => ({ ok: true }));
  fakeUseDeck.setState({ brokerStatus: stoppedStatus() });
  mountBanner();
  const sentence = container.querySelector<HTMLElement>(".status-banner-text");
  expect(sentence?.textContent).toContain("banner.brokerStopped");
  await act(async () => {
    sentence!.click();
  });
  expect(calls).toEqual(["startBroker"]);
});

test("the Start control calls broker:start, never the Retry poll, and is disabled while it runs", async () => {
  let release!: (r: StartResult) => void;
  const calls = stubApi(() => new Promise<StartResult>((resolve) => { release = resolve; }));
  fakeUseDeck.setState({ brokerStatus: stoppedStatus() });
  mountBanner();
  act(() => {
    startControl().click();
  });
  expect(calls).toEqual(["startBroker"]);
  expect(startControl().disabled).toBe(true);
  expect(startControl().textContent).toContain("banner.brokerStarting");
  act(() => {
    startControl().click();
  });
  expect(calls, "a disabled control must not start twice").toEqual(["startBroker"]);
  await act(async () => {
    release({ ok: true });
  });
  expect(startControl().disabled).toBe(false);
  expect(startControl().textContent).toContain("banner.brokerStart");
});

test("a failed Start stays visible, on the stopped banner and on the outage banner that follows it", async () => {
  stubApi(async () => ({ ok: false, error: "no broker.ts to start" }));
  fakeUseDeck.setState({ brokerStatus: stoppedStatus() });
  mountBanner();
  await act(async () => {
    startControl().click();
  });
  expect(container.textContent).toContain("no broker.ts to start");

  act(() => {
    fakeUseDeck.setState({ brokerStatus: { up: false, since: 5, lastError: "ECONNREFUSED", manualStop: null } });
  });
  expect(container.textContent).toContain("banner.brokerDown");
  expect(container.textContent, "the marker is gone, the start error must survive the switch").toContain(
    "no broker.ts to start"
  );
});

test("a Start that throws is reported and shown", async () => {
  const calls = stubApi(async () => {
    throw new Error("remote-blocked");
  });
  fakeUseDeck.setState({ brokerStatus: stoppedStatus() });
  mountBanner();
  await act(async () => {
    startControl().click();
  });
  expect(calls.some((c) => c.startsWith("reportError:banner:") && c.includes("remote-blocked"))).toBe(true);
  expect(container.textContent).toContain("remote-blocked");
});

test("mobile: the conflicts banner button only switches view, RoadmapList has no filter row to show a narrowing", () => {
  const calls: string[] = [];
  fakeUseDeck.setState({
    mobile: true,
    roadmapSync: { status: { mode: "replica", online: true }, conflicts: [{}] },
    setView: (v) => calls.push(`setView:${v}`),
    openRoadmapConflictsFilter: () => calls.push("openRoadmapConflictsFilter"),
  });
  mountBanner();
  clickConflictsButton();
  expect(calls).toEqual(["setView:roadmap"]);
});

const CONFLICT_SENTENCES = {
  "banner.roadmapConflicts": "cards {count}",
  "banner.lotConflicts": "lots {count}",
  "banner.cardAndLotConflicts": "cards {cards} lots {lots}",
  "banner.conflictsPartial": "some may be missing",
  "roadmap.sync.railBadge": "rail cards {count}",
  "roadmap.sync.railLotBadge": "rail lots {count}",
  "roadmap.sync.railPartial": "rail missing",
};
const LOT_LIST = { conflicts: [{ conflict_id: "c-1", revision: 1 }], complete: true };

function reportConflicts(cards: number, over: Record<string, unknown> = {}): string[] {
  const calls: string[] = [];
  fakeUseDeck.setState({
    dict: CONFLICT_SENTENCES,
    roadmapSync: { status: { mode: "replica", online: true }, conflicts: Array.from({ length: cards }, () => ({})), ...over },
    setView: (v) => calls.push(`setView:${v}`),
    openRoadmapConflictsFilter: () => calls.push("openRoadmapConflictsFilter"),
  });
  return calls;
}

test.each<[string, number, Record<string, unknown>, string, string]>([
  ["lot conflicts alone", 0, { lot_list: LOT_LIST }, "lots 1", "setView:roadmap"],
  ["cards and lot conflicts", 2, { lot_list: LOT_LIST }, "cards 2 lots 1", "openRoadmapConflictsFilter"],
  ["cards while the lot list is stale", 2, { lot_list: { conflicts: [], complete: false, stale: true } }, "cards 2+", "openRoadmapConflictsFilter"],
])("the amber banner tells %s, and its button never narrows the board to nothing", (_name, cards, over, sentence, action) => {
  const calls = reportConflicts(cards, over);
  mountBanner();
  expect(container.querySelector(".status-banner-text")?.textContent?.trim()).toEndWith(sentence);
  expect(container.querySelector(".status-banner")?.className).toContain("status-banner-warn");
  clickConflictsText();
  expect(calls).toEqual([action]);
});

function clickConflictsText(): void {
  act(() => container.querySelector<HTMLButtonElement>(".status-banner button")!.click());
}

test("conflicts that may be missing with none known raise an error banner, never silence", () => {
  reportConflicts(0, { lot_list: { conflicts: [], complete: false, stale: true } });
  mountBanner();
  expect(container.querySelector(".status-banner-text")?.textContent?.trim()).toEndWith("some may be missing");
  expect(container.querySelector(".status-banner")?.getAttribute("role")).toBe("alert");
});

const COUNTED: [string, number, Record<string, unknown>, string | undefined, string][] = [
  ["card and lot conflicts", 2, { lot_list: LOT_LIST }, "3", "nav.roadmap · rail cards 2 · rail lots 1"],
  ["card and lot conflicts, some missing", 2, { lot_list: { ...LOT_LIST, complete: false } }, "3+", "nav.roadmap · rail cards 2 · rail lots 1 · rail missing"],
  ["an unread list with nothing known", 0, { conflicts_stale: true }, "!", "nav.roadmap · rail missing"],
  ["no conflict at all", 0, { lot_list: { conflicts: [], complete: true } }, undefined, "nav.roadmap"],
];

const roadmapEntry = (selector: string): HTMLButtonElement =>
  [...container.querySelectorAll<HTMLButtonElement>(selector)].find((b) => (b.textContent ?? "").includes("nav.roadmap"))!;

test.each(COUNTED)("the rail Roadmap entry counts %s", async (_name, cards, over, badge, title) => {
  reportConflicts(cards, over);
  await mountRail();
  expect(roadmapEntry(".nav-rail-item").querySelector(".nav-rail-badge")?.textContent).toBe(badge);
  expect(roadmapEntry(".nav-rail-item").getAttribute("title")).toBe(title);
});

test.each(COUNTED)("the mobile Roadmap tab counts %s as the rail does", async (_name, cards, over, badge) => {
  reportConflicts(cards, over);
  await act(async () => {
    root.render(React.createElement(MobileNav));
  });
  expect(roadmapEntry(".mnav-btn").querySelector(".mnav-badge")?.textContent).toBe(badge);
});

const FACT_SENTENCES = { "banner.lotFactsBlocked": "blocked {count}", "banner.lotFactsUnreadable": "unreadable {count}" };

function reportFacts(counts: Pick<RoadmapSyncStatus, "lot_blocked_facts" | "lot_unreadable_facts">): void {
  act(() => fakeUseDeck.setState({ roadmapSync: { status: { mode: "local", ...counts }, conflicts: [] } }));
}

const bannerLine = (): string | null => container.querySelector(".status-banner-text")?.textContent?.trim() ?? null;

test.each<[string, Parameters<typeof reportFacts>[0], string]>([
  ["blocked facts", { lot_blocked_facts: 3 }, "blocked 3"],
  ["unreadable facts", { lot_unreadable_facts: 2 }, "unreadable 2"],
  ["both, the unreadable winning", { lot_blocked_facts: 3, lot_unreadable_facts: 2 }, "unreadable 2"],
])("the banner tells %s in one amber sentence with a single Dismiss", (_name, counts, sentence) => {
  fakeUseDeck.setState({ dict: FACT_SENTENCES });
  reportFacts(counts);
  mountBanner();
  expect(bannerLine()).toEndWith(sentence);
  expect(container.querySelector(".status-banner-text")?.getAttribute("title")).toBe(sentence);
  expect(container.querySelector(".status-banner")?.className).toContain("status-banner-warn");
  expect([...container.querySelectorAll(".status-banner button")].map((b) => b.textContent)).toEqual(["banner.dismiss"]);
});

test("a dismissed lot fact banner stays hidden until a count moves, and shows a count that comes back", () => {
  fakeUseDeck.setState({ dict: FACT_SENTENCES });
  reportFacts({ lot_blocked_facts: 1 });
  mountBanner();
  act(() => bannerButton("banner.dismiss").click());
  expect(bannerLine()).toBeNull();

  reportFacts({ lot_blocked_facts: 1 });
  expect(bannerLine()).toBeNull();

  reportFacts({ lot_blocked_facts: 2 });
  expect(bannerLine()).toEndWith("blocked 2");

  reportFacts({ lot_blocked_facts: 1 });
  expect(bannerLine()).toEndWith("blocked 1");

  act(() => bannerButton("banner.dismiss").click());
  reportFacts({ lot_blocked_facts: 1, lot_unreadable_facts: 1 });
  expect(bannerLine()).toEndWith("unreadable 1");

  act(() => bannerButton("banner.dismiss").click());
  reportFacts({});
  reportFacts({ lot_blocked_facts: 1, lot_unreadable_facts: 1 });
  expect(bannerLine()).toEndWith("unreadable 1");
});

async function mountRail(): Promise<(string | null)[]> {
  const holder = window as unknown as { api?: unknown };
  const before = holder.api;
  holder.api = {
    listWorktrees: async () => [],
    usageRead: async () => Promise.reject(new Error("no usage")),
    notesBadge: async () => ({ open: 0, unseen: false }),
    onNotesBadgeChanged: () => () => {},
  };
  try {
    await act(async () => {
      root.render(React.createElement(NavRail));
    });
    return [...container.querySelectorAll(".nav-rail-offline-dot")].map((dot) => dot.getAttribute("title"));
  } finally {
    holder.api = before;
  }
}

test("the rail keeps a dot while lot facts are stuck, and none once the counts are gone", async () => {
  fakeUseDeck.setState({ dict: FACT_SENTENCES });
  reportFacts({ lot_blocked_facts: 4 });
  expect(await mountRail()).toEqual(["blocked 4"]);
  reportFacts({});
  expect(await mountRail()).toEqual([]);
});

const QUARANTINE_SENTENCES = { ...FACT_SENTENCES, "banner.lotQuarantined": "quarantined {count}", "banner.lotPushRefused": "push refused {count}" };

function reportQuarantine(sources: ("pull" | "push-refused")[], lot_blocked_facts?: number, lot = "lot"): void {
  const lots = sources.map((source, i) => ({ project_key: "own", lot_id: `${lot}-${i}`, source }));
  const lot_quarantine = lots.length > 0 ? { total: lots.length, lots } : undefined;
  act(() => fakeUseDeck.setState({ roadmapSync: { status: { mode: "local", lot_quarantine, lot_blocked_facts }, conflicts: [] } }));
}

test("the quarantine banner is amber with a single Dismiss, which holds until a lot or where it was seen moves", () => {
  fakeUseDeck.setState({ dict: QUARANTINE_SENTENCES });
  reportQuarantine(["push-refused"], 2);
  mountBanner();
  expect(bannerLine()).toEndWith("push refused 1");
  expect(container.querySelector(".status-banner")?.className).toContain("status-banner-warn");
  expect([...container.querySelectorAll(".status-banner button")].map((b) => b.textContent)).toEqual(["banner.dismiss"]);

  act(() => bannerButton("banner.dismiss").click());
  expect(bannerLine()).toEndWith("blocked 2");
  reportQuarantine(["push-refused"], 2);
  expect(bannerLine()).toEndWith("blocked 2");

  reportQuarantine(["pull"], 2);
  expect(bannerLine()).toEndWith("quarantined 1");
  act(() => bannerButton("banner.dismiss").click());
  reportQuarantine([]);
  reportQuarantine(["pull"]);
  expect(bannerLine()).toEndWith("quarantined 1");

  act(() => bannerButton("banner.dismiss").click());
  expect(bannerLine()).toBeNull();
  reportQuarantine(["pull"], undefined, "another");
  expect(bannerLine()).toEndWith("quarantined 1");
});

test("the rail keeps a dot for a quarantined lot, over stuck lot facts", async () => {
  fakeUseDeck.setState({ dict: QUARANTINE_SENTENCES });
  reportQuarantine(["pull", "pull"], 4);
  expect(await mountRail()).toEqual(["quarantined 2"]);
});

test("an unreachable broker takes the rail dot over stuck lot facts", async () => {
  fakeUseDeck.setState({ dict: { ...FACT_SENTENCES, "banner.brokerDown": "down" }, brokerStatus: { up: false, since: 0, lastError: null } });
  reportFacts({ lot_blocked_facts: 4 });
  expect(await mountRail()).toEqual(["down"]);
});
