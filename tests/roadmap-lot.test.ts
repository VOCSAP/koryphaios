import { describe, expect, test } from "bun:test";
import {
  DEFAULT_ROADMAP_LOT_ID,
  ROADMAP_LOT_COLOR_COUNT,
  allocateLotColor,
  isNamedRoadmapLot,
  lotForRank,
  lotMembers,
  moveLotMembers,
  type RoadmapLotCard,
  readRoadmapLotEntries,
  closedLotExpired,
} from "../shared/roadmap-lot.ts";

function card(id: string, lot_id: string | null, queue: number | null = null): RoadmapLotCard {
  return { id, lot_id, queue };
}

describe("lot membership", () => {
  test("a lot cannot claim as free a card another lot holds, and nothing moves", () => {
    const cards = [card("free", null), card("held", "lot-a", 1)];
    const before = structuredClone(cards);

    const result = moveLotMembers(cards, { ids: ["free", "held"], from: null, to: "lot-b" });

    expect(result).toEqual({ ok: false, code: "lot_mismatch", card_id: "held" });
    expect(cards).toEqual(before);
  });

  test("a card that left the queue is still a member and is still not free", () => {
    const cards = [card("sent", "lot-a", null), card("queued", "lot-a", 1), card("other", "lot-b", 1)];

    expect(lotMembers(cards, "lot-a").map((c) => c.id)).toEqual(["sent", "queued"]);
    expect(moveLotMembers(cards, { ids: ["sent"], from: null, to: "lot-b" })).toEqual({
      ok: false,
      code: "lot_mismatch",
      card_id: "sent",
    });
  });

  test("a transfer naming its source changes the lot, drops the moved rank only, and keeps other fields", () => {
    const cards = [
      { ...card("moved", "lot-a", 1), title: "kept" },
      { ...card("stays", "lot-a", 2), title: "a" },
      { ...card("resident", "lot-b", 1), title: "b" },
    ];

    const result = moveLotMembers(cards, { ids: ["moved"], from: "lot-a", to: "lot-b" });

    expect(result).toEqual({
      ok: true,
      cards: [{ id: "moved", lot_id: "lot-b", queue: null, title: "kept" }, cards[1]!, cards[2]!],
    });
    expect(cards[0]!.lot_id).toBe("lot-a");
  });

  test("a move whose source is its destination is refused, so the rank survives", () => {
    const cards = [card("queued", "lot-a", 3)];

    expect(moveLotMembers(cards, { ids: ["queued"], from: "lot-a", to: "lot-a" })).toEqual({
      ok: false,
      code: "same_lot",
    });
  });

  test("an unknown card refuses the whole move", () => {
    const cards = [card("known", null)];

    expect(moveLotMembers(cards, { ids: ["known", "ghost"], from: null, to: "lot-a" })).toEqual({
      ok: false,
      code: "unknown_card",
      card_id: "ghost",
    });
  });
});

describe("lot colour", () => {
  const everySlot = Array.from({ length: ROADMAP_LOT_COLOR_COUNT }, (_, color) => ({ color }));

  test("the lowest unused slot is taken, whatever order the lots hold theirs in", () => {
    expect(allocateLotColor([{ color: 2 }, { color: 0 }])).toBe(1);
  });

  test("a lot without a colour occupies no slot", () => {
    const lots = everySlot.map((lot) => (lot.color === 3 ? { color: null } : lot));

    expect(allocateLotColor(lots)).toBe(3);
  });

  test("once every slot is taken the least used one is recycled", () => {
    expect(allocateLotColor([...everySlot, { color: 0 }])).toBe(1);
  });

  test.each([-1, ROADMAP_LOT_COLOR_COUNT, 1.5, Number.NaN])("a stored colour of %s is refused", (color) => {
    expect(() => allocateLotColor([{ color: 0 }, { color }])).toThrow(RangeError);
  });
});

describe("lot of a rank", () => {
  test("a ranked card outside every lot lands in the default one, an unranked card stays outside", () => {
    expect([lotForRank(null, 1), lotForRank(undefined, 1), lotForRank(null, null)]).toEqual([
      DEFAULT_ROADMAP_LOT_ID,
      DEFAULT_ROADMAP_LOT_ID,
      null,
    ]);
  });

  test("a card keeps the lot it has, ranked or not", () => {
    expect([lotForRank("lot-a", 2), lotForRank("lot-a", null)]).toEqual(["lot-a", "lot-a"]);
  });

  test("only a lot other than the default one is named", () => {
    expect([null, undefined, DEFAULT_ROADMAP_LOT_ID, "lot-a"].map(isNamedRoadmapLot)).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });
});

