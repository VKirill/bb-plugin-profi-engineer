import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const AIF_CHAT_PLUGIN_ID = "aif-chat";
const AVAILABILITY_TTL_MS = 15_000;

const handoffLaunchPlanOutputSchema = z
  .object({
    threadId: z.string(),
    taskId: z.string(),
    status: z.string(),
    queuedCount: z.number().optional(),
  })
  .passthrough();

export interface LaunchPlanInput {
  threadId: string;
  planPath: string;
  planTitle?: string;
}

export interface LaunchPlanResult {
  threadId: string;
  taskId: string;
  status: string;
}

export interface HandoffStatusResult {
  taskId?: string;
  status?: string;
  summary?: string;
  pauseReason?: string;
  retryAfter?: string;
  manualReviewRequired?: boolean;
  manualReviewReason?: string;
  revision?: number;
  paused?: boolean;
}

export interface AifChatGateway {
  isAvailable(opts?: { bypassCache?: boolean }): Promise<boolean>;
  getCachedAvailability(): boolean;
  launchPlan(input: LaunchPlanInput): Promise<LaunchPlanResult>;
  getHandoffStatus(threadId: string): Promise<HandoffStatusResult | null>;
  getHandoffOriginLink(threadId: string): Promise<Record<string, unknown> | null>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractPluginEntries(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) {
    return raw.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
  }
  const rec = asRecord(raw);
  if (rec && Array.isArray(rec.plugins)) {
    return rec.plugins
      .map(asRecord)
      .filter((item): item is Record<string, unknown> => item !== null);
  }
  return [];
}

