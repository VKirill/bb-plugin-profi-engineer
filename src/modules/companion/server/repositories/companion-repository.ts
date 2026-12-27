import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  COMPANION_PREFIX,
  HISTORY_PREFIX,
  MAX_COMPANION_CACHE,
  MAX_HISTORY_ENTRIES,
  hasCompanionMarker,
  isProfiThreadRow,
  isProfiWorkerRow,
  unwrapMetadata,
  type StoredHistoryEntry,
} from "../../models/types.ts";

export interface CompanionRepository {
  hasCachedCompanionId(scopeKey: string): boolean;
  getCachedCompanionId(scopeKey: string): string | null | undefined;
  cacheCompanionId(scopeKey: string, companionThreadId: string | null): void;
  getCompanionId(scopeKey: string): Promise<string | null>;
  setCompanionId(scopeKey: string, companionThreadId: string): Promise<void>;
  deleteCompanionId(scopeKey: string, opts?: { cacheNull?: boolean }): Promise<void>;
  readHistoryEntries(scopeKey: string): Promise<StoredHistoryEntry[]>;
  recordHistoryEntry(scopeKey: string, entry: StoredHistoryEntry): Promise<void>;
  listSubthreadCompanions(opts: {
    mainThreadId?: string | null;
    projectId?: string | null;
  }): Promise<StoredHistoryEntry[]>;
}

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function createCompanionRepository(bb: BbPluginApi): CompanionRepository {
  const companionCache = new Map<string, string | null>();

  const hasCachedCompanionId = (scopeKey: string): boolean => companionCache.has(scopeKey);

  const getCachedCompanionId = (scopeKey: string): string | null | undefined =>
    companionCache.get(scopeKey);

  const cacheCompanionId = (scopeKey: string, companionThreadId: string | null): void => {
    setBoundedEntry(companionCache, scopeKey, companionThreadId, MAX_COMPANION_CACHE);
  };

  // Older bindings and origin-only list rows may predate worker filtering.
  const verifyCompanionRole = async (threadId: string): Promise<boolean> => {
    const log = `[FIX:verify-companion-worker-discovery] [companion.repository] thread=${threadId}`;
    try {
      const metadata = unwrapMetadata(
        await bb.sdk.threads.getPluginMetadata({ pluginId: bb.pluginId, threadId }),
      );
      const allowed = !isProfiWorkerRow({ pluginMetadata: metadata });
      bb.log.debug(`${log} allowed=${allowed}`);
      return allowed;
    } catch {
      bb.log.warn(`${log} metadata-unavailable`);
      return false;
    }
  };

  const getCompanionId = async (scopeKey: string): Promise<string | null> => {
    if (companionCache.has(scopeKey)) {
      return companionCache.get(scopeKey) ?? null;
    }
    const saved = await bb.storage.kv.get<string>(`${COMPANION_PREFIX}${scopeKey}`);
    if (typeof saved !== "string" || !saved) return null;
    return (await verifyCompanionRole(saved)) ? saved : null;
  };

  const setCompanionId = async (scopeKey: string, companionThreadId: string): Promise<void> => {
    await bb.storage.kv.set(`${COMPANION_PREFIX}${scopeKey}`, companionThreadId);
    setBoundedEntry(companionCache, scopeKey, companionThreadId, MAX_COMPANION_CACHE);
  };

  const deleteCompanionId = async (
    scopeKey: string,
    opts?: { cacheNull?: boolean },
  ): Promise<void> => {
    await bb.storage.kv.delete(`${COMPANION_PREFIX}${scopeKey}`);
    if (opts?.cacheNull) {
      setBoundedEntry(companionCache, scopeKey, null, MAX_COMPANION_CACHE);
    } else {
      companionCache.delete(scopeKey);
    }
  };

  const readHistoryEntries = async (scopeKey: string): Promise<StoredHistoryEntry[]> => {
    const raw = await bb.storage.kv.get<StoredHistoryEntry[]>(`${HISTORY_PREFIX}${scopeKey}`);
    return Array.isArray(raw) ? raw.filter((e) => e && typeof e.id === "string") : [];
  };

  const recordHistoryEntry = async (
    scopeKey: string,
    entry: StoredHistoryEntry,
  ): Promise<void> => {
    const prev = await readHistoryEntries(scopeKey);
    const next = [entry, ...prev.filter((e) => e.id !== entry.id)].slice(0, MAX_HISTORY_ENTRIES);
    await bb.storage.kv.set(`${HISTORY_PREFIX}${scopeKey}`, next);
  };

  const listSubthreadCompanions = async (opts: {
    mainThreadId?: string | null;
    projectId?: string | null;
  }): Promise<StoredHistoryEntry[]> => {
    try {
      const merged = new Map<string, StoredHistoryEntry>();
      const ambiguous = new Set<string>();
      const ingest = (listRes: unknown, filterMode: "match-parent" | "root-only" | "all") => {
        if (!listRes) return;
        const rows = Array.isArray(listRes)
          ? listRes
          : ((listRes as unknown as { threads?: unknown[] }).threads ?? []);
        for (const raw of rows) {
          if (!raw || typeof raw !== "object") continue;
          const r = raw as Record<string, unknown>;
          if (!isProfiThreadRow(r) || typeof r.id !== "string") continue;
          if (
            filterMode === "match-parent" &&
            opts.mainThreadId &&
            r.parentThreadId !== opts.mainThreadId &&
            r.lifecycleOwnerThreadId !== opts.mainThreadId
          ) {
            continue;
          }
          if (filterMode === "root-only" && (r.parentThreadId || r.lifecycleOwnerThreadId)) {
            continue;
          }
          if (!merged.has(r.id)) {
            if (!hasCompanionMarker(r)) ambiguous.add(r.id);
            merged.set(r.id, {
              id: r.id,
              title: typeof r.title === "string" && r.title.trim() ? r.title : "🔥 Профи Инженер",
              createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
            });
          }
        }
      };

      if (opts.mainThreadId) {
        const [childrenRes, projectRes] = await Promise.all([
          bb.sdk.threads.list({
            parentThreadId: opts.mainThreadId,
            includeHidden: true,
            limit: 200,
          }),
          opts.projectId
            ? bb.sdk.threads.list({
                projectId: opts.projectId,
                includeHidden: true,
                limit: 200,
              })
            : Promise.resolve(null),
        ]);
        ingest(childrenRes, "all");
        ingest(projectRes, "match-parent");
      } else if (opts.projectId) {
        const projectRes = await bb.sdk.threads.list({
          projectId: opts.projectId,
          includeHidden: true,
          limit: 200,
        });
        ingest(projectRes, "root-only");
      }

      const ids = [...ambiguous];
      for (let i = 0; i < ids.length; i += 16) {
        await Promise.all(ids.slice(i, i + 16).map(async (id) => {
          if (!(await verifyCompanionRole(id))) merged.delete(id);
        }));
      }
      return [...merged.values()].sort((a, b) => b.createdAt - a.createdAt);
    } catch (err) {
      bb.log.warn(
        `[companion.repository] Failed to list subthread companions: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  };

  return {
    hasCachedCompanionId,
    getCachedCompanionId,
    cacheCompanionId,
    getCompanionId,
    setCompanionId,
    deleteCompanionId,
    readHistoryEntries,
    recordHistoryEntry,
    listSubthreadCompanions,
  };
}
