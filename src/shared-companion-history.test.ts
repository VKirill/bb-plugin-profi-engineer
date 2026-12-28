import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.ts";
import { submitComposerAfterReplace } from "./live-draft.ts";
import { buildCompanionInstructions } from "./prompts.ts";
import {
  LeadConflictBlockedError,
  clearStarterDraftIfUnchanged,
  doesDraftMatchSubmittedInput,
  runNativeComposerStart,
  runPullLatestStart,
} from "./modules/companion/ui/lead-conflict-flow.ts";
import { createBackgroundWorkerRunner } from "./modules/background-workers/index.ts";
import {
  buildAgentRebindNoticeMessage,
  filterGroupedCompanions,
  formatRebindPromptBlock,
  groupAndSortCompanions,
  partitionCompanionGroups,
  type CompanionSummary,
  type ContinueOffer,
  type ResetCompanionResult,
  type SelectCompanionResult,
  type StartCompanionResult,
} from "./modules/companion/index.ts";
import {
  PENDING_CARD_OFFER_TTL_MS,
  clearCompanionTarget,
  clearPendingCardOffer,
  consumePendingCardOffer,
  getCompanionTarget,
  markPendingCardOfferSubmitted,
  peekPendingCardOffer,
  recordPendingCardOffer,
  setCompanionTarget,
} from "./modules/companion/ui/companion-target-store.ts";
import type { CopilotProposal, CopilotState } from "./modules/copilot/index.ts";
import type { ProfiCardPayload } from "./types.ts";

function assertStrictJsonValue(value: unknown, path = "$", seen = new Set<unknown>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`non-finite number at ${path}`);
    return;
  }
  if (typeof value !== "object") {
    throw new Error(`rpc result at ${path} is not a JSON value (${typeof value})`);
  }
  if (seen.has(value)) throw new Error(`circular JSON at ${path}`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        assertStrictJsonValue(value[i], `${path}[${i}]`, seen);
      }
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`rpc result at ${path} is not a plain object`);
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertStrictJsonValue(v, `${path}.${k}`, seen);
    }
  } finally {
    seen.delete(value);
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(5);
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

function makeTurnEvents(
  turns: Array<{ user: string; assistant: string; startAt?: number; replyAt?: number }>,
  startSeq = 10,
): Array<Record<string, unknown>> {
  const desc: Array<Record<string, unknown>> = [];
  let seq = startSeq;
  for (const turn of turns) {
    desc.unshift({
      seq,
      ...(turn.startAt !== undefined ? { createdAt: turn.startAt } : {}),
      type: "client/turn/requested",
      data: {
        initiator: "user",
        input: [{ type: "text", text: turn.user }],
      },
    });
    seq += 10;
    desc.unshift({
      seq,
      ...(turn.replyAt !== undefined ? { createdAt: turn.replyAt } : {}),
      type: "item/completed",
      data: {
        item: {
          type: "agentMessage",
          text: turn.assistant,
        },
      },
    });
    seq += 10;
  }
  return desc;
}

function extractCardId(res: { content: Array<{ text: string }> }): string {
  const match = res.content[0]?.text.match(/::profi-card\{id="([^"]+)"\}/);
  assert.ok(match, `Expected ::profi-card directive, got: ${res.content[0]?.text}`);
  return match[1];
}

interface RegisteredTool {
  name: string;
  execute: (
    params: Record<string, unknown>,
    ctx: { threadId: string },
  ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

function createSharedHistoryHost(opts?: {
  kv?: Map<string, unknown>;
  threads?: Record<string, Record<string, unknown>>;
  metadata?: Record<string, Record<string, unknown>>;
  eventsByThread?: Record<string, Array<Record<string, unknown>>>;
  queuedByThread?: Record<string, Array<Record<string, unknown>>>;
  failMetadataFor?: Set<string>;
  onSend?: (args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onGetThread?: (threadId: string) => Promise<void> | void;
  onQueuedList?: (
    threadId: string,
  ) => Promise<Array<Record<string, unknown>> | undefined> | Array<Record<string, unknown>> | undefined;
  onQueuedDelete?: (args: {
    threadId: string;
    queuedMessageId: string;
  }) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  onUpdatePluginMetadata?: (args: {
    threadId: string;
    set?: Record<string, unknown>;
    remove?: string[];
  }) => Promise<void> | void;
  onKvSet?: (key: string, value: unknown) => void;
  onKvDelete?: (key: string) => void;
}) {
  const kv = opts?.kv ?? new Map<string, unknown>();
  const dataDir = mkdtempSync(join(tmpdir(), "profi-shared-history-"));
  const threads: Record<string, Record<string, unknown>> = { ...(opts?.threads ?? {}) };
  const metadata: Record<string, Record<string, unknown>> = { ...(opts?.metadata ?? {}) };
  const eventsByThread: Record<string, Array<Record<string, unknown>>> = {
    ...(opts?.eventsByThread ?? {}),
  };
  const queuedByThread: Record<string, Array<Record<string, unknown>>> = {
    ...(opts?.queuedByThread ?? {}),
  };
  const failMetadataFor = opts?.failMetadataFor ?? new Set<string>();
  const spawnCalls: Array<Record<string, unknown>> = [];
  const sentCalls: Array<Record<string, unknown>> = [];
  const updateCalls: Array<Record<string, unknown>> = [];
  const listCalls: Array<Record<string, unknown>> = [];
  const archiveCalls: string[] = [];
  const getPluginMetadataCalls: string[] = [];
  const listPluginMetadataCalls: string[][] = [];
  const deletedQueued: Array<{ threadId: string; queuedMessageId: string }> = [];
  const pluginRpcCalls: Array<Record<string, unknown>> = [];
  const logs: Array<{ level: string; message: string }> = [];
  const disposeHooks: Array<() => void | Promise<void>> = [];
  const eventListeners = new Map<string, Array<(payload: unknown) => void | Promise<void>>>();
  const hooks = new Map<string, (ctx: unknown) => Promise<unknown>>();
  const tools = new Map<string, RegisteredTool>();
  let agentConfigHandler: ((ctx: Record<string, unknown>) => unknown) | null = null;
  let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};

  const bb = {
    pluginId: "profi-engineer",
    server: { experimental_dataDir: dataDir },
    log: {
      info: (msg: string) => {
        logs.push({ level: "info", message: String(msg) });
      },
      warn: (msg: string) => {
        logs.push({ level: "warn", message: String(msg) });
      },
      error: (msg: string) => {
        logs.push({ level: "error", message: String(msg) });
      },
      debug: (msg: string) => {
        logs.push({ level: "debug", message: String(msg) });
      },
    },
    onDispose: (hook: () => void | Promise<void>) => {
      disposeHooks.push(hook);
    },
    events: {
      on: (event: string, handler: (payload: unknown) => void | Promise<void>) => {
        const list = eventListeners.get(event) ?? [];
        list.push(handler);
        eventListeners.set(event, list);
      },
    },
    experimental_hooks: {
      on: (name: string, handler: (ctx: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
      },
    },
    http: { experimental_websocket: () => {} },
    storage: {
      kv: {
        list: async (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)),
        get: async (k: string) => kv.get(k),
        set: async (k: string, v: unknown) => {
          opts?.onKvSet?.(k, v);
          kv.set(k, v);
        },
        delete: async (k: string) => {
          opts?.onKvDelete?.(k);
          kv.delete(k);
        },
      },
    },
    realtime: { publish: () => {} },
    rpc: {
      register: (_contract: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        rpcHandlers = {};
        for (const [k, fn] of Object.entries(handlers)) {
          rpcHandlers[k] = async (input: unknown) => {
            const res = await fn(input);
            assertStrictJsonValue(res, `$result.${k}`);
            return res;
          };
        }
      },
      experimental_invalidate: () => {},
    },
    agents: {
      configure: (fn: (ctx: Record<string, unknown>) => unknown) => {
        agentConfigHandler = fn;
      },
      registerTool: (reg: RegisteredTool) => {
        tools.set(reg.name, reg);
      },
    },
    sdk: {
      projects: { list: async () => [] },
      plugins: {
        list: async () => [],
        callRpc: async (req: Record<string, unknown>) => {
          pluginRpcCalls.push(req);
          throw new Error(`Unexpected plugin RPC: ${String(req.pluginId)}.${String(req.method)}`);
        },
      },
      threads: {
        list: async (filter?: {
          projectId?: string;
          parentThreadId?: string;
          archived?: boolean;
          limit?: number;
          offset?: number;
        }) => {
          listCalls.push({ ...(filter ?? {}) });
          let rows = Object.values(threads);
          if (filter?.projectId) {
            rows = rows.filter((t) => t.projectId === filter.projectId);
          }
          if (filter?.parentThreadId) {
            rows = rows.filter((t) => t.parentThreadId === filter.parentThreadId);
          }
          if (filter?.archived === false) {
            rows = rows.filter((t) => !t.archivedAt && t.status !== "archived");
          } else if (filter?.archived === true) {
            rows = rows.filter((t) => Boolean(t.archivedAt) || t.status === "archived");
          }
          const offset = typeof filter?.offset === "number" && filter.offset > 0 ? filter.offset : 0;
          if (typeof filter?.limit === "number" && filter.limit >= 0) {
            return rows.slice(offset, offset + filter.limit);
          }
          return offset > 0 ? rows.slice(offset) : rows;
        },
        get: async ({ threadId }: { threadId: string }) => {
          if (opts?.onGetThread) await opts.onGetThread(threadId);
          const row = threads[threadId];
          if (!row) throw new Error(`Thread not found: ${threadId}`);
          return row;
        },
        spawn: async (args: Record<string, unknown>) => {
          spawnCalls.push(args);
          const id = `thr_spawn_${spawnCalls.length}`;
          const now = Date.now();
          threads[id] = {
            id,
            title: typeof args.title === "string" ? args.title : "🔥 Профи Инженер",
            projectId: args.projectId ?? null,
            sectionId: args.sectionId ?? null,
            visibility: args.visibility ?? "visible",
            originPluginId: "profi-engineer",
            status: "idle",
            createdAt: now,
            updatedAt: now,
            ...(args.lifecycleOwnerThreadId
              ? { lifecycleOwnerThreadId: args.lifecycleOwnerThreadId }
              : {}),
            ...(args.parentThreadId ? { parentThreadId: args.parentThreadId } : {}),
            ...(args.sourceThreadId ? { sourceThreadId: args.sourceThreadId } : {}),
          };
          if (args.pluginMetadata && typeof args.pluginMetadata === "object") {
            metadata[id] = { ...(args.pluginMetadata as Record<string, unknown>) };
          }
          return { id };
        },
        update: async (args: Record<string, unknown>) => {
          updateCalls.push(args);
          const threadId = String(args.threadId ?? "");
          if (threads[threadId]) {
            threads[threadId] = { ...threads[threadId], ...args };
          }
          return { ok: true };
        },
        send: async (args: Record<string, unknown>) => {
          sentCalls.push(args);
          if (opts?.onSend) return await opts.onSend(args);
          return { ok: true, delivery: "dispatched" };
        },
        archive: async ({ threadId }: { threadId: string }) => {
          archiveCalls.push(threadId);
          if (threads[threadId]) {
            threads[threadId] = {
              ...threads[threadId],
              archivedAt: Date.now(),
              status: "archived",
            };
          }
          return { ok: true };
        },
        delete: async ({ threadId }: { threadId: string }) => {
          delete threads[threadId];
          return { ok: true };
        },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => {
          getPluginMetadataCalls.push(threadId);
          if (failMetadataFor.has(threadId)) {
            throw new Error(`Metadata unavailable for ${threadId}`);
          }
          return { metadata: metadata[threadId] ?? {} };
        },
        experimental_listPluginMetadata: async ({ threadIds }: { threadIds: readonly string[] }) => {
          listPluginMetadataCalls.push([...threadIds]);
          return {
            threads: threadIds
              .filter((id) => !failMetadataFor.has(id))
              .map((id) => ({ threadId: id, metadata: metadata[id] ?? {} })),
          };
        },
        updatePluginMetadata: async ({
          threadId,
          set,
          remove,
        }: {
          threadId: string;
          set?: Record<string, unknown>;
          remove?: string[];
        }) => {
          await opts?.onUpdatePluginMetadata?.({ threadId, set, remove });
          const next = { ...(metadata[threadId] ?? {}), ...(set ?? {}) };
          if (Array.isArray(remove)) {
            for (const key of remove) {
              delete next[key];
            }
          }
          metadata[threadId] = next;
          return { metadata: metadata[threadId] };
        },
        events: {
          list: async ({
            threadId,
            limit = 100,
            beforeSeq,
            types,
          }: {
            threadId: string;
            limit?: number;
            beforeSeq?: number | string;
            types?: readonly string[];
          }) => {
            let list = eventsByThread[threadId] ?? [];
            if (Array.isArray(types) && types.length > 0) {
              const allowed = new Set(types);
              list = list.filter((ev) => allowed.has(String(ev.type ?? ev.kind ?? "")));
            }
            if (beforeSeq !== undefined) {
              const cutoff = Number(beforeSeq);
              if (Number.isFinite(cutoff)) {
                list = list.filter((ev) => {
                  const s = Number(ev.seq ?? ev.sequence);
                  return Number.isFinite(s) && s < cutoff;
                });
              }
            }
            return list.slice(0, Number(limit));
          },
        },
        queuedMessages: {
          list: async ({ threadId }: { threadId: string }) => {
            if (opts?.onQueuedList) {
              const custom = await opts.onQueuedList(threadId);
              if (custom !== undefined) return custom;
            }
            return queuedByThread[threadId] ?? [];
          },
          delete: async ({
            threadId,
            queuedMessageId,
          }: {
            threadId: string;
            queuedMessageId: string;
          }) => {
            deletedQueued.push({ threadId, queuedMessageId });
            if (opts?.onQueuedDelete) {
              const custom = await opts.onQueuedDelete({ threadId, queuedMessageId });
              if (custom !== undefined) return custom;
            }
            const list = queuedByThread[threadId] ?? [];
            queuedByThread[threadId] = list.filter((row) => row.id !== queuedMessageId);
            return { ok: true };
          },
        },
      },
    },
  } as unknown as BbPluginApi;

  return {
    bb,
    kv,
    threads,
    metadata,
    eventsByThread,
    queuedByThread,
    spawnCalls,
    sentCalls,
    updateCalls,
    listCalls,
    archiveCalls,
    getPluginMetadataCalls,
    listPluginMetadataCalls,
    deletedQueued,
    pluginRpcCalls,
    logs,
    getRpc: () => rpcHandlers,
    getAgentConfig: () => agentConfigHandler,
    getTool: (name: string) => tools.get(name),
    getHook: (name: string) => hooks.get(name),
    emit: async (event: string, payload: unknown) => {
      const list = eventListeners.get(event) ?? [];
      for (const fn of list) {
        await fn(payload);
      }
    },
    cleanup: async () => {
      for (const hook of disposeHooks) {
        await hook();
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// ── Test 1: Pure history-grouping.ts & rebind-notice.ts ──────────────────────

test("Test 1: pure history-grouping 3-tier sort, filtering, exclusions, and rebind-notice safety", () => {
  const candidates = [
    {
      id: "c_old_thread",
      title: "Старый чат в этом треде",
      createdAt: 100,
      updatedAt: 150,
      projectId: "proj_1",
      sectionId: "sec_1",
    },
    {
      id: "c_active",
      title: "Активный Профи",
      createdAt: 50,
      updatedAt: 100,
      projectId: "proj_1",
      sectionId: "sec_1",
      boundScopeKey: "thread:thr_A",
      boundMainThreadId: "thr_A",
      boundMainTitle: "Auth refactor",
    },
    {
      id: "c_newer_thread",
      title: "Новый неактивный в этом треде",
      createdAt: 200,
      updatedAt: 300,
      projectId: "proj_1",
      sectionId: "sec_1",
    },
    {
      id: "c_section",
      title: "Сосед по секции",
      createdAt: 400,
      updatedAt: 450,
      projectId: "proj_1",
      sectionId: "sec_1",
      boundScopeKey: "thread:thr_B",
      boundMainThreadId: "thr_B",
      boundMainTitle: "Billing Checkout",
    },
    {
      id: "c_project",
      title: "Другой раздел проекта",
      createdAt: 500,
      updatedAt: 550,
      projectId: "proj_1",
      sectionId: "sec_2",
      boundScopeKey: "thread:thr_C",
      boundMainThreadId: "thr_C",
      boundMainTitle: "Analytics Dashboard",
    },
    {
      id: "c_worker",
      title: "📚 Словарь · worker",
      createdAt: 999,
      projectId: "proj_1",
      sectionId: "sec_1",
      isWorker: true,
    },
    {
      id: "c_archived",
      title: "Архивный Профи",
      createdAt: 999,
      projectId: "proj_1",
      sectionId: "sec_1",
      archived: true,
    },
    {
      id: "c_other_proj",
      title: "Чужой проект",
      createdAt: 999,
      projectId: "proj_2",
      sectionId: "sec_1",
    },
  ];

  const grouped = groupAndSortCompanions({
    candidates,
    currentScopeKey: "thread:thr_A",
    currentMainThreadId: "thr_A",
    currentProjectId: "proj_1",
    currentSectionId: "sec_1",
    activeCompanionId: "c_active",
    scopeHistoryIds: new Set(["c_old_thread", "c_active", "c_newer_thread"]),
  });

  // Excludes worker, archived, and mismatched projectId
  assert.deepEqual(
    grouped.map((g) => g.id),
    ["c_active", "c_newer_thread", "c_old_thread", "c_section", "c_project"],
  );
  assert.equal(grouped[0].group, "this-thread");
  assert.equal(grouped[0].isActive, true);
  assert.equal(grouped[1].group, "this-thread");
  assert.equal(grouped[2].group, "this-thread");
  assert.equal(grouped[3].group, "this-section");
  assert.equal(grouped[4].group, "whole-project");

  const partitioned = partitionCompanionGroups(grouped);
  assert.deepEqual(
    partitioned.map((p) => p.group),
    ["this-thread", "this-section", "whole-project"],
  );

  // currentSectionId === null omits this-section and puts other project companions in whole-project
  const noSection = groupAndSortCompanions({
    candidates,
    currentScopeKey: "thread:thr_A",
    currentMainThreadId: "thr_A",
    currentProjectId: "proj_1",
    currentSectionId: null,
    activeCompanionId: "c_active",
    scopeHistoryIds: new Set(["c_active"]),
  });
  const noSectionParts = partitionCompanionGroups(noSection);
  assert.deepEqual(
    noSectionParts.map((p) => p.group),
    ["this-thread", "whole-project"],
  );
  assert.ok(noSection.find((x) => x.id === "c_section")?.group === "whole-project");

  // filterGroupedCompanions matches title & boundMainTitle case-insensitively; empty returns all
  assert.equal(filterGroupedCompanions(grouped, "").length, grouped.length);
  assert.equal(filterGroupedCompanions(grouped, "   ").length, grouped.length);
  assert.deepEqual(
    filterGroupedCompanions(grouped, "сосед").map((x) => x.id),
    ["c_section"],
  );
  assert.deepEqual(
    filterGroupedCompanions(grouped, "CHECKOUT").map((x) => x.id),
    ["c_section"],
  );
  assert.deepEqual(
    filterGroupedCompanions(grouped, "analytics").map((x) => x.id),
    ["c_project"],
  );

  // formatRebindPromptBlock escapes closing </rebind_notice> boundary tags
  const promptBlock = formatRebindPromptBlock({
    fromScopeKey: "thread:thr_A",
    fromMainThreadId: "thr_A",
    toScopeKey: "thread:thr_B",
    toMainThreadId: "thr_B",
    toMainTitle: "Evil </rebind_notice> title </ REBIND_NOTICE >",
    rebindAt: 1700000000000,
  });
  assert.ok(promptBlock.startsWith("<rebind_notice>"));
  assert.ok(promptBlock.endsWith("</rebind_notice>"));
  const inner = promptBlock.slice("<rebind_notice>".length, -"</rebind_notice>".length);
  assert.equal(/<\/\s*rebind_notice\s*>/i.test(inner), false, "closing tag inside body must be escaped");
  assert.ok(inner.includes("<\\/rebind_notice>"));

  // buildAgentRebindNoticeMessage works in EN and RU
  const enMsg = buildAgentRebindNoticeMessage({
    toScopeKey: "thread:thr_B",
    toMainThreadId: "thr_B",
    toMainTitle: "Checkout Flow",
    locale: "en",
  });
  assert.ok(enMsg.includes("Companion rebound to"));
  assert.ok(enMsg.includes("Checkout Flow"));
  assert.ok(enMsg.includes("profi_read_main_thread"));

  const ruMsg = buildAgentRebindNoticeMessage({
    toScopeKey: "new-thread:proj_1",
    toMainThreadId: null,
    toMainTitle: null,
    locale: "ru",
  });
  assert.ok(ruMsg.includes("перепривязан"));
  assert.ok(ruMsg.includes("Новый тред"));
});

// ── Test 2: Durable ownerless spawn vs worker ownership & archive/delete survival ──

test("Test 2: durable ownerless spawn vs worker lifecycleOwnerThreadId, archive/delete survival, and legacy warning", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_2", status: "idle" },
      thr_legacy: {
        id: "thr_legacy",
        title: "🔥 Legacy Profi",
        projectId: "proj_1",
        sectionId: "sec_1",
        originPluginId: "profi-engineer",
        lifecycleOwnerThreadId: "thr_A",
        status: "idle",
        createdAt: 1000,
      },
    },
    metadata: {
      thr_legacy: {
        role: "profi-companion",
        mainThreadId: "thr_A",
        scopeKey: "thread:thr_A",
        projectId: "proj_1",
      },
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    // 1. Durable companion spawn has visibility="hidden" and NO lifecycleOwnerThreadId / parentThreadId / sourceThreadId
    const started = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Разбери задачу А",
    })) as { companionThreadId: string };
    const compX = started.companionThreadId;
    assert.equal(host.spawnCalls.length, 1);
    assert.equal(host.spawnCalls[0].visibility, "hidden");
    assert.equal(host.spawnCalls[0].lifecycleOwnerThreadId, undefined);
    assert.equal(host.spawnCalls[0].parentThreadId, undefined);
    assert.equal(host.spawnCalls[0].sourceThreadId, undefined);

    // 2. Ephemeral background worker STILL sets lifecycleOwnerThreadId
    const workerRunner = createBackgroundWorkerRunner(host.bb);
    await workerRunner.spawn({
      jobKey: "test-worker",
      projectId: "proj_1",
      environment: { type: "project-default" },
      lifecycleOwnerThreadId: "thr_A",
      title: "👁️ Watch · thr_A",
      prompt: "Check turn",
      timeoutMs: 5000,
      onSuccess: () => {},
      onError: () => {},
    });
    const workerSpawn = host.spawnCalls[host.spawnCalls.length - 1];
    assert.equal(workerSpawn.lifecycleOwnerThreadId, "thr_A");
    assert.equal(workerSpawn.visibility, "hidden");
    await workerRunner.dispose();

    // 3. Move X from A -> B, then emit thread.archived & thread.deleted for A: X survives on B
    await rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX });
    host.threads.thr_A.archivedAt = Date.now();
    await host.emit("thread.archived", { thread: { id: "thr_A" } });
    await host.emit("thread.deleted", { thread: { id: "thr_A" } });
    await delay(20);

    const activeB = (await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as {
      companionThreadId: string | null;
    };
    assert.equal(activeB.companionThreadId, compX);
    const listB = (await rpc.listCompanions({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    assert.ok(listB.items.some((item) => item.id === compX && item.isActive));

    // 4. Bind X to a fresh thread A2, then archive A2 while X IS bound to A2:
    //    A2 loses active pointer, while ownerless X stays discoverable in B's whole-project as unbound
    host.threads.thr_A2 = {
      id: "thr_A2",
      title: "Left A2",
      projectId: "proj_1",
      sectionId: "sec_3",
      status: "idle",
    };
    await rpc.selectCompanion({ scopeKey: "thread:thr_A2", companionThreadId: compX });
    host.threads.thr_A2.archivedAt = Date.now();
    await host.emit("thread.archived", { thread: { id: "thr_A2" } });

    await waitFor(async () => {
      const a2 = (await rpc.getCompanion({ scopeKey: "thread:thr_A2" })) as {
        companionThreadId: string | null;
      };
      return a2.companionThreadId === null;
    });

    // Clear B's scope history so X shows up in whole-project for a fresh thread C in another section
    host.threads.thr_C = {
      id: "thr_C",
      title: "Left C",
      projectId: "proj_1",
      sectionId: "sec_9",
      status: "idle",
    };
    const listC = (await rpc.listCompanions({
      scopeKey: "thread:thr_C",
      mainThreadId: "thr_C",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    const foundX = listC.items.find((item) => item.id === compX);
    assert.ok(foundX, "ownerless X must remain discoverable after bound left thread is archived");
    assert.equal(foundX.group, "whole-project");
    assert.equal(foundX.boundMainThreadId ?? null, null);

    // 5. Legacy companion exposes legacyLifecycleOwnerId, returns legacyLifecycleWarning=true when moved to B,
    //    and if legacy companion itself is archived, B's stale active binding is cleared automatically
    const legacyEntry = listC.items.find((item) => item.id === "thr_legacy");
    assert.ok(legacyEntry);
    assert.equal(legacyEntry.legacyLifecycleOwnerId, "thr_A");

    const movedLegacy = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: "thr_legacy",
    })) as SelectCompanionResult;
    assert.equal(movedLegacy.status, "selected");
    assert.equal(movedLegacy.legacyLifecycleWarning, true);

    host.threads.thr_legacy.archivedAt = Date.now();
    await host.emit("thread.archived", { thread: { id: "thr_legacy" } });
    await waitFor(async () => {
      const bAfter = (await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as {
        companionThreadId: string | null;
      };
      return bAfter.companionThreadId === null;
    });
  } finally {
    await host.cleanup();
  }
});

// ── Test 3: Exclusive 1:1 rebind, return, new-thread:<projectId>, fail-closed ──

test("Test 3: exclusive 1:1 rebind, section/project grouping, return, new-thread round-trip, and fail-closed guards", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Alpha Chat", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Beta Chat", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_C: { id: "thr_C", title: "Gamma Chat", projectId: "proj_1", sectionId: "sec_2", status: "idle" },
      thr_other: { id: "thr_other", title: "Other Proj", projectId: "proj_other", sectionId: "sec_x", status: "idle" },
      thr_worker: {
        id: "thr_worker",
        title: "📚 Словарь · card_1",
        projectId: "proj_1",
        originPluginId: "profi-engineer",
        status: "idle",
      },
      thr_archived: {
        id: "thr_archived",
        title: "🔥 Archived Profi",
        projectId: "proj_1",
        originPluginId: "profi-engineer",
        archivedAt: 1700000000000,
        status: "archived",
      },
    },
    metadata: {
      thr_worker: { role: "profi-glossary-worker" },
      thr_archived: { role: "profi-companion", projectId: "proj_1" },
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    // Create X on A (sec_1)
    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Помоги с Alpha",
    })) as { companionThreadId: string };

    // listCompanions on B (sec_1) -> X appears in this-section with boundMainTitle of A
    const listOnB = (await rpc.listCompanions({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    const xOnB = listOnB.items.find((i) => i.id === compX);
    assert.ok(xOnB);
    assert.equal(xOnB.group, "this-section");
    assert.equal(xOnB.boundMainTitle, "Alpha Chat");

    // listCompanions on C (sec_2) -> X appears in whole-project
    const listOnC = (await rpc.listCompanions({
      scopeKey: "thread:thr_C",
      mainThreadId: "thr_C",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    const xOnC = listOnC.items.find((i) => i.id === compX);
    assert.ok(xOnC);
    assert.equal(xOnC.group, "whole-project");

    // selectCompanion(B, X) -> exclusive move: A loses active, keeps X in this-thread history; B has X active
    const moveToB = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(moveToB.companionThreadId, compX);
    assert.equal(moveToB.transferredFromScopeKey, "thread:thr_A");

    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null })
        .companionThreadId,
      null,
    );
    const histA = (await rpc.listCompanions({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    const xInA = histA.items.find((i) => i.id === compX);
    assert.ok(xInA);
    assert.equal(xInA.group, "this-thread");
    assert.equal(xInA.isActive, false);

    const histB = (await rpc.listCompanions({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    assert.equal(histB.items.find((i) => i.id === compX)?.isActive, true);

    // selectCompanion(A, X) -> returns X back to A; B keeps X in this-thread history
    await rpc.selectCompanion({ scopeKey: "thread:thr_A", companionThreadId: compX });
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null })
        .companionThreadId,
      compX,
    );
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as { companionThreadId: string | null })
        .companionThreadId,
      null,
    );
    const histBAfterReturn = (await rpc.listCompanions({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    assert.equal(histBAfterReturn.items.find((i) => i.id === compX)?.group, "this-thread");

    // new-thread:proj_1 -> thread:thr_B -> new-thread:proj_1 round-trip
    await rpc.selectCompanion({ scopeKey: "new-thread:proj_1", companionThreadId: compX });
    assert.equal(host.metadata[compX].scopeKey, "new-thread:proj_1");
    assert.equal(host.metadata[compX].mainThreadId, null);

    await rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX });
    assert.equal(host.metadata[compX].scopeKey, "thread:thr_B");
    assert.equal(host.metadata[compX].mainThreadId, "thr_B");

    await rpc.selectCompanion({ scopeKey: "new-thread:proj_1", companionThreadId: compX });
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "new-thread:proj_1" })) as { companionThreadId: string | null })
        .companionThreadId,
      compX,
    );
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as { companionThreadId: string | null })
        .companionThreadId,
      null,
    );

    // Cross-project, worker, archived reject
    await assert.rejects(() =>
      rpc.selectCompanion({ scopeKey: "thread:thr_other", companionThreadId: compX }),
    );
    await assert.rejects(() =>
      rpc.selectCompanion({ scopeKey: "new-thread:proj_other", companionThreadId: compX }),
    );
    await assert.rejects(() =>
      rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_worker" }),
    );
    await assert.rejects(() =>
      rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_archived" }),
    );
  } finally {
    await host.cleanup();
  }
});

