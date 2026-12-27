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
      const status = typeof rec.status === "string" && rec.status.trim() ? rec.status.trim() : undefined;
      const summary =
        typeof rec.summary === "string" && rec.summary.trim() ? rec.summary.trim() : undefined;
      return {
        ...(typeof rec.taskId === "string" && rec.taskId.trim() ? { taskId: rec.taskId.trim() } : {}),
        ...(status ? { status } : {}),
        ...(summary ? { summary } : {}),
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
