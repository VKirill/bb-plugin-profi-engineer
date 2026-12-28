import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { CompanionCandidate } from "../../models/history-grouping.ts";
import {
  COMPANION_OWNER_PREFIX,
  COMPANION_PREFIX,
  HISTORY_PREFIX,
  MAX_COMPANION_CACHE,
  hasCompanionMarker,
  isArchivedThreadRow,
  isProfiThreadRow,
  isProfiWorkerRow,
  unwrapMetadata,
  type CompanionOwnerBinding,
  type StoredHistoryEntry,
} from "../../models/types.ts";

export interface CompanionRepository {
  hasCachedCompanionId(scopeKey: string): boolean;
  getCachedCompanionId(scopeKey: string): string | null | undefined;
  cacheCompanionId(scopeKey: string, companionThreadId: string | null): void;
  getCompanionId(scopeKey: string): Promise<string | null>;
  setCompanionId(scopeKey: string, companionThreadId: string): Promise<void>;
  deleteCompanionId(scopeKey: string, opts?: { cacheNull?: boolean }): Promise<void>;
  getCachedCompanionOwner(companionThreadId: string): CompanionOwnerBinding | null | undefined;
  getCompanionOwner(companionThreadId: string): Promise<CompanionOwnerBinding | null>;
  setCompanionOwner(binding: CompanionOwnerBinding): Promise<void>;
  deleteCompanionOwner(companionThreadId: string, opts?: { cacheNull?: boolean }): Promise<void>;
  getBindingEpoch(scopeKey: string): Promise<number>;
  getOwnerBindingEpoch(companionThreadId: string): Promise<number>;
  withRebindLock<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T>;
  readHistoryEntries(scopeKey: string): Promise<StoredHistoryEntry[]>;
  recordHistoryEntry(scopeKey: string, entry: StoredHistoryEntry): Promise<void>;
  listSubthreadCompanions(opts: {
    mainThreadId?: string | null;
    projectId?: string | null;
  }): Promise<StoredHistoryEntry[]>;
  listProjectCompanions(opts: {
    projectId: string;
    bypassCache?: boolean;
  }): Promise<CompanionCandidate[]>;
  invalidateProjectCache(projectId?: string | null): void;
}

const DEFAULT_COMPANION_TITLE = "🔥 Профи Инженер";
const METADATA_BATCH_SIZE = 16;
const METADATA_LIST_CHUNK_SIZE = 200;
const PAGE_SIZE = 200;
const MAX_SCAN_PAGES = 100; // up to 20,000 threads safety guard
const PROJECT_COMPANIONS_CACHE_TTL_MS = 15_000;
const MAX_FALLBACK_TITLE_LOOKUPS = 20;

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asPositiveEpoch(value: unknown, fallback = 1): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function normalizeOwnerBinding(
  raw: unknown,
  fallbackCompanionId?: string,
): CompanionOwnerBinding | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const companionThreadId =
    asNonEmptyString(r.companionThreadId) ?? (fallbackCompanionId ? fallbackCompanionId : null);
  const scopeKey = asNonEmptyString(r.scopeKey);
  if (!companionThreadId || !scopeKey) return null;

  return {
    companionThreadId,
    scopeKey,
    mainThreadId: asNonEmptyString(r.mainThreadId),
    projectId: asNonEmptyString(r.projectId),
    sectionId: asNonEmptyString(r.sectionId),
    bindingEpoch: asPositiveEpoch(r.bindingEpoch, 1),
    updatedAt:
      typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now(),
  };
}