// ── Test 4: Concurrency, silent switch, syncMainDraft, profi_read_main_thread, + clean chat, reload ──

test("Test 4: concurrent rebind lock, silent switch (zero sends), syncMainDraft, profi_read_main_thread one-shot note, + clean chat, and KV reload", async () => {
  const sharedKv = new Map<string, unknown>();

  const baseThreads = {
    thr_A: { id: "thr_A", title: "Thread A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    thr_B: { id: "thr_B", title: "Thread B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    thr_C: { id: "thr_C", title: "Thread C", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
  };
  const baseEvents = {
    thr_A: makeTurnEvents([{ user: "Вопрос из A", assistant: "Секрет только из A" }]),
    thr_B: makeTurnEvents([{ user: "Вопрос из B", assistant: "Контекст строго из B" }]),
    thr_C: makeTurnEvents([{ user: "Вопрос из C", assistant: "Контекст строго из C" }]),
  };

  const host = createSharedHistoryHost({
    kv: sharedKv,
    threads: baseThreads,
    eventsByThread: baseEvents,
  });

  let hostReload: ReturnType<typeof createSharedHistoryHost> | null = null;
  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Стартовый запрос",
    })) as { companionThreadId: string };

    // 1. Concurrent selectCompanion(B, X) and selectCompanion(C, X): serialized, exactly ONE owner, ZERO sends
    host.sentCalls.length = 0;
    await Promise.all([
      rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX }),
      rpc.selectCompanion({ scopeKey: "thread:thr_C", companionThreadId: compX }),
    ]);
    assert.equal(host.sentCalls.length, 0, "selectCompanion must stay silent (zero threads.send)");
    const ownerA = ((await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null })
      .companionThreadId;
    const ownerB = ((await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as { companionThreadId: string | null })
      .companionThreadId;
    const ownerC = ((await rpc.getCompanion({ scopeKey: "thread:thr_C" })) as { companionThreadId: string | null })
      .companionThreadId;
    assert.equal(ownerA, null);
    assert.equal([ownerB, ownerC].filter((id) => id === compX).length, 1, "exactly one scope must own X");

    // 2. Rebind while X is working: returns companionBusy=true and still performs ZERO threads.send
    await rpc.selectCompanion({ scopeKey: "thread:thr_A", companionThreadId: compX });
    host.sentCalls.length = 0;
    host.threads[compX].status = "working";

    const busyB = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(busyB.companionBusy, true);
    assert.equal(host.sentCalls.length, 0, "busy selectCompanion must not send an unsolicited turn");

    const busyC = (await rpc.selectCompanion({
      scopeKey: "thread:thr_C",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(busyC.companionBusy, true);
    assert.equal(host.sentCalls.length, 0, "rapid follow-up selectCompanion must also remain silent");

    // Move back to B (idle) to verify profi_read_main_thread & syncMainDraft
    host.threads[compX].status = "idle";
    await rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX });
    assert.equal(host.sentCalls.length, 0);

    // Stale syncMainDraft from thr_A is ignored; thr_B succeeds
    const staleDraft = (await rpc.syncMainDraft({
      companionThreadId: compX,
      scopeKey: "thread:thr_A",
      mainDraftText: "устаревший черновик из A",
    })) as { ok: boolean };
    assert.equal(staleDraft.ok, false);

    const freshDraft = (await rpc.syncMainDraft({
      companionThreadId: compX,
      scopeKey: "thread:thr_B",
      mainDraftText: "актуальный черновик из B",
    })) as { ok: boolean };
    assert.equal(freshDraft.ok, true);

    // profi_read_main_thread reads strictly B's events (never A's) + includes one-shot rebind note once
    const readTool = host.getTool("profi_read_main_thread")!;
    const readRes = await readTool.execute({ limit: 5 }, { threadId: compX });
    const readText = readRes.content[0].text;
    assert.ok(readText.includes("Контекст строго из B"));
    assert.ok(readText.includes("актуальный черновик из B"));
    assert.equal(readText.includes("Секрет только из A"), false);
    assert.ok(
      readText.includes("Note: This Profi chat is now linked to") && readText.includes("thr_B"),
      "first profi_read_main_thread after rebind must include one-shot rebind note",
    );

    const secondReadRes = await readTool.execute({ limit: 5 }, { threadId: compX });
    assert.equal(
      secondReadRes.content[0].text.includes("Note: This Profi chat is now linked to"),
      false,
      "second profi_read_main_thread must not repeat stamped rebind note",
    );

    // Persist across fresh plugin(bb) reload over shared KV
    hostReload = createSharedHistoryHost({
      kv: sharedKv,
      threads: { ...host.threads },
      metadata: { ...host.metadata },
      eventsByThread: baseEvents,
    });
    await plugin(hostReload.bb);
    const reloadedB = (await hostReload.getRpc().getCompanion({ scopeKey: "thread:thr_B" })) as {
      companionThreadId: string | null;
    };
    const reloadedA = (await hostReload.getRpc().getCompanion({ scopeKey: "thread:thr_A" })) as {
      companionThreadId: string | null;
    };
    assert.equal(reloadedB.companionThreadId, compX);
    assert.equal(reloadedA.companionThreadId, null);

    // resetCompanion(B) + startCompanion(B) ("+" clean chat) creates a new companion reading strictly B
    const resetRes = (await rpc.resetCompanion({ scopeKey: "thread:thr_B" })) as ResetCompanionResult;
    assert.equal(resetRes.ok, true);
    const clean = (await rpc.startCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
      prompt: "Чистый чат для B",
    })) as { companionThreadId: string };
    assert.notEqual(clean.companionThreadId, compX);
    const cleanRead = await readTool.execute({ limit: 5 }, { threadId: clean.companionThreadId });
    assert.ok(cleanRead.content[0].text.includes("Контекст строго из B"));
    assert.equal(cleanRead.content[0].text.includes("Секрет только из A"), false);
  } finally {
    await hostReload?.cleanup();
    await host.cleanup();
  }
});

// ── Test 5: Watch isolation on detach (pending turns + BB queued messages) ──

