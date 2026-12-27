import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { extractMessagesFromEvents } from "../../../../event-parser.ts";
import { EVENT_PAGE_SIZE } from "../../../companion/index.ts";
import { buildSelfNotice } from "../../models/lead-prompts.ts";
import type { CopilotProposal } from "../../models/types.ts";

type History = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>;
type LeadTurnResult =
  | { kind: "queued" | "cancelled" | "dispatched" | "unmatched" | "empty" }
  | { kind: "active"; sequence: number }
  | { kind: "terminal"; failed: boolean; lastAssistantText?: string; errorMessage?: string };

// Never use the latest assistant message in the thread as evidence of completion.
// A direct receipt identifies the request by seq. A queued left turn needs
// an origin or row receipt and the exact input within the dispatch window.
export async function recoverLeadTurn(
  bb: BbPluginApi,
  threadId: string,
  proposal: CopilotProposal,
  idle = false,
): Promise<LeadTurnResult> {
  const { queuedMessageId, leftTurn, prompt } = proposal;
  const { threads } = bb.sdk;
  const canList = typeof threads.queuedMessages?.list === "function";
  if (queuedMessageId && canList) {
    const rows = await threads.queuedMessages.list({ threadId });
    if (rows.some(row => row.id === queuedMessageId)) return { kind: "queued" };
  }

  // Self completes on dispatch, not on the companion's reply. Match the exact
  // proposal-specific notice even if the user's locale changed since confirmation.
  const notices = proposal.route === "self"
    ? [buildSelfNotice(proposal, "en"), buildSelfNotice(proposal, "ru")]
    : undefined;
  const sequence = leftTurn?.messageSequence;
  const afterSeq = sequence !== undefined ? sequence - 1 : leftTurn?.afterSeq;
  const history: History = [];
  let beforeSeq: number | undefined;
  for (;;) {
    const page: History = await threads.events.list({
      threadId, order: "desc", beforeSeq, afterSeq, limit: EVENT_PAGE_SIZE,
      types: notices
        ? ["client/turn/requested"]
        : ["client/turn/requested", "turn/input/accepted", "item/completed", "turn/completed", "client/turn/rejected"],
    });
    for (const row of page) {
      if (afterSeq !== undefined && row.seq <= afterSeq) continue;
      if (notices) {
        if (row.type !== "client/turn/requested") continue;
        if (row.data.originPluginId && row.data.originPluginId !== bb.pluginId) continue;
        if (notices.includes(extractMessagesFromEvents([row], 1)[0]?.text ?? "")) return { kind: "dispatched" };
        continue;
      }
      if (row.type !== "item/completed" || row.data.item.type === "agentMessage") history.push(row);
    }
    const oldest: number | undefined = page.at(-1)?.seq;
    if (page.length < EVENT_PAGE_SIZE || oldest === undefined || (afterSeq !== undefined && oldest <= afterSeq + 1)) break;
    if (beforeSeq !== undefined && oldest >= beforeSeq) throw new Error("Non-advancing event cursor");
    beforeSeq = oldest;
  }
  history.reverse();
  const requests = history.filter(row => row.type === "client/turn/requested");
  const request = requests.find(row => {
    if (row.data.originPluginId && row.data.originPluginId !== bb.pluginId) return false;
    if (sequence !== undefined) return row.seq === sequence;
    if (proposal.route === "new-thread") {
      // The spawn owns only the first request in its dedicated thread. A later
      // tell can repeat the prompt and even carry this plugin's origin ID.
      if (row !== requests[0] || row.data.source === "tell") return false;
      if (row.data.source === "spawn" && row.data.originPluginId === bb.pluginId) return true;
    } else {
      // A removed queue row can mean cancellation. A subsequent manual tell,
      // even with identical text, is not evidence that the plugin dispatched it.
      if (row.data.source === "spawn") return false;
      // BB reports dispatch per queue row, but mixed groups have no common
      // origin. Only the matching row's receipt permits an originless group.
      const confirmedGroup = proposal.dispatchedMessageId && row.data.inputGroups?.length;
      if (row.data.originPluginId !== bb.pluginId && !confirmedGroup) return false;
      if (!leftTurn && row.createdAt < proposal.createdAt) return false;
    }
    // BB flattens a grouped dispatch into input. Only compare complete groups;
    // a substring or a concatenation spanning two rows is not our message.
    const groups = row.data.inputGroups?.length ? row.data.inputGroups : [row.data.input];
    return prompt && groups.some(input =>
      extractMessagesFromEvents([{ type: row.type, data: { input } }], 1)[0]?.text === prompt.trim(),
    );
  });
  if (!request) {
    if (queuedMessageId) return { kind: canList ? "cancelled" : "queued" };
    return { kind: history.length ? "unmatched" : "empty" };
  }

  if (proposal.dispatchedMessageId && !request.data.originPluginId && request.data.inputGroups?.length) {
    bb.log.debug(`[copilot.lead] grouped-dispatch-recovered proposalId=${proposal.id} seq=${request.seq}`);
  }
  const following = history.slice(history.indexOf(request) + 1);
  const requestId = request.data.requestId;
  const accepted = following.find(row => requestId && row.type === "turn/input/accepted" && row.data.clientRequestId === requestId);
  const scope = accepted?.scope ?? request.scope;
  const turnId = scope?.kind === "turn" ? scope.turnId : undefined;
  let lastAssistantText: string | undefined;
  let movedOn = false;
  for (const row of following) {
    if (row.type === "client/turn/rejected" && row.data.requestId === requestId) {
      return { kind: "terminal", failed: true, errorMessage: row.data.message };
    }
    if (row.type === "client/turn/requested") {
      movedOn = true;
      if (!turnId) break;
    }
    if (turnId && (row.scope?.kind !== "turn" || row.scope.turnId !== turnId)) continue;
    if (row.type === "item/completed" && row.data.item.type === "agentMessage") {
      lastAssistantText = row.data.item.text;
    }
    if (row.type === "turn/completed") {
      const failed = row.data.status !== "completed";
      return {
        kind: "terminal", failed, lastAssistantText,
        errorMessage: failed ? row.data.error?.message || row.data.status : undefined,
      };
    }
  }
  // Older providers expose an agentMessage and thread status but no turn/completed.
  if (lastAssistantText && (movedOn || idle || (await threads.get({ threadId })).status === "idle")) {
    return { kind: "terminal", failed: false, lastAssistantText };
  }
  return { kind: "active", sequence: request.seq };
}
