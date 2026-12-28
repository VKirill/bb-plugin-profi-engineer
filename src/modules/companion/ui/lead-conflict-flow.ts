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

export interface StarterComposerDraftLike {
  readonly text: string;
  readonly mentions: readonly unknown[];
  readonly attachments?: readonly unknown[];
}

interface NormalizedMentionKey {
  start: number;
  end: number;
  signature: string;
}

interface NormalizedAttachmentKey {
  type: "localImage" | "localFile";
  path: string;
  hostId: string | null;
  sourceProjectId: string | null;
  name: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function positiveNumOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function serializeMentionResource(
  kind: unknown,
  label: unknown,
  fields: Record<string, unknown>,
  fromComposerDraft: boolean,
): string | null {
  if (typeof kind !== "string" || typeof label !== "string") return null;
  switch (kind) {
    case "thread":
      return typeof fields.threadId === "string"
        ? JSON.stringify(["thread", label, fields.threadId, strOrNull(fields.projectId)])
        : null;
    case "project":
      return typeof fields.projectId === "string"
        ? JSON.stringify(["project", label, fields.projectId])
        : null;
    case "section":
      return typeof fields.sectionId === "string"
        ? JSON.stringify(["section", label, fields.sectionId])
        : null;
    case "path":
      return typeof fields.path === "string" &&
        typeof fields.source === "string" &&
        typeof fields.entryKind === "string"
        ? JSON.stringify(["path", label, fields.path, fields.source, fields.entryKind])
        : null;
    case "command":
      return typeof fields.trigger === "string" &&
        typeof fields.name === "string" &&
        typeof fields.source === "string" &&
        typeof fields.origin === "string"
        ? JSON.stringify([
            "command",
            label,
            fields.trigger,
            fields.name,
            fields.source,
            fields.origin,
            strOrNull(fields.argumentHint),
          ])
        : null;
    case "attachment":
      return typeof fields.path === "string"
        ? JSON.stringify(["attachment", label, fields.path])
        : null;
    case "plugin": {
      if (typeof fields.pluginId !== "string") return null;
      const itemId = fromComposerDraft
        ? typeof fields.provider === "string" && typeof fields.id === "string"
          ? `${fields.provider}:${fields.id}`
          : null
        : typeof fields.itemId === "string"
          ? fields.itemId
          : null;
      return itemId !== null ? JSON.stringify(["plugin", label, fields.pluginId, itemId]) : null;
    }
    default:
      return null;
  }
}

function normalizeAttachmentKey(raw: unknown): NormalizedAttachmentKey | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.path !== "string") return null;
  if (rec.type === "localImage") {
    return {
      type: "localImage",
      path: rec.path,
      hostId: strOrNull(rec.hostId),
      sourceProjectId: strOrNull(rec.sourceProjectId),
      name: null,
      mimeType: null,
      sizeBytes: null,
    };
  }
  if (rec.type === "localFile") {
    return {
      type: "localFile",
      path: rec.path,
      hostId: strOrNull(rec.hostId),
      sourceProjectId: strOrNull(rec.sourceProjectId),
      name: strOrNull(rec.name),
      mimeType: strOrNull(rec.mimeType),
      sizeBytes: positiveNumOrNull(rec.sizeBytes),
    };
  }
  return null;
}

/**
 * Checks whether a starter composer's live draft (text, mentions, and attachments)
 * still matches the `NewThreadRequest.input` that was originally submitted before
 * the Lead conflict banner paused execution.
 *
 * Uses the same trimming, mention-rebasing, and attachment projection as BB's
 * `promptDraftToInput`, and fails closed (`false`) on unknown mention/input kinds
 * so user edits or unrecognized attachments are never accidentally cleared.
 */