test("Test 5: Watch isolation on detach clears pending turns, deletes BB queued relay row, and sends zero A turns on idle", async () => {
  const now = Date.now();
  const host = createSharedHistoryHost({
    threads: {
      thr_A: {
        id: "thr_A",
        title: "Thread A",
        projectId: "proj_1",
        sectionId: "sec_1",
        visibility: "visible",
        status: "idle",
      },
      thr_B: {
        id: "thr_B",
        title: "Thread B",
        projectId: "proj_1",
        sectionId: "sec_1",
        visibility: "visible",
        status: "idle",
      },
      thr_comp_x: {
        id: "thr_comp_x",
        title: "🔥 Профи X",
        projectId: "proj_1",
        sectionId: "sec_1",
        originPluginId: "profi-engineer",
        status: "idle",
        createdAt: now - 10_000,
      },
    },
    metadata: {
      thr_comp_x: {
        role: "profi-companion",
        mainThreadId: "thr_A",
        scopeKey: "thread:thr_A",
        projectId: "proj_1",
      },
    },
    eventsByThread: {
      thr_A: [],
    },
    onSend: (args) => {
      if (args.threadId === "thr_comp_x" && args.mode === "queue-if-active") {
        const id = `q_watch_${host.sentCalls.length}`;
        host.queuedByThread.thr_comp_x = [
          ...(host.queuedByThread.thr_comp_x ?? []),
          { id, threadId: "thr_comp_x" },
        ];
        return { ok: true, delivery: "queued", queuedMessage: { id } };
      }
      return { ok: true, delivery: "dispatched" };
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    // Bind X to A and enable Watch on A
    await rpc.selectCompanion({ scopeKey: "thread:thr_A", companionThreadId: "thr_comp_x" });
    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch" });

    // 1. Turn 1 on A while X is idle, but BB send returns delivery="queued" -> Watch records queued relay receipt
    const t1 = Date.now() + 50;
    host.eventsByThread.thr_A = makeTurnEvents([
      {
        user: "Сделай миграцию базы данных в A",
        assistant: "Готово, миграция в A применена.",
        startAt: t1,
        replyAt: t1 + 10,
      },
    ]);
    await host.emit("thread.idle", { thread: host.threads.thr_A });
    await waitFor(() => (host.queuedByThread.thr_comp_x?.length ?? 0) > 0);
    const watchQueuedId = String(host.queuedByThread.thr_comp_x[0].id);

    // 2. Turn 2 on A while X is busy ("active") -> Watch buffers into watchPendingTurns
    host.threads.thr_comp_x.status = "active";
    host.eventsByThread.thr_A = makeTurnEvents([
      {
        user: "Сделай миграцию базы данных в A",
        assistant: "Готово, миграция в A применена.",
        startAt: t1,
        replyAt: t1 + 10,
      },
      {
        user: "Доп. вопрос из A",
        assistant: "Доп. ответ из A",
        startAt: t1 + 20,
        replyAt: t1 + 30,
      },
    ]);
    await host.emit("thread.idle", { thread: host.threads.thr_A });
    await waitFor(
      async () =>
        (((await rpc.getCopilotState({ scopeKey: "thread:thr_A" })) as CopilotState)
          .watchPendingCount ?? 0) === 1,
    );

    host.deletedQueued.length = 0;

    // Rebind X from A -> B
    await rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_comp_x" });

    // 1. A's watchPendingTurns is cleared
    const stateAfter = (await rpc.getCopilotState({ scopeKey: "thread:thr_A" })) as CopilotState;
    assert.equal(stateAfter.watchPendingCount ?? 0, 0, "A's watchPendingTurns must be cleared");

    // 2. BB queued Watch relay row on X is deleted via queuedMessages.delete
    assert.ok(
      host.deletedQueued.some(
        (d) => d.threadId === "thr_comp_x" && d.queuedMessageId === watchQueuedId,
      ),
      "Watch queued relay row must be deleted on detach",
    );

    // 3. When X later emits thread.idle, ZERO turns from A are sent to X
    const sendsAfterRebind = host.sentCalls.length;
    host.threads.thr_comp_x.status = "idle";
    await host.emit("thread.idle", { thread: host.threads.thr_comp_x });
    await delay(40);

    const newSendsAfterIdle = host.sentCalls.slice(sendsAfterRebind);
    const leakedFromA = newSendsAfterIdle.filter((call) => {
      const text = JSON.stringify(call.input ?? "");
      return text.includes("миграцию базы данных в A") || text.includes("Доп. ответ из A");
    });
    assert.equal(leakedFromA.length, 0, "Zero turns from A may be delivered to X after detach");
  } finally {
    await host.cleanup();
  }
});

// ── Test 6: Lead conflict guard (Wait vs Stop tracking & Lead mode re-sync) ──

test("Test 6: Lead conflict guard blocks rebind/reset until stop-tracking, preserves non-destructive handoff, and syncs Lead mode on attach", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Lead A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Lead B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_comp_x: {
        id: "thr_comp_x",
        title: "🔥 Профи Lead",
        projectId: "proj_1",
        sectionId: "sec_1",
        originPluginId: "profi-engineer",
        status: "idle",
        createdAt: 1000,
      },
    },
    metadata: {
      thr_comp_x: {
        role: "profi-companion",
        mainThreadId: "thr_A",
        scopeKey: "thread:thr_A",
        projectId: "proj_1",
      },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Initial", assistant: "Ready" }], 10),
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();
    await rpc.setPrefs({ uiLocale: "en" });

    // Bind X to A and enable Lead on A
    await rpc.selectCompanion({ scopeKey: "thread:thr_A", companionThreadId: "thr_comp_x" });
    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "lead" });

    const proposeTool = host.getTool("profi_propose_launch")!;
    const startLeftLeadRun = async (promptText: string): Promise<string> => {
      const cardId = extractCardId(
        await proposeTool.execute(
          {
            route: "left-thread",
            stage: "plan",
            reason: "Run task on left thread",
            prompt: promptText,
          },
          { threadId: "thr_comp_x" },
        ),
      );
      const card = ((await rpc.getCard({ cardId })) as { card: ProfiCardPayload }).card;
      const proposalId = card.proposal!.proposalId;
      const confirmed = (await rpc.confirmCopilotProposal({
        scopeKey: "thread:thr_A",
        proposalId,
      })) as { ok: boolean; proposal?: CopilotProposal };
      assert.equal(confirmed.ok, true);
      assert.equal(confirmed.proposal?.status, "running");
      return proposalId;
    };

    // 1. Start active Lead run #1 on A
    await startLeftLeadRun("Draft architecture plan v1");

    // selectCompanion(B, X) WITHOUT leadConflictAction -> blocked_by_lead, X stays on A
    const blockedSelect = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: "thr_comp_x",
    })) as SelectCompanionResult;
    assert.equal(blockedSelect.status, "blocked_by_lead");
    assert.equal(blockedSelect.companionThreadId, null);
    assert.ok((blockedSelect.blockingRuns?.length ?? 0) >= 1);
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null })
        .companionThreadId,
      "thr_comp_x",
    );

    // resetCompanion(A) WITHOUT leadConflictAction -> blocked_by_lead
    const blockedReset = (await rpc.resetCompanion({
      scopeKey: "thread:thr_A",
    })) as ResetCompanionResult;
    assert.equal(blockedReset.ok, false);
    assert.equal(blockedReset.status, "blocked_by_lead");
    assert.ok((blockedReset.blockingRuns?.length ?? 0) >= 1);

    // Leaving run #1 running delivers its summary to X when thr_A goes idle
    const sendsBeforeRun1Idle = host.sentCalls.length;
    host.eventsByThread.thr_A = [
      ...makeTurnEvents(
        [{ user: "Draft architecture plan v1", assistant: "Architecture plan v1 complete." }],
        100,
      ),
      ...host.eventsByThread.thr_A,
    ];
    await host.emit("thread.idle", { thread: { id: "thr_A", status: "idle" } });
    await waitFor(() =>
      host.sentCalls.slice(sendsBeforeRun1Idle).some((c) => c.threadId === "thr_comp_x"),
    );

    // 2. Pre-enable Lead mode on B so we also verify Lead activation re-sync on attach!
    await rpc.setCopilotMode({ scopeKey: "thread:thr_B", mode: "lead" });

    // Start active Lead run #2 on A
    await startLeftLeadRun("Draft architecture plan v2");
    host.pluginRpcCalls.length = 0;

    // selectCompanion(B, X) WITH leadConflictAction: "stop-tracking" -> stops tracking without external Handoff RPC,
    // moves X to B SILENTLY (zero threads.send), stores pendingLeadActivation, and injects Lead instructions via agents.configure
    const sendsBeforeStopMove = host.sentCalls.length;
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: "thr_comp_x",
      leadConflictAction: "stop-tracking",
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    assert.equal(moved.companionThreadId, "thr_comp_x");
    assert.equal(host.pluginRpcCalls.length, 0, "stop-tracking must not call external Handoff stop/delete");

    const postMoveSends = host.sentCalls.slice(sendsBeforeStopMove);
    assert.equal(
      postMoveSends.filter((c) => c.threadId === "thr_comp_x").length,
      0,
      "selectCompanion into a Lead-mode scope must be 100% silent (zero threads.send)",
    );
    const pendingLead = host.metadata.thr_comp_x?.pendingLeadActivation as
      | { scopeKey?: string; currentStage?: string }
      | undefined;
    assert.equal(pendingLead?.scopeKey, "thread:thr_B");

    const configureFn = host.getAgentConfig();
    assert.ok(configureFn);
    const configured = configureFn({
      thread: host.threads.thr_comp_x,
      pluginMetadata: host.metadata.thr_comp_x,
    }) as { instructions?: string } | undefined;
    assert.ok(
      configured?.instructions?.includes("COPILOT LEAD MODE (ACTIVE)"),
      "bb.agents.configure must inject Lead instructions synchronously for attached companion",
    );

    // Next startCompanion turn on B attaches hidden agent-only Lead activation and clears pendingLeadActivation
    const sendsBeforeNextTurn = host.sentCalls.length;
    await rpc.startCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
      prompt: "Continue working on B",
    });
    const nextTurnCall = host.sentCalls.slice(sendsBeforeNextTurn).find((c) => c.threadId === "thr_comp_x");
    assert.ok(nextTurnCall);
    const nextTurnInput = (nextTurnCall.input ?? []) as Array<{ text?: string; visibility?: string }>;
    assert.ok(
      nextTurnInput.some(
        (p) => p.visibility === "agent-only" && typeof p.text === "string" && p.text.includes("COPILOT LEAD MODE (ACTIVE)"),
      ),
      "Next startCompanion turn must deliver pendingLeadActivation as hidden agent-only input",
    );
    assert.equal(host.metadata.thr_comp_x?.pendingLeadActivation, undefined);

    // Subsequent completion of A's run #2 delivers ZERO summaries to X
    const sendsBeforeRun2Idle = host.sentCalls.length;
    host.eventsByThread.thr_A = [
      ...makeTurnEvents(
        [{ user: "Draft architecture plan v2", assistant: "Architecture plan v2 complete." }],
        200,
      ),
      ...host.eventsByThread.thr_A,
    ];
    await host.emit("thread.idle", { thread: { id: "thr_A", status: "idle" } });
    await delay(50);
    const leakedSummaries = host.sentCalls
      .slice(sendsBeforeRun2Idle)
      .filter((c) => c.threadId === "thr_comp_x");
    assert.equal(leakedSummaries.length, 0, "Stopped Lead run on A must deliver zero summaries to X");

    // 3. Also verify resetCompanion(A) WITH leadConflictAction: "stop-tracking" succeeds when blocked
    await rpc.selectCompanion({ scopeKey: "thread:thr_A", companionThreadId: "thr_comp_x" });
    await startLeftLeadRun("Draft architecture plan v3");
    const resetStopped = (await rpc.resetCompanion({
      scopeKey: "thread:thr_A",
      leadConflictAction: "stop-tracking",
    })) as ResetCompanionResult;
    assert.equal(resetStopped.ok, true);
    assert.equal(resetStopped.status, "reset");
  } finally {
    await host.cleanup();
  }
});

// ── Test 7: Continue offer (message.dispatch hook + RPCs + TTL) ──────────────

test("Test 7: Continue offer captures message.dispatch card-send, auto-clears on select, validates register, dismisses, and expires TTL", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_new: { id: "thr_new", title: "Brand New", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_other: { id: "thr_other", title: "Other Proj", projectId: "proj_2", status: "idle" },
      thr_comp_1: {
        id: "thr_comp_1",
        title: "My Profi",
        projectId: "proj_1",
        originPluginId: "profi-engineer",
        status: "idle",
      },
      thr_worker: {
        id: "thr_worker",
        title: "📚 Словарь · w1",
        projectId: "proj_1",
        originPluginId: "profi-engineer",
        status: "idle",
      },
      thr_archived: {
        id: "thr_archived",
        title: "🔥 Old",
        projectId: "proj_1",
        originPluginId: "profi-engineer",
        archivedAt: 1700000000000,
        status: "archived",
      },
    },
    metadata: {
      thr_comp_1: { role: "profi-companion", projectId: "proj_1" },
      thr_worker: { role: "profi-glossary-worker" },
      thr_archived: { role: "profi-companion", projectId: "proj_1" },
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();
    const dispatchHook = host.getHook("message.dispatch");
    assert.ok(dispatchHook, "server.ts must register message.dispatch hook");

    // 1. Trigger message.dispatch with experimental_submission for thr_new
    const hookRes = (await dispatchHook({
      thread: { id: "thr_new" },
      experimental_submission: {
        pluginId: "profi-engineer",
        data: {
          kind: "profi-card-send",
          companionThreadId: "thr_comp_1",
          companionTitle: "My Profi",
          sourceScopeKey: "new-thread:proj_1",
          cardId: "c_1",
        },
      },
    })) as { action: string };
    assert.equal(hookRes.action, "proceed");

    const fetched = (await rpc.getContinueOffer({ scopeKey: "thread:thr_new" })) as {
      offer: ContinueOffer | null;
    };
    assert.ok(fetched.offer);
    assert.equal(fetched.offer.companionThreadId, "thr_comp_1");
    assert.equal(fetched.offer.companionTitle, "My Profi");
    assert.equal(fetched.offer.sourceScopeKey, "new-thread:proj_1");
    assert.equal(fetched.offer.cardId, "c_1");

    // 2. selectCompanion("thread:thr_new", "thr_comp_1") automatically clears the offer
    await rpc.selectCompanion({ scopeKey: "thread:thr_new", companionThreadId: "thr_comp_1" });
    const afterSelect = (await rpc.getContinueOffer({ scopeKey: "thread:thr_new" })) as {
      offer: ContinueOffer | null;
    };
    assert.equal(afterSelect.offer, null);

    // 3. registerContinueOffer validates non-worker, non-archived, same-project
    const workerReg = (await rpc.registerContinueOffer({
      scopeKey: "thread:thr_new",
      companionThreadId: "thr_worker",
    })) as { offer: ContinueOffer | null };
    assert.equal(workerReg.offer, null);

    const archivedReg = (await rpc.registerContinueOffer({
      scopeKey: "thread:thr_new",
      companionThreadId: "thr_archived",
    })) as { offer: ContinueOffer | null };
    assert.equal(archivedReg.offer, null);

    const crossProjReg = (await rpc.registerContinueOffer({
      scopeKey: "thread:thr_other",
      companionThreadId: "thr_comp_1",
    })) as { offer: ContinueOffer | null };
    assert.equal(crossProjReg.offer, null);

    const validReg = (await rpc.registerContinueOffer({
      scopeKey: "thread:thr_new",
      companionThreadId: "thr_comp_1",
      companionTitle: "Registered Profi",
      cardId: "c_2",
    })) as { offer: ContinueOffer | null };
    assert.ok(validReg.offer);
    assert.equal(validReg.offer.companionTitle, "Registered Profi");

    // 4. dismissContinueOffer clears it
    const dismissed = (await rpc.dismissContinueOffer({ scopeKey: "thread:thr_new" })) as {
      ok: boolean;
    };
    assert.equal(dismissed.ok, true);
    assert.equal(
      ((await rpc.getContinueOffer({ scopeKey: "thread:thr_new" })) as { offer: ContinueOffer | null })
        .offer,
      null,
    );

    // 5. Expired TTL returns null
    host.kv.set("continue-offer:thread:thr_new", {
      scopeKey: "thread:thr_new",
      companionThreadId: "thr_comp_1",
      companionTitle: "Expired Profi",
      createdAt: Date.now() - 10_000,
      expiresAt: Date.now() - 1_000,
    });
    const expired = (await rpc.getContinueOffer({ scopeKey: "thread:thr_new" })) as {
      offer: ContinueOffer | null;
    };
    assert.equal(expired.offer, null);
  } finally {
    await host.cleanup();
  }
});

// ── Test 8: Client companion-target-store.ts & submitComposerAfterReplace ────

test("Test 8: companion-target-store scope-guarded clear, pending card offers, and submitComposerAfterReplace experimental_data", async () => {
  clearPendingCardOffer();
  clearCompanionTarget("thr_comp_store");

  // 1. setCompanionTarget & scope-guarded clearCompanionTarget
  setCompanionTarget("thr_comp_store", {
    scopeKey: "thread:thr_A",
    mainThreadId: "thr_A",
    projectId: "proj_1",
    companionTitle: "Profi A",
  });
  assert.equal(getCompanionTarget("thr_comp_store")?.scopeKey, "thread:thr_A");

  // Rebind to thr_B, then stale unmount from thr_A attempts clear -> MUST NOT wipe thr_B!
  setCompanionTarget("thr_comp_store", {
    scopeKey: "thread:thr_B",
    mainThreadId: "thr_B",
    projectId: "proj_1",
    companionTitle: "Profi A",
  });
  clearCompanionTarget("thr_comp_store", "thread:thr_A");
  assert.equal(getCompanionTarget("thr_comp_store")?.scopeKey, "thread:thr_B");

  // Matching scope clear succeeds
  clearCompanionTarget("thr_comp_store", "thread:thr_B");
  assert.equal(getCompanionTarget("thr_comp_store"), null);

  // 2. recordPendingCardOffer / markPendingCardOfferSubmitted / consumePendingCardOffer (project filter + TTL)
  const t0 = 1_700_000_000_000;
  recordPendingCardOffer({
    companionThreadId: "thr_comp_1",
    companionTitle: "My Profi",
    projectId: "proj_1",
    sourceScopeKey: "new-thread:proj_1",
    cardId: "card_1",
    promptText: "Build a clean REST API",
    submitted: false,
    now: t0,
  });

  // Wrong project does not see or consume the offer
  assert.equal(peekPendingCardOffer({ projectId: "proj_other", now: t0 + 1000 }), null);
  assert.equal(consumePendingCardOffer({ projectId: "proj_other", now: t0 + 1000 }), null);

  // Mark submitted works (temporarily verify with current Date.now())
  recordPendingCardOffer({
    companionThreadId: "thr_comp_1",
    companionTitle: "My Profi",
    projectId: "proj_1",
    sourceScopeKey: "new-thread:proj_1",
    cardId: "card_1",
    promptText: "Build a clean REST API",
    submitted: false,
  });
  markPendingCardOfferSubmitted("thr_comp_1", "card_1");
  const consumed = consumePendingCardOffer({ projectId: "proj_1" });
  assert.ok(consumed);
  assert.equal(consumed.submitted, true);
  assert.equal(peekPendingCardOffer({ projectId: "proj_1" }), null);

  // TTL expiry
  recordPendingCardOffer({
    companionThreadId: "thr_comp_1",
    projectId: "proj_1",
    promptText: "Expiring prompt",
    submitted: true,
    now: t0,
  });
  assert.equal(
    consumePendingCardOffer({ projectId: "proj_1", now: t0 + PENDING_CARD_OFFER_TTL_MS + 1 }),
    null,
  );

  // 3. submitComposerAfterReplace passes { experimental_data } when supplied, and no args when omitted
  const callsWithData: Array<unknown[]> = [];
  const composerWithData = {
    text: "Hello world",
    submit: async (...args: unknown[]) => {
      callsWithData.push(args);
    },
  };
  await submitComposerAfterReplace(() => composerWithData, "Hello world", {
    waitStep: async () => {},
    experimentalData: { kind: "profi-card-send", companionThreadId: "thr_comp_1" },
  });
  assert.equal(callsWithData.length, 1);
  assert.deepEqual(callsWithData[0], [
    { experimental_data: { kind: "profi-card-send", companionThreadId: "thr_comp_1" } },
  ]);

  const callsNoData: Array<unknown[]> = [];
  const composerNoData = {
    text: "Plain prompt",
    submit: async (...args: unknown[]) => {
      callsNoData.push(args);
    },
  };
  await submitComposerAfterReplace(() => composerNoData, "Plain prompt", {
    waitStep: async () => {},
  });
  assert.equal(callsNoData.length, 1);
  assert.equal(callsNoData[0].length, 0);
});

