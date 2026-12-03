import { describe, expect, test } from "bun:test";
import { createLotProposals } from "../desktop/src/main/lot-resolution-proposals.ts";
import { createLotDrafts, lotBranchKey, type LotDraftChoice, type LotHeldResolutions } from "../desktop/src/renderer/src/lot-resolution-drafts.ts";
import { lotConflictModel, type LotConflictBranchView, type LotConflictModel } from "../desktop/src/shared/roadmap-lot-conflict.ts";
import type { LotComposeResult, LotResolutionChoice, LotResolveResult } from "../desktop/src/shared/types.ts";

const ID = "conflict-0001";

function model(over: { id?: string; revision?: number; facts_seq?: number; branches?: string[] } = {}): LotConflictModel {
  return lotConflictModel(
    {
      conflict_id: over.id ?? ID,
      project_key: "github.com/vocsap/demo",
      revision: over.revision ?? 2,
      lot_ids: [],
      card_ids: [],
      reasons: ["waves"],
      state: "open",
      merged_into: null,
      resolution_id: null,
      bases: [],
      branches: (over.branches ?? ["mutation-a", "mutation-b"]).map((mutation_id) => ({
        kind: "mutation" as const,
        replica_id: "replica-0001",
        mutation_id,
        proposal: "replayed" as const,
        lots: [],
      })),
      unreadable: 0,
      current: [],
      default_queue_rev: 1,
    },
    { kind: "read", effects: { facts_seq: over.facts_seq ?? 12, unreadable: 0, executions_total: 0, executions: [] } },
  );
}

const composed = (preview = "preview-1", seen = { revision: 2, facts_seq: 12 }): LotComposeResult => ({
  ok: true,
  preview,
  resolution_id: "resolution-0001",
  seen,
  writes: [],
  restored: [],
});

const RESOLVED: LotResolveResult = { ok: true, outcome: "resolved", replayed: false };
const NO_ANSWER: LotResolveResult = { ok: false, code: "no_answer" };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function world() {
  const composes: [string, LotResolutionChoice][] = [];
  const signs: string[] = [];
  const reports: string[] = [];
  const answers = {
    compose: async (): Promise<LotComposeResult> => composed(),
    sign: async (): Promise<LotResolveResult> => RESOLVED,
  };
  const store = createLotDrafts({
    compose: (id, choice) => {
      composes.push([id, choice]);
      return answers.compose();
    },
    sign: (preview) => {
      signs.push(preview);
      return answers.sign();
    },
    report: (message) => reports.push(message),
  });
  const draft = (id = ID) => store.getState().drafts[id];
  const adopt = (mutation: string, shown = model()): LotDraftChoice => ({
    kind: "adopt",
    branch: lotBranchKey(shown.branches.find((b) => b.kind === "mutation" && b.mutation_id === mutation)!),
  });
  const ready = async (): Promise<void> => {
    store.getState().choose(ID, { kind: "keep" });
    await store.getState().compose(model());
  };
  return { store, composes, signs, reports, answers, draft, adopt, ready };
}

