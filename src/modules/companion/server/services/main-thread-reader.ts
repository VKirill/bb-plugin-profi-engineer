import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { extractMessagesFromEvents } from "../../../../event-parser.ts";
import {
  EVENT_PAGE_SIZE,
  MAX_EVENT_PAGES,
  type MainThreadContextInfo,
  type MainThreadReadResult,
} from "../../models/types.ts";

export interface ThreadSummaryInfo {
  id: string;
  title: string | null;
  projectId: string | null;
  sectionId: string | null;
  archivedAt: number | null;
  status: string | null;
  environmentId: string | null;
  lifecycleOwnerThreadId: string | null;
}

export interface MainThreadReader {
  readMainThreadContext(mainThreadId: string | null, limit: number): Promise<MainThreadReadResult>;
  resolveMainThreadContext(mainThreadId: string | null): Promise<MainThreadContextInfo>;
  resolveThreadSummary(threadId: string | null): Promise<ThreadSummaryInfo | null>;
  resolveProjectName(projectId: string | null): Promise<string | undefined>;
  resolveFallbackProjectId(requested: string | null): Promise<string>;
}

export function createMainThreadReader(bb: BbPluginApi): MainThreadReader {
  /**
   * Reads up to `limit` user/assistant messages from the linked main thread.
   * Fast path: 1 page (100 events). Automatically pages backward via `beforeSeq`
   * (up to MAX_EVENT_PAGES) only when tool events starve page 1 of text messages.
   */
  const readMainThreadContext = async (
    mainThreadId: string | null,
    limit: number,
  ): Promise<MainThreadReadResult> => {
    if (!mainThreadId) return { status: "no_thread", messages: [] };
    try {
      const [threadInfo, firstPageRaw] = await Promise.all([
        bb.sdk.threads.get({ threadId: mainThreadId }).catch(() => null),
        bb.sdk.threads.events.list({
          threadId: mainThreadId,
          limit: EVENT_PAGE_SIZE,
          order: "desc",
          types: ["client/turn/requested", "item/completed"],
        }),
      ]);

      const threadStatus =
        threadInfo && typeof (threadInfo as unknown as Record<string, unknown>).status === "string"
          ? String((threadInfo as unknown as Record<string, unknown>).status)
          : undefined;

      const allEventsDesc: unknown[] = [];
      let currentPage = Array.isArray(firstPageRaw) ? (firstPageRaw as unknown[]) : [];
      allEventsDesc.push(...currentPage);

      let msgs = extractMessagesFromEvents(allEventsDesc, limit);
      let pagesFetched = 1;
      let hasMoreEvents = currentPage.length >= EVENT_PAGE_SIZE;

      while (msgs.length < limit && hasMoreEvents && pagesFetched < MAX_EVENT_PAGES) {
        const lastEv = currentPage[currentPage.length - 1] as Record<string, unknown> | undefined;
        const seq = lastEv?.seq ?? lastEv?.sequence;
        if (typeof seq !== "number" && typeof seq !== "string") break;
        const nextPageRaw = await bb.sdk.threads.events.list({
          threadId: mainThreadId,
          limit: EVENT_PAGE_SIZE,
          order: "desc",
          beforeSeq: seq,
          types: ["client/turn/requested", "item/completed"],
        });
        currentPage = Array.isArray(nextPageRaw) ? (nextPageRaw as unknown[]) : [];
        if (currentPage.length === 0) {
          hasMoreEvents = false;
          break;
        }
        allEventsDesc.push(...currentPage);
        pagesFetched += 1;
        hasMoreEvents = currentPage.length >= EVENT_PAGE_SIZE;
        msgs = extractMessagesFromEvents(allEventsDesc, limit);
      }

      if (msgs.length === 0) {
        return {
          status: hasMoreEvents ? "partial" : "empty",
          messages: [],
          threadStatus,
        };
      }

      return {
        status: msgs.length < limit && hasMoreEvents ? "partial" : "ok",
        messages: msgs,
        threadStatus,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      bb.log.warn(
        `[companion.main-thread-reader] Failed to read main thread events (${mainThreadId}): ${message}`,
      );
      return { status: "unavailable", messages: [], error: message };
    }
  };

  const resolveMainThreadContext = async (
    mainThreadId: string | null,
  ): Promise<MainThreadContextInfo> => {
    if (!mainThreadId) return { projectId: null, sectionId: null, environmentId: null };
    try {
      const t = (await bb.sdk.threads.get({ threadId: mainThreadId })) as unknown as Record<
        string,
        unknown
      >;
      return {
        projectId: typeof t.projectId === "string" ? t.projectId : null,
        sectionId: typeof t.sectionId === "string" ? t.sectionId : null,
        environmentId: typeof t.environmentId === "string" ? t.environmentId : null,
      };
    } catch (err) {
      bb.log.warn(
        `[companion.main-thread-reader] Failed to resolve main thread context (${mainThreadId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return { projectId: null, sectionId: null, environmentId: null };
    }
  };

  const resolveThreadSummary = async (
    threadId: string | null,
  ): Promise<ThreadSummaryInfo | null> => {
    if (!threadId) return null;
    try {
      const raw = await bb.sdk.threads.get({ threadId });
      if (!raw || typeof raw !== "object") return null;
      const t = raw as unknown as Record<string, unknown>;
      const summary: ThreadSummaryInfo = {
        id: typeof t.id === "string" && t.id ? t.id : threadId,
        title: typeof t.title === "string" && t.title.trim() ? t.title.trim() : null,
        projectId: typeof t.projectId === "string" && t.projectId ? t.projectId : null,
        sectionId: typeof t.sectionId === "string" && t.sectionId ? t.sectionId : null,
        archivedAt:
          typeof t.archivedAt === "number" && Number.isFinite(t.archivedAt) ? t.archivedAt : null,
        status: typeof t.status === "string" && t.status ? t.status : null,
        environmentId:
          typeof t.environmentId === "string" && t.environmentId ? t.environmentId : null,
        lifecycleOwnerThreadId:
          typeof t.lifecycleOwnerThreadId === "string" && t.lifecycleOwnerThreadId
            ? t.lifecycleOwnerThreadId
            : null,
      };
      bb.log.debug(
        `[companion.main-thread-reader] resolve-thread-summary thread=${threadId} projectId=${summary.projectId ?? "none"} sectionId=${summary.sectionId ?? "none"} archived=${summary.archivedAt !== null}`,
      );
      return summary;
    } catch (err) {
      bb.log.warn(
        `[companion.main-thread-reader] Failed to resolve thread summary (${threadId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };

  const resolveProjectName = async (projectId: string | null): Promise<string | undefined> => {
    if (!projectId) return undefined;
    try {
      const projects = await bb.sdk.projects.list();
      const list = Array.isArray(projects)
        ? projects
        : ((projects as unknown as { projects?: Array<{ id: string; name?: string }> }).projects ??
            []);
      const found = list.find((p) => p.id === projectId);
      return typeof found?.name === "string" && found.name.trim() ? found.name.trim() : undefined;
    } catch (err) {
      bb.log.warn(
        `[companion.main-thread-reader] Failed to resolve project name (${projectId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  };

  const resolveFallbackProjectId = async (requested: string | null): Promise<string> => {
    if (requested) return requested;
    const projects = await bb.sdk.projects.list();
    const list = Array.isArray(projects)
      ? projects
      : ((projects as unknown as { projects?: Array<{ id: string; kind?: string }> }).projects ??
          []);
    const personal = list.find((p) => p.kind === "personal") ?? list[0];
    if (!personal?.id) {
      throw new Error("Не найден проект BB для запуска Профи Инженера.");
    }
    return personal.id;
  };

  return {
    readMainThreadContext,
    resolveMainThreadContext,
    resolveThreadSummary,
    resolveProjectName,
    resolveFallbackProjectId,
  };
}
