import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.ts";
import {
  escapeBoundaryTag,
  extractMessagesFromEvents,
  resolveGlossaryInput,
  resolveTermsInput,
  resolveVariantsInput,
  validateCardByKind,
} from "./event-parser.ts";
import { buildLiveSystemInstruction, normalizeLiveModelPath } from "./gemini.ts";
import {
  buildGlossaryWorkerInstructions,
  classifyAndPartitionGlossary,
  extractTermKeys,
  parseGlossaryWorkerOutput,
} from "./glossary-extractor.ts";
import {
  buildClassifierInstructions,
  buildClassifierPrompt,
  buildRubricEnrichmentPrompt,
  buildRubricInstructions,
  buildRubricPrompt,
  computeDomainMastery,
  computeRoleSimilarity,
  consolidateRoleCatalog,
  formatDynamicContextTail,
  mergeRoleProfiles,
  parseClassifierOutput,
  parseRubricOutput,
  parseScoutOutput,
} from "./modules/session-brief/index.ts";
import {
  HANDOFF_TTL_MS,
  buildProfiTabRef,
  computeProfiScopeKey,
  createComposerBridgeStore,
  openNativeProfiSidebar,
  resolveComposerTarget,
} from "./modules/composer-bridge/index.ts";
import {
  applyAiDraftToComposer,
  createInitialLiveDraftState,
  reconcileDraftStateWithComposer,
  restoreOriginalUserDraft,
  selectMainComposer,
  submitComposerAfterReplace,
  submitLivePrompt,
  wrapMockupHtml,
  type LiveComposerLike,
} from "./live-draft.ts";
import { detectLocale, formatLineUnit, resolveLocale, t } from "./modules/i18n/index.ts";
import { filterPrompts, normalizePromptsList, upsertPromptInList } from "./modules/prompts/index.ts";
import { buildCompanionInstructions } from "./prompts.ts";
import {
  buildDraftCritiquePrompt,
  buildSmartPullAction,
  formatCompanionTitle,
  formatDraftPreview,
} from "./smart-actions.ts";
import { DEFAULT_PREFS, normalizePrefs } from "./types.ts";
import { BUILTIN_SVGS, isRelevantWikiTitle, matchBuiltinSvgKey } from "./visuals.ts";

// ==================== FAKE BB HOST FOR REAL SERVER.TS INTEGRATION TESTS ====================

function assertStrictJsonValue(value: unknown, path = "$result", seen = new Set<object>()): void {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`rpc result at ${path} is not a JSON value (${String(value)})`);
    }
    return;
  }
  if (typeof value !== "object") {
    throw new Error(`rpc result at ${path} is not a JSON value (${typeof value})`);
  }
  if (seen.has(value)) {
    throw new Error(`rpc result at ${path} is not a JSON value (circular)`);
  }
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
      throw new Error(`rpc result at ${path} is not a JSON value (${proto?.constructor?.name ?? "object"})`);
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertStrictJsonValue(v, `${path}.${k}`, seen);
    }
  } finally {
    seen.delete(value);
  }
}

function wrapStrictJsonRpcHandlers(
  handlers: Record<string, (input: unknown) => Promise<unknown>>,
): Record<string, (input: unknown) => Promise<unknown>> {
  const wrapped: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const [name, fn] of Object.entries(handlers)) {
    wrapped[name] = async (input: unknown) => {
      const res = await fn(input);
      assertStrictJsonValue(res, `$result`);
      return res;
    };
  }
  return wrapped;
}