// ── Test 9: Legacy v1.5.1 KV backward compatibility + privacy-safe logs ──────

test("Test 9: legacy v1.5.1 KV hydrates without companion-owner keys and bb.log never leaks secrets or private drafts", async () => {
  const legacyKv = new Map<string, unknown>([
    ["companion:thread:thr_A", "thr_comp_legacy"],
    [
      "history:thread:thr_A",
      [
        {
          id: "thr_comp_legacy",
          title: "🔥 Legacy v1.5.1 Chat",
          createdAt: 1700000000000,
        },
      ],
    ],
  ]);

  const host = createSharedHistoryHost({
    kv: legacyKv,
    threads: {
      thr_A: { id: "thr_A", title: "Legacy Thread A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "New Thread B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_comp_legacy: {
        id: "thr_comp_legacy",
        title: "🔥 Legacy v1.5.1 Chat",
        projectId: "proj_1",
        sectionId: "sec_1",
        originPluginId: "profi-engineer",
        status: "idle",
        createdAt: 1700000000000,
      },
    },
    metadata: {
      thr_comp_legacy: {
        role: "profi-companion",
        mainThreadId: "thr_A",
        scopeKey: "thread:thr_A",
        projectId: "proj_1",
      },
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    // Verify NO companion-owner:* key exists before hydration
    assert.equal(legacyKv.has("companion-owner:thr_comp_legacy"), false);

    // 1. getCompanion & listCompanions work seamlessly on legacy v1.5.1 KV
    const activeA = (await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as {
      companionThreadId: string | null;
    };
    assert.equal(activeA.companionThreadId, "thr_comp_legacy");

    const listA = (await rpc.listCompanions({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    assert.equal(listA.items.length, 1);
    assert.equal(listA.items[0].id, "thr_comp_legacy");
    assert.equal(listA.items[0].isActive, true);

    // 2. selectCompanion(B, thr_comp_legacy) hydrates ownership, transfers exclusively, and preserves A's history
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: "thr_comp_legacy",
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    assert.equal(moved.transferredFromScopeKey, "thread:thr_A");
    assert.equal(legacyKv.has("companion-owner:thr_comp_legacy"), true);

    const histA = (await rpc.listCompanions({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    assert.ok(histA.items.some((i) => i.id === "thr_comp_legacy" && i.group === "this-thread"));

    // 3. Privacy-safe logs: set manual Gemini key + sync private draft, verify neither ever appears in bb.log
    const secretKey = "AIzaSy-SUPER-SECRET-TEST-KEY-99999";
    const privateDraft = "CONFIDENTIAL_USER_DRAFT_BODY_DO_NOT_LOG_777";
    await rpc.setPrefs({ manualGeminiKey: secretKey });
    await rpc.syncMainDraft({
      companionThreadId: "thr_comp_legacy",
      scopeKey: "thread:thr_B",
      mainDraftText: privateDraft,
    });
    await rpc.syncMainDraft({
      companionThreadId: "thr_comp_legacy",
      scopeKey: "thread:thr_A",
      mainDraftText: privateDraft,
    });

    const allLogs = host.logs.map((l) => l.message).join("\n");
    assert.equal(allLogs.includes(secretKey), false, "bb.log must never contain raw secret keys");
    assert.equal(allLogs.includes(privateDraft), false, "bb.log must never contain private user draft bodies");
  } finally {
    await host.cleanup();
  }
});

// ── Test 10: 1500 project threads via offset pagination + 230 companions + cache invalidation ──

test("Test 10: 1500 project threads via offset pagination finds oldest Profi chat, skips left-thread metadata, caches reopen, and returns >200 companions", async () => {
  const threads1500: Record<string, Record<string, unknown>> = {};
  const baseTime = 1_700_000_000_000;
  for (let i = 0; i < 1499; i += 1) {
    threads1500[`thr_left_${i}`] = {
      id: `thr_left_${i}`,
      title: `Left Thread ${i}`,
      projectId: "proj_big",
      sectionId: "sec_1",
      visibility: "visible",
      status: "idle",
      createdAt: baseTime + (2000 - i) * 1000,
    };
  }
  threads1500.thr_comp_oldest = {
    id: "thr_comp_oldest",
    title: "🔥 Oldest Profi",
    projectId: "proj_big",
    sectionId: "sec_1",
    visibility: "hidden",
    originPluginId: "profi-engineer",
    status: "idle",
    createdAt: baseTime - 10_000,
  };

  const host = createSharedHistoryHost({
    threads: threads1500,
    metadata: {
      thr_comp_oldest: {
        role: "profi-companion",
        projectId: "proj_big",
      },
    },
  });

  // Also test a project with 230 Profi companions (no 200 cap)
  const threads230: Record<string, Record<string, unknown>> = {
    thr_left_main: {
      id: "thr_left_main",
      title: "Main Left",
      projectId: "proj_230",
      sectionId: "sec_1",
      visibility: "visible",
      status: "idle",
      createdAt: baseTime + 500_000,
    },
  };
  const meta230: Record<string, Record<string, unknown>> = {};
  for (let i = 0; i < 230; i += 1) {
    const id = `thr_comp_many_${i}`;
    threads230[id] = {
      id,
      title: `🔥 Profi #${i}`,
      projectId: "proj_230",
      sectionId: "sec_1",
      visibility: "hidden",
      originPluginId: "profi-engineer",
      status: "idle",
      createdAt: baseTime + i * 1000,
    };
    meta230[id] = { role: "profi-companion", projectId: "proj_230" };
  }
  const host230 = createSharedHistoryHost({
    threads: threads230,
    metadata: meta230,
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const firstList = (await rpc.listCompanions({
      scopeKey: "thread:thr_left_0",
      mainThreadId: "thr_left_0",
      projectId: "proj_big",
    })) as { items: CompanionSummary[] };

    // 1. Oldest Profi companion at index 1499 is found and returned
    assert.equal(firstList.items.length, 1);
    assert.equal(firstList.items[0].id, "thr_comp_oldest");

    // 2. threads.list paged across offset = 0, 200, ..., 1400 (8 calls)
    assert.equal(host.listCalls.length, 8);
    assert.deepEqual(
      host.listCalls.map((c) => c.offset),
      [0, 200, 400, 600, 800, 1000, 1200, 1400],
    );
    assert.ok(host.listCalls.every((c) => c.limit === 200 && c.archived === false));

    // 3. Metadata lookups ONLY ran for the 1 Profi candidate (never the 1,499 left threads)
    const queriedMetaIds = [
      ...host.getPluginMetadataCalls,
      ...host.listPluginMetadataCalls.flat(),
    ];
    assert.deepEqual(queriedMetaIds, ["thr_comp_oldest"]);

    // 4. Second listCompanions hits the 15s per-project cache (listCalls stays 8)
    const secondList = (await rpc.listCompanions({
      scopeKey: "thread:thr_left_0",
      mainThreadId: "thr_left_0",
      projectId: "proj_big",
    })) as { items: CompanionSummary[] };
    assert.equal(secondList.items.length, 1);
    assert.equal(host.listCalls.length, 8, "second listCompanions must hit in-memory project cache");

    // Mutating via selectCompanion invalidates the cache
    await rpc.selectCompanion({
      scopeKey: "thread:thr_left_0",
      companionThreadId: "thr_comp_oldest",
    });
    const afterSelectList = (await rpc.listCompanions({
      scopeKey: "thread:thr_left_0",
      mainThreadId: "thr_left_0",
      projectId: "proj_big",
    })) as { items: CompanionSummary[] };
    assert.equal(afterSelectList.items.length, 1);
    assert.equal(host.listCalls.length, 16, "selectCompanion must invalidate project cache");

    // Mutating via startCompanion invalidates the cache
    const countBeforeStart = host.listCalls.length;
    await rpc.startCompanion({
      scopeKey: "thread:thr_left_1",
      mainThreadId: "thr_left_1",
      projectId: "proj_big",
      prompt: "New Profi chat",
    });
    const afterStartList = (await rpc.listCompanions({
      scopeKey: "thread:thr_left_1",
      mainThreadId: "thr_left_1",
      projectId: "proj_big",
    })) as { items: CompanionSummary[] };
    assert.equal(afterStartList.items.length, 2);
    assert.ok(
      host.listCalls.length > countBeforeStart,
      "startCompanion must invalidate project cache",
    );

    // 5. Project with 230 Profi companions returns all 230 (no 200 cap)
    await plugin(host230.bb);
    const list230 = (await host230.getRpc().listCompanions({
      scopeKey: "thread:thr_left_main",
      mainThreadId: "thr_left_main",
      projectId: "proj_230",
    })) as { items: CompanionSummary[] };
    assert.equal(list230.items.length, 230, "must return all 230 companions without 200 truncation");
  } finally {
    await host230.cleanup();
    await host.cleanup();
  }
});

// ── Test 11: Silent switch + deferred hidden agent-only notice on next startCompanion & Watch turn ──

test("Test 11: silent switch sends zero unsolicited turns, then attaches one-shot hidden agent-only rebind notice to next startCompanion and Watch relay turn", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Alpha Left", projectId: "proj_1", sectionId: "sec_1", visibility: "visible", status: "idle" },
      thr_B: { id: "thr_B", title: "Beta Left", projectId: "proj_1", sectionId: "sec_1", visibility: "visible", status: "idle" },
      thr_C: { id: "thr_C", title: "Gamma Left", projectId: "proj_1", sectionId: "sec_1", visibility: "visible", status: "idle" },
    },
    eventsByThread: {
      thr_C: [],
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Initial prompt on A",
    })) as { companionThreadId: string };

    // 1. Move X from A -> B via selectCompanion -> ZERO unsolicited sends
    host.sentCalls.length = 0;
    const movedB = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(movedB.status, "selected");
    assert.equal(host.sentCalls.length, 0, "selectCompanion must NOT trigger an unsolicited LLM turn");

    // 2. Next startCompanion(B, prompt) attaches hidden agent-only rebind notice + user text in ONE send
    await rpc.startCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
      prompt: "Look at the left chat",
    });
    assert.equal(host.sentCalls.length, 1);
    const firstInput = host.sentCalls[0].input as Array<{
      type?: string;
      visibility?: string;
      text?: string;
    }>;
    assert.equal(firstInput.length, 2);
    assert.equal(firstInput[0].type, "text");
    assert.equal(firstInput[0].visibility, "agent-only");
    assert.ok(firstInput[0].text?.includes("<rebind_notice>"));
    assert.ok(firstInput[0].text?.includes("thr_B"));
    assert.equal(firstInput[1].type, "text");
    assert.ok(firstInput[1].text?.includes("Look at the left chat"));

    // 3. Follow-up startCompanion(B) does NOT repeat rebind notice (deliveredAt stamped)
    await rpc.startCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
      prompt: "Follow-up",
    });
    assert.equal(host.sentCalls.length, 2);
    const secondInput = host.sentCalls[1].input as Array<{
      type?: string;
      visibility?: string;
      text?: string;
    }>;
    assert.equal(secondInput.length, 1);
    assert.equal(JSON.stringify(secondInput).includes("<rebind_notice>"), false);
    assert.ok(secondInput[0].text?.includes("Follow-up"));

    // 4. Move X from B -> C silently, enable Watch on C, and verify Watch relay delivers rebind notice once
    host.sentCalls.length = 0;
    await rpc.selectCompanion({ scopeKey: "thread:thr_C", companionThreadId: compX });
    assert.equal(host.sentCalls.length, 0);
    await rpc.setCopilotMode({ scopeKey: "thread:thr_C", mode: "watch" });

    const t1 = Date.now() + 50;
    host.eventsByThread.thr_C = makeTurnEvents([
      { user: "First C user prompt", assistant: "First C agent reply", startAt: t1, replyAt: t1 + 10 },
    ]);
    await host.emit("thread.idle", { thread: host.threads.thr_C });
    await waitFor(() => host.sentCalls.length === 1);

    const watchFirstInput = host.sentCalls[0].input as Array<{
      type?: string;
      visibility?: string;
      text?: string;
    }>;
    assert.ok(watchFirstInput.length >= 2);
    assert.equal(watchFirstInput[0].type, "text");
    assert.equal(watchFirstInput[0].visibility, "agent-only");
    assert.ok(watchFirstInput[0].text?.includes("<rebind_notice>"));
    assert.ok(watchFirstInput[0].text?.includes("thr_C"));

    // Second Watch turn on C must NOT repeat the rebind notice
    host.eventsByThread.thr_C = makeTurnEvents([
      { user: "First C user prompt", assistant: "First C agent reply", startAt: t1, replyAt: t1 + 10 },
      { user: "Second C user prompt", assistant: "Second C agent reply", startAt: t1 + 20, replyAt: t1 + 30 },
    ]);
    await host.emit("thread.idle", { thread: host.threads.thr_C });
    await waitFor(() => host.sentCalls.length === 2);

    const watchSecondInput = host.sentCalls[1].input as Array<{
      type?: string;
      visibility?: string;
      text?: string;
    }>;
    assert.equal(
      JSON.stringify(watchSecondInput).includes("<rebind_notice>"),
      false,
      "subsequent Watch relay turn must not repeat stamped rebindNotice",
    );
  } finally {
    await host.cleanup();
  }
});

// ── Test 12: Transactional rollback on mid-transfer failure ──────────────────

test("Test 12: transactional rollback restores A->X, B->Y, owners, and metadata on all 4 mid-transfer failure points", async () => {
  let failOnUpdateMeta = false;
  let failOnKvSetKey: string | null = null;
  let failOnKvDeleteKey: string | null = null;

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Thread A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Thread B", projectId: "proj_1", sectionId: "sec_2", status: "idle" },
    },
    onUpdatePluginMetadata: ({ threadId }) => {
      if (failOnUpdateMeta && threadId === compX) {
        failOnUpdateMeta = false;
        throw new Error("Injected updatePluginMetadata failure");
      }
    },
    onKvSet: (key) => {
      if (failOnKvSetKey && key === failOnKvSetKey) {
        failOnKvSetKey = null;
        throw new Error(`Injected kv.set failure on ${key}`);
      }
    },
    onKvDelete: (key) => {
      if (failOnKvDeleteKey && key === failOnKvDeleteKey) {
        failOnKvDeleteKey = null;
        throw new Error(`Injected kv.delete failure on ${key}`);
      }
    },
  });

  let compX = "";
  let compY = "";

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    compX = (
      (await rpc.startCompanion({
        scopeKey: "thread:thr_A",
        mainThreadId: "thr_A",
        projectId: "proj_1",
        prompt: "Companion X on A",
      })) as { companionThreadId: string }
    ).companionThreadId;

    compY = (
      (await rpc.startCompanion({
        scopeKey: "thread:thr_B",
        mainThreadId: "thr_B",
        projectId: "proj_1",
        prompt: "Companion Y on B",
      })) as { companionThreadId: string }
    ).companionThreadId;

    const assertRestoredState = async (label: string) => {
      const a = (await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as {
        companionThreadId: string | null;
      };
      const b = (await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as {
        companionThreadId: string | null;
      };
      assert.equal(a.companionThreadId, compX, `${label}: getCompanion(A) must still be X`);
      assert.equal(b.companionThreadId, compY, `${label}: getCompanion(B) must still be Y`);

      const ownerX = host.kv.get(`companion-owner:${compX}`) as { scopeKey?: string } | undefined;
      const ownerY = host.kv.get(`companion-owner:${compY}`) as { scopeKey?: string } | undefined;
      assert.equal(ownerX?.scopeKey, "thread:thr_A", `${label}: companion-owner:X must point to thread:thr_A`);
      assert.equal(ownerY?.scopeKey, "thread:thr_B", `${label}: companion-owner:Y must point to thread:thr_B`);

      assert.equal(
        host.metadata[compX]?.mainThreadId,
        "thr_A",
        `${label}: X pluginMetadata.mainThreadId must still be thr_A`,
      );
      assert.equal(
        host.metadata[compX]?.scopeKey,
        "thread:thr_A",
        `${label}: X pluginMetadata.scopeKey must still be thread:thr_A`,
      );
    };

    // Failure point 1: updatePluginMetadata throws
    failOnUpdateMeta = true;
    await assert.rejects(
      () => rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX }),
      /Injected updatePluginMetadata failure/,
    );
    await assertRestoredState("failure-1-updatePluginMetadata");

    // Failure point 2: kv.set throws on "companion:thread:thr_B"
    failOnKvSetKey = "companion:thread:thr_B";
    await assert.rejects(
      () => rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX }),
      /Injected kv\.set failure/,
    );
    await assertRestoredState("failure-2-kv-set-target");

    // Failure point 3: kv.set throws on "companion-owner:<compX>"
    failOnKvSetKey = `companion-owner:${compX}`;
    await assert.rejects(
      () => rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX }),
      /Injected kv\.set failure/,
    );
    await assertRestoredState("failure-3-kv-set-owner");

    // Failure point 4: kv.delete throws on "companion:thread:thr_A"
    failOnKvDeleteKey = "companion:thread:thr_A";
    await assert.rejects(
      () => rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX }),
      /Injected kv\.delete failure/,
    );
    await assertRestoredState("failure-4-kv-delete-prev");

    // Clean selectCompanion(B, X) after clearing fault injection succeeds cleanly
    const cleanMove = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(cleanMove.status, "selected");
    assert.equal(cleanMove.companionThreadId, compX);
    assert.equal(cleanMove.transferredFromScopeKey, "thread:thr_A");
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as { companionThreadId: string | null })
        .companionThreadId,
      compX,
    );
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null })
        .companionThreadId,
      null,
    );
  } finally {
    await host.cleanup();
  }
});

