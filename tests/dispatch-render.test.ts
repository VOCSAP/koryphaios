import { test, expect } from "bun:test";
import { renderDispatchOutcome } from "../shared/roadmap-dispatch.ts";
import type { DispatchRequest } from "../shared/types.ts";

function request(outcome: DispatchRequest["outcome"]): DispatchRequest {
  return {
    id: "request-1",
    project_key: "project",
    from_peer: "lead",
    status: "done",
    created_at: "2026-09-30T00:00:00.000Z",
    resolved_at: "2026-09-30T00:00:01.000Z",
    outcome,
  };
}

test("dispatch rendering keeps refused and pending targets outside the hit line", () => {
  const text = renderDispatchOutcome(request({
    cards: [{
      id: "card-1",
      title: "Clear the team",
      kind: "directive",
      matched: ["written"],
      missing: [],
      ambiguous: [],
      refused: [{ peerId: "modal", reason: "refused-modal" }],
      pending: ["slow"],
    }],
    note: "1 card dispatched",
  }));

  expect(text.split("\n").find((line) => line.trim().startsWith("hit:"))).toBe("    hit: written");
  expect(text).toContain("refused: modal (refused-modal)");
  expect(text).toContain("pending: slow");
});

test("a parked request for a lot promises no run from a Deck that does not hold it", () => {
  const parked = { ...request(null), status: "pending" as const, resolved_at: null };

  const named = renderDispatchOutcome({ ...parked, lot_id: "lot-7" });

  expect(named).toContain("lot lot-7");
  expect(named).toContain("only the Deck window holding that lot can run it");
  expect(named).toContain("Do not assume it ran");
  expect(named).not.toContain("the Deck runs it and announces");
  expect(renderDispatchOutcome(parked)).toContain("the Deck runs it and announces");
});

test("a lot request answered with a lot code says that nothing ran and why", () => {
  for (const [code, why] of [
    ["lot_closed", "the lot is closed"],
    ["lot_execution_not_started", "the execution it was made to is closed"],
    ["lot_execution_stale", "a new execution replaced the one it was made to"],
    ["lot_execution_interrupted", "the execution is interrupted until the operator resumes it"],
    ["lot_execution_concurrent", "the lot also ran on another broker and the operator has not confirmed the branch"],
    ["lot_quarantined", "the lot holds one execution under two origins and takes no new work"],
    ["lot_executions_full", "the lot holds as many executions as one lot may, the work goes on in a new lot"],
    ["lot_execution_held", "the broker refused it"],
  ] as const) {
    const text = renderDispatchOutcome({ ...request({ cards: [], note: code }), lot_id: "lot-7" });

    expect(text).toContain("Nothing ran for lot lot-7");
    expect(text).toContain(`${why} (${code})`);
    expect(text).not.toContain("Dispatch ran");
    expect(text).not.toContain("Nothing in the queue was eligible");
  }

  for (const other of [
    request({ cards: [], note: "lot_closed" }),
    { ...request({ cards: [], note: "the head wave holds no card" }), lot_id: "lot-7" },
  ]) {
    expect(renderDispatchOutcome(other)).toContain("Dispatch ran, and dispatched NOTHING");
  }
});

test("dispatch rendering treats omitted supplemental outcomes as empty", () => {
  const text = renderDispatchOutcome(request({
    cards: [{
      id: "card-1",
      title: "Clear the team",
      kind: "directive",
      matched: [],
      missing: [],
      ambiguous: [],
    }],
    note: "1 card dispatched",
  }));

  expect(text).toContain("hit: (none)");
  expect(text).not.toContain("refused:");
  expect(text).not.toContain("pending:");
});
