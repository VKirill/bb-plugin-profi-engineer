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
  applyAiDraftToComposer,
  createInitialLiveDraftState,
  reconcileDraftStateWithComposer,
  restoreOriginalUserDraft,
  selectMainComposer,
  submitLivePrompt,
  wrapMockupHtml,
  type LiveComposerLike,
} from "./live-draft.ts";
import { buildCompanionInstructions } from "./prompts.ts";
import {
  buildDraftCritiquePrompt,
  buildSmartPullAction,
  formatDraftPreview,
} from "./smart-actions.ts";
import { DEFAULT_PREFS, normalizePrefs } from "./types.ts";
import { BUILTIN_SVGS, isRelevantWikiTitle, matchBuiltinSvgKey } from "./visuals.ts";

// ==================== FAKE BB HOST FOR REAL SERVER.TS INTEGRATION TESTS ====================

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
  let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  let configureFn: ((ctx: Record<string, unknown>) => unknown) | null = null;

  const bb = {
    pluginId: "profi-engineer",
    server: { experimental_dataDir: dataDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    http: {
      experimental_websocket: (path: string, _handler: unknown, opts?: unknown) => {
        wsRoutes.set(path, { opts });
      },
    },
    storage: {
      kv: {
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
      experimental_invalidate: () => {},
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
        send: async () => ({ ok: true }),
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
    getRpc: () => rpcHandlers,
    getConfigure: () => configureFn,
    metadata,
    kv,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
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
  assert.ok(newThreadInstr.includes("Unconditional role separation"));
  assert.ok(newThreadInstr.includes("bb_call_tool"));
  assert.ok(newThreadInstr.includes("files attached by the user"));
  assert.ok(newThreadInstr.includes("For mixed requests"));
  assert.ok(newThreadInstr.includes("neither term nor style choices would resolve it"));
  assert.ok(!newThreadInstr.includes("unless the user explicitly asks you to run them here"));
  assert.ok(newThreadInstr.length < 4800, `prompts.ts grew too large (${newThreadInstr.length} chars)`);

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

test("server.ts integration: selectCompanion enforces strict ownership and fails closed on metadata error", async () => {
  const host = createMockBb({
    threads: {
      thr_comp_a: { id: "thr_comp_a", parentThreadId: "thr_A", projectId: "proj_1" },
      thr_comp_err: { id: "thr_comp_err", parentThreadId: "thr_A", projectId: "proj_1" },
    },
    metadata: {
      thr_comp_a: { role: "profi-companion", mainThreadId: "thr_A" },
    },
    failMetadataFor: new Set(["thr_comp_err"]),
  });

  try {
    await plugin(host.bb);
    const selectCompanion = host.getRpc().selectCompanion;

    // 1. Thread A companion in Thread B -> reject
    await assert.rejects(() => selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_comp_a" }));

    // 2. Thread A companion on New Thread screen -> reject
    await assert.rejects(() => selectCompanion({ scopeKey: "new-thread:proj_1", companionThreadId: "thr_comp_a" }));

    // 3. Metadata read failure -> fail closed (reject)
    await assert.rejects(() => selectCompanion({ scopeKey: "thread:thr_B", companionThreadId: "thr_comp_err" }));

    // 4. Valid Thread A companion in Thread A -> succeed
    const okRes = (await selectCompanion({ scopeKey: "thread:thr_A", companionThreadId: "thr_comp_a" })) as {
      companionThreadId: string;
    };
    assert.equal(okRes.companionThreadId, "thr_comp_a");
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

test("server.ts integration: startCompanion uses lifecycleOwnerThreadId (not parentThreadId) and registers live-ws relay", async () => {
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
    assert.equal(spawnArg.parentThreadId, undefined, "must NOT set parentThreadId (avoids Active child threads & AI Factory lock)");
    assert.equal(spawnArg.lifecycleOwnerThreadId, "thr_main");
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
});
