import type { LeadBlockingRunSummary, StartCompanionResult } from "../models/types.ts";

export class LeadConflictBlockedError extends Error {
  readonly blockingRuns: LeadBlockingRunSummary[];

  constructor(blockingRuns: LeadBlockingRunSummary[]) {
    super("Action paused: active Lead run requires confirmation.");
    this.name = "LeadConflictBlockedError";
    this.blockingRuns = blockingRuns;
  }
}

export type PendingStartRetry<TComposerRequest = unknown> =
  | { kind: "chip"; prompt: string; fresh: boolean }
  | { kind: "native-composer"; request: TComposerRequest; mainDraftText: string }
  | { kind: "pull-latest"; prompt: string; mainDraftText: string };

export type PendingLeadConflictState<TComposerRequest = unknown> =
  | { action: "select"; targetThreadId: string; runs: LeadBlockingRunSummary[] }
  | { action: "archive"; targetThreadId: string; runs: LeadBlockingRunSummary[] }
  | {
      action: "reset";
      runs: LeadBlockingRunSummary[];
      retry?: PendingStartRetry<TComposerRequest>;
    };

export function isStartBlockedByLead(res: StartCompanionResult): boolean {
  return res.status === "blocked_by_lead" || !res.companionThreadId;
}

export interface HandleNativeComposerStartDeps<TComposerRequest> {
  request: TComposerRequest;
  mainDraftText: string;
  callStart: (leadConflictAction?: "stop-tracking") => Promise<StartCompanionResult>;
  onSuccess: (companionThreadId: string) => void;
  onBlocked: (conflict: {
    action: "reset";
    runs: LeadBlockingRunSummary[];
    retry: { kind: "native-composer"; request: TComposerRequest; mainDraftText: string };
  }) => void;
  onError: (message: string) => void;
}

/**
 * Coordinates native NewThreadComposer submission with Lead-conflict confirmation:
 * - On `blocked_by_lead`, records the full request (text + attachments + options)
 *   for 1-click confirmation and throws `LeadConflictBlockedError` so the host
 *   `NewThreadComposer` keeps the user's draft untouched in the input box.
 * - On normal errors, reports the message via `onError` and rethrows.
 */
export async function runNativeComposerStart<TComposerRequest>(
  deps: HandleNativeComposerStartDeps<TComposerRequest>,
  opts?: { leadConflictAction?: "stop-tracking" },
): Promise<boolean> {
  try {
    const res = await deps.callStart(opts?.leadConflictAction);
    if (isStartBlockedByLead(res)) {
      const runs = res.blockingRuns ?? [];
      deps.onBlocked({
        action: "reset",
        runs,
        retry: {
          kind: "native-composer",
          request: deps.request,
          mainDraftText: deps.mainDraftText,
        },
      });
      throw new LeadConflictBlockedError(runs);
    }
    deps.onSuccess(res.companionThreadId!);
    return true;
  } catch (err) {
    if (!(err instanceof LeadConflictBlockedError)) {
      deps.onError(err instanceof Error ? err.message : String(err));
    }
    throw err;
  }
}

export interface HandlePullLatestStartDeps {
  prompt: string;
  mainDraftText: string;
  callStart: (leadConflictAction?: "stop-tracking") => Promise<StartCompanionResult>;
  onSuccess: (companionThreadId: string) => void;
  onBlocked: (conflict: {
    action: "reset";
    runs: LeadBlockingRunSummary[];
    retry: { kind: "pull-latest"; prompt: string; mainDraftText: string };
  }) => void;
  onError: (message: string) => void;
}

export async function runPullLatestStart(
  deps: HandlePullLatestStartDeps,
  opts?: { leadConflictAction?: "stop-tracking" },
): Promise<boolean> {
  try {
    const res = await deps.callStart(opts?.leadConflictAction);
    if (isStartBlockedByLead(res)) {
      deps.onBlocked({
        action: "reset",
        runs: res.blockingRuns ?? [],
        retry: {
          kind: "pull-latest",
          prompt: deps.prompt,
          mainDraftText: deps.mainDraftText,
        },
      });
      return false;
    }
    deps.onSuccess(res.companionThreadId!);
    return true;
  } catch (err) {
    deps.onError(err instanceof Error ? err.message : String(err));
    return false;
  }
}