describe("composing a draft", () => {
  test("the branch chosen is composed at the index its identity has in the conflict shown", async () => {
    const w = world();
    w.store.getState().choose(ID, w.adopt("mutation-b"));
    expect(await w.store.getState().compose(model({ branches: ["mutation-c", "mutation-a", "mutation-b"] }))).toBe("done");
    expect(w.composes).toEqual([[ID, { kind: "adopt", branch: 2 }]]);
    expect(w.draft()!.composed?.preview).toBe("preview-1");
  });

  test("a branch no longer in the conflict is told and nothing is composed", async () => {
    const w = world();
    w.store.getState().choose(ID, w.adopt("mutation-b"));
    await w.store.getState().compose(model({ branches: ["mutation-a"] }));
    expect([w.composes, w.draft()!.result]).toEqual([[], { ok: false, code: "branch_gone" }]);
  });

  test.each([
    ["another revision", { revision: 3, facts_seq: 12 }],
    ["other facts", { revision: 2, facts_seq: 13 }],
  ])("a composition made from %s than shown is not kept and asks for a reread", async (_what, seen) => {
    const w = world();
    w.answers.compose = async () => composed("preview-1", seen);
    w.store.getState().choose(ID, { kind: "keep" });
    expect(await w.store.getState().compose(model())).toBe("reread");
    expect([w.draft()!.composed, w.draft()!.result]).toEqual([null, { ok: false, code: "moved_since_read" }]);
  });

  test("a conflict that moved drops the composition and keeps the choice", async () => {
    const w = world();
    await w.ready();
    w.store.getState().observe(model());
    expect(w.draft()!.composed).not.toBeNull();
    w.store.getState().observe(model({ facts_seq: 13 }));
    expect([w.draft()!.composed, w.draft()!.choice]).toEqual([null, { kind: "keep" }]);
  });

  test("the late composition of an abandoned choice is dropped", async () => {
    const w = world();
    const slow = deferred<LotComposeResult>();
    w.answers.compose = () => slow.promise;
    w.store.getState().choose(ID, { kind: "keep" });
    const pending = w.store.getState().compose(model());
    w.store.getState().choose(ID, w.adopt("mutation-a"));
    slow.resolve(composed());
    await pending;
    expect([w.draft()!.composed, w.draft()!.busy]).toEqual([null, null]);
  });

  test("each conflict keeps its own draft", async () => {
    const w = world();
    await w.ready();
    w.store.getState().choose("conflict-0002", { kind: "keep" });
    expect([w.draft()!.composed?.preview, w.draft("conflict-0002")!.composed]).toEqual(["preview-1", null]);
  });

  test("a composition that cannot be asked is traced in constant words and keeps what it threw", async () => {
    const w = world();
    const thrown = new Error("broker words");
    w.answers.compose = async () => {
      throw thrown;
    };
    await w.ready();
    expect([w.reports, w.draft()!.result]).toEqual([["a lot resolution could not be composed"], { ok: false, code: "rejected", error: thrown }]);
  });
});