export function createCompanionRepository(bb: BbPluginApi): CompanionRepository {
  const companionCache = new Map<string, string | null>();
  const ownerCache = new Map<string, CompanionOwnerBinding | null>();
  let ownerWriteGen = 0;
  const lockChains = new Map<string, Promise<void>>();
  const projectCompanionsCache = new Map<
    string,
    { items: CompanionCandidate[]; expiresAt: number }
  >();

  const invalidateProjectCache = (projectId?: string | null): void => {
    const clean = asNonEmptyString(projectId);
    if (clean) {
      projectCompanionsCache.delete(clean);
    } else {
      projectCompanionsCache.clear();
    }
  };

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

  const getCachedCompanionOwner = (
    companionThreadId: string,
  ): CompanionOwnerBinding | null | undefined => ownerCache.get(companionThreadId);

  const hydrateLegacyOwnerFromMetadata = async (
    companionThreadId: string,
    meta: Record<string, unknown>,
    threadRow: Record<string, unknown> | null | undefined,
    startGen: number,
  ): Promise<CompanionOwnerBinding | null> => {
    const commitIfFresh = (
      val: CompanionOwnerBinding | null,
    ): CompanionOwnerBinding | null => {
      if (ownerWriteGen !== startGen) {
        return ownerCache.has(companionThreadId) ? (ownerCache.get(companionThreadId) ?? null) : null;
      }
      setBoundedEntry(ownerCache, companionThreadId, val, MAX_COMPANION_CACHE);
      return val;
    };

    if (isProfiWorkerRow({ pluginMetadata: meta }, meta)) {
      return commitIfFresh(null);
    }

    const fallbackMainId = asNonEmptyString(meta.mainThreadId);
    const scopeKey =
      asNonEmptyString(meta.scopeKey) ?? (fallbackMainId ? `thread:${fallbackMainId}` : null);
    if (!scopeKey) {
      return commitIfFresh(null);
    }

    const forwardId = await bb.storage.kv.get<string>(`${COMPANION_PREFIX}${scopeKey}`);
    if (forwardId !== companionThreadId) {
      return commitIfFresh(null);
    }

    const binding: CompanionOwnerBinding = {
      companionThreadId,
      scopeKey,
      mainThreadId:
        asNonEmptyString(meta.mainThreadId) ?? asNonEmptyString(threadRow?.lifecycleOwnerThreadId),
      projectId: asNonEmptyString(meta.projectId) ?? asNonEmptyString(threadRow?.projectId),
      sectionId: asNonEmptyString(meta.sectionId) ?? asNonEmptyString(threadRow?.sectionId),
      bindingEpoch: asPositiveEpoch(meta.bindingEpoch, 1),
      updatedAt: Date.now(),
    };
    if (ownerWriteGen !== startGen) {
      return ownerCache.has(companionThreadId) ? (ownerCache.get(companionThreadId) ?? null) : null;
    }
    setBoundedEntry(ownerCache, companionThreadId, binding, MAX_COMPANION_CACHE);
    bb.log.debug(
      `[companion.repository] hydrated-legacy-owner companion=${companionThreadId} scope=${scopeKey}`,
    );
    return binding;
  };

  const getCompanionOwner = async (
    companionThreadId: string,
  ): Promise<CompanionOwnerBinding | null> => {
    if (!companionThreadId) return null;
    if (ownerCache.has(companionThreadId)) {
      return ownerCache.get(companionThreadId) ?? null;
    }

    const startGen = ownerWriteGen;
    const saved = await bb.storage.kv.get<CompanionOwnerBinding>(
      `${COMPANION_OWNER_PREFIX}${companionThreadId}`,
    );
    if (ownerWriteGen !== startGen) {
      if (ownerCache.has(companionThreadId)) {
        return ownerCache.get(companionThreadId) ?? null;
      }
      const fresh = await bb.storage.kv.get<CompanionOwnerBinding>(
        `${COMPANION_OWNER_PREFIX}${companionThreadId}`,
      );
      return normalizeOwnerBinding(fresh, companionThreadId);
    }
    const normalized = normalizeOwnerBinding(saved, companionThreadId);
    if (normalized) {
      setBoundedEntry(ownerCache, companionThreadId, normalized, MAX_COMPANION_CACHE);
      return normalized;
    }

    // Lazy hydration fallback for legacy v1.5.1 companions without reverse-binding KV entries.
    try {
      const [rawMeta, rawThread] = await Promise.all([
        bb.sdk.threads.getPluginMetadata({ pluginId: bb.pluginId, threadId: companionThreadId }),
        bb.sdk.threads.get({ threadId: companionThreadId }).catch(() => null),
      ]);
      if (ownerWriteGen !== startGen) {
        if (ownerCache.has(companionThreadId)) {
          return ownerCache.get(companionThreadId) ?? null;
        }
        const fresh = await bb.storage.kv.get<CompanionOwnerBinding>(
          `${COMPANION_OWNER_PREFIX}${companionThreadId}`,
        );
        return normalizeOwnerBinding(fresh, companionThreadId);
      }
      const meta = unwrapMetadata(rawMeta);
      const threadRow =
        rawThread && typeof rawThread === "object"
          ? (rawThread as unknown as Record<string, unknown>)
          : null;
      return await hydrateLegacyOwnerFromMetadata(companionThreadId, meta, threadRow, startGen);
    } catch (err) {
      bb.log.debug(
        `[companion.repository] legacy-owner-hydration-failed companion=${companionThreadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };

  const setCompanionOwner = async (binding: CompanionOwnerBinding): Promise<void> => {
    const normalized: CompanionOwnerBinding = {
      companionThreadId: binding.companionThreadId,
      scopeKey: binding.scopeKey,
      mainThreadId: asNonEmptyString(binding.mainThreadId),
      projectId: asNonEmptyString(binding.projectId),
      sectionId: asNonEmptyString(binding.sectionId),
      bindingEpoch: asPositiveEpoch(binding.bindingEpoch, 1),
      updatedAt:
        typeof binding.updatedAt === "number" && Number.isFinite(binding.updatedAt)
          ? binding.updatedAt
          : Date.now(),
    };
    ownerWriteGen += 1;
    await bb.storage.kv.set(`${COMPANION_OWNER_PREFIX}${normalized.companionThreadId}`, normalized);
    ownerWriteGen += 1;
    setBoundedEntry(ownerCache, normalized.companionThreadId, normalized, MAX_COMPANION_CACHE);
  };

  const deleteCompanionOwner = async (
    companionThreadId: string,
    opts?: { cacheNull?: boolean },
  ): Promise<void> => {
    ownerWriteGen += 1;
    await bb.storage.kv.delete(`${COMPANION_OWNER_PREFIX}${companionThreadId}`);
    ownerWriteGen += 1;
    if (opts?.cacheNull) {
      setBoundedEntry(ownerCache, companionThreadId, null, MAX_COMPANION_CACHE);
    } else {
      ownerCache.delete(companionThreadId);
    }
  };

  const getOwnerBindingEpoch = async (companionThreadId: string): Promise<number> => {
    const owner = await getCompanionOwner(companionThreadId);
    return owner ? owner.bindingEpoch : 0;
  };

  const getBindingEpoch = async (scopeKey: string): Promise<number> => {
    const companionId = await getCompanionId(scopeKey);
    if (!companionId) return 0;
    const owner = await getCompanionOwner(companionId);
    if (!owner || owner.scopeKey !== scopeKey) return 0;
    return owner.bindingEpoch;
  };

  const withRebindLock = async <T>(
    keys: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> => {
    const sortedKeys = [...new Set(keys.map((k) => k.trim()).filter(Boolean))].sort();
    if (sortedKeys.length === 0) {
      return fn();
    }

    const releases: Array<{ key: string; release: () => void; token: Promise<void> }> = [];
    try {
      for (const key of sortedKeys) {
        const prev = lockChains.get(key) ?? Promise.resolve();
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
          release = resolve;
        });
        const token = prev.then(() => next);
        lockChains.set(key, token);
        releases.push({ key, release, token });
        await prev;
      }
      bb.log.debug(`[companion.repository] lock-acquire keys=${sortedKeys.join(",")}`);
      return await fn();
    } finally {
      bb.log.debug(`[companion.repository] lock-release keys=${sortedKeys.join(",")}`);
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        const entry = releases[i]!;
        if (lockChains.get(entry.key) === entry.token) {
          lockChains.delete(entry.key);
        }
        entry.release();
      }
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
    const next = [entry, ...prev.filter((e) => e.id !== entry.id)];
    await bb.storage.kv.set(`${HISTORY_PREFIX}${scopeKey}`, next);
  };

  const batchLoadPluginMetadata = async (
    threadIds: readonly string[],
  ): Promise<{ metadataMap: Map<string, Record<string, unknown>>; loadedIds: Set<string> }> => {
    const metadataMap = new Map<string, Record<string, unknown>>();
    const loadedIds = new Set<string>();
    if (threadIds.length === 0) {
      return { metadataMap, loadedIds };
    }

    const listMetaFn = bb.sdk.threads.experimental_listPluginMetadata;
    const fallbackIds: string[] = [];

    if (typeof listMetaFn === "function") {
      for (let i = 0; i < threadIds.length; i += METADATA_LIST_CHUNK_SIZE) {
        const chunk = threadIds.slice(i, i + METADATA_LIST_CHUNK_SIZE);
        try {
          const res = await listMetaFn({ pluginId: bb.pluginId, threadIds: chunk });
          const entries = Array.isArray(res?.threads) ? res.threads : [];
          for (const item of entries) {
            if (item && typeof item.threadId === "string") {
              metadataMap.set(item.threadId, unwrapMetadata(item.metadata));
              loadedIds.add(item.threadId);
            }
          }
        } catch (err) {
          bb.log.debug(
            `[companion.repository] experimental_listPluginMetadata failed for chunk size=${chunk.length}, falling back to batched getPluginMetadata: ${err instanceof Error ? err.message : String(err)}`,
          );
          fallbackIds.push(...chunk);
        }
      }
    } else {
      fallbackIds.push(...threadIds);
    }

    for (let i = 0; i < fallbackIds.length; i += METADATA_BATCH_SIZE) {
      const chunk = fallbackIds.slice(i, i + METADATA_BATCH_SIZE);
      await Promise.all(
        chunk.map(async (threadId) => {
          try {
            const raw = await bb.sdk.threads.getPluginMetadata({
              pluginId: bb.pluginId,
              threadId,
            });
            metadataMap.set(threadId, unwrapMetadata(raw));
            loadedIds.add(threadId);
          } catch {
            // Leave absent from loadedIds so ambiguous rows fail closed.
          }
        }),
      );
    }

    return { metadataMap, loadedIds };
  };

  const listAllPages = async (
    query: Omit<Parameters<BbPluginApi["sdk"]["threads"]["list"]>[0], "limit" | "offset">,
  ): Promise<{ rows: Record<string, unknown>[]; pages: number; totalRows: number }> => {
    const collected: Record<string, unknown>[] = [];
    const seenIds = new Set<string>();
    let offset = 0;
    let pages = 0;
    let totalRows = 0;

    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
      const listRes = await bb.sdk.threads.list({
        ...query,
        limit: PAGE_SIZE,
        offset,
      });
      const rows = Array.isArray(listRes)
        ? listRes
        : ((listRes as unknown as { threads?: unknown[] })?.threads ?? []);
      pages += 1;
      totalRows += rows.length;
      let addedThisPage = 0;

      for (const raw of rows) {
        if (!raw || typeof raw !== "object") continue;
        const r = raw as Record<string, unknown>;
        if (typeof r.id !== "string" || !r.id) continue;
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
        addedThisPage += 1;
        collected.push(r);
      }

      if (rows.length < PAGE_SIZE || addedThisPage === 0) break;
      offset += rows.length;
    }

    return { rows: collected, pages, totalRows };
  };

  const listSubthreadCompanions = async (opts: {
    mainThreadId?: string | null;
    projectId?: string | null;
  }): Promise<StoredHistoryEntry[]> => {
    try {
      const merged = new Map<string, StoredHistoryEntry>();
      const ambiguous = new Set<string>();
      const ingestRows = (
        rows: readonly Record<string, unknown>[],
        filterMode: "match-parent" | "root-only" | "all",
      ) => {
        for (const r of rows) {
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
              title: typeof r.title === "string" && r.title.trim() ? r.title : DEFAULT_COMPANION_TITLE,
              createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
            });
          }
        }
      };

      if (opts.mainThreadId) {
        const [childrenRes, projectRes] = await Promise.all([
          listAllPages({
            parentThreadId: opts.mainThreadId,
            includeHidden: true,
            archived: false,
          }),
          opts.projectId
            ? listAllPages({
                projectId: opts.projectId,
                includeHidden: true,
                archived: false,
              })
            : Promise.resolve(null),
        ]);
        ingestRows(childrenRes.rows, "all");
        if (projectRes) ingestRows(projectRes.rows, "match-parent");
      } else if (opts.projectId) {
        const projectRes = await listAllPages({
          projectId: opts.projectId,
          includeHidden: true,
          archived: false,
        });
        ingestRows(projectRes.rows, "root-only");
      }

      const ids = [...ambiguous];
      for (let i = 0; i < ids.length; i += METADATA_BATCH_SIZE) {
        await Promise.all(
          ids.slice(i, i + METADATA_BATCH_SIZE).map(async (id) => {
            if (!(await verifyCompanionRole(id))) merged.delete(id);
          }),
        );
      }
      return [...merged.values()].sort((a, b) => b.createdAt - a.createdAt);
    } catch (err) {
      bb.log.warn(
        `[companion.repository] Failed to list subthread companions: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  };

  const listProjectCompanions = async (opts: {
    projectId: string;
    bypassCache?: boolean;
  }): Promise<CompanionCandidate[]> => {
    if (!opts.projectId) return [];
    const now = Date.now();
    if (!opts.bypassCache) {
      const cached = projectCompanionsCache.get(opts.projectId);
      if (cached && cached.expiresAt > now) {
        return cached.items.map((item) => ({ ...item }));
      }
    }

    const startedAt = Date.now();
    try {
      const { rows, pages, totalRows } = await listAllPages({
        projectId: opts.projectId,
        includeHidden: true,
        archived: false,
      });

      const leftThreadMap = new Map<
        string,
        { title: string | null; sectionId: string | null; archived: boolean }
      >();
      const candidateRows = new Map<string, Record<string, unknown>>();

      for (const r of rows) {
        if (typeof r.id !== "string" || !r.id) continue;

        const isHidden = r.visibility === "hidden" || r.hidden === true;
        if (!isHidden && !isProfiThreadRow(r) && !isProfiWorkerRow(r)) {
          leftThreadMap.set(r.id, {
            title: asNonEmptyString(r.title),
            sectionId: asNonEmptyString(r.sectionId),
            archived: isArchivedThreadRow(r),
          });
        }

        if (isArchivedThreadRow(r) || isProfiWorkerRow(r)) continue;
        if (!isProfiThreadRow(r)) continue;
        if (!candidateRows.has(r.id)) {
          candidateRows.set(r.id, r);
        }
      }

      const candidateIds = [...candidateRows.keys()];
      const { metadataMap, loadedIds } = await batchLoadPluginMetadata(candidateIds);

      const fallbackTitleCache = new Map<string, string | null>();
      let fallbackTitleLookups = 0;

      const resolveBoundMainTitle = async (mainThreadId: string | null): Promise<string | null> => {
        if (!mainThreadId) return null;
        const inProject = leftThreadMap.get(mainThreadId);
        if (inProject) return inProject.title;
        if (fallbackTitleCache.has(mainThreadId)) {
          return fallbackTitleCache.get(mainThreadId) ?? null;
        }
        if (fallbackTitleLookups >= MAX_FALLBACK_TITLE_LOOKUPS) {
          return null;
        }
        fallbackTitleLookups += 1;
        try {
          const raw = (await bb.sdk.threads.get({
            threadId: mainThreadId,
          })) as unknown as Record<string, unknown> | null;
          const title = raw && typeof raw === "object" ? asNonEmptyString(raw.title) : null;
          fallbackTitleCache.set(mainThreadId, title);
          return title;
        } catch {
          fallbackTitleCache.set(mainThreadId, null);
          return null;
        }
      };

      const candidates: CompanionCandidate[] = [];

      for (const [id, r] of candidateRows.entries()) {
        const meta = metadataMap.get(id);
        const hasLoadedMeta = loadedIds.has(id);

        if (hasLoadedMeta && meta && isProfiWorkerRow(r, meta)) {
          continue;
        }
        if (!hasLoadedMeta && !hasCompanionMarker(r)) {
          continue;
        }

        // Resolve authoritative binding: ownerCache / KV first, then fallback to meta only if forward pointer matches.
        let owner: CompanionOwnerBinding | null = null;
        if (ownerCache.has(id)) {
          owner = ownerCache.get(id) ?? null;
        } else {
          const savedOwner = await bb.storage.kv.get<CompanionOwnerBinding>(
            `${COMPANION_OWNER_PREFIX}${id}`,
          );
          owner = normalizeOwnerBinding(savedOwner, id);
          if (owner) {
            setBoundedEntry(ownerCache, id, owner, MAX_COMPANION_CACHE);
          } else if (meta) {
            owner = await hydrateLegacyOwnerFromMetadata(id, meta, r, ownerWriteGen);
          }
        }

        const boundScopeKey = owner?.scopeKey ?? null;
        const boundMainThreadId = owner?.mainThreadId ?? null;
        const boundMainTitle = await resolveBoundMainTitle(boundMainThreadId);

        const boundLeftInfo = boundMainThreadId ? leftThreadMap.get(boundMainThreadId) : undefined;
        const sectionId =
          boundLeftInfo?.sectionId ??
          owner?.sectionId ??
          asNonEmptyString(r.sectionId) ??
          asNonEmptyString(meta?.sectionId) ??
          null;

        const legacyLifecycleOwnerId = asNonEmptyString(r.lifecycleOwnerThreadId);
        const title = asNonEmptyString(r.title) ?? DEFAULT_COMPANION_TITLE;
        const createdAt =
          typeof r.createdAt === "number" && Number.isFinite(r.createdAt)
            ? r.createdAt
            : Date.now();
        const updatedAt =
          typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt)
            ? r.updatedAt
            : undefined;
        const projectId = asNonEmptyString(r.projectId) ?? owner?.projectId ?? opts.projectId;

        const candidate: CompanionCandidate = {
          id,
          title,
          createdAt,
          projectId,
          sectionId,
          boundScopeKey,
          boundMainThreadId,
          boundMainTitle,
          legacyLifecycleOwnerId,
        };
        if (updatedAt !== undefined) {
          candidate.updatedAt = updatedAt;
        }

        candidates.push(candidate);
      }

      projectCompanionsCache.set(opts.projectId, {
        items: candidates.map((item) => ({ ...item })),
        expiresAt: Date.now() + PROJECT_COMPANIONS_CACHE_TTL_MS,
      });

      bb.log.debug(
        `[companion.repository] list-project-companions projectId=${opts.projectId} pages=${pages} totalRows=${totalRows} companions=${candidates.length} durationMs=${Date.now() - startedAt}`,
      );
      return candidates;
    } catch (err) {
      bb.log.warn(
        `[companion.repository] Failed to list project companions (projectId=${opts.projectId}): ${err instanceof Error ? err.message : String(err)}`,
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
    getCachedCompanionOwner,
    getCompanionOwner,
    setCompanionOwner,
    deleteCompanionOwner,
    getBindingEpoch,
    getOwnerBindingEpoch,
    withRebindLock,
    readHistoryEntries,
    recordHistoryEntry,
    listSubthreadCompanions,
    listProjectCompanions,
    invalidateProjectCache,
  };
}