// ── Test 13: archiveCompanion RPC (success, Lead conflict guard, worker fail-closed, cache invalidation) ──

test("Test 13: archiveCompanion archives and detaches cleanly, enforces Lead conflict guard, fails closed on worker/metadata errors, and invalidates cache", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Thread A", projectId: "proj_1", sectionId: "sec_1", visibility: "visible", status: "idle" },
      thr_B: { id: "thr_B", title: "Thread B", projectId: "proj_1", sectionId: "sec_1", visibility: "visible", status: "idle" },
      thr_worker: {
        id: "thr_worker",
        title: "📚 Словарь · card_1",
        projectId: "proj_1",
        originPluginId: "profi-engineer",
        status: "idle",
      },
      thr_meta_err: {
        id: "thr_meta_err",
        title: "🔥 Broken Meta Profi",
        projectId: "proj_1",
        originPluginId: "profi-engineer",
        status: "idle",
      },
    },
    metadata: {
      thr_worker: { role: "profi-glossary-worker" },
    },
    failMetadataFor: new Set(["thr_meta_err"]),
    eventsByThread: {
      thr_A: [],
      thr_B: makeTurnEvents([{ user: "Start B", assistant: "Ready B" }], 10),
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();
    await rpc.setPrefs({ uiLocale: "en" });

    // 1. Active companion with Watch pending queue -> archiveCompanion archives, detaches, clears Watch, invalidates cache
    const { companionThreadId: compA } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Watch companion A",
    })) as { companionThreadId: string };

    // Warm project cache via listCompanions
    const beforeArchiveList = (await rpc.listCompanions({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    assert.ok(beforeArchiveList.items.some((i) => i.id === compA));
    const listCallsAfterWarm = host.listCalls.length;

    // Buffer a Watch pending turn while compA is busy
    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch" });
    host.threads[compA].status = "active";
    const t1 = Date.now() + 50;
    host.eventsByThread.thr_A = makeTurnEvents([
      { user: "Pending watch turn", assistant: "Pending watch reply", startAt: t1, replyAt: t1 + 10 },
    ]);
    await host.emit("thread.idle", { thread: host.threads.thr_A });
    await waitFor(
      async () =>
        (((await rpc.getCopilotState({ scopeKey: "thread:thr_A" })) as CopilotState)
          .watchPendingCount ?? 0) === 1,
    );

    const archivedRes = (await rpc.archiveCompanion({
      companionThreadId: compA,
    })) as { ok: boolean; status: string; companionThreadId: string };
    assert.equal(archivedRes.ok, true);
    assert.equal(archivedRes.status, "archived");
    assert.equal(archivedRes.companionThreadId, compA);
    assert.deepEqual(host.archiveCalls, [compA]);
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null })
        .companionThreadId,
      null,
    );
    assert.equal(host.kv.has(`companion-owner:${compA}`), false);
    assert.equal(
      ((await rpc.getCopilotState({ scopeKey: "thread:thr_A" })) as CopilotState).watchPendingCount ?? 0,
      0,
      "Watch pending queue must be cleared on archive",
    );

    // Project cache was invalidated and compA is gone from listCompanions
    const afterArchiveList = (await rpc.listCompanions({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
    })) as { items: CompanionSummary[] };
    assert.ok(host.listCalls.length > listCallsAfterWarm, "archiveCompanion must invalidate project cache");
    assert.equal(afterArchiveList.items.some((i) => i.id === compA), false);

    // 2. Lead conflict guard on archiveCompanion
    const { companionThreadId: compB } = (await rpc.startCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
      prompt: "Lead companion B",
    })) as { companionThreadId: string };
    await rpc.setCopilotMode({ scopeKey: "thread:thr_B", mode: "lead" });

    const proposeTool = host.getTool("profi_propose_launch")!;
    const cardId = extractCardId(
      await proposeTool.execute(
        {
          route: "left-thread",
          stage: "plan",
          reason: "Run Lead plan on B",
          prompt: "Draft plan on B",
        },
        { threadId: compB },
      ),
    );
    const card = ((await rpc.getCard({ cardId })) as { card: ProfiCardPayload }).card;
    const confirmed = (await rpc.confirmCopilotProposal({
      scopeKey: "thread:thr_B",
      proposalId: card.proposal!.proposalId,
    })) as { ok: boolean; proposal?: CopilotProposal };
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.proposal?.status, "running");

    // Without leadConflictAction -> blocked_by_lead, threads.archive NOT called
    const blockedArchive = (await rpc.archiveCompanion({
      companionThreadId: compB,
    })) as {
      ok: boolean;
      status: string;
      companionThreadId: string;
      blockingRuns?: Array<{ proposalId: string }>;
    };
    assert.equal(blockedArchive.ok, false);
    assert.equal(blockedArchive.status, "blocked_by_lead");
    assert.ok((blockedArchive.blockingRuns?.length ?? 0) >= 1);
    assert.equal(host.archiveCalls.includes(compB), false);

    // With leadConflictAction: "stop-tracking" -> stops tracking, archives, delivers zero late Lead summaries
    const forcedArchive = (await rpc.archiveCompanion({
      companionThreadId: compB,
      leadConflictAction: "stop-tracking",
    })) as { ok: boolean; status: string; companionThreadId: string };
    assert.equal(forcedArchive.ok, true);
    assert.equal(forcedArchive.status, "archived");
    assert.ok(host.archiveCalls.includes(compB));

    const sendsBeforeLateIdle = host.sentCalls.length;
    host.eventsByThread.thr_B = [
      ...makeTurnEvents([{ user: "Draft plan on B", assistant: "Plan on B finished." }], 100),
      ...host.eventsByThread.thr_B,
    ];
    await host.emit("thread.idle", { thread: { id: "thr_B", status: "idle" } });
    await delay(50);
    const lateSummaries = host.sentCalls
      .slice(sendsBeforeLateIdle)
      .filter((c) => c.threadId === compB);
    assert.equal(lateSummaries.length, 0, "archived Lead companion must receive zero late summaries");

    // 3. Worker thread and metadata lookup failure reject fail-closed without calling threads.archive
    const archiveCountBeforeGuards = host.archiveCalls.length;
    await assert.rejects(() =>
      rpc.archiveCompanion({ companionThreadId: "thr_worker" }),
    );
    await assert.rejects(() =>
      rpc.archiveCompanion({ companionThreadId: "thr_meta_err" }),
    );
    assert.equal(
      host.archiveCalls.length,
      archiveCountBeforeGuards,
      "fail-closed guards must never call threads.archive",
    );
  } finally {
    await host.cleanup();
  }
});

// ── Test 14: verify-companion-start-rebind-race ──────────────────────────────

test("Test 14: startCompanion serializes with selectCompanion via withRebindLock so moved companion never receives stale scope draft/message", async () => {
  let releaseGetA!: () => void;
  let reachedGetA!: () => void;
  let armPause = false;
  let pausedOnce = false;
  const reachedGetAPromise = new Promise<void>((resolve) => {
    reachedGetA = resolve;
  });
  const releaseGetAPromise = new Promise<void>((resolve) => {
    releaseGetA = resolve;
  });

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    onGetThread: async (threadId) => {
      if (armPause && threadId === "thr_A" && !pausedOnce) {
        pausedOnce = true;
        reachedGetA();
        await releaseGetAPromise;
      }
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    // Create companion X on A
    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Initial A prompt",
    })) as { companionThreadId: string };

    const sendsBeforeRace = host.sentCalls.length;
    armPause = true;
    // Start startCompanion(A) — it will pause on threads.get(thr_A) before entering the lock!
    const startAPromise = rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Stale message for A",
      mainDraftText: "Private draft for A",
    }) as Promise<{ companionThreadId: string }>;

    await reachedGetAPromise;

    // While startCompanion(A) is paused mid-flight, selectCompanion(B, X) moves X to B!
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    assert.equal(moved.companionThreadId, compX);

    // Resume startCompanion(A)
    releaseGetA();
    const startAResult = await startAPromise;

    // A must have spawned a fresh companion, NEVER writing into or reusing X!
    assert.notEqual(startAResult.companionThreadId, compX);
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as { companionThreadId: string | null })
        .companionThreadId,
      compX,
    );
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null })
        .companionThreadId,
      startAResult.companionThreadId,
    );
    const sendsIntoX = host.sentCalls
      .slice(sendsBeforeRace)
      .filter((c) => c.threadId === compX);
    assert.equal(sendsIntoX.length, 0, "A's stale prompt must NEVER land in X after X moved to B");
    assert.notEqual(
      host.metadata[compX]?.lastMainDraft,
      "Private draft for A",
      "A's draft must NEVER be written onto X",
    );
  } finally {
    await host.cleanup();
  }
});

// ── Test 15: verify-watch-detach-surviving-queue ─────────────────────────────

test("Test 15: selectCompanion aborts and keeps A->X + Watch receipts when queuedMessages.delete fails, then succeeds on retry", async () => {
  let failDelete = true;
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Watch A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Watch B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Turn 0", assistant: "Baseline" }], 10),
    },
    onSend: async (args) => {
      if (args.mode === "queue-if-active") {
        const tid = String(args.threadId);
        const qId = `q_watch_${Date.now()}`;
        host.queuedByThread[tid] = [...(host.queuedByThread[tid] ?? []), { id: qId }];
        return { ok: true, delivery: "queued", queuedMessage: { id: qId } };
      }
      return { ok: true, delivery: "dispatched" };
    },
    onQueuedDelete: async () => {
      if (failDelete) {
        throw new Error("Transient queue delete failure");
      }
      return undefined;
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Watch on A",
    })) as { companionThreadId: string };

    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch", mainThreadId: "thr_A" });

    // Trigger a Watch relay while X is busy so a queued row + receipt is created
    host.threads[compX].status = "working";
    host.eventsByThread.thr_A = [
      ...makeTurnEvents([{ user: "User turn 1 on A", assistant: "Reply 1 on A" }], 50),
      ...host.eventsByThread.thr_A,
    ];
    await host.emit("thread.idle", { thread: { id: "thr_A", status: "idle" } });
    await waitFor(() => (host.queuedByThread[compX]?.length ?? 0) > 0);
    assert.ok(host.kv.get("copilot:watch-receipts:thread:thr_A"), "Watch receipt must be persisted");

    // Attempt selectCompanion(B, X) while queuedMessages.delete fails -> MUST reject & preserve A->X + receipts!
    await assert.rejects(
      () => rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX }),
      /Failed to clear .* queued Watch message/,
    );
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null })
        .companionThreadId,
      compX,
    );
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_B" })) as { companionThreadId: string | null })
        .companionThreadId,
      null,
    );
    assert.ok(
      host.kv.get("copilot:watch-receipts:thread:thr_A"),
      "Surviving Watch receipt must remain persisted for retry",
    );

    // Once queuedMessages.delete succeeds, retry selectCompanion(B, X) succeeds cleanly!
    failDelete = false;
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    assert.equal(moved.companionThreadId, compX);
    assert.equal(host.queuedByThread[compX]?.length ?? 0, 0);
    assert.equal(host.kv.get("copilot:watch-receipts:thread:thr_A"), undefined);
  } finally {
    await host.cleanup();
  }
});

// ── Test 16: verify-companion-membership-validation ──────────────────────────

test("Test 16: selectCompanion enforces authoritative target thread project and rejects ordinary non-Profi threads; archiveCompanion rejects non-Profi threads", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_other: {
        id: "thr_other",
        title: "Other Project Thread",
        projectId: "proj_other",
        sectionId: "sec_x",
        status: "idle",
      },
      thr_left_visible: {
        id: "thr_left_visible",
        title: "Ordinary Coding Chat",
        projectId: "proj_1",
        sectionId: "sec_1",
        visibility: "visible",
        status: "idle",
      },
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Start on proj_1",
    })) as { companionThreadId: string };

    // 1. Spoofing caller projectId="proj_1" for thread:thr_other (whose actual projectId is "proj_other") MUST reject!
    await assert.rejects(
      () =>
        rpc.selectCompanion({
          scopeKey: "thread:thr_other",
          companionThreadId: compX,
          projectId: "proj_1",
        }),
      /another project/i,
    );

    // 2. Selecting an ordinary visible non-Profi user thread MUST reject!
    await assert.rejects(
      () =>
        rpc.selectCompanion({
          scopeKey: "thread:thr_A",
          companionThreadId: "thr_left_visible",
        }),
      /Only a Profi companion thread can be selected/i,
    );

    // 3. Archiving an ordinary visible non-Profi user thread MUST reject without calling threads.archive!
    const archivesBefore = host.archiveCalls.length;
    await assert.rejects(
      () => rpc.archiveCompanion({ companionThreadId: "thr_left_visible" }),
      /Only a Profi companion thread can be archived/i,
    );
    assert.equal(host.archiveCalls.length, archivesBefore);
  } finally {
    await host.cleanup();
  }
});

// ── Test 17: verify-continue-offer-target-matching ───────────────────────────

test("Test 17: client pending offer ignores unsubmitted Insert drafts, and server registerContinueOffer rejects older or mismatched threads", async () => {
  clearPendingCardOffer();
  const t0 = 1_700_000_000_000;

  // 1. Client store: unsubmitted Insert draft MUST NOT be peeked or consumed by default
  recordPendingCardOffer({
    companionThreadId: "thr_comp_1",
    companionTitle: "Profi 1",
    projectId: "proj_1",
    sourceScopeKey: "new-thread:proj_1",
    cardId: "card_1",
    promptText: "Implement OAuth2 PKCE login flow",
    submitted: false,
    now: t0,
  });
  assert.equal(peekPendingCardOffer({ projectId: "proj_1", now: t0 + 1000 }), null);
  assert.equal(consumePendingCardOffer({ projectId: "proj_1", now: t0 + 1000 }), null);
  // Still present internally once submitted
  assert.ok(peekPendingCardOffer({ projectId: "proj_1", now: t0 + 1000, requireSubmitted: false }));

  // 2. Server registerContinueOffer: validates submittedAt (createdAt >= submittedAt - 5000) & promptPreview
  const submittedAt = 1_700_000_100_000;
  const host = createSharedHistoryHost({
    threads: {
      thr_comp_1: {
        id: "thr_comp_1",
        title: "Profi 1",
        projectId: "proj_1",
        originPluginId: "profi-engineer",
        status: "idle",
        createdAt: submittedAt - 60_000,
      },
      thr_old_existing: {
        id: "thr_old_existing",
        title: "Old Thread",
        projectId: "proj_1",
        status: "idle",
        createdAt: submittedAt - 30_000,
      },
      thr_new_mismatch: {
        id: "thr_new_mismatch",
        title: "Unrelated New Thread",
        projectId: "proj_1",
        status: "idle",
        createdAt: submittedAt + 500,
      },
      thr_new_match: {
        id: "thr_new_match",
        title: "Matching New Thread",
        projectId: "proj_1",
        status: "idle",
        createdAt: submittedAt + 500,
      },
    },
    metadata: {
      thr_comp_1: { role: "profi-companion", projectId: "proj_1" },
    },
    eventsByThread: {
      thr_new_mismatch: makeTurnEvents(
        [{ user: "Fix CSS button padding on mobile", assistant: "Done" }],
        10,
      ),
      thr_new_match: makeTurnEvents(
        [{ user: "Implement OAuth2 PKCE login flow with refresh tokens", assistant: "On it" }],
        10,
      ),
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    // Older pre-existing thread -> rejected ({ offer: null })
    const oldRes = (await rpc.registerContinueOffer({
      scopeKey: "thread:thr_old_existing",
      companionThreadId: "thr_comp_1",
      submittedAt,
      promptPreview: "Implement OAuth2 PKCE login flow",
    })) as { offer: ContinueOffer | null };
    assert.equal(oldRes.offer, null);

    // Newly created thread with mismatched first prompt -> rejected ({ offer: null })
    const mismatchRes = (await rpc.registerContinueOffer({
      scopeKey: "thread:thr_new_mismatch",
      companionThreadId: "thr_comp_1",
      submittedAt,
      promptPreview: "Implement OAuth2 PKCE login flow",
    })) as { offer: ContinueOffer | null };
    assert.equal(mismatchRes.offer, null);

    // Newly created thread with matching prompt -> accepted!
    const matchRes = (await rpc.registerContinueOffer({
      scopeKey: "thread:thr_new_match",
      companionThreadId: "thr_comp_1",
      submittedAt,
      promptPreview: "Implement OAuth2 PKCE login flow",
    })) as { offer: ContinueOffer | null };
    assert.ok(matchRes.offer);
    assert.equal(matchRes.offer.companionThreadId, "thr_comp_1");
    assert.equal(matchRes.offer.scopeKey, "thread:thr_new_match");
  } finally {
    clearPendingCardOffer();
    await host.cleanup();
  }
});

// ── Test 18: verify-draft-rebind-atomicity ───────────────────────────────────

test("Test 18: syncMainDraft serializes with selectCompanion via withRebindLock so stale scope A draft never lands on companion after rebind to B", async () => {
  let pauseDraftWrite = false;
  let draftWriteStarted: () => void = () => undefined;
  const draftWriteStartedPromise = new Promise<void>((resolve) => {
    draftWriteStarted = resolve;
  });
  let releaseDraftWrite: () => void = () => undefined;
  const draftWriteReleasePromise = new Promise<void>((resolve) => {
    releaseDraftWrite = resolve;
  });

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    onUpdatePluginMetadata: async ({ set }) => {
      if (pauseDraftWrite && set?.lastMainDraft === "PRIVATE A DRAFT") {
        pauseDraftWrite = false;
        draftWriteStarted?.();
        await draftWriteReleasePromise;
      }
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Start on A",
    })) as { companionThreadId: string };

    // Interleaving 1: syncMainDraft(A) enters lock first and pauses during write while selectCompanion(B) starts concurrently.
    // Because both serialize under withRebindLock, selectCompanion(B) waits for syncMainDraft(A) and then clears lastMainDraft.
    pauseDraftWrite = true;
    const draftPromise = rpc.syncMainDraft({
      companionThreadId: compX,
      mainDraftText: "PRIVATE A DRAFT",
      scopeKey: "thread:thr_A",
    }) as Promise<{ ok: boolean }>;
    await draftWriteStartedPromise;

    const selectPromise = rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    }) as Promise<SelectCompanionResult>;

    await delay(20);
    releaseDraftWrite?.();
    const [draftRes, selectRes] = await Promise.all([draftPromise, selectPromise]);
    assert.equal(draftRes.ok, true);
    assert.equal(selectRes.status, "selected");
    assert.equal(host.metadata[compX]?.mainThreadId, "thr_B");
    assert.equal(
      host.metadata[compX]?.lastMainDraft,
      "",
      "PRIVATE A DRAFT must never survive on companion after rebind to B",
    );

    // Interleaving 2: late syncMainDraft(A) after rebind MUST be rejected cleanly.
    const lateDraft = (await rpc.syncMainDraft({
      companionThreadId: compX,
      mainDraftText: "LATE PRIVATE A DRAFT",
      scopeKey: "thread:thr_A",
    })) as { ok: boolean };
    assert.equal(lateDraft.ok, false);
    assert.equal(host.metadata[compX]?.lastMainDraft, "");
  } finally {
    releaseDraftWrite?.();
    await host.cleanup();
  }
});

