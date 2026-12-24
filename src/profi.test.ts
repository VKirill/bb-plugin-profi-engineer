import assert from "node:assert/strict";
import test from "node:test";
import { buildLiveSystemInstruction, normalizeLiveModelPath } from "./gemini.ts";
import { buildCompanionInstructions } from "./prompts.ts";
import { DEFAULT_PREFS, normalizePrefs } from "./types.ts";
import { BUILTIN_SVGS, matchBuiltinSvgKey } from "./visuals.ts";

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
  assert.equal(res.contextMessagesLimit, 20);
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

test("buildLiveSystemInstruction embeds draft and thread context", () => {
  const prompt = buildLiveSystemInstruction({
    mainThreadSummary: "[1] Пользователь: Сделай экран",
    mainDraftText: "Сделай красиво",
    projectName: "ПульсВыручки",
    defaultSendMode: "draft",
  });
  assert.ok(prompt.includes("ПульсВыручки"));
  assert.ok(prompt.includes("Сделай красиво"));
  assert.ok(prompt.includes("draft_to_main_chat"));
  assert.equal(normalizeLiveModelPath("gemini-3.8-live"), "models/gemini-3.8-live");
});

test("buildCompanionInstructions strictly forbids executing tasks and requires profi_emit_card", () => {
  const newThreadInstr = buildCompanionInstructions(null);
  assert.ok(newThreadInstr.includes("НЕ ВЫПОЛНЯЙ задачу пользователя сам"));
  assert.ok(newThreadInstr.includes("НЕ запускай bash/shell-команды"));
  assert.ok(newThreadInstr.includes("profi_emit_card"));
  assert.ok(newThreadInstr.includes("Новый тред"));

  const linkedInstr = buildCompanionInstructions("thr_abc123");
  assert.ok(linkedInstr.includes("thr_abc123"));
  assert.ok(linkedInstr.includes("profi_read_main_thread"));
});
