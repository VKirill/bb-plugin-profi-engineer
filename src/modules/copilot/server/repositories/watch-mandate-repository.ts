import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { COPILOT_CHANGED_EVENT } from "../../../../events.ts";
import { WATCH_MANDATE_PREFIX, type WatchMandateState } from "../../models/types.ts";
import { normalizeWatchMandateState } from "../../models/watch-mandate.ts";

export interface WatchMandateRepository {
  get(scopeKey: string): Promise<WatchMandateState | null>;
  getCached(scopeKey: string): WatchMandateState | null;
  save(scopeKey: string, state: WatchMandateState): Promise<WatchMandateState>;
  update(
    scopeKey: string,
    updater: (current: WatchMandateState | null) => WatchMandateState | null,
  ): Promise<WatchMandateState | null>;
  findByCompanionThreadId(companionThreadId: string): Promise<WatchMandateState[]>;
  withScopeLock<T>(scopeKey: string, fn: () => Promise<T>): Promise<T>;
}

export function createWatchMandateRepository(
  bb: Pick<BbPluginApi, "storage" | "rpc" | "realtime" | "log">,
): WatchMandateRepository {
  const cache = new Map<string, WatchMandateState | null>();
  const scopeLocks = new Map<string, Promise<unknown>>();

  const keyFor = (scopeKey: string) => `${WATCH_MANDATE_PREFIX}${scopeKey}`;

  const publish = (scopeKey: string) => {
    try {
      bb.rpc.experimental_invalidate(["copilot", `copilot:${scopeKey}`]);
    } catch {
      // non-fatal
    }
    try {
      bb.realtime.publish(COPILOT_CHANGED_EVENT, { scopeKey });
    } catch {
      // non-fatal
    }
  };

  const withScopeLock = async <T>(scopeKey: string, fn: () => Promise<T>): Promise<T> => {
    const prev = scopeLocks.get(scopeKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.catch(() => undefined).then(() => gate);
    scopeLocks.set(scopeKey, next);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (scopeLocks.get(scopeKey) === next) {
        scopeLocks.delete(scopeKey);
      }
    }
  };

  const readUncached = async (scopeKey: string): Promise<WatchMandateState | null> => {
    const raw = await bb.storage.kv.get(keyFor(scopeKey));
    const normalized = normalizeWatchMandateState(raw, scopeKey);
    cache.set(scopeKey, normalized);
    return normalized;
  };

  const get = async (scopeKey: string): Promise<WatchMandateState | null> => {
    if (!scopeKey) return null;
    if (cache.has(scopeKey)) {
      return cache.get(scopeKey) ?? null;
    }
    return readUncached(scopeKey);
  };

  const getCached = (scopeKey: string): WatchMandateState | null => {
    if (!scopeKey) return null;
    return cache.get(scopeKey) ?? null;
  };

  const save = async (scopeKey: string, state: WatchMandateState): Promise<WatchMandateState> => {
    const normalized = normalizeWatchMandateState(state, scopeKey);
    if (!normalized) {
      throw new Error(`Invalid watch mandate state for scope ${scopeKey}`);
    }
    await bb.storage.kv.set(keyFor(scopeKey), normalized);
    cache.set(scopeKey, normalized);
    publish(scopeKey);
    return normalized;
  };

  const update = async (
    scopeKey: string,
    updater: (current: WatchMandateState | null) => WatchMandateState | null,
  ): Promise<WatchMandateState | null> => {
    return withScopeLock(scopeKey, async () => {
      const current = await readUncached(scopeKey);
      const next = updater(current);
      if (!next) return current;
      return save(scopeKey, next);
    });
  };

  const findByCompanionThreadId = async (
    companionThreadId: string,
  ): Promise<WatchMandateState[]> => {
    const cleanId = companionThreadId.trim();
    if (!cleanId) return [];
    const results = new Map<string, WatchMandateState>();
    for (const [scopeKey, entry] of cache.entries()) {
      if (entry && entry.companionThreadId === cleanId) {
        results.set(scopeKey, entry);
      }
    }
    const kvList = (
      bb.storage.kv as unknown as { list?: (prefix?: string) => Promise<string[]> }
    ).list;
    if (typeof kvList === "function") {
      try {
        const keys = await kvList(WATCH_MANDATE_PREFIX);
        if (Array.isArray(keys)) {
          for (const key of keys) {
            if (typeof key !== "string" || !key.startsWith(WATCH_MANDATE_PREFIX)) continue;
            const scopeKey = key.slice(WATCH_MANDATE_PREFIX.length);
            if (!scopeKey || results.has(scopeKey)) continue;
            const entry = await readUncached(scopeKey).catch(() => null);
            if (entry && entry.companionThreadId === cleanId) {
              results.set(scopeKey, entry);
            }
          }
        }
      } catch {
        // best-effort scan
      }
    }
    return [...results.values()];
  };

  return {
    get,
    getCached,
    save,
    update,
    findByCompanionThreadId,
    withScopeLock,
  };
}