// ── Test 19: verify-watch-receipts-on-list-error ─────────────────────────────

test("Test 19: transient queuedMessages.list failure on companion settle preserves Watch receipts so subsequent rebind still cancels qA", async () => {
  let failQueueList = false;

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Initial A", assistant: "Ready" }], 10),
    },
    onSend: async (args) => {
      const tid = String(args.threadId ?? "");
      if (host.threads[tid]?.status === "working") {
        const qId = `qA_${host.sentCalls.length}`;
        host.queuedByThread[tid] = [...(host.queuedByThread[tid] ?? []), { id: qId }];
        return { ok: true, delivery: "queued", queuedMessage: { id: qId } };
      }
      return { ok: true, delivery: "dispatched" };
    },
    onQueuedList: async () => {
      if (failQueueList) {
        throw new Error("Transient queue list failure");
      }
      return undefined;
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Init A",
    })) as { companionThreadId: string };

    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch", mainThreadId: "thr_A" });

    // Queue a Watch relay qA on busy companion X
    host.threads[compX].status = "working";
    host.eventsByThread.thr_A = [
      ...makeTurnEvents([{ user: "Private A turn", assistant: "Reply A" }], 100),
      ...host.eventsByThread.thr_A,
    ];
    host.emit("thread.idle", { thread: host.threads.thr_A });
    await waitFor(() => (host.queuedByThread[compX]?.length ?? 0) === 1);
    const queuedId = String(host.queuedByThread[compX][0].id);

    // Companion settles while queuedMessages.list throws -> receipts MUST NOT be wiped!
    failQueueList = true;
    host.threads[compX].status = "idle";
    host.emit("thread.idle", { thread: host.threads[compX] });
    await delay(40);
    const savedReceipts = host.kv.get("copilot:watch-receipts:thread:thr_A") as
      | Array<{ queuedMessageId: string }>
      | undefined;
    assert.ok(
      savedReceipts && savedReceipts.some((r) => r.queuedMessageId === queuedId),
      "Watch receipt must remain stored after queuedMessages.list error",
    );

    // Move companion X to B once queue service recovers -> qA MUST be deleted!
    failQueueList = false;
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    assert.equal(
      host.queuedByThread[compX]?.length ?? 0,
      0,
      "Queued Watch message qA must be cancelled on rebind to B",
    );
    assert.ok(
      host.deletedQueued.some((d) => d.threadId === compX && d.queuedMessageId === queuedId),
    );
  } finally {
    await host.cleanup();
  }
});

// ── Test 20: verify-reset-detach-fail-closed ─────────────────────────────────

test("Test 20: resetCompanion fails closed when queuedMessages.delete fails, keeping A->X binding and qA until cleanup succeeds", async () => {
  let failQueueDelete = false;

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Initial A", assistant: "Ready" }], 10),
    },
    onSend: async (args) => {
      const tid = String(args.threadId ?? "");
      if (host.threads[tid]?.status === "working") {
        const qId = `qA_reset_${host.sentCalls.length}`;
        host.queuedByThread[tid] = [...(host.queuedByThread[tid] ?? []), { id: qId }];
        return { ok: true, delivery: "queued", queuedMessage: { id: qId } };
      }
      return { ok: true, delivery: "dispatched" };
    },
    onQueuedDelete: async () => {
      if (failQueueDelete) {
        throw new Error("Queue delete failed during reset");
      }
      return undefined;
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Init A",
    })) as { companionThreadId: string };

    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch", mainThreadId: "thr_A" });
    host.threads[compX].status = "working";
    host.eventsByThread.thr_A = [
      ...makeTurnEvents([{ user: "Turn A queued", assistant: "Done A" }], 100),
      ...host.eventsByThread.thr_A,
    ];
    host.emit("thread.idle", { thread: host.threads.thr_A });
    await waitFor(() => (host.queuedByThread[compX]?.length ?? 0) === 1);

    // While queue delete fails, resetCompanion(A) MUST fail closed and keep A->X + receipt!
    failQueueDelete = true;
    await assert.rejects(
      () => rpc.resetCompanion({ scopeKey: "thread:thr_A" }),
      /queued Watch message/i,
    );
    const activeA = (await rpc.getCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
    })) as { companionThreadId: string | null };
    assert.equal(activeA.companionThreadId, compX);
    assert.equal(host.queuedByThread[compX]?.length ?? 0, 1);

    // Attempting to steal X into B must also still fail while queue delete fails
    await assert.rejects(
      () => rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX }),
      /queued Watch message/i,
    );

    // Once queue delete recovers, resetCompanion(A) succeeds and clears qA cleanly
    failQueueDelete = false;
    const resetRes = (await rpc.resetCompanion({
      scopeKey: "thread:thr_A",
    })) as ResetCompanionResult;
    assert.equal(resetRes.status, "reset");
    assert.equal(host.queuedByThread[compX]?.length ?? 0, 0);
    const movedB = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(movedB.status, "selected");
  } finally {
    await host.cleanup();
  }
});

// ── Test 21: verify-deferred-lead-mode-cancel ────────────────────────────────

test("Test 21: turning Lead mode off cancels pendingLeadActivation and guards both startCompanion and profi_read_main_thread", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    eventsByThread: {
      thr_B: makeTurnEvents([{ user: "Work on B", assistant: "Ready on B" }], 10),
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Init on A",
    })) as { companionThreadId: string };

    // Enable Lead on B, then move X to B -> pendingLeadActivation queued on X
    await rpc.setCopilotMode({ scopeKey: "thread:thr_B", mode: "lead", mainThreadId: "thr_B" });
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    assert.ok(host.metadata[compX]?.pendingLeadActivation);

    // Turn Lead off on B BEFORE next message -> pendingLeadActivation MUST be cleared immediately
    const offState = (await rpc.setCopilotMode({
      scopeKey: "thread:thr_B",
      mode: "off",
      mainThreadId: "thr_B",
    })) as CopilotState;
    assert.equal(offState.mode, "off");
    assert.equal(host.metadata[compX]?.pendingLeadActivation, undefined);

    // Next startCompanion on B must NOT inject Lead mode instructions
    const sendsBefore = host.sentCalls.length;
    await rpc.startCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
      prompt: "Regular question on B",
    });
    const sentText = JSON.stringify(host.sentCalls.slice(sendsBefore));
    assert.doesNotMatch(sentText, /Lead mode is active|режим «Веду»/i);

    // Defense-in-depth: even if stale pendingLeadActivation exists in metadata while saved mode is off,
    // neither startCompanion nor profi_read_main_thread may emit Lead instructions.
    host.metadata[compX].pendingLeadActivation = {
      scopeKey: "thread:thr_B",
      currentStage: "plan",
      completedStages: [],
      aifChatAvailable: true,
      updatedAt: Date.now(),
    };
    const readTool = host.getTool("profi_read_main_thread");
    assert.ok(readTool, "profi_read_main_thread tool must be registered");
    const toolOut = await readTool.execute({ limit: 4 }, { threadId: compX });
    assert.doesNotMatch(toolOut.content[0]?.text ?? "", /Lead mode is active/i);
    assert.equal(host.metadata[compX]?.pendingLeadActivation, undefined);

    host.metadata[compX].pendingLeadActivation = {
      scopeKey: "thread:thr_B",
      currentStage: "plan",
      completedStages: [],
      aifChatAvailable: true,
      updatedAt: Date.now(),
    };
    const sendsBefore2 = host.sentCalls.length;
    await rpc.startCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
      prompt: "Another question on B",
    });
    assert.doesNotMatch(
      JSON.stringify(host.sentCalls.slice(sendsBefore2)),
      /Lead mode is active|режим «Веду»/i,
    );
    assert.equal(host.metadata[compX]?.pendingLeadActivation, undefined);
  } finally {
    await host.cleanup();
  }
});

// ── Test 22: verify-queued-lead-rebind ───────────────────────────────────────

test("Test 22: queued Lead activation on companion X is cancelled on rebind to B (and fails closed if queue delete fails)", async () => {
  let failQueueDelete = false;

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    onSend: async (args) => {
      const tid = String(args.threadId ?? "");
      if (host.threads[tid]?.status === "active") {
        const qId = `qLead_${host.sentCalls.length}`;
        host.queuedByThread[tid] = [...(host.queuedByThread[tid] ?? []), { id: qId }];
        return { ok: true, delivery: "queued", queuedMessage: { id: qId } };
      }
      return { ok: true, delivery: "dispatched" };
    },
    onQueuedDelete: async () => {
      if (failQueueDelete) {
        throw new Error("Queue delete failed for qLead");
      }
      return undefined;
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Init on A",
    })) as { companionThreadId: string };

    // Companion X is busy -> enabling Lead on A queues qLead on X
    host.threads[compX].status = "active";
    const leadState = (await rpc.setCopilotMode({
      scopeKey: "thread:thr_A",
      mode: "lead",
      mainThreadId: "thr_A",
    })) as CopilotState;
    assert.equal(leadState.mode, "lead");
    assert.equal(host.queuedByThread[compX]?.length ?? 0, 1);
    const qLeadId = String(host.queuedByThread[compX][0].id);

    // If queuedMessages.delete fails, moving X to B (where mode is off) MUST abort and keep A->X!
    failQueueDelete = true;
    await assert.rejects(
      () => rpc.selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: compX }),
      /Lead|Веду/i,
    );
    const stillA = (await rpc.getCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
    })) as { companionThreadId: string | null };
    assert.equal(stillA.companionThreadId, compX);
    assert.equal(host.queuedByThread[compX]?.length ?? 0, 1);

    // Once queuedMessages.delete succeeds, moving X to B cancels qLead and succeeds cleanly!
    failQueueDelete = false;
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    assert.equal(
      host.queuedByThread[compX]?.length ?? 0,
      0,
      "Queued Lead activation qLead must be removed before rebind to B",
    );
    assert.ok(
      host.deletedQueued.some((d) => d.threadId === compX && d.queuedMessageId === qLeadId),
    );
  } finally {
    await host.cleanup();
  }
});

// ── Test 23: verify-fresh-lead-conflict ──────────────────────────────────────

test("Test 23: startCompanion with forceFresh blocks on active Lead run until stop-tracking is confirmed", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Start on A",
    })) as { companionThreadId: string };

    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "lead", mainThreadId: "thr_A" });
    const proposeTool = host.getTool("profi_propose_launch");
    assert.ok(proposeTool);
    const propRes = await proposeTool.execute(
      { route: "left-thread", stage: "implement", reason: "Run active Lead step", prompt: "Implement step" },
      { threadId: compX },
    );
    const cardId = extractCardId(propRes);
    const cardData = (await rpc.getCard({ cardId })) as { card: ProfiCardPayload };
    const proposalId = cardData.card.proposal!.proposalId;
    await rpc.confirmCopilotProposal({ scopeKey: "thread:thr_A", proposalId });

    // Attempting forceFresh without stop-tracking MUST return blocked_by_lead without spawning or unbinding!
    const spawnsBefore = host.spawnCalls.length;
    const blocked = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Fresh prompt while Lead is running",
      forceFresh: true,
    })) as StartCompanionResult;
    assert.equal(blocked.status, "blocked_by_lead");
    assert.equal(blocked.companionThreadId, null);
    assert.equal(blocked.blockingRuns?.length, 1);
    assert.equal(host.spawnCalls.length, spawnsBefore, "Must not spawn a fresh companion while blocked by Lead");
    const stillA = (await rpc.getCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
    })) as { companionThreadId: string | null };
    assert.equal(stillA.companionThreadId, compX);

    // Retrying with leadConflictAction: "stop-tracking" succeeds cleanly and spawns the fresh companion!
    const fresh = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Fresh prompt after confirmation",
      forceFresh: true,
      leadConflictAction: "stop-tracking",
    })) as StartCompanionResult;
    assert.ok(fresh.companionThreadId);
    assert.notEqual(fresh.companionThreadId, compX);
    assert.equal(host.spawnCalls.length, spawnsBefore + 1);
  } finally {
    await host.cleanup();
  }
});

// ── Test 24: verify-fresh-detach-fail-closed ─────────────────────────────────

test("Test 24: startCompanion with forceFresh fails closed when queuedMessages.delete fails, spawning zero threads and preserving A->X + qA", async () => {
  let failQueueDelete = false;

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Init A", assistant: "Ready" }], 10),
    },
    onSend: async (args) => {
      const tid = String(args.threadId ?? "");
      if (host.threads[tid]?.status === "working") {
        const qId = `qA_fresh_${host.sentCalls.length}`;
        host.queuedByThread[tid] = [...(host.queuedByThread[tid] ?? []), { id: qId }];
        return { ok: true, delivery: "queued", queuedMessage: { id: qId } };
      }
      return { ok: true, delivery: "dispatched" };
    },
    onQueuedDelete: async () => {
      if (failQueueDelete) {
        throw new Error("Queue delete failed during forceFresh");
      }
      return undefined;
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Init on A",
    })) as { companionThreadId: string };

    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch", mainThreadId: "thr_A" });
    host.threads[compX].status = "working";
    host.eventsByThread.thr_A = [
      ...makeTurnEvents([{ user: "Queued turn A", assistant: "Done A" }], 100),
      ...host.eventsByThread.thr_A,
    ];
    host.emit("thread.idle", { thread: host.threads.thr_A });
    await waitFor(() => (host.queuedByThread[compX]?.length ?? 0) === 1);

    // While queue delete fails, forceFresh MUST fail closed without spawning a new thread or removing A->X!
    failQueueDelete = true;
    const spawnsBefore = host.spawnCalls.length;
    await assert.rejects(
      () =>
        rpc.startCompanion({
          scopeKey: "thread:thr_A",
          mainThreadId: "thr_A",
          projectId: "proj_1",
          prompt: "Start fresh while queue delete fails",
          forceFresh: true,
        }),
      /queued Watch message/i,
    );
    assert.equal(host.spawnCalls.length, spawnsBefore, "Must not spawn a fresh thread when detach fails");
    const stillA = (await rpc.getCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
    })) as { companionThreadId: string | null };
    assert.equal(stillA.companionThreadId, compX);
    assert.ok(host.kv.get(`companion-owner:${compX}`), "Previous owner binding must stay intact");
    assert.equal(host.queuedByThread[compX]?.length ?? 0, 1);

    // Once queue delete succeeds, forceFresh cancels qA cleanly and spawns the fresh companion!
    failQueueDelete = false;
    const fresh = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Start fresh after recovery",
      forceFresh: true,
    })) as StartCompanionResult;
    assert.ok(fresh.companionThreadId);
    assert.notEqual(fresh.companionThreadId, compX);
    assert.equal(host.queuedByThread[compX]?.length ?? 0, 0);
  } finally {
    await host.cleanup();
  }
});

// ── Test 25: verify-watch-target-backlog-silent ──────────────────────────────

test("Test 25: selectCompanion stays 100% silent (zero threads.send) even when target scope B has accumulated pending Watch turns", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    eventsByThread: {
      thr_B: makeTurnEvents([{ user: "Init B", assistant: "Ready B" }], 10),
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Start on A",
    })) as { companionThreadId: string };

    const { companionThreadId: compY } = (await rpc.startCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
      projectId: "proj_1",
      prompt: "Start on B",
    })) as { companionThreadId: string };

    // Enable Watch on B; compY is active (busy), so B's new turn accumulates in watchPendingTurns
    await rpc.setCopilotMode({ scopeKey: "thread:thr_B", mode: "watch", mainThreadId: "thr_B" });
    host.threads[compY].status = "active";
    host.eventsByThread.thr_B = [
      ...makeTurnEvents([{ user: "Pending B turn", assistant: "Pending B reply" }], 100),
      ...host.eventsByThread.thr_B,
    ];
    host.emit("thread.idle", { thread: host.threads.thr_B });
    await waitFor(
      async () =>
        (((await rpc.getCopilotState({ scopeKey: "thread:thr_B" })) as CopilotState)
          .watchPendingCount ?? 0) === 1,
    );

    // Move idle companion X from A to B -> MUST NOT trigger any threads.send!
    const sendsBefore = host.sentCalls.length;
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    await delay(40);
    assert.equal(
      host.sentCalls.length,
      sendsBefore,
      "selectCompanion must perform zero threads.send even when target scope B has pending Watch turns",
    );
    const bState = (await rpc.getCopilotState({ scopeKey: "thread:thr_B" })) as CopilotState;
    assert.equal(bState.watchPendingCount, 1, "Pending Watch turn on B remains safely queued for next turn");
  } finally {
    await host.cleanup();
  }
});