export function doesDraftMatchSubmittedInput(
  draft: StarterComposerDraftLike,
  submittedInput: readonly unknown[],
): boolean {
  if (!Array.isArray(submittedInput) || submittedInput.length === 0) return false;

  const rawAttachments = Array.isArray(draft.attachments) ? draft.attachments : [];
  const draftAttachments: NormalizedAttachmentKey[] = [];
  const attachedPaths = new Set<string>();
  for (const item of rawAttachments) {
    const normalized = normalizeAttachmentKey(item);
    if (!normalized) return false;
    draftAttachments.push(normalized);
    attachedPaths.add(normalized.path);
  }

  const trimStartLength = draft.text.length - draft.text.trimStart().length;
  const trimEndIndex = draft.text.trimEnd().length;
  const draftTrimmedText = draft.text.slice(trimStartLength, trimEndIndex);

  const draftMentions: NormalizedMentionKey[] = [];
  if (draftTrimmedText.length > 0 && Array.isArray(draft.mentions)) {
    for (const rawMention of draft.mentions) {
      const m = asRecord(rawMention);
      if (!m || typeof m.from !== "number" || typeof m.to !== "number") return false;
      if (m.kind === "attachment" && typeof m.path === "string" && !attachedPaths.has(m.path)) {
        continue;
      }
      const visibleStart = Math.max(m.from, trimStartLength);
      const visibleEnd = Math.min(m.to, trimEndIndex);
      if (visibleStart >= visibleEnd) continue;
      const start = visibleStart - trimStartLength;
      const end = visibleEnd - trimStartLength;
      if (start < 0 || end <= start || end > draftTrimmedText.length) continue;
      const signature = serializeMentionResource(m.kind, m.label, m, true);
      if (!signature) return false;
      draftMentions.push({ start, end, signature });
    }
    draftMentions.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  const textSegments: string[] = [];
  const submittedMentions: NormalizedMentionKey[] = [];
  const submittedAttachments: NormalizedAttachmentKey[] = [];
  let textOffset = 0;

  for (const rawPart of submittedInput) {
    const part = asRecord(rawPart);
    if (!part || typeof part.type !== "string") return false;
    if (part.type === "text") {
      if (typeof part.text !== "string") return false;
      if (part.text.trim().length > 0) {
        if (textSegments.length > 0) textOffset += 2;
        const partMentions = Array.isArray(part.mentions) ? part.mentions : [];
        for (const rawMention of partMentions) {
          const m = asRecord(rawMention);
          const resource = m ? asRecord(m.resource) : null;
          if (!m || !resource || typeof m.start !== "number" || typeof m.end !== "number") {
            return false;
          }
          if (m.start < 0 || m.end <= m.start || m.end > part.text.length) continue;
          const signature = serializeMentionResource(
            resource.kind,
            resource.label,
            resource,
            false,
          );
          if (!signature) return false;
          submittedMentions.push({
            start: textOffset + m.start,
            end: textOffset + m.end,
            signature,
          });
        }
        textSegments.push(part.text);
        textOffset += part.text.length;
      }
      continue;
    }

    const normalized = normalizeAttachmentKey(part);
    if (!normalized) return false;
    submittedAttachments.push(normalized);
  }

  const submittedText = textSegments.join("\n\n");
  if (draftTrimmedText !== submittedText) return false;

  submittedMentions.sort((a, b) => a.start - b.start || a.end - b.end);
  if (draftMentions.length !== submittedMentions.length) return false;
  for (let i = 0; i < draftMentions.length; i += 1) {
    if (
      draftMentions[i].start !== submittedMentions[i].start ||
      draftMentions[i].end !== submittedMentions[i].end ||
      draftMentions[i].signature !== submittedMentions[i].signature
    ) {
      return false;
    }
  }

  if (draftAttachments.length !== submittedAttachments.length) return false;
  for (let i = 0; i < draftAttachments.length; i += 1) {
    const a = draftAttachments[i];
    const b = submittedAttachments[i];
    if (
      a.type !== b.type ||
      a.path !== b.path ||
      a.hostId !== b.hostId ||
      a.sourceProjectId !== b.sourceProjectId ||
      a.name !== b.name ||
      a.mimeType !== b.mimeType ||
      a.sizeBytes !== b.sizeBytes
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Atomically clears the starter composer (text, mentions, AND attachments) only if
 * its live draft still matches `submittedInput`. If the user edited the text,
 * mentions, or attachments while `LeadConflictBanner` was open, returns the current
 * snapshot untouched (no-op) so their new edits remain in the input box.
 */
export function clearStarterDraftIfUnchanged<TDraft extends StarterComposerDraftLike>(
  composer:
    | {
        replace(
          next: (
            current: TDraft,
          ) => TDraft | { text: string; mentions: readonly never[]; attachments: readonly never[] },
        ): void;
      }
    | null
    | undefined,
  submittedInput: readonly unknown[],
): boolean {
  if (!composer || typeof composer.replace !== "function") return false;
  let cleared = false;
  try {
    composer.replace((current) => {
      if (!doesDraftMatchSubmittedInput(current, submittedInput)) {
        return current;
      }
      cleared = true;
      return { text: "", mentions: [], attachments: [] };
    });
  } catch {
    return false;
  }
  return cleared;
}
