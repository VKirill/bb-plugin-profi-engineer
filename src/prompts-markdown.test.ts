import test from "node:test";
import assert from "node:assert/strict";
import { preparePromptMarkdownForDisplay } from "./modules/prompts/index.ts";

test("preparePromptMarkdownForDisplay: escapes unknown angle-bracket placeholders in prose while preserving Markdown, safe HTML, autolinks, inline code, and fenced blocks", () => {
  const raw = [
    "МОДЕЛЬ САБТРЕДОВ: <впиши модель, например: Astra / Sonnet 5.6 — или оставь пустым>",
    "",
    "### 1. Оркестрация для <project_name> и <target-env>",
    "",
    "Используй `<provider-id>` и ``<raw_tag>`` и ссылку <https://example.com/docs> или <team@example.com>.",
    "Закрывающий плейсхолдер </custom_block> тоже виден.",
    "",
    "<details>",
    "<summary>Подробности <kbd>⌘J</kbd></summary>",
    "",
    "- Пункт с `inline <tag>` и **жирным** текстом",
    "",
    "</details>",
    "",
    "```bash",
    "bb provider models <provider-id> --json",
    "<--provider ... --model ...>",
    "```",
    "",
    "1. Вложенный список с кодом:",
    "   - Команда с отступом 5 пробелов:",
    "     ```bash",
    "     bb provider models <nested-provider-id> --json",
    "     ```",
    "",
    "~~~markdown",
    "<details><summary>Inside tilde fence <model></summary></details>",
    "~~~",
  ].join("\n");

  const out = preparePromptMarkdownForDisplay(raw);

  // Placeholders in prose are escaped so CommonMark/HTML sanitizer renders them literally
  assert.ok(out.includes("МОДЕЛЬ САБТРЕДОВ: \\<впиши модель, например: Astra / Sonnet 5.6 — или оставь пустым>"));
  assert.ok(out.includes("### 1. Оркестрация для \\<project_name> и \\<target-env>"));
  assert.ok(out.includes("Закрывающий плейсхолдер \\</custom_block> тоже виден."));

  // Inline code spans (single and double backticks) stay untouched
  assert.ok(out.includes("`<provider-id>`"));
  assert.ok(out.includes("``<raw_tag>``"));
  assert.ok(out.includes("`inline <tag>`"));

  // Autolinks stay untouched
  assert.ok(out.includes("<https://example.com/docs>"));
  assert.ok(out.includes("<team@example.com>"));

  // Safe Markdown HTML tags stay untouched
  assert.ok(out.includes("<details>"));
  assert.ok(out.includes("<summary>Подробности <kbd>⌘J</kbd></summary>"));
  assert.ok(out.includes("</details>"));

  // Fenced code blocks (``` and ~~~, including indented fences inside lists) stay completely untouched
  assert.ok(out.includes("bb provider models <provider-id> --json"));
  assert.ok(out.includes("<--provider ... --model ...>"));
  assert.ok(out.includes("     bb provider models <nested-provider-id> --json"));
  assert.ok(out.includes("<details><summary>Inside tilde fence <model></summary></details>"));
});