// ── Test 26: verify-get-companion-rebind-race ────────────────────────────────

test("Test 26: concurrent getCompanion(A) and selectCompanion(B, X) never restore stale A->X binding or leak Watch A text to X", async () => {
  let pauseGetX = false;
  let getXStarted: () => void = () => undefined;
  const getXStartedPromise = new Promise<void>((resolve) => {
    getXStarted = resolve;
  });
  let releaseGetX: () => void = () => undefined;
  const getXReleasePromise = new Promise<void>((resolve) => {
    releaseGetX = resolve;
  });

  const sharedKv = new Map<string, unknown>([
    ["companion:thread:thr_A", "thr_comp_x"],
    [
      "companion-owner:thr_comp_x",
      {
        companionThreadId: "thr_comp_x",
        scopeKey: "thread:thr_A",
        mainThreadId: "thr_A",
        projectId: "proj_1",
        sectionId: "sec_1",
        bindingEpoch: 1,
        updatedAt: Date.now() - 1000,
      },
    ],
  ]);

  const host = createSharedHistoryHost({
    kv: sharedKv,
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_comp_x: {
        id: "thr_comp_x",
        title: "Profi X",
        projectId: "proj_1",
        sectionId: "sec_1",
        visibility: "hidden",
        originPluginId: "profi-engineer",
        status: "idle",
      },
    },
    metadata: {
      thr_comp_x: {
        role: "profi-companion",
        scopeKey: "thread:thr_A",
        mainThreadId: "thr_A",
        projectId: "proj_1",
        sectionId: "sec_1",
        bindingEpoch: 1,
      },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Init A", assistant: "Ready A" }], 10),
    },
    onGetThread: async (tid) => {
      if (pauseGetX && tid === "thr_comp_x") {
        pauseGetX = false;
        getXStarted();
        await getXReleasePromise;
      }
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();
    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch", mainThreadId: "thr_A" });

    // Start getCompanion(A) and pause threads.get(thr_comp_x) while selectCompanion(B, thr_comp_x) runs concurrently.
    pauseGetX = true;
    const getAPromise = rpc.getCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
    }) as Promise<{ companionThreadId: string | null }>;
    await getXStartedPromise;

    const selectBPromise = rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: "thr_comp_x",
    }) as Promise<SelectCompanionResult>;

    await delay(20);
    releaseGetX();

    const [, selectBRes] = await Promise.all([getAPromise, selectBPromise]);
    assert.equal(selectBRes.status, "selected");

    // After both settle, exclusive 1:1 ownership MUST hold: A -> null, B -> thr_comp_x!
    const afterA = (await rpc.getCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
    })) as { companionThreadId: string | null };
    const afterB = (await rpc.getCompanion({
      scopeKey: "thread:thr_B",
      mainThreadId: "thr_B",
    })) as { companionThreadId: string | null };
    assert.equal(afterA.companionThreadId, null, "A must NOT retain stale X after rebind to B");
    assert.equal(afterB.companionThreadId, "thr_comp_x");
    assert.equal(host.kv.get("companion:thread:thr_A"), undefined);

    // Watch turn on A MUST NOT send STALE_LEFT_A_TEXT to thr_comp_x
    const sendsBefore = host.sentCalls.length;
    host.eventsByThread.thr_A = [
      ...makeTurnEvents([{ user: "STALE_LEFT_A_TEXT", assistant: "Done A" }], 100),
      ...host.eventsByThread.thr_A,
    ];
    host.emit("thread.idle", { thread: host.threads.thr_A });
    await delay(50);
    assert.equal(
      host.sentCalls.slice(sendsBefore).length,
      0,
      "Watch on A must never send STALE_LEFT_A_TEXT into X owned by B",
    );
  } finally {
    releaseGetX();
    await host.cleanup();
  }
});

// ── Test 27: verify-watch-owner-scope-check ──────────────────────────────────

test("Test 27: Watch refuses to flush into a companion whose owner.scopeKey belongs to another scope even if companion:<scope> is stale", async () => {
  const host = createSharedHistoryHost({
    kv: new Map<string, unknown>([
      ["companion:thread:thr_A", "thr_comp_x"],
      ["companion:thread:thr_B", "thr_comp_x"],
      [
        "companion-owner:thr_comp_x",
        {
          companionThreadId: "thr_comp_x",
          scopeKey: "thread:thr_B",
          mainThreadId: "thr_B",
          projectId: "proj_1",
          sectionId: "sec_1",
          bindingEpoch: 2,
          updatedAt: Date.now(),
        },
      ],
    ]),
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_comp_x: {
        id: "thr_comp_x",
        title: "Profi X",
        projectId: "proj_1",
        sectionId: "sec_1",
        visibility: "hidden",
        originPluginId: "profi-engineer",
        status: "idle",
      },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Init A", assistant: "Ready" }], 10),
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();
    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch", mainThreadId: "thr_A" });

    host.eventsByThread.thr_A = [
      ...makeTurnEvents([{ user: "STALE_LEFT_A_TEXT", assistant: "Reply A" }], 100),
      ...host.eventsByThread.thr_A,
    ];
    host.emit("thread.idle", { thread: host.threads.thr_A });
    await delay(50);
    assert.equal(
      host.sentCalls.length,
      0,
      "Watch must check owner.scopeKey and abort rather than leaking A into B's companion",
    );
  } finally {
    await host.cleanup();
  }
});

// ── Test 28: verify-recovery-replacement-guards ──────────────────────────────

test("Test 28: normal startCompanion never silently replaces a live companion on transient send error, and guards archived-companion replacement with Lead & fail-closed detach", async () => {
  let failSendTransient = false;
  let failQueueDelete = false;

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Init A", assistant: "Ready" }], 10),
    },
    onSend: async (args) => {
      if (failSendTransient) {
        throw new Error("Transient upstream send timeout");
      }
      const tid = String(args.threadId ?? "");
      if (host.threads[tid]?.status === "working") {
        const qId = `qA_rec_${host.sentCalls.length}`;
        host.queuedByThread[tid] = [...(host.queuedByThread[tid] ?? []), { id: qId }];
        return { ok: true, delivery: "queued", queuedMessage: { id: qId } };
      }
      return { ok: true, delivery: "dispatched" };
    },
    onQueuedDelete: async () => {
      if (failQueueDelete) {
        throw new Error("Queue delete failed during replacement");
      }
      return undefined;
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Start on A",
    })) as { companionThreadId: string };

    // Case 1: Active Lead run + transient threads.send failure on normal startCompanion -> MUST throw, NOT spawn a replacement!
    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "lead", mainThreadId: "thr_A" });
    const proposeTool = host.getTool("profi_propose_launch");
    assert.ok(proposeTool);
    const propRes = await proposeTool.execute(
      { route: "left-thread", stage: "implement", reason: "Run active Lead step", prompt: "Implement step" },
      { threadId: compX },
    );
    const cardId = extractCardId(propRes);
    const cardData = (await rpc.getCard({ cardId })) as { card: ProfiCardPayload };
    await rpc.confirmCopilotProposal({
      scopeKey: "thread:thr_A",
      proposalId: cardData.card.proposal!.proposalId,
    });

    const spawnsBefore = host.spawnCalls.length;
    failSendTransient = true;
    await assert.rejects(
      () =>
        rpc.startCompanion({
          scopeKey: "thread:thr_A",
          mainThreadId: "thr_A",
          projectId: "proj_1",
          prompt: "Normal follow-up during transient send error",
        }),
      /Transient upstream send timeout/i,
    );
    failSendTransient = false;
    assert.equal(host.spawnCalls.length, spawnsBefore, "Transient send error must never spawn a replacement companion");
    assert.equal(
      ((await rpc.getCompanion({ scopeKey: "thread:thr_A", mainThreadId: "thr_A" })) as {
        companionThreadId: string | null;
      }).companionThreadId,
      compX,
    );

    // Case 2: Companion is genuinely archived while Lead is active -> normal startCompanion MUST return blocked_by_lead!
    host.threads[compX].archivedAt = Date.now();
    host.threads[compX].status = "archived";
    const blocked = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Recover after archived companion",
    })) as StartCompanionResult;
    assert.equal(blocked.status, "blocked_by_lead");
    assert.equal(blocked.companionThreadId, null);
    assert.equal(host.spawnCalls.length, spawnsBefore);

    // Confirming stop-tracking allows replacing the archived companion cleanly!
    const recovered = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Recover with stop-tracking",
      leadConflictAction: "stop-tracking",
    })) as StartCompanionResult;
    assert.ok(recovered.companionThreadId);
    const compY = recovered.companionThreadId;
    assert.notEqual(compY, compX);

    // Case 3: Queued Watch qA + transient send error + queue delete error -> normal startCompanion MUST fail closed without replacing compY!
    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch", mainThreadId: "thr_A" });
    host.threads[compY].status = "working";
    host.eventsByThread.thr_A = [
      ...makeTurnEvents([{ user: "Queued turn A", assistant: "Done A" }], 200),
      ...host.eventsByThread.thr_A,
    ];
    host.emit("thread.idle", { thread: host.threads.thr_A });
    await waitFor(() => (host.queuedByThread[compY]?.length ?? 0) === 1);

    const spawnsBefore3 = host.spawnCalls.length;
    failSendTransient = true;
    failQueueDelete = true;
    await assert.rejects(
      () =>
        rpc.startCompanion({
          scopeKey: "thread:thr_A",
          mainThreadId: "thr_A",
          projectId: "proj_1",
          prompt: "Normal prompt during send + queue failure",
        }),
      /Transient upstream send timeout/i,
    );
    assert.equal(host.spawnCalls.length, spawnsBefore3);
    assert.equal(host.queuedByThread[compY]?.length ?? 0, 1);
    assert.ok(host.kv.get(`companion-owner:${compY}`));
  } finally {
    await host.cleanup();
  }
});

// ── Test 29: negative-cache-race in getCompanion ─────────────────────────────

test("Test 29: slow cold getCompanion(A) finishing after concurrent startCompanion(A) never poisons cache with null or causes duplicate spawn", async () => {
  let pauseList = false;
  let listEntered: () => void = () => undefined;
  const listEnteredPromise = new Promise<void>((resolve) => {
    listEntered = resolve;
  });
  let releaseList: () => void = () => undefined;
  const listReleasePromise = new Promise<void>((resolve) => {
    releaseList = resolve;
  });

  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
  });

  const origList = host.bb.sdk.threads.list;
  host.bb.sdk.threads.list = async (args) => {
    if (pauseList && (args as { parentThreadId?: string })?.parentThreadId === "thr_A") {
      pauseList = false;
      listEntered();
      await listReleasePromise;
      return [];
    }
    return origList(args);
  };

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    pauseList = true;
    const pendingGet = rpc.getCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
    }) as Promise<{ companionThreadId: string | null }>;
    await listEnteredPromise;

    const started = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "First message",
    })) as StartCompanionResult;
    assert.ok(started.companionThreadId);

    releaseList();
    const oldRead = await pendingGet;
    assert.equal(
      oldRead.companionThreadId,
      started.companionThreadId,
      "Completing getCompanion must observe newly bound companion instead of caching null",
    );

    const nextRead = (await rpc.getCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
    })) as { companionThreadId: string | null };
    assert.equal(nextRead.companionThreadId, started.companionThreadId);

    const followup = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Follow-up",
    })) as StartCompanionResult;
    assert.equal(followup.companionThreadId, started.companionThreadId);
    assert.equal(host.spawnCalls.length, 1, "Must NOT spawn a duplicate companion");
  } finally {
    releaseList();
    await host.cleanup();
  }
});

// ── Test 30: stale-owner-cache-after-select ──────────────────────────────────

test("Test 30: cold legacy owner hydration racing selectCompanion(B, X) never poisons ownerCache with stale scope A", async () => {
  let pauseHydrationMeta = false;
  let hydrationStarted: () => void = () => undefined;
  const hydrationStartedPromise = new Promise<void>((resolve) => {
    hydrationStarted = resolve;
  });
  let releaseHydration: () => void = () => undefined;
  const hydrationReleasePromise = new Promise<void>((resolve) => {
    releaseHydration = resolve;
  });

  const host = createSharedHistoryHost({
    kv: new Map<string, unknown>([["companion:thread:thr_A", "thr_X"]]),
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_X: {
        id: "thr_X",
        title: "Legacy Profi X",
        projectId: "proj_1",
        sectionId: "sec_1",
        visibility: "hidden",
        originPluginId: "profi-engineer",
        status: "idle",
      },
    },
    metadata: {
      thr_X: {
        role: "profi-companion",
        scopeKey: "thread:thr_A",
        mainThreadId: "thr_A",
        projectId: "proj_1",
        sectionId: "sec_1",
      },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "SECRET_OLD_A_MSG", assistant: "Old A reply" }], 10),
      thr_B: makeTurnEvents([{ user: "FRESH_NEW_B_MSG", assistant: "New B reply" }], 10),
    },
  });

  const origGetMeta = host.bb.sdk.threads.getPluginMetadata;
  let getMetaCallCount = 0;
  host.bb.sdk.threads.getPluginMetadata = async (args: { pluginId: string; threadId: string }) => {
    getMetaCallCount += 1;
    // Pause the 2nd getPluginMetadata call on thr_X (the one from profi_read_main_thread -> getCompanionOwner)
    if (pauseHydrationMeta && args.threadId === "thr_X" && getMetaCallCount === 2) {
      pauseHydrationMeta = false;
      hydrationStarted();
      await hydrationReleasePromise;
    }
    return origGetMeta(args);
  };

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();
    const readTool = host.getTool("profi_read_main_thread");
    assert.ok(readTool);

    // Start profi_read_main_thread (which triggers cold legacy owner hydration for thr_X) and pause it mid-hydration
    pauseHydrationMeta = true;
    const staleToolPromise = readTool.execute({ limit: 4 }, { threadId: "thr_X" });
    await hydrationStartedPromise;

    // Concurrently move thr_X to B via selectCompanion
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: "thr_X",
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");

    // Release the stale hydration read -> must NOT overwrite ownerCache with stale scope A!
    releaseHydration();
    await staleToolPromise;

    // Subsequent profi_read_main_thread MUST read B (NOT old A)!
    const freshOut = await readTool.execute({ limit: 4 }, { threadId: "thr_X" });
    const text = freshOut.content[0]?.text ?? "";
    assert.match(text, /FRESH_NEW_B_MSG/, "profi_read_main_thread must read new target thread B");
    assert.doesNotMatch(text, /SECRET_OLD_A_MSG/, "profi_read_main_thread must NEVER read old thread A after rebind");
  } finally {
    releaseHydration();
    await host.cleanup();
  }
});

// ── Test 31: lead-recovery-after-get ─────────────────────────────────────────

test("Test 31: startCompanion still blocks on active Lead run even after getCompanion cleared an archived companion binding", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Init on A",
    })) as { companionThreadId: string };

    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "lead", mainThreadId: "thr_A" });
    const proposeTool = host.getTool("profi_propose_launch");
    assert.ok(proposeTool);
    const propRes = await proposeTool.execute(
      { route: "left-thread", stage: "implement", reason: "Active Lead step", prompt: "Implement" },
      { threadId: compX },
    );
    const cardId = extractCardId(propRes);
    const cardData = (await rpc.getCard({ cardId })) as { card: ProfiCardPayload };
    await rpc.confirmCopilotProposal({
      scopeKey: "thread:thr_A",
      proposalId: cardData.card.proposal!.proposalId,
    });

    // Archive compX externally, then call getCompanion(A) which clears companion:A to null
    host.threads[compX].archivedAt = Date.now();
    host.threads[compX].status = "archived";
    // Simulate cold lookup via fresh plugin reload over same KV
    const host2 = createSharedHistoryHost({
      kv: host.kv,
      threads: host.threads,
      metadata: host.metadata,
    });
    try {
      await plugin(host2.bb);
      const rpc2 = host2.getRpc();
      const cleared = (await rpc2.getCompanion({
        scopeKey: "thread:thr_A",
        mainThreadId: "thr_A",
      })) as { companionThreadId: string | null };
      assert.equal(cleared.companionThreadId, null);

      // Now startCompanion(A) MUST STILL return blocked_by_lead without spawning!
      const spawnsBefore = host2.spawnCalls.length;
      const blocked = (await rpc2.startCompanion({
        scopeKey: "thread:thr_A",
        mainThreadId: "thr_A",
        projectId: "proj_1",
        prompt: "Start after archived companion cleared by getCompanion",
      })) as StartCompanionResult;
      assert.equal(blocked.status, "blocked_by_lead");
      assert.equal(blocked.companionThreadId, null);
      assert.equal(host2.spawnCalls.length, spawnsBefore);

      // Confirming stop-tracking succeeds cleanly
      const allowed = (await rpc2.startCompanion({
        scopeKey: "thread:thr_A",
        mainThreadId: "thr_A",
        projectId: "proj_1",
        prompt: "Confirmed replacement",
        leadConflictAction: "stop-tracking",
      })) as StartCompanionResult;
      assert.ok(allowed.companionThreadId);
    } finally {
      await host2.cleanup();
    }
  } finally {
    await host.cleanup();
  }
});

// ── Test 32: review #1 — steer pending rebindNotice & pendingLeadActivation on active turn + updated context_policy ─