describe("lot entries of an export file", () => {
  const entry = (fields: Record<string, unknown> = {}) => ({
    id: "lot-a",
    name: "release",
    created_by: "deck",
    created_at: "2026-01-01T00:00:00.000Z",
    closed_at: null,
    color: 3,
    members: [
      { card: "abcdef12", rank: 1 },
      { card: "abcdef13", rank: null },
    ],
    ...fields,
  });

  test("a list is read field by field, a missing colour as none and a closed lot without one", () => {
    const open = entry({ color: undefined, extra: "dropped" });
    const closed = entry({ id: "lot-b", closed_at: "2026-01-02T00:00:00.000Z", color: 4, members: [] });

    expect(readRoadmapLotEntries([open, closed])).toEqual({
      lots: [
        { ...entry({ color: null }) },
        { ...entry({ id: "lot-b", closed_at: "2026-01-02T00:00:00.000Z", color: null, members: [] }) },
      ],
    });
  });

  test("a date is read in any readable form and kept as the ISO text of its instant", () => {
    // Every input names its offset: a form without one is read in the local zone.
    const written = entry({
      created_at: "2026-01-01T01:00:00+01:00",
      closed_at: "Fri, 02 Jan 2026 00:00:00 GMT (by hand)",
      color: null,
    });

    expect(readRoadmapLotEntries([written])).toEqual({
      lots: [entry({ created_at: "2026-01-01T00:00:00.000Z", closed_at: "2026-01-02T00:00:00.000Z", color: null })],
    });
  });

  test("an author is taken up to 128 characters, whole", () => {
    expect(readRoadmapLotEntries([entry({ created_by: "a".repeat(128) })])).toEqual({
      lots: [entry({ created_by: "a".repeat(128) })],
    });
  });

  test.each([
    ["a list that is no array", { lots: [] }],
    ["an author too long", [entry({ created_by: "a".repeat(129) })]],
    ["an entry that is no object", ["lot-a"]],
    ["the default lot", [entry({ id: "default" })]],
    ["an id outside the id shape", [entry({ id: "lot a" })]],
    ["an id too long", [entry({ id: "a".repeat(65) })]],
    ["an empty name", [entry({ name: "" })]],
    ["a name with outer blanks", [entry({ name: " release " })]],
    ["a name too long", [entry({ name: "n".repeat(121) })]],
    ["an author outside the author shape", [entry({ created_by: "someone@else" })]],
    ["an upper-case author", [entry({ created_by: "Deck" })]],
    ["no author", [entry({ created_by: undefined })]],
    ["a creation date that is no date", [entry({ created_at: "soon" })]],
    ["a closing date that is no date", [entry({ closed_at: "soon" })]],
    ["no closing field", [entry({ closed_at: undefined })]],
    ["a colour past the palette", [entry({ color: 8 })]],
    ["a negative colour", [entry({ color: -1 })]],
    ["a fractional colour", [entry({ color: 1.5 })]],
    ["a colour given as text", [entry({ color: "1" })]],
    ["members that are no array", [entry({ members: "abcdef12" })]],
    ["a member that is no object", [entry({ members: ["abcdef12"] })]],
    ["an empty card", [entry({ members: [{ card: "", rank: 1 }] })]],
    ["a rank of zero", [entry({ members: [{ card: "abcdef12", rank: 0 }] })]],
    ["a fractional rank", [entry({ members: [{ card: "abcdef12", rank: 1.5 }] })]],
    ["a rank given as text", [entry({ members: [{ card: "abcdef12", rank: "1" }] })]],
    ["a member without a rank field", [entry({ members: [{ card: "abcdef12" }] })]],
    ["a lot listed twice", [entry(), entry({ name: "again" })]],
  ])("%s refuses the whole list", (_name, raw) => {
    expect(readRoadmapLotEntries(raw)).toEqual({ error: expect.any(String) });
  });
});

describe("closed lot retention", () => {
  const closedAt = "2026-01-01T00:00:00.000Z";
  const after = (ms: number) => Date.parse(closedAt) + ms;
  const THIRTY_DAYS = 30 * 86_400_000;

  test.each([
    ["one millisecond past the retention", closedAt, after(THIRTY_DAYS + 1), true],
    ["exactly at the retention", closedAt, after(THIRTY_DAYS), false],
    ["closed a day ago", closedAt, after(86_400_000), false],
    ["closed in the future of the clock", closedAt, after(-1), false],
    ["an open lot", null, after(THIRTY_DAYS * 100), false],
    ["a date nobody can read", "soon", after(THIRTY_DAYS * 100), false],
    ["an empty date", "", after(THIRTY_DAYS * 100), false],
  ])("%s", (_name, closed, now, expired) => {
    expect(closedLotExpired(closed, now, 30)).toBe(expired);
  });
});