function createMockBb(opts?: {
  threads?: Record<string, Record<string, unknown>>;
  metadata?: Record<string, Record<string, unknown>>;
  eventsByThread?: Record<string, Array<Record<string, unknown>>>;
  failMetadataFor?: Set<string>;
}) {
  const kv = new Map<string, unknown>();
  const dataDir = mkdtempSync(join(tmpdir(), "profi-test-"));
  const threads = { ...(opts?.threads ?? {}) };
  const metadata: Record<string, Record<string, unknown>> = { ...(opts?.metadata ?? {}) };
  const eventsByThread = opts?.eventsByThread ?? {};
  const failMetadataFor = opts?.failMetadataFor ?? new Set<string>();

  const tools = new Map<string, { reg: Record<string, unknown> }>();
  const wsRoutes = new Map<string, { opts?: unknown }>();
  const spawnedCalls: Array<Record<string, unknown>> = [];
  const sentCalls: Array<Record<string, unknown>> = [];
  const deletedThreadIds: string[] = [];
  const invalidatedTags: string[][] = [];
  const eventListeners = new Map<string, Array<(payload: unknown) => void | Promise<void>>>();
  const disposeHooks: Array<() => void | Promise<void>> = [];
  let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  let configureFn: ((ctx: Record<string, unknown>) => unknown) | null = null;

  const bb = {
    pluginId: "profi-engineer",
    server: { experimental_dataDir: dataDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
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
    http: {
      experimental_websocket: (path: string, _handler: unknown, opts?: unknown) => {
        wsRoutes.set(path, { opts });
      },
    },
    storage: {
      kv: {
        list: async (prefix = "") => [...kv.keys()].filter((key) => key.startsWith(prefix)),
        get: async (k: string) => kv.get(k),
        set: async (k: string, v: unknown) => {
          kv.set(k, v);
        },
        delete: async (k: string) => {
          kv.delete(k);
        },
      },
    },
    realtime: { publish: () => {} },
    rpc: {
      register: (_contract: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        rpcHandlers = handlers;
      },
      experimental_invalidate: (tags: string[]) => {
        invalidatedTags.push(tags);
      },
    },
    agents: {
      registerTool: (reg: Record<string, unknown>) => {
        tools.set(String(reg.name), { reg });
      },
      configure: (fn: (ctx: Record<string, unknown>) => unknown) => {
        configureFn = fn;
      },
    },
    sdk: {
      plugins: {
        callRpc: async () => {
          throw new Error("env-catalog disabled in unit mock");
        },
      },
      projects: {
        list: async () => [{ id: "proj_1", name: "ПульсВыручки", kind: "personal" }],
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const t = threads[threadId];
          if (!t) throw new Error(`Thread not found: ${threadId}`);
          return t;
        },
        list: async () => Object.values(threads),
        spawn: async (args: Record<string, unknown>) => {
          spawnedCalls.push(args);
          const id = `thr_spawned_${spawnedCalls.length}`;
          threads[id] = { id, ...args };
          return { id };
        },
        delete: async ({ threadId }: { threadId: string }) => {
          deletedThreadIds.push(threadId);
          delete threads[threadId];
          return { ok: true };
        },
        send: async (args: Record<string, unknown>) => {
          sentCalls.push(args);
          return { ok: true };
        },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => {
          if (failMetadataFor.has(threadId)) throw new Error("metadata read failed");
          return { metadata: metadata[threadId] ?? {} };
        },
        updatePluginMetadata: async ({
          threadId,
          set,
        }: {
          threadId: string;
          set?: Record<string, unknown>;
        }) => {
          if (failMetadataFor.has(threadId)) throw new Error("metadata write failed");
          metadata[threadId] = { ...(metadata[threadId] ?? {}), ...(set ?? {}) };
          return { metadata: metadata[threadId] };
        },
        events: {
          list: async ({
            threadId,
            limit = 100,
            beforeSeq,
          }: {
            threadId: string;
            limit?: number;
            beforeSeq?: number | string;
          }) => {
            const allDesc = eventsByThread[threadId] ?? [];
            const filtered =
              beforeSeq !== undefined
                ? allDesc.filter((e) => Number(e.seq) < Number(beforeSeq))
                : allDesc;
            return filtered.slice(0, Number(limit));
          },
        },
      },
    },
  };

  return {
    bb: bb as unknown as BbPluginApi,
    tools,
    wsRoutes,
    spawnedCalls,
    sentCalls,
    deletedThreadIds,
    invalidatedTags,
    emitEvent: async (event: string, payload: unknown) => {
      for (const fn of eventListeners.get(event) ?? []) {
        await fn(payload);
      }
    },
    getRpc: () => wrapStrictJsonRpcHandlers(rpcHandlers),
    getConfigure: () => configureFn,
    metadata,
    kv,
    cleanup: () => {
      for (const h of disposeHooks) void h();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// ==================== UNIT TESTS ====================

test("normalizePrefs falls back field-by-field without losing valid fields", () => {
  const res = normalizePrefs(
    {
      providerId: "antigravity-pool",
      model: "gemini-3.8-flash",
      liveModel: "invalid-model",
      voiceName: "Fenrir",
      autoOpenOnNewThread: true,
      defaultSendMode: "send",
      contextMessagesLimit: 99,
      unknownLegacyKey: 123,
    },
    true,
  );
  assert.equal(res.providerId, "antigravity-pool");
  assert.equal(res.model, "gemini-3.8-flash");
  assert.equal(res.liveModel, DEFAULT_PREFS.liveModel);
  assert.equal(res.voiceName, "Fenrir");
  assert.equal(res.autoOpenOnNewThread, true);
  assert.equal(res.defaultSendMode, "send");
  assert.equal(res.contextMessagesLimit, 99);
  assert.equal(res.hasManualGeminiKey, true);
});

test("matchBuiltinSvgKey recognizes design, video, and code terms", () => {
  assert.equal(matchBuiltinSvgKey("F-паттерн иерархия"), "f-pattern");
  assert.equal(matchBuiltinSvgKey("Asymmetric Bento Grid"), "bento-grid");
  assert.equal(matchBuiltinSvgKey("Контровой свет"), "rim-light");
  assert.equal(matchBuiltinSvgKey("J-склейка в монтаже"), "j-cut");
  assert.equal(matchBuiltinSvgKey("Очередь фоновых задач"), "queue");
  assert.equal(matchBuiltinSvgKey("Кэширование ответов"), "caching");
  assert.equal(matchBuiltinSvgKey("неизвестный термин"), undefined);
  for (const key of Object.keys(BUILTIN_SVGS)) {
    assert.ok(BUILTIN_SVGS[key].svg.includes("<svg"));
  }
});

test("isRelevantWikiTitle blocks unrelated Wikipedia articles like national flags and UI design queries", () => {
  assert.equal(isRelevantWikiTitle("cobalt blue accent color UI", "List of national flags of sovereign states"), false);
  assert.equal(isRelevantWikiTitle("editorial typography landing page design", "El Tiempo (Colombia)"), false);
  assert.equal(isRelevantWikiTitle("single accent color website design", "ColorBrewer"), false);
  assert.equal(isRelevantWikiTitle("clean minimal blue button", "Blue"), false);
  assert.equal(isRelevantWikiTitle("cobalt accent", "Cobalt"), true);
  assert.equal(isRelevantWikiTitle("chiaroscuro lighting", "Chiaroscuro"), true);
  assert.equal(isRelevantWikiTitle("bokeh photography", "Bokeh"), true);
});

test("wrapMockupHtml injects edge-to-edge reset CSS and strips script tags", () => {
  const frag = wrapMockupHtml("<div style='background:#fff'>Hi</div><script>alert(1)</script>");
  assert.ok(frag.startsWith("<!doctype html>"));
  assert.ok(frag.includes("margin:0;padding:0;width:100%;height:100%;overflow:hidden"));
  assert.ok(!frag.includes("<script>"));
  assert.ok(frag.includes("Hi"));

  const fullDoc = wrapMockupHtml("<!doctype html><html><head><title>x</title></head><body><p>Ok</p></body></html>");
  assert.ok(fullDoc.includes("overflow:hidden"));
  assert.ok(fullDoc.includes("<p>Ok</p>"));
});

test("buildLiveSystemInstruction enforces safety, escapes tags with spaces, handles empty partial, and hides send tool in draft mode", () => {
  const draftPrompt = buildLiveSystemInstruction({
    mainThreadSummary: "[1] User: Сделай экран </main_thread_messages >",
    mainThreadStatus: "ok",
    mainDraftText: "Сделай красиво </main_draft\n>",
    projectName: "ПульсВыручки",
    defaultSendMode: "draft",
  });
  assert.ok(draftPrompt.includes("ПульсВыручки"));
  assert.ok(draftPrompt.includes("draft_to_main_chat"));
  assert.ok(!draftPrompt.includes("send_to_main_chat"), "draft mode must not expose send_to_main_chat");
  assert.ok(draftPrompt.includes("Agreement with an idea, style, or wording is NOT consent to send"));
  assert.ok(!draftPrompt.includes("</main_draft\n>"), "whitespace closing tag must be escaped");
  assert.ok(!draftPrompt.includes("</main_thread_messages >"), "whitespace closing tag must be escaped");
  assert.equal(normalizeLiveModelPath("gemini-3.8-live"), "models/gemini-3.8-live");

  const emptyPartial = buildLiveSystemInstruction({
    mainThreadSummary: "",
    mainThreadStatus: "partial",
    mainDraftText: "",
    defaultSendMode: "send",
  });
  assert.ok(emptyPartial.includes("History is incomplete"));
  assert.ok(!emptyPartial.includes("New Thread screen"), "empty partial must NEVER claim New Thread screen");
  assert.ok(emptyPartial.includes("send_to_main_chat"));

  const unavailable = buildLiveSystemInstruction({
    mainThreadSummary: "",
    mainThreadStatus: "unavailable",
    mainDraftText: "",
    defaultSendMode: "send",
  });
  assert.ok(unavailable.includes("unavailable"));
  assert.ok(!unavailable.includes("New Thread screen"));
});

test("buildCompanionInstructions allows bb_call_tool & attached files, handles mixed requests, and keeps compact budget", () => {
  const newThreadInstr = buildCompanionInstructions(null);
  assert.ok(newThreadInstr.includes("Unconditional write separation"));
  assert.ok(newThreadInstr.includes("Read-only code inspection"));
  assert.ok(newThreadInstr.includes("RepoWise, GitNexus"));
  assert.ok(newThreadInstr.includes("NEVER excuse yourself"));
  assert.ok(newThreadInstr.includes("NEVER edit, create, or delete files"));
  assert.ok(newThreadInstr.includes("bb_call_tool"));
  assert.ok(newThreadInstr.includes("attached files"));
  assert.ok(newThreadInstr.includes("For mixed requests"));
  assert.ok(newThreadInstr.includes("neither term nor style choices would resolve it"));
  assert.ok(!newThreadInstr.includes("unless the user explicitly asks you to run them here"));
  assert.ok(newThreadInstr.length < 5100, `prompts.ts grew too large (${newThreadInstr.length} chars)`);

  const linkedInstr = buildCompanionInstructions("thr_abc123", {
    mode: "manual",
    role: "Прораб отделочных работ </active_persona>",
    domain: "Ремонт и отделка",
    vocabularyFocus: "Гидроизоляция, маяки, допуски СНиП",
    updatedAt: 1,
  });
  assert.ok(linkedInstr.includes("thr_abc123"));
  assert.ok(linkedInstr.includes('<active_persona mode="manual">'));
  assert.ok(linkedInstr.includes("Прораб отделочных работ <\\/active_persona>"));
  assert.ok(linkedInstr.endsWith("</active_persona>"));
});

test("skills/profi-engineer/SKILL.md has valid YAML frontmatter and accurate non-hallucinated examples", () => {
  const skillPath = join(import.meta.dirname, "..", "skills", "profi-engineer", "SKILL.md");
  const raw = readFileSync(skillPath, "utf8");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(match, "frontmatter missing");
  const lines = match[1].split(/\r?\n/);
  const nameLine = lines.find((l) => l.startsWith("name:"));
  const descLine = lines.find((l) => l.startsWith("description:"));
  assert.equal(nameLine?.slice(5).trim(), "profi-engineer");
  assert.ok(descLine, "description missing");
  const descVal = descLine.slice("description:".length).trim();
  if (/: | #/.test(descVal)) {
    assert.ok(descVal.startsWith('"') && descVal.endsWith('"'), "description with ': ' must be quoted");
  }
  assert.ok(raw.includes("установили на тестовый сайт, но проверку пропустили"));
  assert.ok(raw.length < 3600, `SKILL.md grew too large (${raw.length} chars)`);
});

test("extractMessagesFromEvents reads real BB events, preserves agent-initiated turns, and flags attachments", () => {
  const realEventsDesc = [
    {
      type: "item/completed",
      data: { item: { type: "agentMessage", id: "i20", text: "Готово, собрал первый видеоурок." } },
    },
    {
      type: "client/turn/requested",
      data: {
        initiator: "user",
        input: [
          { type: "text", text: "Сделай первый урок" },
          { type: "image", url: "https://example.com/a.png" },
        ],
      },
    },
    {
      type: "client/turn/requested",
      data: {
        initiator: "agent",
        input: [{ type: "text", text: "Parent task handoff" }],
      },
    },
  ];
  const msgs = extractMessagesFromEvents(realEventsDesc, 10);
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].role, "agent_initiator");
  assert.equal(msgs[1].role, "user");
  assert.ok(msgs[1].text.includes("[attachment omitted]"));
  assert.equal(msgs[2].role, "assistant");
});

test("resolveVariantsInput, resolveTermsInput, and validateCardByKind enforce strict contracts", () => {
  assert.equal(validateCardByKind({ kind: "prompt-bridge", title: "Empty" }).ok, false);
  assert.equal(validateCardByKind({ kind: "critic", title: "Empty" }).ok, false);
  assert.equal(validateCardByKind({ kind: "visual-card", title: "Empty" }).ok, false);

  // term-picker requires >= 2 terms, <= 10 terms, at least 1 recommended: true, and {{TERMS}}
  assert.equal(
    validateCardByKind({
      kind: "term-picker",
      title: "Too few",
      terms: [{ name: "Один", desc: "Описание", recommended: true }],
      prompt: "Используй: {{TERMS}}",
    }).ok,
    false,
  );
  assert.equal(
    validateCardByKind({
      kind: "term-picker",
      title: "All false",
      terms: [
        { name: "А", desc: "Описание А", recommended: false },
        { name: "Б", desc: "Описание Б", recommended: false },
      ],
      prompt: "Используй: {{TERMS}}",
    }).ok,
    false,
  );
  assert.equal(
    validateCardByKind({
      kind: "term-picker",
      title: "Valid",
      terms: [
        { name: "А", desc: "Описание А", recommended: true },
        { name: "Б", desc: "Описание Б", recommended: false },
      ],
      prompt: "Используй: {{TERMS}}",
    }).ok,
    true,
  );

  const vBad = resolveVariantsInput([null], undefined);
  assert.equal(vBad.ok, false);
  if (!vBad.ok) assert.ok(vBad.error.includes("variantsJson"));

  const tBad = resolveTermsInput(undefined, JSON.stringify([{ name: "Только имя" }]));
  assert.equal(tBad.ok, false);
  if (!tBad.ok) assert.ok(tBad.error.includes("terms[0].desc"));
});

test("escapeBoundaryTag neutralizes closing tags with whitespace and newlines", () => {
  assert.equal(escapeBoundaryTag("hello </thread_data > world", "thread_data"), "hello <\\/thread_data> world");
  assert.equal(escapeBoundaryTag("x </ THREAD_DATA\n> y", "thread_data"), "x <\\/THREAD_DATA> y");
});

// ==================== LIVE DRAFT & SEND INTERACTION TESTS ====================

test("Live call draft preserves user original draft across multiple AI drafts, keeps manual edits on Send, and handles failure honestly", async () => {
  const submitted: string[] = [];
  let shouldFailSubmit = false;
  const composer: LiveComposerLike = {
    text: "мой исходный черновик",
    replace(next: string) {
      this.text = next;
    },
    async submit() {
      if (shouldFailSubmit) throw new Error("offline");
      submitted.push(this.text ?? "");
      this.text = "";
    },
  };

  let state = createInitialLiveDraftState();

  // 1. Two consecutive AI drafts must NOT overwrite originalUserDraft
  let step = applyAiDraftToComposer(state, composer, "voice v1", "n1");
  state = step.nextState;
  assert.equal(step.result.ok, true);
  assert.equal(composer.text, "voice v1");
  assert.equal(state.activeNoteId, "n1");

  step = applyAiDraftToComposer(state, composer, "voice v2", "n2");
  state = step.nextState;
  assert.equal(composer.text, "voice v2");
  assert.equal(state.originalUserDraft, "мой исходный черновик");
  assert.equal(state.activeNoteId, "n2");

  // 1b. Clicking Send on stale note n1 while n2 is active MUST be rejected (prevents wrong-version / double send)
  const staleRes = await submitLivePrompt(state, composer, "voice v1", {
    preserveComposerEdits: true,
    noteId: "n1",
  });
  assert.equal(staleRes.result.ok, false);
  assert.equal(submitted.length, 0);

  // 1c. Empty voice draft is rejected without wiping composer
  const emptyRes = applyAiDraftToComposer(state, composer, "   ", "n_empty");
  assert.equal(emptyRes.result.ok, false);
  assert.equal(composer.text, "voice v2");

  // 2. Undo restores the user's true original draft (not voice v1!) and clears activeNoteId
  const undone = restoreOriginalUserDraft(state, composer);
  state = undone.nextState;
  assert.equal(undone.restored, true);
  assert.equal(composer.text, "мой исходный черновик");
  assert.equal(state.activeNoteId, null);

  // 2b. Clicking Send on old note n2 after Undo MUST NOT send user's restored original draft
  const afterUndoSend = await submitLivePrompt(state, composer, "voice v2", {
    preserveComposerEdits: true,
    noteId: "n2",
  });
  assert.equal(afterUndoSend.result.ok, false);
  assert.equal(submitted.length, 0);

  // 3. AI drafts v1 -> user manually edits composer to v2 -> Send button submits manual edit v2!
  state = applyAiDraftToComposer(state, composer, "voice v1", "n3").nextState;
  composer.text = "manually edited v2";
  const sent = await submitLivePrompt(state, composer, "voice v1", {
    preserveComposerEdits: true,
    noteId: "n3",
  });
  state = sent.nextState;
  assert.equal(sent.result.ok, true);
  assert.equal(sent.result.submittedText, "manually edited v2");
  assert.deepEqual(submitted, ["manually edited v2"]);

  // 4. Native BB submit clears composer -> reconcile resets state; new user text becomes new undo point
  state = applyAiDraftToComposer(state, composer, "voice v3", "n4").nextState;
  composer.text = ""; // user clicked native BB Send
  state = reconcileDraftStateWithComposer(state, composer.text);
  assert.equal(state.activeNoteId, null);
  const doubleSendAfterNative = await submitLivePrompt(state, composer, "voice v3", {
    preserveComposerEdits: true,
    noteId: "n4",
  });
  assert.equal(doubleSendAfterNative.result.ok, false);

  composer.text = "новый текст пользователя";
  state = applyAiDraftToComposer(state, composer, "voice v4", "n5").nextState;
  const undoneNew = restoreOriginalUserDraft(state, composer);
  state = undoneNew.nextState;
  assert.equal(composer.text, "новый текст пользователя");

  // 5. Submit failure returns ok=false (so LiveNote never shows "Отправлено")
  shouldFailSubmit = true;
  composer.text = "draft before fail";
  const failed = await submitLivePrompt(state, composer, "voice fail prompt", {
    preserveComposerEdits: false,
    noteId: "n6",
  });
  assert.equal(failed.result.ok, false);
  assert.ok(failed.result.message.includes("offline"));
});

test("selectMainComposer targets exact mainThreadId and returns null when target thread is absent", () => {
  const composers = [
    { key: "t:thr_B", scope: { kind: "thread" as const, threadId: "thr_B" } },
    { key: "t:thr_A", scope: { kind: "thread" as const, threadId: "thr_A" } },
    { key: "t:thr_comp", scope: { kind: "thread" as const, threadId: "thr_comp" } },
    { key: "new-thread:proj_1", scope: { kind: "new-thread" as const } },
  ];
  assert.equal(selectMainComposer(composers, "thr_comp", "thr_A")?.key, "t:thr_A");
  assert.equal(selectMainComposer(composers, "thr_comp", null)?.key, "new-thread:proj_1");

  // P0: target thr_A missing while thr_B is mounted -> MUST return null (never thr_B!)
  const onlyB = [
    { key: "t:thr_B", scope: { kind: "thread" as const, threadId: "thr_B" } },
    { key: "t:thr_comp", scope: { kind: "thread" as const, threadId: "thr_comp" } },
  ];
  assert.equal(selectMainComposer(onlyB, "thr_comp", "thr_A"), null);
  assert.equal(selectMainComposer(onlyB, "thr_comp", null), null);

  // Legacy card (undefined): unambiguous single thread -> ok; two ambiguous threads -> null
  assert.equal(selectMainComposer(onlyB, "thr_comp", undefined)?.key, "t:thr_B");
  assert.equal(selectMainComposer(composers, "thr_comp", undefined), null);
});

// ==================== REAL SERVER.TS INTEGRATION TESTS ====================

test("server.ts integration: pagination across pages, partial 0-message window, and live syncMainDraft", async () => {
  // Build 150 events (desc: seq 150 down to 1): 120 reasoning events + 2 real messages on page 2
  const pagedEvents: Array<Record<string, unknown>> = [];
  for (let seq = 150; seq >= 31; seq -= 1) {
    pagedEvents.push({
      seq,
      type: "item/completed",
      data: { item: { type: "reasoning", content: ["tool noise"] } },
    });
  }
  pagedEvents.push({
    seq: 20,
    type: "item/completed",
    data: { item: { type: "agentMessage", text: "Ответ агента со второй страницы" } },
  });
  pagedEvents.push({
    seq: 10,
    type: "client/turn/requested",
    data: { initiator: "user", input: [{ type: "text", text: "Вопрос пользователя со второй страницы" }] },
  });

  // 500 tool-only events for empty-partial test
  const toolOnlyEvents: Array<Record<string, unknown>> = [];
  for (let seq = 500; seq >= 1; seq -= 1) {
    toolOnlyEvents.push({
      seq,
      type: "item/completed",
      data: { item: { type: "reasoning", content: ["noise"] } },
    });
  }

  const host = createMockBb({
    threads: {
      thr_main: { id: "thr_main", status: "idle", projectId: "proj_1" },
      thr_noisy: { id: "thr_noisy", status: "idle", projectId: "proj_1" },
      thr_comp: { id: "thr_comp", parentThreadId: "thr_main", projectId: "proj_1" },
      thr_comp_noisy: { id: "thr_comp_noisy", parentThreadId: "thr_noisy", projectId: "proj_1" },
    },
    metadata: {
      thr_comp: { role: "profi-companion", mainThreadId: "thr_main", lastMainDraft: "старый черновик" },
      thr_comp_noisy: { role: "profi-companion", mainThreadId: "thr_noisy", lastMainDraft: "" },
    },
    eventsByThread: {
      thr_main: pagedEvents,
      thr_noisy: toolOnlyEvents,
    },
  });

  try {
    await plugin(host.bb);
    const readTool = host.tools.get("profi_read_main_thread")?.reg as {
      experimental_alwaysListed?: boolean;
      execute: (p: Record<string, unknown>, c: { threadId: string }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    };
    assert.equal(readTool.experimental_alwaysListed, true);

    // Sync updated draft via RPC and verify profi_read_main_thread sees the new draft + page 2 messages
    const syncRes = (await host.getRpc().syncMainDraft({
      companionThreadId: "thr_comp",
      mainDraftText: "свежий черновик после 3 ходов",
    })) as { ok: boolean };
    assert.equal(syncRes.ok, true);

    const out = await readTool.execute({ limit: 5 }, { threadId: "thr_comp" });
    const text = out.content[0].text;
    assert.ok(text.includes("Ответ агента со второй страницы"), "must paginate to page 2");
    assert.ok(text.includes("Вопрос пользователя со второй страницы"));
    assert.ok(text.includes("свежий черновик после 3 ходов"), "must reflect synced draft");
    assert.ok(text.includes("captured at "), "must include capture timestamp");

    // 500 tool-only events -> Status: partial (NOT empty, NOT New Thread!)
    const noisyOut = await readTool.execute({ limit: 5 }, { threadId: "thr_comp_noisy" });
    const noisyText = noisyOut.content[0].text;
    assert.ok(noisyText.includes("Status: partial"));
    assert.ok(noisyText.includes("Do not claim the thread is empty"));
  } finally {
    host.cleanup();
  }
});

test("server.ts integration: selectCompanion allows same-project rebinding and fails closed on cross-project, worker, archived, and metadata error", async () => {
  const host = createMockBb({
    threads: {
      thr_A: { id: "thr_A", projectId: "proj_1", sectionId: "sec_1", title: "Thread A" },
      thr_B: { id: "thr_B", projectId: "proj_1", sectionId: "sec_1", title: "Thread B" },
      thr_other: { id: "thr_other", projectId: "proj_other", sectionId: "sec_other", title: "Other Project" },
      thr_comp_a: { id: "thr_comp_a", projectId: "proj_1", title: "🔥 Профи A" },
      thr_comp_err: { id: "thr_comp_err", projectId: "proj_1", title: "🔥 Профи Err" },
      thr_worker: { id: "thr_worker", projectId: "proj_1", title: "📚 Словарь · card_1" },
      thr_archived: { id: "thr_archived", projectId: "proj_1", archivedAt: 1700000000000, title: "🔥 Профи Old" },
    },
    metadata: {
      thr_comp_a: { role: "profi-companion", mainThreadId: "thr_A", scopeKey: "thread:thr_A", projectId: "proj_1" },
      thr_worker: { role: "profi-glossary-worker" },
      thr_archived: { role: "profi-companion", mainThreadId: "thr_A", scopeKey: "thread:thr_A", projectId: "proj_1" },
    },
    failMetadataFor: new Set(["thr_comp_err"]),
  });

  try {
    await plugin(host.bb);
    const selectCompanion = host.getRpc().selectCompanion;
    const getCompanion = host.getRpc().getCompanion;

    // Seed active binding on Thread A
    await selectCompanion({ scopeKey: "thread:thr_A", companionThreadId: "thr_comp_a" });

    // 1. Metadata read failure -> fail closed (reject)
    await assert.rejects(() => selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_comp_err" }));

    // 2. Worker thread -> reject
    await assert.rejects(() => selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_worker" }));

    // 3. Archived thread -> reject
    await assert.rejects(() => selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_archived" }));

    // 4. Cross-project companion -> reject (both thread scope and new-thread scope)
    await assert.rejects(() => selectCompanion({ scopeKey: "thread:thr_other", companionThreadId: "thr_comp_a" }));
    await assert.rejects(() => selectCompanion({ scopeKey: "new-thread:proj_other", companionThreadId: "thr_comp_a" }));

    // 5. Same-project cross-thread rebind -> succeeds, transfers ownership exclusively, updates metadata
    const moved = (await selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_comp_a" })) as {
      companionThreadId: string;
      status?: string;
      transferredFromScopeKey?: string | null;
    };
    assert.equal(moved.companionThreadId, "thr_comp_a");
    assert.equal(moved.status, "selected");
    assert.equal(moved.transferredFromScopeKey, "thread:thr_A");
    assert.equal(((await getCompanion({ scopeKey: "thread:thr_A" })) as { companionThreadId: string | null }).companionThreadId, null);
    assert.equal(((await getCompanion({ scopeKey: "thread:thr_B" })) as { companionThreadId: string | null }).companionThreadId, "thr_comp_a");
    assert.equal(host.metadata.thr_comp_a.mainThreadId, "thr_B");
    assert.equal(host.metadata.thr_comp_a.scopeKey, "thread:thr_B");

    // 6. Same-project new-thread scope -> succeeds and updates mainThreadId to null
    const toNew = (await selectCompanion({ scopeKey: "new-thread:proj_1", companionThreadId: "thr_comp_a" })) as {
      companionThreadId: string;
      transferredFromScopeKey?: string | null;
    };
    assert.equal(toNew.companionThreadId, "thr_comp_a");
    assert.equal(toNew.transferredFromScopeKey, "thread:thr_B");
    assert.equal(host.metadata.thr_comp_a.mainThreadId, null);
    assert.equal(host.metadata.thr_comp_a.scopeKey, "new-thread:proj_1");
  } finally {
    host.cleanup();
  }
});

test("server.ts integration: profi_emit_card returns isError on [null] arrays, rejects empty visual-card, and skips SVG on text style-gallery", async () => {
  const host = createMockBb({
    threads: {
      thr_comp: { id: "thr_comp", parentThreadId: "thr_main", projectId: "proj_1" },
    },
    metadata: {
      thr_comp: { role: "profi-companion", mainThreadId: "thr_main" },
    },
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ query: { pages: {} } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  try {
    await plugin(host.bb);
    const emitTool = host.tools.get("profi_emit_card")?.reg as {
      experimental_alwaysListed?: boolean;
      parameters: { safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> } };
      execute: (p: Record<string, unknown>, c: { threadId: string }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    };
    assert.equal(emitTool.experimental_alwaysListed, true);

    // 1. Antigravity [null, null] passes Zod schema and yields actionable variantsJson error with isError: true
    const parsedNull = emitTool.parameters.safeParse({
      kind: "style-gallery",
      title: "Test",
      variants: [null, null],
    });
    assert.equal(parsedNull.success, true, "Zod must let [null] reach execute so variantsJson hint is returned");
    const nullRes = await emitTool.execute(parsedNull.data!, { threadId: "thr_comp" });
    assert.equal(nullRes.isError, true);
    assert.ok(nullRes.content[0].text.includes("variantsJson"));

    // 2. visual-card with unfound Wikimedia query fails with isError: true and saves NO card
    const emptyVisual = await emitTool.execute(
      { kind: "visual-card", title: "Unknown visual", visualQuery: "zzz_nonexistent_concept_999" },
      { threadId: "thr_comp" },
    );
    assert.equal(emptyVisual.isError, true);
    assert.ok(emptyVisual.content[0].text.includes("mockupHtml"));
    assert.equal([...host.kv.keys()].filter((k) => k.startsWith("card:")).length, 0);

    // 3. Text-only style-gallery with SVG trigger words ("Кэширование", "Очередь") stays pure text and records mainThreadId
    const textGallery = await emitTool.execute(
      {
        kind: "style-gallery",
        title: "Ускорение БД",
        variantsJson: JSON.stringify([
          { title: "Кэширование ответов", desc: "Redis перед базой", prompt: "Добавь Redis кэш" },
          { title: "Очередь задач", desc: "Фоновый воркер", prompt: "Вынеси задачу в очередь" },
        ]),
      },
      { threadId: "thr_comp" },
    );
    assert.equal(textGallery.isError, undefined);
    const idMatch = textGallery.content[0].text.match(/::profi-card\{id="([^"]+)"\}/);
    assert.ok(idMatch, "must return ::profi-card directive");
    const saved = (await host.getRpc().getCard({ cardId: idMatch[1] })) as {
      card: { mainThreadId: string | null; variants: Array<{ svgKey?: string; imageUrl?: string; mockupHtml?: string }> };
    };
    assert.equal(saved.card.mainThreadId, "thr_main");
    for (const v of saved.card.variants) {
      assert.equal(v.svgKey, undefined);
      assert.equal(v.imageUrl, undefined);
      assert.equal(v.mockupHtml, undefined);
    }
  } finally {
    globalThis.fetch = origFetch;
    host.cleanup();
  }
});

test("server.ts integration: startCompanion spawns durable ownerless hidden thread and registers live-ws relay", async () => {
  const host = createMockBb({
    threads: {
      thr_main: { id: "thr_main", projectId: "proj_1", sectionId: "sec_1", environmentId: "env_1" },
    },
  });

  try {
    await plugin(host.bb);
    assert.ok(host.wsRoutes.has("/live-ws"), "must register server-side Gemini Live WebSocket relay");

    const res = (await host.getRpc().startCompanion({
      scopeKey: "thread:thr_main",
      mainThreadId: "thr_main",
      projectId: "proj_1",
      prompt: "Объясни последний ответ",
    })) as { companionThreadId: string };
    assert.ok(res.companionThreadId.startsWith("thr_spawned_"));
    assert.equal(host.spawnedCalls.length, 1);
    const spawnArg = host.spawnedCalls[0];
    assert.equal(spawnArg.parentThreadId, undefined, "must NOT set parentThreadId");
    assert.equal(spawnArg.lifecycleOwnerThreadId, undefined, "durable companion must NOT set lifecycleOwnerThreadId");
    assert.equal(spawnArg.sourceThreadId, undefined, "durable companion must NOT set sourceThreadId");
    assert.equal(spawnArg.visibility, "hidden");
    assert.equal(spawnArg.projectId, "proj_1");
    assert.equal(spawnArg.sectionId, "sec_1");
  } finally {
    host.cleanup();
  }
});

test("server.ts integration: dynamic persona lens, manual pin protection, and auto-saved personal glossary", async () => {
  const host = createMockBb({
    threads: {
      thr_comp: { id: "thr_comp", lifecycleOwnerThreadId: "thr_main", projectId: "proj_1" },
    },
    metadata: {
      thr_comp: { role: "profi-companion", mainThreadId: "thr_main", scopeKey: "thread:thr_main" },
    },
  });

  try {
    await plugin(host.bb);

    // 1. resolveGlossaryInput validates strictly
    const gBad = resolveGlossaryInput(undefined, JSON.stringify([{ term: "Маяк" }]));
    assert.equal(gBad.ok, false);
    const gOk = resolveGlossaryInput(
      undefined,
      JSON.stringify([
        {
          term: "Обмазочная гидроизоляция",
          en: "Liquid Membrane",
          meaning: "Эластичный слой под плиткой, не пропускающий влагу в стяжку.",
          action: "Обязательно требовать в мокрой зоне ванной до укладки плитки",
        },
      ]),
    );
    assert.equal(gOk.ok, true);

    // 2. profi_emit_card declares dynamic auto persona and auto-saves glossary terms
    const emitTool = host.tools.get("profi_emit_card")?.reg as {
      execute: (p: Record<string, unknown>, c: { threadId: string }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    };
    const cardRes = await emitTool.execute(
      {
        kind: "prompt-bridge",
        title: "ТЗ на гидроизоляцию ванной",
        prompt: "Сделай обмазочную гидроизоляцию в 2 слоя с лентой по углам.",
        role: "Прораб отделочных работ",
        domain: "Ремонт и отделка",
        vocabularyFocus: "Гидроизоляция, маяки, СНиП, мокрые зоны",
        glossaryJson: JSON.stringify([
          {
            term: "Обмазочная гидроизоляция",
            en: "Liquid Membrane",
            meaning: "Эластичный слой под плиткой, не пропускающий влагу.",
            action: "Защищает от плесени и протечек к соседям",
          },
        ]),
      },
      { threadId: "thr_comp" },
    );
    assert.equal(cardRes.isError, undefined);

    const personaAuto = (await host.getRpc().getPersona({
      scopeKey: "thread:thr_main",
      companionThreadId: "thr_comp",
    })) as { persona: { mode: string; role: string; domain: string } | null };
    assert.equal(personaAuto.persona?.mode, "auto");
    assert.equal(personaAuto.persona?.role, "Прораб отделочных работ");

    const gloss1 = (await host.getRpc().listGlossary({})) as {
      items: Array<{ id: string; term: string; domain: string; usedCount: number }>;
    };
    assert.equal(gloss1.items.length, 1);
    assert.equal(gloss1.items[0].term, "Обмазочная гидроизоляция");
    assert.equal(gloss1.items[0].domain, "Ремонт и отделка");

    // 3. Record usage increments usedCount
    await host.getRpc().recordGlossaryUse({ terms: ["Обмазочная гидроизоляция"] });
    const gloss2 = (await host.getRpc().listGlossary({})) as { items: Array<{ id: string; usedCount: number }> };
    assert.equal(gloss2.items[0].usedCount, 1);

    // 4. User manually pins a different role -> profi_set_persona MUST NOT overwrite it
    await host.getRpc().setPersona({
      scopeKey: "thread:thr_main",
      companionThreadId: "thr_comp",
      mode: "manual",
      role: "Инженер-акустик",
      domain: "Акустика",
    });
    const setPersonaTool = host.tools.get("profi_set_persona")?.reg as {
      execute: (p: Record<string, unknown>, c: { threadId: string }) => Promise<{ content: Array<{ text: string }> }>;
    };
    const blocked = await setPersonaTool.execute(
      { role: "Дизайнер", domain: "Дизайн", vocabularyFocus: "Сетки" },
      { threadId: "thr_comp" },
    );
    assert.ok(blocked.content[0].text.includes("manually pinned"));

    const personaPinned = (await host.getRpc().getPersona({
      scopeKey: "thread:thr_main",
      companionThreadId: "thr_comp",
    })) as { persona: { mode: string; role: string } | null };
    assert.equal(personaPinned.persona?.mode, "manual");
    assert.equal(personaPinned.persona?.role, "Инженер-акустик");

    // 5. Delete glossary term cleans up storage
    await host.getRpc().deleteGlossaryTerm({ id: gloss2.items[0].id });
    const gloss3 = (await host.getRpc().listGlossary({})) as { items: unknown[] };
    assert.equal(gloss3.items.length, 0);
  } finally {
    host.cleanup();
  }
});

test("buildSmartPullAction combines thread history + left draft automatically", () => {
  // 1. Existing thread + dictated left draft -> reads main thread AND rewrites draft
  const both = buildSmartPullAction({
    mainThreadId: "thr_main",
    mainDraftText: "  разберись с веткой main во всех плагинах  ",
  });
  assert.equal(both.hasThread, true);
  assert.equal(both.hasDraft, true);
  assert.equal(both.quickLabel, "✨ Чат + черновик слева");
  assert.ok(both.prompt.includes("profi_read_main_thread"));
  assert.ok(both.prompt.includes("разберись с веткой main во всех плагинах"));

  // 2. Existing thread + empty left draft -> pulls & explains latest reply
  const threadOnly = buildSmartPullAction({
    mainThreadId: "thr_main",
    mainDraftText: "   ",
  });
  assert.equal(threadOnly.hasThread, true);
  assert.equal(threadOnly.hasDraft, false);
  assert.equal(threadOnly.quickLabel, "↻ Подтянуть ответ слева");
  assert.ok(threadOnly.prompt.includes("profi_read_main_thread"));

  // 3. New Thread + left draft -> rewrites draft without calling main thread
  const draftOnly = buildSmartPullAction({
    mainThreadId: null,
    mainDraftText: "сделай сайт для школы",
  });
  assert.equal(draftOnly.hasThread, false);
  assert.equal(draftOnly.hasDraft, true);
  assert.equal(draftOnly.quickLabel, "✨ Переписать черновик слева");
  assert.ok(!draftOnly.prompt.includes("profi_read_main_thread"));
  assert.ok(draftOnly.prompt.includes("сделай сайт для школы"));

  // 4. Critique prompt also combines thread + draft when both exist
  const critBoth = buildDraftCritiquePrompt({
    mainThreadId: "thr_main",
    mainDraftText: "мой план",
  });
  assert.ok(critBoth.includes("profi_read_main_thread"));
  assert.ok(critBoth.includes("мой план"));

  // 5. Preview truncation normalizes newlines/spaces
  assert.equal(formatDraftPreview("  привет\n\nмир  ", 20), "привет мир");
  assert.equal(formatDraftPreview("абвгдеёжзийклмнопрст", 10), "абвгдеёжз…");

  // 6. Companion history titles stay human-readable (never expose profi_read_main_thread)
  assert.equal(formatCompanionTitle(threadOnly.prompt), "🔥 Профи · Разбор ответа слева");
  assert.equal(
    formatCompanionTitle(both.prompt),
    "🔥 Профи · Правка: разберись с веткой main во всех…",
  );
  assert.equal(formatCompanionTitle(critBoth), "🔥 Профи · Критика: мой план");
  assert.equal(formatCompanionTitle("Собери лендинг для школы"), "🔥 Профи · Собери лендинг для школы");
  assert.ok(!formatCompanionTitle(threadOnly.prompt).includes("profi_read_main_thread"));
});

test("classifyAndPartitionGlossary deduplicates across domains & abbreviations and parses fenced JSON", () => {
  const existing = [
    {
      id: "g_pr",
      term: "Запрос на слияние (PR)",
      en: "Pull Request",
      meaning: "Заявка на вливание правок на GitHub.",
      action: "Проверять перед переименованием ветки",
      domain: "Git",
      role: "Техлид",
      usedCount: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  ];

  // PR alias matches "Запрос на слияние (PR)" even in another domain!
  assert.ok(extractTermKeys("Запрос на слияние (PR)", "Pull Request").includes("pr"));
  assert.ok(
    buildGlossaryWorkerInstructions().includes("timeless encyclopedia definition"),
    "worker instructions must frame definitions as domain-general encyclopedia entries",
  );
  assert.ok(
    buildCompanionInstructions("thr_1", null, true).includes("leave glossaryJson empty"),
    "when async glossary worker is enabled, main companion should delegate glossary extraction",
  );

  const parsed = parseGlossaryWorkerOutput(
    "```json\n" +
      JSON.stringify([
        { existingId: null, term: "PR", en: "PR", meaning: "дубль", domain: "Архитектура" },
        {
          existingId: null,
          term: "Force-Push",
          en: "force push",
          meaning: "Принудительная перезапись истории на GitHub.",
          action: "Запрещать, чтобы не затереть чужие правки",
          domain: "Git",
        },
        {
          existingId: null,
          term: "force push",
          meaning: "Повтор в той же пачке",
          domain: "Git",
        },
      ]) +
      "\n```",
  );
  assert.equal(parsed.length, 3);

  const part = classifyAndPartitionGlossary(parsed, existing);
  assert.equal(part.newEntries.length, 1);
  assert.equal(part.newEntries[0].term, "Force-Push");
  assert.equal(part.repeatEntries.length, 1);
  assert.equal(part.repeatEntries[0].existingId, "g_pr");
  assert.equal(part.repeatEntries[0].domain, "Git");
});

test("server.ts integration: async background glossary worker enriches card live, keeps new above repeats, and avoids cross-domain duplicates", async () => {
  const host = createMockBb({
    threads: {
      thr_main: { id: "thr_main", status: "idle", projectId: "proj_1" },
      thr_comp: { id: "thr_comp", projectId: "proj_1", environmentId: "env_1" },
    },
    metadata: {
      thr_comp: { role: "profi-companion", mainThreadId: "thr_main", scopeKey: "thread:thr_main" },
    },
  });

  try {
    // Pre-populate global dictionary in KV before plugin boot (real persistence)
    host.kv.set("glossary:v1", [
      {
        id: "g_pr_old",
        term: "Запрос на слияние (PR)",
        en: "Pull Request",
        meaning: "Заявка на объединение правок на GitHub.",
        action: "Проверять открытые PR до переименования ветки",
        domain: "Git",
        role: "Техлид",
        usedCount: 2,
        createdAt: 10,
        updatedAt: 10,
      },
    ]);

    await plugin(host.bb);

    // Enable fast background model (e.g. Gemini 4 Hydrogen on low reasoning)
    await host.getRpc().setPrefs({
      glossaryProviderId: "antigravity-pool",
      glossaryModel: "gemini-4-hydrogen",
      glossaryReasoningLevel: "low",
    });

    const emitTool = host.tools.get("profi_emit_card")?.reg as {
      execute: (p: Record<string, unknown>, c: { threadId: string }) => Promise<{ content: Array<{ text: string }> }>;
    };

    // Main companion emits a card mentioning Structured Modules, force push, and PR,
    // but only passed Structured Modules in glossaryJson (missed force push & PR!).
    const res = await emitTool.execute(
      {
        kind: "prompt-bridge",
        title: "Стандартизация плагинов",
        role: "Архитектор",
        domain: "Архитектура",
        prompt:
          "Приведи плагины к Structured Modules. Переименовывай ветку без force push и проверь открытые PR.",
        glossaryJson: JSON.stringify([
          {
            term: "Structured Modules",
            meaning: "Раскладка кода по чётким модулям с явными границами.",
            action: "Упрощает постепенный рефакторинг",
          },
        ]),
      },
      { threadId: "thr_comp" },
    );

    const cardId = res.content[0].text.match(/id="([^"]+)"/)?.[1] ?? "";
    assert.ok(cardId.startsWith("c_"));

    // Wait a microtask for fire-and-forget spawnAsyncGlossaryWorker to call threads.spawn
    await new Promise((r) => setTimeout(r, 20));

    // Card is immediately readable with glossaryStatus="loading" and main model's new term
    const beforeCard = (await host.getRpc().getCard({ cardId })) as {
      card: {
        glossaryStatus?: string;
        glossaryModelLabel?: string;
        glossary?: Array<{ term: string }>;
      };
    };
    assert.equal(beforeCard.card.glossaryStatus, "loading");
    assert.equal(beforeCard.card.glossaryModelLabel, "gemini-4-hydrogen");
    assert.equal(beforeCard.card.glossary?.length, 1);

    // Ephemeral hidden worker spawned with Hydrogen + low reasoning + tools:[]
    assert.equal(host.spawnedCalls.length, 1);
    const workerCall = host.spawnedCalls[0];
    assert.equal(workerCall.providerId, "antigravity-pool");
    assert.equal(workerCall.model, "gemini-4-hydrogen");
    assert.equal(workerCall.reasoningLevel, "low");
    assert.equal(workerCall.visibility, "hidden");
    assert.deepEqual(workerCall.environment, { type: "reuse", environmentId: "env_1" });

    const workerCfg = host.getConfigure()?.({
      pluginMetadata: { role: "profi-glossary-worker", cardId },
    }) as { tools: string[]; skills: string[] };
    assert.deepEqual(workerCfg.tools, []);
    assert.deepEqual(workerCfg.skills, []);

    // Simulate fast worker finishing with Structured Modules (already new on this card),
    // force push (genuinely new!), and PR (already in global glossary under Git!)
    await host.emitEvent("thread.idle", {
      thread: { id: "thr_spawned_1" },
      lastAssistantText: JSON.stringify([
        {
          existingId: null,
          term: "Structured Modules",
          meaning: "Повтор от воркера",
          domain: "Архитектура",
        },
        {
          existingId: null,
          term: "Принудительная перезапись",
          en: "force push",
          meaning: "Команда, которая силой затирает прошлую историю на GitHub.",
          action: "Пиши «без force push», чтобы не потерять коммиты",
          domain: "Git",
        },
        {
          existingId: "g_pr_old",
          term: "PR",
        },
      ]),
    });

    // Give async finalize a tick
    await new Promise((r) => setTimeout(r, 20));

    // Verify card updated live: NEW terms on top (Structured Modules + force push), REPEAT below (PR)!
    const afterCard = (await host.getRpc().getCard({ cardId })) as {
      card: {
        glossaryStatus?: string;
        glossary?: Array<{ term: string; en?: string }>;
        repeatGlossary?: Array<{ term: string; domain?: string }>;
      };
    };
    assert.equal(afterCard.card.glossaryStatus, "done");
    assert.equal(afterCard.card.glossary?.length, 2);
    assert.deepEqual(
      afterCard.card.glossary?.map((g) => g.term),
      ["Structured Modules", "Принудительная перезапись"],
    );
    assert.equal(afterCard.card.repeatGlossary?.length, 1);
    assert.equal(afterCard.card.repeatGlossary?.[0].term, "Запрос на слияние (PR)");
    assert.equal(afterCard.card.repeatGlossary?.[0].domain, "Git");

    // Global dictionary has ZERO duplicates (exactly 3 items total)
    const allGlossary = (await host.getRpc().listGlossary({})) as {
      items: Array<{ term: string; domain: string }>;
    };
    assert.equal(allGlossary.items.length, 3);

    // Ephemeral worker thread was deleted & card tag was invalidated
    assert.deepEqual(host.deletedThreadIds, ["thr_spawned_1"]);
    assert.ok(host.invalidatedTags.some((t) => t.includes(`card:${cardId}`)));
  } finally {
    host.cleanup();
  }
});

test("computeDomainMastery and parseScoutOutput build explainable rubric and tail context", () => {
  const glossary = [
    {
      id: "g1",
      term: "PR",
      en: "Pull Request",
      meaning: "Запрос на слияние",
      domain: "Git и релизы",
      role: "Git",
      usedCount: 0,
      mastered: true,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "g2",
      term: "force push",
      meaning: "Перезапись истории",
      domain: "Git и релизы",
      role: "Git",
      usedCount: 3,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "g3",
      term: "rebase",
      meaning: "Перенос коммитов",
      domain: "Git и релизы",
      role: "Git",
      usedCount: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  ];

  const mGit = computeDomainMastery(glossary, "Git и релизы");
  assert.equal(mGit.level, "learning");
  assert.equal(mGit.masteredCount, 2);
  assert.equal(mGit.knownTerms.length, 2);
  assert.equal(mGit.learningTerms.length, 1);

  const mRepair = computeDomainMastery(glossary, "Ремонт и отделка");
  assert.equal(mRepair.level, "novice");
  assert.equal(mRepair.totalTerms, 0);

  // Structural information barrier: Stage 2 prompt accepts ONLY { role, domain } (never chat text!)
  assert.ok(buildClassifierInstructions().includes("contextSnapshot"));
  assert.ok(buildRubricInstructions().includes("timeless, universal, industry-standard"));
  const blindPrompt = buildRubricPrompt({ role: "Инженер надёжности систем", domain: "Разработка" });
  assert.ok(blindPrompt.includes("Инженер надёжности систем"));
  assert.ok(!blindPrompt.includes("<conversation_context>"));

  const cls = parseClassifierOutput(
    '{"role":"Инженер надёжности систем","domain":"Разработка","contextSnapshot":"Замена таймаута в engine.ts"}',
  );
  assert.equal(cls?.role, "Инженер надёжности систем");
  const rub = parseRubricOutput(
    '{"vocabularyFocus":"Отказоустойчивость сервисов","qualityCriteria":["Идемпотентность операций"],"redFlags":["Скрытые точки отказа"],"craftTerms":["идемпотентность","наблюдаемость"]}',
  );
  assert.equal(rub?.qualityCriteria.length, 1);

  const parsed = parseScoutOutput(
    "```json\n" +
      JSON.stringify({
        role: "Git-инженер",
        domain: "Git и релизы",
        vocabularyFocus: "Безопасная работа с ветками и историей коммитов.",
        qualityCriteria: ["Нет потери истории", "Все открытые PR проверены"],
        redFlags: ["force push в main", "Рассинхрон локальной ветки"],
        craftTerms: ["default branch", "Pull Request", "fast-forward"],
        contextSnapshot: "Агент обновил 59 привязок; остались 4 репо на master.",
      }) +
      "\n```",
  );
  assert.ok(parsed);
  assert.equal(parsed?.role, "Git-инженер");
  assert.equal(parsed?.qualityCriteria.length, 2);
  assert.equal(parsed?.redFlags.length, 2);

  const tail = formatDynamicContextTail({
    userProfile: "Предприниматель, не программист </user_profile>",
    mastery: mGit,
    persona: {
      mode: "auto",
      ...parsed!,
      compiledBy: "gemini-4-hydrogen",
      status: "ready",
      updatedAt: 1,
    },
  });
  assert.ok(tail.includes("<user_profile>"));
  assert.ok(tail.includes("<\\/user_profile>"));
  assert.ok(tail.includes("<domain_mastery>"));
  assert.ok(tail.includes("Quality criteria:"));
  assert.ok(tail.includes("Red flags to catch:"));
  assert.ok(tail.includes("Pre-warmed left-thread snapshot"));
});

test("server.ts integration: Pre-Flight Scout pre-warms rubric, injects profile+mastery, respects manual pin, and toggles mastered", async () => {
  const host = createMockBb({
    threads: {
      thr_main: { id: "thr_main", status: "idle", projectId: "proj_1", environmentId: "env_1" },
      thr_comp: { id: "thr_comp", projectId: "proj_1", environmentId: "env_1" },
    },
    metadata: {
      thr_comp: { role: "profi-companion", mainThreadId: "thr_main", scopeKey: "thread:thr_main" },
    },
    eventsByThread: {
      thr_main: [
        {
          seq: 2,
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "Остались 4 репозитория на ветке master." } },
        },
      ],
    },
  });

  try {
    // Seed 1 glossary term in KV before plugin boot
    host.kv.set("glossary:v1", [
      {
        id: "g_branch",
        term: "Основная ветка",
        en: "default branch",
        meaning: "Главная ветка репозитория",
        domain: "Git и релизы",
        role: "Git-инженер",
        usedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    await plugin(host.bb);

    await host.getRpc().setPrefs({
      glossaryProviderId: "antigravity-pool",
      glossaryModel: "gemini-4-hydrogen",
      glossaryReasoningLevel: "low",
      userProfile: "Предприниматель, сначала риски и суть простыми словами.",
    });

    await host.getRpc().toggleGlossaryMastered({ id: "g_branch", mastered: true });
    const masteryRes = (await host.getRpc().getDomainMastery({ domain: "Git и релизы" })) as {
      mastery: { masteredCount: number; knownTerms: string[] };
    };
    assert.equal(masteryRes.mastery.masteredCount, 1);
    assert.ok(masteryRes.mastery.knownTerms[0].includes("Основная ветка"));

    // 1. Trigger silent Pre-Flight Scout warm-up on sidebar open -> spawns Stage 1 (classifier)
    const prep = (await host.getRpc().prepareSessionBrief({
      scopeKey: "thread:thr_main",
      mainThreadId: "thr_main",
      projectId: "proj_1",
      companionThreadId: "thr_comp",
      mainDraftText: "разберись с веткой main",
    })) as { status: string };
    assert.equal(prep.status, "loading");

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(host.spawnedCalls.length, 1);
    assert.equal(host.spawnedCalls[0].model, "gemini-4-hydrogen");
    assert.equal(host.spawnedCalls[0].visibility, "hidden");
    assert.equal(
      (host.spawnedCalls[0].pluginMetadata as Record<string, unknown>).role,
      "profi-brief-classifier",
    );

    const classifierCfg = host.getConfigure()?.({
      pluginMetadata: { role: "profi-brief-classifier", scopeKey: "thread:thr_main" },
    }) as { tools: string[]; skills: string[] };
    assert.deepEqual(classifierCfg.tools, []);
    assert.deepEqual(classifierCfg.skills, []);

    // 2. Simulate Stage 1 finishing -> hands off to chat-blind Stage 2 (profi-brief-rubric)!
    await host.emitEvent("thread.idle", {
      thread: { id: "thr_spawned_1" },
      lastAssistantText: JSON.stringify({
        role: "Git-инженер",
        domain: "Git и релизы",
        contextSnapshot: "Остались 4 репозитория на ветке master.",
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    // Verify Stage 2 spawned WITHOUT any chat history (structural information barrier!)
    assert.equal(host.spawnedCalls.length, 2);
    const stage2Call = host.spawnedCalls[1];
    assert.equal((stage2Call.pluginMetadata as Record<string, unknown>).role, "profi-brief-rubric");
    assert.ok(String(stage2Call.prompt).includes("Git-инженер"));
    assert.ok(
      !String(stage2Call.prompt).includes("4 репозитория на ветке master"),
      "Stage 2 rubric compiler MUST NOT see conversation history!",
    );

    const rubricCfg = host.getConfigure()?.({
      pluginMetadata: { role: "profi-brief-rubric", scopeKey: "thread:thr_main" },
    }) as { tools: string[]; skills: string[] };
    assert.deepEqual(rubricCfg.tools, []);
    assert.deepEqual(rubricCfg.skills, []);

    // 3. Simulate chat-blind Stage 2 finishing -> saves pure craft rubric + caches it by role!
    await host.emitEvent("thread.idle", {
      thread: { id: "thr_spawned_2" },
      lastAssistantText: JSON.stringify({
        vocabularyFocus: "Безопасное управление ветками, релизами и историей коммитов.",
        qualityCriteria: ["Линейная читаемая история", "Защита основной ветки"],
        redFlags: ["force push в общие ветки", "Коммит секретов в историю"],
        craftTerms: ["default branch", "Pull Request", "fast-forward"],
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    // Both ephemeral worker threads deleted; persona saved with pure rubric + Stage 1 snapshot!
    assert.deepEqual(host.deletedThreadIds, ["thr_spawned_1", "thr_spawned_2"]);
    const saved = (await host.getRpc().getPersona({
      scopeKey: "thread:thr_main",
      companionThreadId: "thr_comp",
    })) as {
      persona: {
        role: string;
        status: string;
        qualityCriteria?: string[];
        redFlags?: string[];
        contextSnapshot?: string;
        compiledBy?: string;
      };
    };
    assert.equal(saved.persona.role, "Git-инженер");
    assert.equal(saved.persona.status, "ready");
    assert.equal(saved.persona.compiledBy, "gemini-4-hydrogen");
    assert.equal(saved.persona.qualityCriteria?.length, 2);
    assert.equal(saved.persona.contextSnapshot, "Остались 4 репозитория на ветке master.");

    // 4. Companion configure immediately receives user_profile + domain_mastery + pure rubric!
    const compCfg = host.getConfigure()?.({
      pluginMetadata: { role: "profi-companion", mainThreadId: "thr_main", scopeKey: "thread:thr_main" },
    }) as { instructions: string };
    assert.ok(compCfg.instructions.includes("<user_profile>"));
    assert.ok(compCfg.instructions.includes("Предприниматель, сначала риски"));
    assert.ok(compCfg.instructions.includes("<domain_mastery>"));
    assert.ok(compCfg.instructions.includes("Quality criteria:"));
    assert.ok(compCfg.instructions.includes("force push в общие ветки"));

    // 5. Subsequent non-forced prepareSessionBrief within TTL returns ready without spawning again!
    const prepAgain = (await host.getRpc().prepareSessionBrief({
      scopeKey: "thread:thr_main",
      mainThreadId: "thr_main",
      projectId: "proj_1",
      companionThreadId: "thr_comp",
    })) as { status: string };
    assert.equal(prepAgain.status, "ready");
    assert.equal(host.spawnedCalls.length, 2);

    // 6. Another scope pinning the same role hits the KV rubric cache -> 0 extra LLM spawns!
    await host.getRpc().setPersona({
      scopeKey: "thread:thr_other",
      companionThreadId: null,
      mode: "manual",
      role: "Git-инженер",
      domain: "Git и релизы",
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(host.spawnedCalls.length, 2, "cached rubric must resolve without spawning Stage 2 again");
    const cachedOther = (await host.getRpc().getPersona({
      scopeKey: "thread:thr_other",
    })) as { persona: { qualityCriteria?: string[]; status?: string } };
    assert.equal(cachedOther.persona.status, "ready");
    assert.equal(cachedOther.persona.qualityCriteria?.length, 2);

    // 7. Automatic one-shot mid-session passport delivery via profi_read_main_thread (no extra buttons, never repeats!)
    const readTool = host.tools.get("profi_read_main_thread")?.reg as {
      execute: (p: Record<string, unknown>, c: { threadId: string }) => Promise<{ content: Array<{ text: string }> }>;
    };
    const firstRead = await readTool.execute({ limit: 4 }, { threadId: "thr_comp" });
    assert.ok(
      firstRead.content[0].text.includes("Updated session passport"),
      "first read after passport update must auto-deliver updated rubric to live session",
    );
    assert.ok(firstRead.content[0].text.includes("force push в общие ветки"));

    const secondRead = await readTool.execute({ limit: 4 }, { threadId: "thr_comp" });
    assert.ok(
      !secondRead.content[0].text.includes("Updated session passport"),
      "second read with unchanged passport MUST NOT repeat it",
    );

    // 8. Silent pre-warm did NOT spam sentCalls; explicit manual role edit on active companion auto-pushes ONCE!
    assert.equal(host.sentCalls.length, 0, "silent pre-warm must never auto-send messages into chat");
    await host.getRpc().setPersona({
      scopeKey: "thread:thr_main",
      companionThreadId: "thr_comp",
      mode: "manual",
      role: "Прораб отделочных работ",
      domain: "Ремонт",
      qualityCriteria: ["Гидроизоляция без пропусков"],
      redFlags: ["Гипс в мокрой зоне"],
      compileRubric: false,
    });
    assert.equal(host.sentCalls.length, 1, "manual role switch on live companion must auto-push new passport");
    const sentInput = host.sentCalls[0].input as Array<{ text: string }>;
    assert.ok(sentInput[0].text.includes("Смена амплуа: забудь прежнюю роль"));
    assert.ok(sentInput[0].text.includes("Прораб отделочных работ"));
    assert.ok(sentInput[0].text.includes("Гидроизоляция без пропусков"));

    // Subsequent profi_read_main_thread MUST NOT repeat the already-pushed passport!
    const thirdRead = await readTool.execute({ limit: 4 }, { threadId: "thr_comp" });
    assert.ok(!thirdRead.content[0].text.includes("Updated session passport"));

    // 9. Orphaned "loading" state in KV (e.g. after a plugin reload) auto-heals on readPersona!
    host.kv.set("persona:thread:thr_orphaned", {
      mode: "auto",
      role: "Планировщик реализации",
      domain: "Разработка",
      vocabularyFocus: "Планировщик реализации",
      status: "loading",
      updatedAt: Date.now() - 10_000,
    });
    const healed = (await host.getRpc().getPersona({
      scopeKey: "thread:thr_orphaned",
    })) as { persona: { status?: string } };
    assert.equal(healed.persona.status, "error", "orphaned loading persona with no active worker must auto-heal");

    // 10. Saved Roles Catalog: auto-populated from Stage 2 + manual custom rubric, selectable in any new project, deletable
    const catalog1 = (await host.getRpc().listRoles({})) as {
      items: Array<{ id: string; role: string; domain: string; usedCount: number; qualityCriteria: string[] }>;
    };
    assert.ok(
      catalog1.items.some((r) => r.role === "Git-инженер" && r.qualityCriteria.length === 2),
      "Stage 2 compiled role must auto-save into global roles catalog",
    );
    assert.ok(
      catalog1.items.some((r) => r.role === "Прораб отделочных работ" && r.qualityCriteria[0] === "Гидроизоляция без пропусков"),
      "manually edited custom rubric must auto-save into global roles catalog",
    );

    const gitRole = catalog1.items.find((r) => r.role === "Git-инженер")!;
    const picked = (await host.getRpc().selectSavedRole({
      roleId: gitRole.id,
      scopeKey: "new:proj_other",
      companionThreadId: "thr_comp",
    })) as { persona: { role: string; mode: string; qualityCriteria?: string[] } };
    assert.equal(picked.persona.mode, "manual");
    assert.equal(picked.persona.role, "Git-инженер");
    assert.equal(picked.persona.qualityCriteria?.length, 2);
    const catalogAfterPick = (await host.getRpc().listRoles({})) as {
      items: Array<{ id: string; usedCount: number }>;
    };
    assert.equal(
      catalogAfterPick.items.find((r) => r.id === gitRole.id)?.usedCount,
      gitRole.usedCount + 1,
    );
    assert.equal(host.sentCalls.length, 2, "selectSavedRole on active companion must push role switch");

    // Legacy rubric:<key> promotes into roles:v1 when hit via setPersona
    host.kv.set("rubric:архитектор-оркестраторов", {
      vocabularyFocus: "Надёжная координация многоагентных конвейеров и передача контекста.",
      qualityCriteria: ["Явные контракты между агентами", "Изолированный контекст каждого этапа"],
      redFlags: ["Бесконечные циклы ретраев без бюджета"],
      craftTerms: ["handoff", "state machine"],
      compiledBy: "deepseek-v4.1-flash",
      updatedAt: Date.now() - 5000,
    });
    await host.getRpc().setPersona({
      scopeKey: "new:proj_legacy",
      companionThreadId: null,
      mode: "manual",
      role: "Архитектор оркестраторов",
      domain: "Архитектура",
    });
    await new Promise((r) => setTimeout(r, 20));
    const catalog2 = (await host.getRpc().listRoles({})) as {
      items: Array<{ id: string; role: string; domain: string }>;
    };
    assert.ok(
      catalog2.items.some((r) => r.role === "Архитектор оркестраторов" && r.domain === "Архитектура"),
      "legacy rubric cache hit must auto-promote into global roles catalog",
    );

    // Delete saved role removes it from catalog and rubric cache
    await host.getRpc().deleteSavedRole({ id: gitRole.id });
    const catalog3 = (await host.getRpc().listRoles({})) as {
      items: Array<{ id: string }>;
    };
    assert.ok(!catalog3.items.some((r) => r.id === gitRole.id));
    assert.equal(host.kv.has(`rubric:${gitRole.id}`), false);
  } finally {
    host.cleanup();
  }
});

test("i18n resolves EN/RU locales, interpolates variables, and localizes smart actions", () => {
  assert.equal(resolveLocale("en"), "en");
  assert.equal(resolveLocale("ru"), "ru");
  assert.equal(t("tabRoles", {}, "en"), "Roles");
  assert.equal(t("tabRoles", {}, "ru"), "Роли");
  assert.equal(t("masteryCount", { mastered: 3, total: 10 }, "en"), "3/10 mastered");
  assert.equal(t("masteryCount", { mastered: 3, total: 10 }, "ru"), "3/10 освоено");
  assert.equal(formatLineUnit(1, "en"), "line");
  assert.equal(formatLineUnit(3, "en"), "lines");
  assert.equal(formatLineUnit(1, "ru"), "строка");
  assert.equal(formatLineUnit(3, "ru"), "строки");
  assert.equal(formatLineUnit(5, "ru"), "строк");

  const enAction = buildSmartPullAction({
    mainThreadId: "thr_1",
    mainDraftText: "fix auth timeout",
    locale: "en",
  });
  assert.equal(enAction.quickLabel, "✨ Chat + left draft");
  assert.ok(enAction.prompt.includes("profi_read_main_thread"));
  assert.ok(enAction.prompt.includes("fix auth timeout"));

  const enPrefs = normalizePrefs({ uiLocale: "en" });
  assert.equal(enPrefs.uiLocale, "en");
  const fallbackPrefs = normalizePrefs({ uiLocale: "de" });
  assert.equal(fallbackPrefs.uiLocale, "auto");

  // BB hardcodes <html lang="en"> even when BB UI / browser is Russian: auto must NEVER let docLang="en" override RU!
  assert.equal(detectLocale({ docLang: "en", navLang: "ru-RU", hasRussianBbUi: false }), "ru");
  assert.equal(detectLocale({ docLang: "en", navLang: "en-US", navLanguages: ["ru-RU", "en-US"], hasRussianBbUi: false }), "ru");
  assert.equal(detectLocale({ docLang: "en", navLang: "en-US", hasRussianBbUi: true }), "ru");
  assert.equal(detectLocale({ docLang: "en", navLang: "en-US", navLanguages: ["en-US"], hasRussianBbUi: false }), "en");
  assert.equal(resolveLocale("auto", { docLang: "en", navLang: "ru-RU", hasRussianBbUi: false }), "ru");
  assert.equal(resolveLocale("en", { docLang: "ru", navLang: "ru-RU", hasRussianBbUi: true }), "en");
  assert.equal(resolveLocale("ru", { docLang: "en", navLang: "en-US", hasRussianBbUi: false }), "ru");
});

test("submitComposerAfterReplace waits for async React commit and retries empty-draft race", async () => {
  // 1. Async React commit: replace() updates text 2 ticks later; submitting earlier rejects with "Type a message first."
  let committedText = "";
  let submittedValue = "";
  let ticks = 0;
  const asyncComposer = {
    get text() {
      return committedText;
    },
    submit: async () => {
      if (!committedText.trim()) throw new Error("Type a message first.");
      submittedValue = committedText;
    },
  };
  await submitComposerAfterReplace(() => asyncComposer, "New editorial prompt", {
    waitStep: async () => {
      ticks++;
      if (ticks === 2) committedText = "New editorial prompt";
    },
  });
  assert.equal(submittedValue, "New editorial prompt");
  assert.ok(ticks >= 2);

  // 2. Replacing stale previous text waits until the NEW prompt commits (never submits stale text)
  let staleText = "old stale draft";
  let staleSubmitted = "";
  let staleTicks = 0;
  const staleComposer = {
    get text() {
      return staleText;
    },
    submit: async () => {
      staleSubmitted = staleText;
    },
  };
  await submitComposerAfterReplace(() => staleComposer, "Fresh prompt", {
    waitStep: async () => {
      staleTicks++;
      if (staleTicks === 2) staleText = "Fresh prompt";
    },
  });
  assert.equal(staleSubmitted, "Fresh prompt");

  // 3. Transient "Type a message first." race even after text matches retries once and succeeds
  let attempt = 0;
  await submitComposerAfterReplace(
    () => ({
      text: "Ready text",
      submit: async () => {
        attempt++;
        if (attempt === 1) throw new Error("Type a message first.");
      },
    }),
    "Ready text",
    { waitStep: async () => {} },
  );
  assert.equal(attempt, 2);

  // 4. Non-race errors reject immediately without silent retry
  let errAttempts = 0;
  await assert.rejects(
    () =>
      submitComposerAfterReplace(
        () => ({
          text: "Ready text",
          submit: async () => {
            errAttempts++;
            throw new Error("Permission denied");
          },
        }),
        "Ready text",
        { waitStep: async () => {} },
      ),
    /Permission denied/,
  );
  assert.equal(errAttempts, 1);
});

test("role similarity math merges true paraphrases, preserves distinct crafts, and cross-breeds criteria", () => {
  const bbPluginA = {
    id: "razrabotchik-bb-plaginov",
    role: "Разработчик BB-плагинов",
    domain: "Разработка",
    vocabularyFocus: "Модули, SDK и безопасные секреты.",
    qualityCriteria: [
      "Тонкие точки входа, логика в модулях",
      "Секреты только в env-catalog, без утечек",
      "Публичные контракты RPC обратно совместимы",
    ],
    redFlags: [
      "Секреты попадают в логи или диалог",
      "Ручные правки на живом хабе вместо релиза из GitHub",
    ],
    craftTerms: ["BB Plugin SDK", "Structured Modules", "env-catalog"],
    usedCount: 2,
    createdAt: 100,
    updatedAt: 200,
  };
  const bbPluginB = {
    id: "razrabotchik-plaginov-bb",
    role: "Разработчик плагинов BB",
    domain: "Разработка",
    vocabularyFocus: "Расширения поверх Plugin SDK, API и тестирование.",
    qualityCriteria: [
      "Поведение проверяется на живом BB, а не чтением кода",
      "Секреты только в env-catalog, без утечек",
      "Сборка и тесты проходят на всех целевых системах до релиза",
    ],
    redFlags: [
      "Слом API ломает существующих потребителей без миграции",
      "Локальная установка живёт на живом хабе вместо GitHub",
    ],
    craftTerms: ["Plugin SDK", "RPC-контракт", "обратная совместимость"],
    usedCount: 1,
    createdAt: 150,
    updatedAt: 250,
  };
  const sre = {
    id: "inzhener-nadezhnosti-sistem",
    role: "Инженер надёжности систем",
    domain: "Разработка",
    vocabularyFocus: "Отказоустойчивость, SLO и наблюдаемость.",
    qualityCriteria: ["SLO и бюджет ошибок заданы заранее"],
    redFlags: ["Надёжность держится на ручных действиях дежурного"],
    craftTerms: ["SLO", "бюджет ошибок", "наблюдаемость"],
    usedCount: 1,
    createdAt: 90,
    updatedAt: 180,
  };
  const paymentsA = {
    id: "inzhener-platezhnyh-sistem",
    role: "Инженер платёжных систем",
    domain: "Разработка",
    vocabularyFocus: "Идемпотентность и сходимость баланса.",
    qualityCriteria: ["Любая операция идемпотентна по ключу запроса"],
    redFlags: ["Платёж без идемпотентного ключа"],
    craftTerms: ["идемпотентность", "сверка и реконсиляция", "двойная запись"],
    usedCount: 2,
    createdAt: 100,
    updatedAt: 210,
  };
  const paymentsB = {
    id: "specialist-po-nadezhnosti-platezhej",
    role: "Специалист по надёжности платежей",
    domain: "Разработка",
    vocabularyFocus: "Управляемый риск платежей и сверка транзакций.",
    qualityCriteria: ["Сверка транзакций покрывает расхождения с провайдером"],
    redFlags: ["Повтор вебхука списывает деньги дважды"],
    craftTerms: ["идемпотентность", "сверка (reconciliation)", "трассировка транзакций"],
    usedCount: 1,
    createdAt: 120,
    updatedAt: 220,
  };
  const videoEdit = {
    id: "rezhisser-videomontazha",
    role: "Режиссёр видеомонтажа",
    domain: "Видео и монтаж",
    vocabularyFocus: "Ритм склеек и звук.",
    qualityCriteria: ["Динамичный ритм смены планов"],
    redFlags: ["Стены текста на экране"],
    craftTerms: ["монтажный ритм", "J-склейка"],
    usedCount: 1,
    createdAt: 80,
    updatedAt: 170,
  };
  const videoEdu = {
    id: "dizajner-obuchayuschego-video",
    role: "Дизайнер обучающего видео",
    domain: "Видео и монтаж",
    vocabularyFocus: "Учебная цель и практика ученика.",
    qualityCriteria: ["Одна учебная цель на ролик"],
    redFlags: ["Лекция без практики"],
    craftTerms: ["учебная цель", "когнитивная нагрузка"],
    usedCount: 1,
    createdAt: 85,
    updatedAt: 175,
  };

  // True duplicates score high
  assert.equal(computeRoleSimilarity(bbPluginA, bbPluginB).score, 1.0);
  assert.ok(computeRoleSimilarity(paymentsA, paymentsB).score >= 0.52);

  // Distinct professions NEVER cross the merge threshold
  assert.ok(computeRoleSimilarity(paymentsA, sre).score < 0.45);
  assert.ok(computeRoleSimilarity(bbPluginA, sre).score < 0.45);
  assert.ok(computeRoleSimilarity(videoEdit, videoEdu).score < 0.45);

  // Catalog consolidation merges duplicates into stronger profiles without losing distinct roles
  const consolidated = consolidateRoleCatalog([
    bbPluginA,
    bbPluginB,
    sre,
    paymentsA,
    paymentsB,
    videoEdit,
    videoEdu,
  ]);
  assert.equal(consolidated.mergedCount, 2);
  assert.equal(consolidated.items.length, 5);

  const evolvedBb = consolidated.items.find((r) => r.id === "razrabotchik-bb-plaginov")!;
  assert.ok(evolvedBb);
  assert.equal(evolvedBb.usedCount, 3);
  assert.ok((evolvedBb.evolutionCount ?? 1) >= 2);
  assert.deepEqual(evolvedBb.aliases, ["Разработчик плагинов BB"]);
  assert.ok(evolvedBb.qualityCriteria.some((c) => c.includes("живом BB")));
  assert.ok(evolvedBb.qualityCriteria.some((c) => c.includes("env-catalog")));
  assert.equal(
    evolvedBb.qualityCriteria.filter((c) => c.includes("env-catalog")).length,
    1,
    "exact/near-duplicate criteria must not duplicate",
  );
  assert.ok(evolvedBb.redFlags.some((f) => f.includes("Слом API")));

  // Stage 1 prompt includes existing catalog and Stage 2 enrichment prompt stays chat-blind
  const stage1Prompt = buildClassifierPrompt({
    mainThreadSummary: "fix plugin SDK",
    existingRoles: [evolvedBb],
  });
  assert.ok(stage1Prompt.includes("Разработчик BB-плагинов"));
  const enrichPrompt = buildRubricEnrichmentPrompt({
    canonicalRole: evolvedBb.role,
    domain: evolvedBb.domain,
    subAngleRole: "Разработчик API плагинов BB",
    existingCriteria: evolvedBb.qualityCriteria,
    existingRedFlags: evolvedBb.redFlags,
    existingTerms: evolvedBb.craftTerms,
  });
  assert.ok(enrichPrompt.includes("DO NOT repeat"));
  assert.ok(enrichPrompt.includes("Разработчик API плагинов BB"));

  // Direct mergeRoleProfiles increments evolutionCount and deduplicates
  const evolvedOnce = mergeRoleProfiles(evolvedBb, {
    role: "Разработчик BB-плагинов",
    qualityCriteria: ["Покрытие миграций и откатов автотестами"],
    craftTerms: ["миграция схемы"],
  });
  assert.equal(evolvedOnce.evolved, true);
  assert.equal(evolvedOnce.addedCriteria, 1);
  assert.ok(evolvedOnce.merged.qualityCriteria.includes("Покрытие миграций и откатов автотестами"));
});

test("server.ts integration: auto-consolidates duplicate roles and cross-breeds paraphrased Stage 1 hits", async () => {
  const host = createMockBb({
    threads: {
      thr_main_dup: { id: "thr_main_dup", projectId: "proj_p", environmentId: "env_p" },
    },
    eventsByThread: {
      thr_main_dup: [
        { type: "user_message", text: "Починим контракты API в нашем BB плагине" },
      ],
    },
  });
  try {
    // Seed KV with two duplicate roles BEFORE server reads catalog
    host.kv.set("roles:v1", [
      {
        id: "razrabotchik-bb-plaginov",
        role: "Разработчик BB-плагинов",
        domain: "Разработка",
        vocabularyFocus: "Модули и SDK.",
        qualityCriteria: ["Тонкие точки входа", "Секреты в env-catalog"],
        redFlags: ["Секреты в логах"],
        craftTerms: ["BB Plugin SDK", "env-catalog"],
        usedCount: 2,
        createdAt: 100,
        updatedAt: 200,
      },
      {
        id: "razrabotchik-plaginov-bb",
        role: "Разработчик плагинов BB",
        domain: "Разработка",
        vocabularyFocus: "Плагины BB поверх Plugin SDK.",
        qualityCriteria: ["Проверка на живом BB"],
        redFlags: ["Правки на глаз без тестов"],
        craftTerms: ["Plugin SDK", "RPC-контракт"],
        usedCount: 1,
        createdAt: 150,
        updatedAt: 250,
      },
    ]);

    await plugin(host.bb as unknown as BbPluginApi);
    await host.getRpc().setPrefs({
      glossaryProviderId: "pi",
      glossaryModel: "deepseek-v4.1-flash",
      glossaryReasoningLevel: "low",
    });

    // 1. Cold load auto-consolidates the 2 duplicates into 1 stronger canonical role
    const list1 = (await host.getRpc().listRoles({})) as {
      items: Array<{ id: string; role: string; qualityCriteria: string[]; aliases?: string[]; evolutionCount?: number }>;
    };
    assert.equal(list1.items.length, 1);
    assert.equal(list1.items[0].id, "razrabotchik-bb-plaginov");
    assert.ok(list1.items[0].qualityCriteria.includes("Проверка на живом BB"));
    assert.deepEqual(list1.items[0].aliases, ["Разработчик плагинов BB"]);

    // 2. New chat scout emits a paraphrased synonym ("Инженер BB-плагинов") -> Stage 2 enriches canonical role instead of creating a 2nd role!
    await host.getRpc().prepareSessionBrief({
      scopeKey: "thr_main_dup",
      mainThreadId: "thr_main_dup",
      projectId: "proj_p",
      companionThreadId: null,
    });
    await new Promise((r) => setTimeout(r, 20));
    const stage1 = host.spawnedCalls.find(
      (c) => (c.pluginMetadata as Record<string, unknown> | undefined)?.role === "profi-brief-classifier",
    )!;
    assert.ok(stage1);
    assert.ok(String(stage1.prompt).includes("Разработчик BB-плагинов"), "Stage 1 must see saved catalog");

    await host.emitEvent("thread.idle", {
      thread: { id: "thr_spawned_1" },
      lastAssistantText: JSON.stringify({
        role: "Инженер BB-плагинов",
        domain: "Разработка",
        contextSnapshot: "Чиним API контракты BB плагина.",
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    const stage2 = host.spawnedCalls.find(
      (c) => (c.pluginMetadata as Record<string, unknown> | undefined)?.role === "profi-brief-rubric",
    )!;
    assert.ok(stage2, "Paraphrased match with room to grow should trigger chat-blind Stage 2 enrichment");
    assert.ok(String(stage2.prompt).includes("DO NOT repeat"), "Stage 2 must run in enrichment mode");

    await host.emitEvent("thread.idle", {
      thread: { id: "thr_spawned_2" },
      lastAssistantText: JSON.stringify({
        vocabularyFocus: "Модули, SDK и обратная совместимость API.",
        qualityCriteria: ["Обратная совместимость API проверена контрактным тестом"],
        redFlags: ["Слом API без версионирования"],
        craftTerms: ["контрактный тест", "версионирование API"],
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    const list2 = (await host.getRpc().listRoles({})) as {
      items: Array<{ id: string; role: string; qualityCriteria: string[]; redFlags: string[]; craftTerms: string[]; aliases?: string[]; evolutionCount?: number }>;
    };
    assert.equal(list2.items.length, 1, "Must NOT create a duplicate role!");
    assert.equal(list2.items[0].id, "razrabotchik-bb-plaginov");
    assert.ok(list2.items[0].qualityCriteria.includes("Обратная совместимость API проверена контрактным тестом"));
    assert.ok(list2.items[0].redFlags.includes("Слом API без версионирования"));
    assert.ok(list2.items[0].aliases?.includes("Инженер BB-плагинов"));

    // 3. consolidateRoles RPC reports clean state (0 duplicates)
    const consRes = (await host.getRpc().consolidateRoles({})) as { mergedCount: number; totalRoles: number };
    assert.equal(consRes.mergedCount, 0);
    assert.equal(consRes.totalRoles, 1);
  } finally {
    host.cleanup();
  }
});

test("prompts module: normalization, pin sorting, agent deduplication, and search filtering", () => {
  let seq = 0;
  const nextId = () => `prm_${++seq}`;

  const r1 = upsertPromptInList(
    [],
    { title: "Жёсткий аудит кода", prompt: "Проверь diff без воды", category: "Код" },
    { now: 1000, createId: nextId },
  );
  assert.equal(r1.created, true);
  assert.equal(r1.saved.source, "user");
  assert.equal(r1.saved.pinned, false);

  // Agent saves a pinned prompt -> appears first
  const r2 = upsertPromptInList(
    r1.items,
    {
      title: "Обратный словарь",
      prompt: "Выдай 10 терминов и оставь 3–4",
      category: "Промптинг",
      pinned: true,
      source: "agent",
    },
    { now: 2000, createId: nextId },
  );
  assert.equal(r2.items[0].title, "Обратный словарь");
  assert.equal(r2.items[0].source, "agent");

  // Agent saving again with same title (case/spaces) updates in place instead of duplicating
  const r3 = upsertPromptInList(
    r2.items,
    {
      title: "  обратный   словарь ",
      prompt: "Обновлённый шаблон обратного словаря",
      source: "agent",
    },
    { now: 3000, createId: nextId },
  );
  assert.equal(r3.created, false);
  assert.equal(r3.items.length, 2);
  assert.equal(r3.items[0].prompt, "Обновлённый шаблон обратного словаря");
  assert.equal(r3.items[0].category, "Промптинг");

  // Filtering by query and category
  assert.equal(filterPrompts(r3.items, { category: "Код" }).length, 1);
  assert.equal(filterPrompts(r3.items, { query: "diff" }).length, 1);
  assert.equal(normalizePromptsList([{ bad: true }, r3.items[0]]).length, 1);
});

test("server.ts integration: prompts library RPC, agent tools, and startCompanion forceFresh clean chat", async () => {
  const host = createMockBb({
    threads: {
      thr_main: {
        id: "thr_main",
        projectId: "proj_p",
        environmentId: "env_1",
        status: "idle",
      },
    },
  });
  try {
    await plugin(host.bb as never);

    // 1. User saves prompt via RPC
    const savedUser = (await host.getRpc().savePrompt({
      title: "План перед правками",
      prompt: "Сначала покажи короткий план в 3 шага без правок кода.",
      category: "Код",
      note: "Перед сложной задачей",
      pinned: true,
    })) as { item: { id: string; title: string; source: string; pinned: boolean }; created: boolean };
    assert.equal(savedUser.created, true);
    assert.equal(savedUser.item.source, "user");
    assert.equal(savedUser.item.pinned, true);

    // 2. Agent saves prompt via profi_save_prompt tool and inspects via profi_list_prompts
    const saveTool = host.tools.get("profi_save_prompt")?.reg as {
      execute: (p: Record<string, unknown>, c: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    };
    const listTool = host.tools.get("profi_list_prompts")?.reg as {
      execute: (p: Record<string, unknown>, c: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    };
    assert.ok(saveTool, "profi_save_prompt must be registered");
    assert.ok(listTool, "profi_list_prompts must be registered");

    const agentSaveRes = await saveTool.execute(
      {
        title: "Разбор рисков релиза",
        prompt: "Найди 3 главных риска перед выкладкой на сервер.",
        category: "Релиз",
      },
      { threadId: "thr_main" },
    );
    assert.ok(!agentSaveRes.isError);
    assert.ok(agentSaveRes.content[0].text.includes("Разбор рисков релиза"));

    const agentListRes = await listTool.execute({ query: "риск" }, { threadId: "thr_main" });
    assert.ok(agentListRes.content[0].text.includes("Разбор рисков релиза"));

    // 3. Configure exposes save/list tools to both companion and regular chats, but keeps hidden workers at tools: []
    const mainCfg = host.getConfigure()?.({
      pluginMetadata: {},
    }) as { tools: string[]; skills: string[] };
    assert.ok(mainCfg.tools.includes("profi_save_prompt"));
    assert.ok(mainCfg.tools.includes("profi_list_prompts"));
    assert.deepEqual(mainCfg.skills, []);

    const companionCfg = host.getConfigure()?.({
      pluginMetadata: { role: "profi-companion", mainThreadId: "thr_main", scopeKey: "thread:thr_main" },
    }) as { tools: string[]; skills: string[] };
    assert.ok(companionCfg.tools.includes("profi_save_prompt"));
    assert.ok(companionCfg.tools.includes("profi_emit_card"));

    // 4. Usage counter, pin toggle, delete RPC
    const useRes = (await host.getRpc().recordPromptUse({ id: savedUser.item.id })) as { ok: boolean };
    assert.equal(useRes.ok, true);
    const listAfterUse = (await host.getRpc().listPrompts({})) as {
      items: Array<{ id: string; usedCount: number; pinned: boolean }>;
    };
    assert.equal(listAfterUse.items.length, 2);
    assert.equal(listAfterUse.items.find((x) => x.id === savedUser.item.id)?.usedCount, 1);

    await host.getRpc().togglePromptPinned({ id: savedUser.item.id, pinned: false });
    const delRes = (await host.getRpc().deletePrompt({ id: savedUser.item.id })) as { ok: boolean };
    assert.equal(delRes.ok, true);
    const listAfterDel = (await host.getRpc().listPrompts({})) as { items: Array<{ id: string }> };
    assert.equal(listAfterDel.items.length, 1);

    // 5. startCompanion default reuses active companion thread; forceFresh ALWAYS spawns a brand-new clean chat!
    const first = (await host.getRpc().startCompanion({
      scopeKey: "thread:thr_main",
      mainThreadId: "thr_main",
      projectId: "proj_p",
      prompt: "Первый промпт",
    })) as { companionThreadId: string };
    assert.equal(host.spawnedCalls.length, 1);

    const reused = (await host.getRpc().startCompanion({
      scopeKey: "thread:thr_main",
      mainThreadId: "thr_main",
      projectId: "proj_p",
      prompt: "Второй промпт в тот же чат",
    })) as { companionThreadId: string };
    assert.equal(reused.companionThreadId, first.companionThreadId);
    assert.equal(host.spawnedCalls.length, 1, "Normal click must reuse existing companion thread");

    const fresh = (await host.getRpc().startCompanion({
      scopeKey: "thread:thr_main",
      mainThreadId: "thr_main",
      projectId: "proj_p",
      prompt: "Промпт строго в чистый чат",
      forceFresh: true,
    })) as { companionThreadId: string };
    assert.notEqual(fresh.companionThreadId, first.companionThreadId, "forceFresh must spawn a brand-new companion thread");
    assert.equal(host.spawnedCalls.length, 2);
    assert.equal(host.spawnedCalls[1].lifecycleOwnerThreadId, undefined);
    assert.equal(host.spawnedCalls[1].parentThreadId, undefined);
    assert.equal(host.spawnedCalls[1].sourceThreadId, undefined);
    assert.equal(host.spawnedCalls[1].visibility, "hidden");
    assert.equal(host.spawnedCalls[1].prompt, "Промпт строго в чистый чат");

    // Previous companion thread stays preserved in history
    const hist = (await host.getRpc().listCompanions({
      scopeKey: "thread:thr_main",
      mainThreadId: "thr_main",
      projectId: "proj_p",
    })) as { items: Array<{ id: string; isActive: boolean }> };
    assert.equal(hist.items.length, 2);
    assert.equal(hist.items.find((h) => h.id === fresh.companionThreadId)?.isActive, true);
    assert.equal(hist.items.find((h) => h.id === first.companionThreadId)?.isActive, false);
  } finally {
    host.cleanup();
  }
});

test("composer-bridge resolves scopes, queues handoffs with TTL, and redirects to native Compose when plugin page rejects foreign panel tab", () => {
  // 1. Scope resolution for new-thread, thread, and own profi composer
  const newTarget = resolveComposerTarget(
    {
      key: "new-thread:root",
      scope: { kind: "new-thread", projectId: "proj_fallback" },
      selection: { projectId: "proj_selected" },
    },
    "profi-engineer:",
  );
  assert.equal(newTarget.scopeKey, "new-thread:proj_selected");
  assert.equal(newTarget.mainThreadId, null);
  assert.equal(newTarget.projectId, "proj_selected");
  assert.equal(newTarget.isOwnProfiComposer, false);

  const threadTarget = resolveComposerTarget(
    {
      key: "thread:thr_123",
      scope: { kind: "thread", threadId: "thr_123", projectId: "proj_a", environmentId: "env_1" },
    },
    "profi-engineer:",
  );
  assert.equal(threadTarget.scopeKey, computeProfiScopeKey("thr_123", "proj_a"));
  assert.equal(threadTarget.environmentId, "env_1");

  const ownTarget = resolveComposerTarget(
    { key: "profi-engineer:thread:thr_123", scope: { kind: "new-thread", projectId: "proj_a" } },
    "profi-engineer:",
  );
  assert.equal(ownTarget.isOwnProfiComposer, true);

  // 2. Tab refs use "action" for new-thread and "fixed" for existing thread
  assert.equal(buildProfiTabRef(null).availability, "action");
  assert.equal(buildProfiTabRef("thr_123").availability, "fixed");

  // 3. Handoff queue matches scopeKey, consumes once, and expires after TTL
  const store = createComposerBridgeStore();
  let notified = 0;
  const unsub = store.subscribeHandoff(() => {
    notified += 1;
  });
  const queued = store.queuePromptHandoff({
    scopeKey: "new-thread:proj_selected",
    text: "  Сделай кнопку отправки инженеру  ",
    now: 1000,
  });
  assert.ok(queued);
  assert.equal(notified, 1);
  assert.equal(store.consumePromptHandoff("new-thread:other", 1050), null);
  const consumed = store.consumePromptHandoff("new-thread:proj_selected", 1100);
  assert.equal(consumed?.text, "Сделай кнопку отправки инженеру");
  assert.equal(store.consumePromptHandoff("new-thread:proj_selected", 1200), null);

  store.queuePromptHandoff({ scopeKey: "new-thread:proj_selected", text: "stale", now: 1000 });
  assert.equal(
    store.consumePromptHandoff("new-thread:proj_selected", 1000 + HANDOFF_TTL_MS + 1),
    null,
  );
  unsub();

  // 4. Native panel open succeeds -> stays in place, no redirect
  let navigatedTo: { projectId?: string } | undefined | null = null;
  const openedNative = openNativeProfiSidebar(
    { openTab: ({ tab }) => tab.availability === "action" },
    { toCompose: (opts) => { navigatedTo = opts; } },
    newTarget,
    store,
  );
  assert.equal(openedNative, "native-panel");
  assert.equal(navigatedTo, null);
  assert.equal(store.consumeNativeComposeOpen(), false);

  // 5. Native panel rejects (e.g. Проекты и разделы nav-panel) -> navigates to native Compose with same projectId & arms right sidebar open
  const redirected = openNativeProfiSidebar(
    { openTab: () => false },
    { toCompose: (opts) => { navigatedTo = opts; } },
    newTarget,
    store,
  );
  assert.equal(redirected, "navigated-to-compose");
  assert.deepEqual(navigatedTo, { projectId: "proj_selected" });
  // Must stay armed until the destination native panel actually succeeds (prevents source-page consumption race)
  assert.equal(store.hasPendingNativeComposeOpen(), true);
  assert.equal(store.hasPendingNativeComposeOpen(), true);
  store.clearNativeComposeOpen();
  assert.equal(store.hasPendingNativeComposeOpen(), false);
});

test("server.ts integration: startCompanion on a new-thread automatically launches Role Scout when fast model is configured", async () => {
  const host = createMockBb();
  try {
    await plugin(host.bb);
    await host.getRpc().setPrefs({
      glossaryProviderId: "openrouter",
      glossaryModel: "deepseek-v4.1-flash",
    });

    const started = (await host.getRpc().startCompanion({
      scopeKey: "new-thread:proj_demo",
      mainThreadId: null,
      projectId: "proj_demo",
      prompt: "Хочу заложить методологию AI Factory и оркестрацию задач через aif-helper",
    })) as { companionThreadId: string };
    assert.ok(started.companionThreadId);

    // Give the async microtask inside spawnBriefScoutWorker a tick to spawn the classifier scout
    await new Promise((r) => setTimeout(r, 25));

    const scoutSpawn = host.spawnedCalls.find(
      (c) => (c.pluginMetadata as Record<string, unknown> | undefined)?.role === "profi-brief-classifier",
    );
    assert.ok(scoutSpawn, "startCompanion on new-thread must auto-spawn Role Scout");
    assert.match(String(scoutSpawn.prompt ?? ""), /AI Factory/);
  } finally {
    host.cleanup();
  }
});