describe("signing a draft", () => {
  test("the preview alone is signed, once, and no choice changes while it is out", async () => {
    const w = world();
    const slow = deferred<LotResolveResult>();
    w.answers.sign = () => slow.promise;
    await w.ready();
    const first = w.store.getState().sign(ID);
    const second = w.store.getState().sign(ID);
    w.store.getState().choose(ID, w.adopt("mutation-a"));
    slow.resolve(RESOLVED);
    await Promise.all([first, second]);
    expect(w.signs).toEqual(["preview-1"]);
    expect(w.draft()).toEqual({ choice: { kind: "keep" }, composed: null, busy: null, unanswered: false, sent: null, result: RESOLVED });
  });

  test("a send without answer is sent again as it was, without composing, even once the conflict moved", async () => {
    const w = world();
    w.answers.sign = async () => NO_ANSWER;
    await w.ready();
    await w.store.getState().sign(ID);
    w.store.getState().observe(model({ revision: 3 }));
    expect([w.draft()!.unanswered, w.draft()!.composed?.preview]).toEqual([true, "preview-1"]);
    w.answers.sign = async () => RESOLVED;
    await w.store.getState().sign(ID);
    expect([w.signs, w.composes.length, w.draft()!.unanswered]).toEqual([["preview-1", "preview-1"], 1, false]);
  });

  test.each<[string, LotResolveResult, boolean, boolean]>([
    ["the preview is gone", { ok: false, code: "preview_unknown" }, true, false],
    ["main could not compose it again", { ok: false, code: "composition", refusal: { code: "read_moved" } }, true, true],
    ["main failed", { ok: false, code: "failed" }, true, true],
    ["the broker refused it", { ok: false, code: "lot_resolution_pending" }, false, false],
    ["the broker has no such route", { ok: false, code: "unsupported" }, false, false],
    ["the broker refused it under no known code", { ok: false, code: "refused", status: 403 }, false, false],
  ])("when %s on a resend, what is still out and what can be resent are told apart", async (_what, second, unanswered, held) => {
    const w = world();
    w.answers.sign = async () => NO_ANSWER;
    await w.ready();
    await w.store.getState().sign(ID);
    w.answers.sign = async () => second;
    await w.store.getState().sign(ID);
    expect([w.draft()!.unanswered, w.draft()!.composed !== null, w.draft()!.result]).toEqual([unanswered, held, second]);
  });

  test.each<[string, LotResolveResult, "reread" | "done"]>([
    ["resolved", RESOLVED, "reread"],
    ["stale on the principal", { ok: false, code: "lot_resolution_stale" }, "reread"],
    ["a conflict that changed", { ok: false, code: "lot_conflict_stale" }, "reread"],
    ["a conflict merged away", { ok: false, code: "lot_conflict_merged" }, "reread"],
    ["a reading main found moved", { ok: false, code: "composition", refusal: { code: "read_moved" } }, "reread"],
    ["blocked", { ok: false, code: "lot_resolution_blocked" }, "done"],
    ["unanswered", NO_ANSWER, "done"],
  ])("an answer %s says whether the conflict is to be read again", async (_what, answer, said) => {
    const w = world();
    w.answers.sign = async () => answer;
    await w.ready();
    expect(await w.store.getState().sign(ID)).toBe(said);
  });

  describe("a decision this broker recorded for its principal", () => {
    const line = (resolution_id: string, state: "pending" | "refused" = "pending"): LotHeldResolutions => [{ resolution_id, state }];
    const OWN = line("resolution-0001");
    const OTHER = line("resolution-0002");
    const OLDER = line("resolution-0000", "refused");
    async function recorded(shown: LotHeldResolutions = OLDER) {
      const w = world();
      w.answers.sign = async () => ({ ok: true, outcome: "pending", replayed: false });
      await w.ready();
      await w.store.getState().sign(ID, shown);
      const follow = (held: LotHeldResolutions, whole = true): (string | null)[] => [
        w.store.getState().follow(ID, held, whole),
        w.draft()!.sent?.phase ?? null,
      ];
      return { w, follow };
    }
    const waits = ["done", "unreported"];
    const forgotten = ["done", null];

    test("waits for the status to name it, and the lines held at the send or none settle nothing before", async () => {
      const { w, follow } = await recorded();
      expect(w.draft()!.sent).toMatchObject({ resolution_id: "resolution-0001", phase: "unreported" });
      expect([follow([]), follow(OLDER)]).toEqual([waits, waits]);
    });

    test.each<[string, LotHeldResolutions, LotHeldResolutions]>([
      ["over no line, another decision", [], OTHER],
      ["over an older line, another decision", OLDER, OTHER],
      ["over an older line, that line in another state", OLDER, line("resolution-0000")],
    ])("gives way to a later reading: %s", async (_what, shown, later) => {
      const { follow } = await recorded(shown);
      expect([follow(later, false), follow(later)]).toEqual([waits, forgotten]);
    });

    test("is released by the operator's reread on a whole status that does not name it", async () => {
      const { w, follow } = await recorded();
      w.store.getState().startOver(ID);
      expect([follow(OLDER, false), follow(OLDER), follow([])]).toEqual([waits, forgotten, forgotten]);
    });

    test("is kept through the operator's reread when the status then names it", async () => {
      const { w, follow } = await recorded();
      w.store.getState().startOver(ID);
      expect([follow(OWN), follow([])]).toEqual([["done", "reported"], ["reread", "settled"]]);
    });

    test("is settled once, when a whole status that named it holds nothing of the conflict", async () => {
      const { follow } = await recorded();
      expect([follow(OWN), follow([], false), follow([]), follow([])]).toEqual([
        ["done", "reported"],
        ["done", "reported"],
        ["reread", "settled"],
        ["done", "settled"],
      ]);
    });

    test("is forgotten once another decision takes its line", async () => {
      const { follow } = await recorded();
      expect([follow(OWN), follow(OTHER), follow([])]).toEqual([["done", "reported"], ["done", null], ["done", null]]);
    });

    test.each<[string, (w: ReturnType<typeof world>) => unknown]>([
      ["another choice", (w) => w.store.getState().choose(ID, w.adopt("mutation-a"))],
      ["another composition", (w) => w.store.getState().compose(model())],
    ])("is forgotten on %s", async (_what, gesture) => {
      const { w } = await recorded();
      await gesture(w);
      expect(w.draft()!.sent).toBeNull();
    });
  });

  test("a first send refused before leaving leaves nothing out", async () => {
    const w = world();
    w.answers.sign = async () => ({ ok: false, code: "preview_unknown" });
    await w.ready();
    await w.store.getState().sign(ID);
    expect([w.draft()!.unanswered, w.draft()!.composed]).toEqual([false, null]);
  });

  test("while a send is unanswered nothing else is chosen or composed, and the same preview is sent again", async () => {
    const w = world();
    w.answers.sign = async () => NO_ANSWER;
    await w.ready();
    await w.store.getState().sign(ID);
    w.store.getState().choose(ID, w.adopt("mutation-a"));
    w.answers.compose = async () => composed("preview-2");
    await w.store.getState().compose(model());
    await w.store.getState().sign(ID);
    expect([w.composes.length, w.signs, w.draft()!.choice]).toEqual([1, ["preview-1", "preview-1"], { kind: "keep" }]);
  });

  test("a reread of the operator keeps a send that can be sent again, and opens a fresh draft once it cannot", async () => {
    const w = world();
    w.answers.sign = async () => NO_ANSWER;
    await w.ready();
    await w.store.getState().sign(ID);
    w.store.getState().startOver(ID);
    expect([w.draft()!.unanswered, w.draft()!.composed?.preview]).toEqual([true, "preview-1"]);
    w.answers.sign = async () => ({ ok: false, code: "preview_unknown" });
    await w.store.getState().sign(ID);
    w.store.getState().choose(ID, w.adopt("mutation-a"));
    await w.store.getState().compose(model());
    expect([w.composes.length, w.draft()!.choice]).toEqual([1, { kind: "keep" }]);
    w.store.getState().startOver(ID);
    expect(w.draft()).toEqual({ choice: null, composed: null, busy: null, unanswered: false, sent: null, result: null });
  });

  test("a reread of the operator leaves a draft with nothing out as it is", async () => {
    const w = world();
    await w.ready();
    w.store.getState().startOver(ID);
    expect(w.draft()!.composed?.preview).toBe("preview-1");
  });

  test("a call that fails leaves the decision possibly out, traced in constant words", async () => {
    const w = world();
    const thrown = new Error("broker words");
    w.answers.sign = async () => {
      throw thrown;
    };
    await w.ready();
    await w.store.getState().sign(ID);
    expect(w.reports).toEqual(["a lot resolution could not be signed"]);
    expect([w.draft()!.unanswered, w.draft()!.composed?.preview, w.draft()!.busy]).toEqual([true, "preview-1", null]);
  });
});

test("every identity the drafts give a branch passes the deposit grammar of main", () => {
  const conflict = "00000000-0000-4000-8000-000000000001";
  const proposals = createLotProposals({
    project: () => "p",
    lastSync: () => ({
      projectKey: "p",
      event: { status: { mode: "local" }, conflicts: [], lot_list: { conflicts: [{ conflict_id: conflict, revision: 1 }], complete: true } },
    }),
    announce: () => undefined,
  });
  const fact: LotConflictBranchView = { kind: "fact", fingerprint: "ab".repeat(32), origin_broker_id: null };
  const results = [...model().branches, fact].map((branch) =>
    proposals.propose(conflict, { kind: "adopt", branch: lotBranchKey(branch) }, { revision: 1, facts_seq: null }),
  );
  expect(results.map((result) => result.ok)).toEqual([true, true, true]);
});