test("Test 32: direct ThreadChat active turn steers hidden rebindNotice & pendingLeadActivation once, keeps them undelivered on failure/queued, never steers idle, and updates context_policy", async () => {
  // 1. Prompt policy explicitly instructs re-reading 2-4 messages on left-chat questions because the left chat can change
  const sysPrompt = buildCompanionInstructions("thr_B");
  assert.match(sysPrompt, /left chat can change/i);
  assert.match(sysPrompt, /re-read the last 2-4 messages/i);

  let sendBehavior: "throw" | "queued" | "sent" = "throw";
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_B: { id: "thr_B", title: "Left B", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
    },
    onSend: async (args) => {
      if (args.mode === "steer") {
        if (sendBehavior === "throw") {
          throw new Error("Steer transport failed");
        }
        if (sendBehavior === "queued") {
          const qId = `q_steer_${host.sentCalls.length}`;
          host.queuedByThread[String(args.threadId)] = [
            ...(host.queuedByThread[String(args.threadId)] ?? []),
            { id: qId },
          ];
          return { ok: true, delivery: "queued", queuedMessage: { id: qId } };
        }
        return { ok: true, delivery: "sent" };
      }
      return { ok: true, delivery: "dispatched" };
    },
  });

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Init on A",
    })) as { companionThreadId: string };

    // Enable Lead on B, then silently move X from A to B -> stores both rebindNotice and pendingLeadActivation
    await rpc.setCopilotMode({ scopeKey: "thread:thr_B", mode: "lead", mainThreadId: "thr_B" });
    const sendsBeforeMove = host.sentCalls.length;
    const moved = (await rpc.selectCompanion({
      scopeKey: "thread:thr_B",
      companionThreadId: compX,
    })) as SelectCompanionResult;
    assert.equal(moved.status, "selected");
    assert.equal(host.sentCalls.length, sendsBeforeMove, "selectCompanion stays silent");
    assert.ok(host.metadata[compX]?.rebindNotice);
    assert.ok(host.metadata[compX]?.pendingLeadActivation);

    // (a) If thread is already idle when event fires -> MUST NOT call steer (never start a new turn!)
    host.threads[compX].status = "idle";
    host.emit("thread.active", { thread: host.threads[compX] });
    await delay(30);
    assert.equal(host.sentCalls.length, sendsBeforeMove, "Must never steer an idle thread");

    // (b) Thread is active, steer throws -> notices MUST remain undelivered!
    host.threads[compX].status = "active";
    sendBehavior = "throw";
    host.emit("thread.active", { thread: host.threads[compX] });
    await waitFor(() => host.sentCalls.length === sendsBeforeMove + 1);
    await delay(25);
    assert.equal(
      (host.metadata[compX]?.rebindNotice as { deliveredAt?: number })?.deliveredAt,
      undefined,
      "rebindNotice must remain undelivered after steer error",
    );
    assert.ok(
      host.metadata[compX]?.pendingLeadActivation,
      "pendingLeadActivation must remain undelivered after steer error",
    );

    // (c) Thread is active, steer returns delivery: "queued" -> queued row is cancelled and notices stay undelivered!
    sendBehavior = "queued";
    host.emit("thread.active", { thread: host.threads[compX] });
    await waitFor(() => host.sentCalls.length === sendsBeforeMove + 2);
    await delay(25);
    assert.equal(
      host.queuedByThread[compX]?.length ?? 0,
      0,
      "Queued fallback from steer must be cancelled so no extra turn runs",
    );
    assert.equal(
      (host.metadata[compX]?.rebindNotice as { deliveredAt?: number })?.deliveredAt,
      undefined,
    );
    assert.ok(host.metadata[compX]?.pendingLeadActivation);

    // (d) Thread is active, steer succeeds ("sent") -> sends agent-only parts with mode:"steer" and marks both delivered!
    sendBehavior = "sent";
    host.emit("thread.active", { thread: host.threads[compX] });
    await waitFor(
      () =>
        typeof (host.metadata[compX]?.rebindNotice as { deliveredAt?: number })?.deliveredAt ===
          "number" && host.metadata[compX]?.pendingLeadActivation === undefined,
    );
    const steerCall = host.sentCalls[host.sentCalls.length - 1] as {
      mode?: string;
      input?: Array<{ type: string; text?: string; visibility?: string }>;
    };
    assert.equal(steerCall.mode, "steer");
    assert.equal(steerCall.input?.length, 2);
    assert.ok(steerCall.input?.every((p) => p.visibility === "agent-only"));
    assert.match(steerCall.input?.[0]?.text ?? "", /Left B|thr_B/);
    assert.match(steerCall.input?.[1]?.text ?? "", /Lead|Веду/i);

    // (e) Subsequent thread.active MUST NOT duplicate the steer!
    const sendsAfterSuccess = host.sentCalls.length;
    host.emit("thread.active", { thread: host.threads[compX] });
    await delay(30);
    assert.equal(host.sentCalls.length, sendsAfterSuccess, "Delivered notices must never steer twice");
  } finally {
    await host.cleanup();
  }
});

// ── Test 33: review #2 — native composer & pull-latest preserve full request + attachments on blocked_by_lead ─

test("Test 33: runNativeComposerStart and runPullLatestStart surface LeadConflictBanner, keep draft/attachments on wait, and replay full request once on stop-tracking", async () => {
  const fullRequest = {
    projectId: "proj_1",
    providerId: "pi",
    model: "gpt-6-astra",
    reasoningLevel: "high",
    permissionMode: "auto",
    environment: { type: "reuse", environmentId: "env_1" },
    input: [
      { type: "text", text: "Проверь этот макет и конфиг", mentions: [{ id: "m1" }] },
      { type: "localImage", path: "/tmp/mockup.png", mimeType: "image/png" },
      { type: "localFile", path: "/tmp/spec.md", name: "spec.md" },
    ],
    pluginSubmission: { pluginId: "profi-engineer", data: { tag: "keep-me" } },
  };
  const blockingRuns = [
    {
      proposalId: "prop_lead_1",
      scopeKey: "thread:thr_A",
      route: "handoff" as const,
      stage: "implement" as const,
      status: "running" as const,
      reason: "Active handoff",
    },
  ];

  // 1. Native composer blocked_by_lead -> calls onBlocked with full request, does NOT call onError, throws LeadConflictBlockedError so composer keeps draft + attachments
  let blockedState = null as {
    action: "reset";
    runs: typeof blockingRuns;
    retry: { kind: "native-composer"; request: typeof fullRequest; mainDraftText: string };
  } | null;
  let errorReported: string | null = null;
  let succeededId: string | null = null;
  const startCalls: Array<{ action?: string; request: typeof fullRequest }> = [];

  await assert.rejects(
    () =>
      runNativeComposerStart({
        request: fullRequest,
        mainDraftText: "Left draft text",
        callStart: async (action) => {
          startCalls.push({ action, request: fullRequest });
          return { companionThreadId: null, status: "blocked_by_lead", blockingRuns };
        },
        onSuccess: (id) => {
          succeededId = id;
        },
        onBlocked: (c) => {
          blockedState = c as typeof blockedState;
        },
        onError: (msg) => {
          errorReported = msg;
        },
      }),
    LeadConflictBlockedError,
  );

  assert.equal(errorReported, null, "Lead conflict must show banner, not error alert");
  assert.equal(succeededId, null);
  assert.ok(blockedState);
  const capturedBlocked = blockedState as {
    action: "reset";
    runs: typeof blockingRuns;
    retry: { kind: "native-composer"; request: typeof fullRequest; mainDraftText: string };
  };
  assert.deepEqual(capturedBlocked.retry.request, fullRequest);
  assert.equal(capturedBlocked.retry.mainDraftText, "Left draft text");

  // Confirming "stop-tracking" replays the exact full request ONCE with leadConflictAction: "stop-tracking"
  const retry = capturedBlocked.retry;
  const replayedCalls: Array<{ action?: string; request: typeof fullRequest }> = [];
  const ok = await runNativeComposerStart(
    {
      request: retry.request,
      mainDraftText: retry.mainDraftText,
      callStart: async (action) => {
        replayedCalls.push({ action, request: retry.request });
        return { companionThreadId: "thr_comp_new" };
      },
      onSuccess: (id) => {
        succeededId = id;
      },
      onBlocked: () => {
        assert.fail("Should not block after stop-tracking");
      },
      onError: (msg) => {
        errorReported = msg;
      },
    },
    { leadConflictAction: "stop-tracking" },
  );
  assert.equal(ok, true);
  assert.equal(succeededId, "thr_comp_new");
  assert.equal(replayedCalls.length, 1);
  assert.equal(replayedCalls[0].action, "stop-tracking");
  assert.deepEqual(replayedCalls[0].request.input, fullRequest.input);

  // 2. Pull-latest blocked_by_lead -> calls onBlocked with prompt & draft, no error, replays once on stop-tracking
  let pullBlocked = null as { prompt: string; mainDraftText: string } | null;
  let pullSuccess: string | null = null;
  let pullErr: string | null = null;
  const pullFirst = await runPullLatestStart({
    prompt: "Pull latest left reply",
    mainDraftText: "Draft for pull",
    callStart: async () => ({
      companionThreadId: null,
      status: "blocked_by_lead",
      blockingRuns,
    }),
    onSuccess: (id) => {
      pullSuccess = id;
    },
    onBlocked: (c) => {
      pullBlocked = { prompt: c.retry.prompt, mainDraftText: c.retry.mainDraftText };
    },
    onError: (msg) => {
      pullErr = msg;
    },
  });
  assert.equal(pullFirst, false);
  assert.equal(pullErr, null);
  assert.deepEqual(pullBlocked, { prompt: "Pull latest left reply", mainDraftText: "Draft for pull" });

  const capturedPull = pullBlocked as { prompt: string; mainDraftText: string } | null;
  assert.ok(capturedPull);
  let pullRetryAction: string | undefined;
  const pullSecond = await runPullLatestStart(
    {
      prompt: capturedPull.prompt,
      mainDraftText: capturedPull.mainDraftText,
      callStart: async (action) => {
        pullRetryAction = action;
        return { companionThreadId: "thr_comp_pull" };
      },
      onSuccess: (id) => {
        pullSuccess = id;
      },
      onBlocked: () => assert.fail("Should not block after stop-tracking"),
      onError: (msg) => {
        pullErr = msg;
      },
    },
    { leadConflictAction: "stop-tracking" },
  );
  assert.equal(pullSecond, true);
  assert.equal(pullRetryAction, "stop-tracking");
  assert.equal(pullSuccess, "thr_comp_pull");
});

// ── Test 34: review #3 — handleThreadClosed isolates step failures and logs warning ─

test("Test 34: handleThreadClosed isolates failure in onThreadArchivedOrDeleted so watchObserver and leadOrchestrator still run without unhandled rejection", async () => {
  const host = createSharedHistoryHost({
    threads: {
      thr_A: { id: "thr_A", title: "Left A", projectId: "proj_1", sectionId: "sec_1", status: "idle" },
      thr_tracked_lead: {
        id: "thr_tracked_lead",
        title: "Lead Tracked Subthread",
        projectId: "proj_1",
        sectionId: "sec_1",
        status: "active",
      },
    },
    eventsByThread: {
      thr_A: makeTurnEvents([{ user: "Init A", assistant: "Ready" }], 10),
    },
  });

  let unhandledError: unknown = null;
  const onUnhandled = (reason: unknown) => {
    unhandledError = reason;
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    await plugin(host.bb);
    const rpc = host.getRpc();

    const { companionThreadId: compX } = (await rpc.startCompanion({
      scopeKey: "thread:thr_A",
      mainThreadId: "thr_A",
      projectId: "proj_1",
      prompt: "Init A",
    })) as { companionThreadId: string };

    // Queue a pending Watch turn on busy compX so watchObserver.onCompanionThreadClosed has observable work to drop
    await rpc.setCopilotMode({ scopeKey: "thread:thr_A", mode: "watch", mainThreadId: "thr_A" });
    host.threads[compX].status = "active";
    host.eventsByThread.thr_A = [
      ...makeTurnEvents([{ user: "Turn while busy", assistant: "Reply" }], 100),
      ...host.eventsByThread.thr_A,
    ];
    host.emit("thread.idle", { thread: host.threads.thr_A });
    await waitFor(
      async () =>
        (((await rpc.getCopilotState({ scopeKey: "thread:thr_A" })) as CopilotState)
          .watchPendingCount ?? 0) === 1,
    );

    // Force KV delete on companion-owner:<compX> to throw inside companionLifecycle.onThreadArchivedOrDeleted!
    const origKvDelete = host.bb.storage.kv.delete;
    let injectedFailure = false;
    host.bb.storage.kv.delete = async (key: string) => {
      if (key === `companion-owner:${compX}`) {
        injectedFailure = true;
        throw new Error("Simulated KV failure on companion-owner delete");
      }
      return origKvDelete(key);
    };

    // Archive compX -> companionLifecycle throws, but watchObserver.onCompanionThreadClosed MUST still drop pending queue!
    host.threads[compX].archivedAt = Date.now();
    host.threads[compX].status = "archived";
    host.emit("thread.archived", { thread: host.threads[compX] });

    await waitFor(() => injectedFailure);
    await waitFor(
      async () =>
        (((await rpc.getCopilotState({ scopeKey: "thread:thr_A" })) as CopilotState)
          .watchPendingCount ?? 0) === 0,
    );
    await delay(20);

    assert.equal(unhandledError, null, "handleThreadClosed must never emit an unhandled rejection");
    assert.ok(
      host.logs.some(
        (l) =>
          l.level === "warn" &&
          l.message.includes("thread-closed step=companion-lifecycle") &&
          l.message.includes(compX),
      ),
      "Failed cleanup step must be logged as a warning",
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await host.cleanup();
  }
});

// ── Test 35: starter composer conditional clear after Lead conflict confirm ──

test("Test 35: clearStarterDraftIfUnchanged clears text, mentions, and attachments only when unchanged since submission", () => {
  const submittedInput = [
    {
      type: "text",
      text: "Проверь @app.tsx и приложенный макет",
      mentions: [
        {
          start: 8,
          end: 16,
          resource: {
            kind: "path",
            source: "workspace",
            entryKind: "file",
            path: "app.tsx",
            label: "@app.tsx",
          },
        },
      ],
    },
    {
      type: "localImage",
      path: "/tmp/mockup.png",
      sourceProjectId: "proj_1",
    },
    {
      type: "localFile",
      path: "/tmp/spec.md",
      name: "spec.md",
      mimeType: "text/markdown",
      sizeBytes: 512,
    },
  ];

  const matchingDraft = {
    text: "  Проверь @app.tsx и приложенный макет\n",
    mentions: [
      {
        from: 10,
        to: 18,
        label: "@app.tsx",
        kind: "path",
        source: "workspace",
        entryKind: "file",
        path: "app.tsx",
      },
    ],
    attachments: [
      {
        type: "localImage",
        path: "/tmp/mockup.png",
        name: "mockup.png",
        mimeType: "image/png",
        sizeBytes: 12000,
        sourceProjectId: "proj_1",
      },
      {
        type: "localFile",
        path: "/tmp/spec.md",
        name: "spec.md",
        mimeType: "text/markdown",
        sizeBytes: 512,
      },
    ],
  };

  // 1. Unchanged draft (even with outer whitespace and extra localImage display metadata) -> clears text, mentions, AND attachments
  let state: typeof matchingDraft | { text: string; mentions: readonly unknown[]; attachments: readonly unknown[] } = matchingDraft;
  const composer = {
    replace(
      updater: (current: typeof matchingDraft) => typeof matchingDraft | { text: string; mentions: readonly never[]; attachments: readonly never[] },
    ) {
      state = updater(state as typeof matchingDraft);
    },
  };
  assert.equal(clearStarterDraftIfUnchanged(composer, submittedInput), true);
  assert.deepEqual(state, { text: "", mentions: [], attachments: [] });

  // 2. User appended text while LeadConflictBanner was open -> MUST NOT clear, returns exact same snapshot reference
  const editedTextDraft = {
    ...matchingDraft,
    text: `${matchingDraft.text} и добавь тёмную тему`,
  };
  let keptRef: unknown = null;
  const editedTextComposer = {
    replace(updater: (current: typeof editedTextDraft) => unknown) {
      keptRef = updater(editedTextDraft);
    },
  };
  assert.equal(clearStarterDraftIfUnchanged(editedTextComposer, submittedInput), false);
  assert.equal(keptRef, editedTextDraft, "Edited text draft must stay completely untouched");

  // 3. Same text & mentions, but user added another attachment -> MUST NOT clear
  const addedAttachmentDraft = {
    ...matchingDraft,
    attachments: [
      ...matchingDraft.attachments,
      { type: "localImage", path: "/tmp/extra.png", name: "extra.png", sourceProjectId: "proj_1" },
    ],
  };
  assert.equal(doesDraftMatchSubmittedInput(addedAttachmentDraft, submittedInput), false);
  let keptAddedAtt: unknown = null;
  assert.equal(
    clearStarterDraftIfUnchanged(
      {
        replace(updater: (current: typeof addedAttachmentDraft) => unknown) {
          keptAddedAtt = updater(addedAttachmentDraft);
        },
      },
      submittedInput,
    ),
    false,
  );
  assert.equal(keptAddedAtt, addedAttachmentDraft);

  // 4. Same text & mentions, but user removed or replaced an attachment -> MUST NOT clear
  const removedAttachmentDraft = {
    ...matchingDraft,
    attachments: [matchingDraft.attachments[0]],
  };
  assert.equal(doesDraftMatchSubmittedInput(removedAttachmentDraft, submittedInput), false);

  const replacedAttachmentDraft = {
    ...matchingDraft,
    attachments: [
      { ...matchingDraft.attachments[0], path: "/tmp/mockup-v2.png" },
      matchingDraft.attachments[1],
    ],
  };
  assert.equal(doesDraftMatchSubmittedInput(replacedAttachmentDraft, submittedInput), false);

  // 5. Same text & attachments, but mention changed -> MUST NOT clear
  const changedMentionDraft = {
    ...matchingDraft,
    mentions: [{ ...matchingDraft.mentions[0], path: "server.ts" }],
  };
  assert.equal(doesDraftMatchSubmittedInput(changedMentionDraft, submittedInput), false);

  // 6. Attachment-only submission (empty text): clears when unchanged, keeps when text added
  const attachmentOnlyInput = [{ type: "localImage", path: "/tmp/only.png" }];
  const attachmentOnlyDraft = {
    text: "",
    mentions: [],
    attachments: [{ type: "localImage", path: "/tmp/only.png", name: "only.png" }],
  };
  let attOnlyState: unknown = attachmentOnlyDraft;
  assert.equal(
    clearStarterDraftIfUnchanged(
      {
        replace(updater: (current: typeof attachmentOnlyDraft) => unknown) {
          attOnlyState = updater(attachmentOnlyDraft);
        },
      },
      attachmentOnlyInput,
    ),
    true,
  );
  assert.deepEqual(attOnlyState, { text: "", mentions: [], attachments: [] });

  assert.equal(
    doesDraftMatchSubmittedInput(
      { ...attachmentOnlyDraft, text: "Теперь с подписью" },
      attachmentOnlyInput,
    ),
    false,
  );

  // 7. Unknown input/mention kind fails closed (never wipes unrecognized content)
  assert.equal(
    doesDraftMatchSubmittedInput(
      { text: "Hello", mentions: [], attachments: [] },
      [{ type: "image", url: "https://example.com/a.png" }],
    ),
    false,
  );
});