function isAifChatRunningEntry(entry: Record<string, unknown>): boolean {
  if (entry.id !== AIF_CHAT_PLUGIN_ID) return false;
  if (entry.enabled === false) return false;
  if (typeof entry.status === "string") {
    return entry.status === "running";
  }
  return entry.enabled === true;
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function extractHandoffPauseDetails(rec: Record<string, unknown>): {
  pauseReason?: string;
  retryAfter?: string;
  manualReviewRequired?: boolean;
  manualReviewReason?: string;
} {
  const parts: string[] = [];
  let retryAfter: string | undefined;
  let manualReviewReason: string | undefined;

  const block = asRecord(rec.block);
  if (block) {
    retryAfter = asTrimmedString(block.retryAfter);
    if (Array.isArray(block.gateBlockers)) {
      for (const item of block.gateBlockers) {
        const blocker = asRecord(item);
        const blockerSummary = asTrimmedString(blocker?.summary);
        if (blockerSummary) {
          parts.push(blockerSummary);
          break;
        }
      }
    }
    const blockedReason = asTrimmedString(block.blockedReason);
    if (blockedReason && !parts.some((p) => p.includes(blockedReason))) {
      parts.push(blockedReason);
    }
  }

  const manualReview = asRecord(rec.manualReview);
  const manualReviewRequired = manualReview?.required === true ? true : undefined;
  if (manualReviewRequired && manualReview) {
    if (!retryAfter) {
      retryAfter = asTrimmedString(manualReview.autoReworkAt);
    }
    if (Array.isArray(manualReview.blockingFindings)) {
      for (const item of manualReview.blockingFindings) {
        const finding = asRecord(item);
        const text = asTrimmedString(finding?.text);
        if (text) {
          parts.push(text);
          break;
        }
      }
    }
    manualReviewReason = asTrimmedString(manualReview.handoffReason);
  }

  if (parts.length === 0) {
    const questionText =
      asTrimmedString(rec.question) ??
      asTrimmedString(asRecord(rec.question)?.prompt) ??
      asTrimmedString(asRecord(rec.question)?.text);
    if (questionText) {
      parts.push(questionText);
    }
  }

  if (parts.length === 0) {
    const recentError = asTrimmedString(rec.recentError);
    if (recentError) {
      parts.push(recentError);
    }
  }

  const pauseReason =
    parts.length > 0
      ? (() => {
          const joined = parts.join(" — ").replace(/\s+/g, " ").trim();
          return joined.length > 600 ? `${joined.slice(0, 597).trimEnd()}...` : joined;
        })()
      : undefined;

  return {
    ...(pauseReason ? { pauseReason } : {}),
    ...(retryAfter ? { retryAfter } : {}),
    ...(manualReviewRequired ? { manualReviewRequired: true } : {}),
    ...(manualReviewReason ? { manualReviewReason } : {}),
  };
}

export function createAifChatGateway(bb: BbPluginApi): AifChatGateway {
  let cachedAvailable = false;
  let cacheExpiresAt = 0;

  const isAvailable = async (opts?: { bypassCache?: boolean }): Promise<boolean> => {
    const now = Date.now();
    if (!opts?.bypassCache && cacheExpiresAt > now) {
      return cachedAvailable;
    }

    const listFn = bb.sdk?.plugins?.list;
    if (typeof listFn !== "function") {
      cachedAvailable = false;
      cacheExpiresAt = now + AVAILABILITY_TTL_MS;
      return false;
    }

    try {
      const res = await listFn();
      const entries = extractPluginEntries(res);
      cachedAvailable = entries.some(isAifChatRunningEntry);
      cacheExpiresAt = Date.now() + AVAILABILITY_TTL_MS;
      return cachedAvailable;
    } catch {
      cachedAvailable = false;
      cacheExpiresAt = Date.now() + AVAILABILITY_TTL_MS;
      return false;
    }
  };

  const getCachedAvailability = (): boolean => cachedAvailable;

  const launchPlan = async (input: LaunchPlanInput): Promise<LaunchPlanResult> => {
    const res = await bb.sdk.plugins.callRpc({
      pluginId: AIF_CHAT_PLUGIN_ID,
      method: "handoffLaunchPlan",
      input: {
        threadId: input.threadId,
        planPath: input.planPath,
        ...(input.planTitle ? { planTitle: input.planTitle } : {}),
      },
      outputSchema: handoffLaunchPlanOutputSchema,
    });

    return {
      threadId: res.threadId,
      taskId: res.taskId,
      status: res.status,
    };
  };

  const getHandoffStatus = async (threadId: string): Promise<HandoffStatusResult | null> => {
    try {
      const res = await bb.sdk.plugins.callRpc({
        pluginId: AIF_CHAT_PLUGIN_ID,
        method: "handoffStatus",
        input: { threadId },
        outputSchema: z.unknown(),
      });
      const rec = asRecord(res);
      if (!rec) return null;
      const taskId = asTrimmedString(rec.taskId) ?? asTrimmedString(rec.id);
      const status = asTrimmedString(rec.status);
      const summary = asTrimmedString(rec.summary);
      const { pauseReason, retryAfter, manualReviewRequired, manualReviewReason } =
        extractHandoffPauseDetails(rec);
      const revision =
        typeof rec.revision === "number" && Number.isFinite(rec.revision) ? rec.revision : undefined;
      const paused = typeof rec.paused === "boolean" ? rec.paused : undefined;
      return {
        ...(taskId ? { taskId } : {}),
        ...(status ? { status } : {}),
        ...(summary ? { summary } : {}),
        ...(pauseReason ? { pauseReason } : {}),
        ...(retryAfter ? { retryAfter } : {}),
        ...(manualReviewRequired ? { manualReviewRequired: true } : {}),
        ...(manualReviewReason ? { manualReviewReason } : {}),
        ...(revision !== undefined ? { revision } : {}),
        ...(paused !== undefined ? { paused } : {}),
      };
    } catch {
      return null;
    }
  };

  const getHandoffOriginLink = async (threadId: string): Promise<Record<string, unknown> | null> => {
    try {
      const res = await bb.sdk.plugins.callRpc({
        pluginId: AIF_CHAT_PLUGIN_ID,
        method: "handoffOriginLink",
        input: { threadId },
        outputSchema: z.unknown(),
      });
      return asRecord(res);
    } catch {
      return null;
    }
  };

  return {
    isAvailable,
    getCachedAvailability,
    launchPlan,
    getHandoffStatus,
    getHandoffOriginLink,
  };
}
