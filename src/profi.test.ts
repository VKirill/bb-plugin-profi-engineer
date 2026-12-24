import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { extractMessagesFromEvents, resolveTermsInput, resolveVariantsInput } from "./event-parser.ts";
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

test("buildCompanionInstructions uses XML boundaries, keeps execution on main agent, and forbids fake mockups", () => {
  const newThreadInstr = buildCompanionInstructions(null);
  assert.ok(newThreadInstr.includes("<boundaries>"));
  assert.ok(newThreadInstr.includes("main agent on the left owns execution"));
  assert.ok(newThreadInstr.includes("profi_emit_card"));
  assert.ok(newThreadInstr.includes("New Thread screen"));
  assert.ok(newThreadInstr.includes("Match the user's language"));

  const linkedInstr = buildCompanionInstructions("thr_abc123");
  assert.ok(linkedInstr.includes("thr_abc123"));
  assert.ok(linkedInstr.includes("profi_read_main_thread"));
  assert.ok(linkedInstr.includes("style-gallery"));
  assert.ok(linkedInstr.includes("omit mockupHtml and images"));
});

test("skills/profi-engineer/SKILL.md has valid BB YAML frontmatter", () => {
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
  // Must be double-quoted if it contains ': ' or '#' so BB's YAML parser accepts it
  if (/: | #/.test(descVal)) {
    assert.ok(descVal.startsWith('"') && descVal.endsWith('"'), "description with ': ' must be quoted");
  }
});

test("extractMessagesFromEvents reads real BB client/turn/requested and agentMessage events", () => {
  const longBody = "Абзац ".repeat(2500);
  const realEventsDesc = [
    {
      type: "item/completed",
      data: { item: { type: "agentMessage", id: "i20", text: `Готово, собрал первый видеоурок на 16 минут.\n${longBody}` } },
    },
    {
      type: "item/completed",
      data: { item: { type: "reasoning", id: "i19", content: ["internal thought"] } },
    },
    {
      type: "client/turn/requested",
      data: {
        initiator: "user",
        input: [
          { type: "text", text: "Сделай первый урок презентации" },
          { type: "text", text: "<hindsight-memory bank=\"main\">noise</hindsight-memory>" },
        ],
      },
    },
  ];
  const msgs = extractMessagesFromEvents(realEventsDesc, 10);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[0].text, "Сделай первый урок презентации");
  assert.equal(msgs[1].role, "assistant");
  assert.ok(msgs[1].text.includes("16 минут"));
  assert.equal(msgs[1].text.length, `Готово, собрал первый видеоурок на 16 минут.\n${longBody}`.trim().length);
});

test("resolveVariantsInput and resolveTermsInput parse JSON strings safely for bb_call_tool", () => {
  const vRes = resolveVariantsInput(
    undefined,
    JSON.stringify([
      { title: "Журнальный Vox", desc: "Тёплый светлый фон", mockupHtml: "<div>Vox</div>", prompt: "Сделай в стиле Vox" },
      { title: "Белая доска", desc: "Схемы от руки", mockupHtml: "<div>Board</div>", prompt: "Сделай на белой доске" },
    ]),
  );
  assert.equal(vRes.ok, true);
  if (vRes.ok) {
    assert.equal(vRes.value?.length, 2);
    assert.equal(vRes.value?.[0].title, "Журнальный Vox");
  }

  const tRes = resolveTermsInput(
    undefined,
    JSON.stringify([{ name: "Контровой свет", en: "Rim light", desc: "Отделяет объект от фона", recommended: true }]),
  );
  assert.equal(tRes.ok, true);
  if (tRes.ok) {
    assert.equal(tRes.value?.length, 1);
    assert.equal(tRes.value?.[0].name, "Контровой свет");
  }
});
