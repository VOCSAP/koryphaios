import type { InboxBindingConfirmation } from "./peer-cache.ts";
import { DEFAULT_ROADMAP_LOT_ID, type RoadmapLotGrantResponse } from "./roadmap-lot.ts";
import type { DispatchRequest, DispatchRequestAddResponse } from "./types.ts";

export interface CompanionIdentity {
  host: string;
  peerId: string | null;
  groupId: string;
  instanceToken: string | null;
  inboxBinding: InboxBindingConfirmation | null;
  operatorId: string | null;
  projectKey: string;
  fromPeer: string;
}

export interface DispatchBrokerEndpoint {
  url: string;
  headers: Record<string, string>;
}

/** `ifNotFound` says what a 404 left undone. */
async function dispatchFetch<T>(
  endpoint: DispatchBrokerEndpoint,
  path: string,
  body: unknown,
  ifNotFound?: string
): Promise<T> {
  const response = await fetch(`${endpoint.url}${path}`, {
    method: "POST",
    headers: endpoint.headers,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const undone = response.status === 404 && ifNotFound ? `: ${ifNotFound}` : "";
    throw new Error(`Broker error (${path}): ${response.status} ${await response.text()}${undone}`);
  }
  return response.json() as Promise<T>;
}

/** Why a lot request answered with a code ran nothing; a code missing here is a refusal of the send. */
const LOT_NOTHING_RAN: Record<string, string> = {
  lot_closed: "the lot is closed",
  lot_execution_not_started: "the execution it was made to is closed",
  lot_execution_stale: "a new execution replaced the one it was made to",
  lot_execution_interrupted: "the execution is interrupted until the operator resumes it",
  lot_execution_concurrent: "the lot also ran on another broker and the operator has not confirmed the branch",
  lot_quarantined: "the lot holds one execution under two origins and takes no new work",
  lot_executions_full: "the lot holds as many executions as one lot may, the work goes on in a new lot",
};

export function renderDispatchOutcome(request: DispatchRequest): string {
  if (request.status !== "done" || !request.outcome) {
    if (request.lot_id !== undefined) {
      return `Wave of lot ${request.lot_id} requested (id ${request.id}): no Deck answered within the wait. The request stays PARKED broker-side while the lot's execution runs, and only the Deck window holding that lot can run it: a Deck without lot requests never sees it. Do not assume it ran.`;
    }
    return `Dispatch requested (id ${request.id}): the Deck had not answered within the wait. The request is PARKED broker-side, not lost: the Deck runs it and announces the outcome on this channel. Do not assume it ran.`;
  }
  const { cards, note } = request.outcome;
  if (cards.length === 0 && request.lot_id !== undefined && note.startsWith("lot_")) {
    return `Nothing ran for lot ${request.lot_id}: ${LOT_NOTHING_RAN[note] ?? "the broker refused it"} (${note}). No card was sent and no tile was touched.`;
  }
  if (cards.length === 0) {
    return `Dispatch ran, and dispatched NOTHING${note ? `: ${note}` : "."} Nothing in the queue was eligible, so no tile was touched.`;
  }
  const lines = cards.map((card) => {
    const parts = [`  - [${card.id.slice(0, 8)}] ${card.kind}: ${card.title}`];
    parts.push(`    hit: ${card.matched.length > 0 ? card.matched.join(", ") : "(none)"}`);
    if (card.missing.length > 0) parts.push(`    NOT hit: ${card.missing.join(", ")}`);
    if (card.ambiguous.length > 0) {
      parts.push(`    refused as ambiguous (several live tiles share the id): ${card.ambiguous.join(", ")}`);
    }
    const refused = card.refused ?? [];
    if (refused.length > 0) {
      parts.push(`    refused: ${refused.map(({ peerId, reason }) => `${peerId} (${reason})`).join(", ")}`);
    }
    const pending = card.pending ?? [];
    if (pending.length > 0) parts.push(`    pending: ${pending.join(", ")}`);
    return parts.join("\n");
  });
  return `Dispatch ran. ${cards.length} card(s) dispatched:\n${lines.join("\n")}${note ? `\n${note}` : ""}`;
}

async function answerTool(name: string, run: () => Promise<string>) {
  try {
    return {
      content: [{ type: "text" as const, text: await run() }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text" as const, text: `${name} failed: ${message}` }],
      isError: true,
    };
  }
}

export async function handleRoadmapDispatch(
  identity: CompanionIdentity,
  endpoint: DispatchBrokerEndpoint,
  args: Record<string, unknown> = {}
) {
  return answerTool("roadmap_dispatch", async () => {
    const asked = args.lot_id;
    if (asked !== undefined && (typeof asked !== "string" || !asked)) {
      throw new Error("lot_id must be a lot id: nothing was requested");
    }
    const lotId = asked === DEFAULT_ROADMAP_LOT_ID ? undefined : asked;
    const proof = identity.instanceToken ? { instance_token: identity.instanceToken } : {};
    const { request } =
      lotId === undefined
        ? await dispatchFetch<DispatchRequestAddResponse>(endpoint, "/dispatch-request/add", {
            project_key: identity.projectKey,
            by: identity.fromPeer,
            wait_sec: 25,
            ...proof,
          })
        : await dispatchFetch<DispatchRequestAddResponse>(
            endpoint,
            "/dispatch-request/add-lot",
            { lot_id: lotId, wait_sec: 25, ...proof },
            "nothing was requested"
          );
    return renderDispatchOutcome(request);
  });
}

/** Names no project: the broker reads it from the registration of the token. */
export async function handleRoadmapLotGrant(
  identity: CompanionIdentity,
  endpoint: DispatchBrokerEndpoint,
  args: Record<string, unknown> = {}
) {
  return answerTool("roadmap_lot_grant", async () => {
    const { lot_id: lotId, peer_id: peerId } = args;
    if (typeof lotId !== "string" || !lotId || typeof peerId !== "string" || !peerId) {
      throw new Error("lot_id and peer_id are required: nothing was granted");
    }
    if (!identity.instanceToken) throw new Error("this tile has no peer identity to prove: nothing was granted");
    const granted = await dispatchFetch<RoadmapLotGrantResponse>(endpoint, "/roadmap/lot/execution/grant", {
      lot_id: lotId,
      to_peer_id: peerId,
      by: identity.fromPeer,
      instance_token: identity.instanceToken,
    });
    return `'${granted.peer_id}' may claim cards of lot ${granted.lot_id} while execution ${granted.epoch} runs.`;
  });
}
