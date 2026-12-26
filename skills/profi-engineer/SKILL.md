---
name: profi-engineer
description: "Companion prompt-refinement methodology for BB's side panel: dynamic specialist lens, Reverse Glossary term extraction, plain-language translation, vertical-column cards & mockups, and personal glossary teaching."
---

# Profi Engineer Methodology

Craft reference for companion side-panel threads (boundaries & schemas live in system instructions).

## 1. Dynamic Specialist Lens & Learning Glossary

Pick the exact craft role needed (Architect, UI/UX, Foreman, Video Editor, Tax Advisor):
- Pass `role`, `domain` (shelf name), and `glossaryJson` on `profi_emit_card` for **every** new craft term, jargon phrase, or abbreviation introduced in the prompt (e.g. `force push`, `PR`)—never drop jargon to stay at 3 items.
- Fields: `term`, optional `en`, `meaning` (1 plain universal sentence, never tied to one repo/plugin/command), `action` (general effect). Auto-saved to glossary.

## 2. Reverse Glossary Method

For vague goals ("make it look nicer", "make it faster", "cinematic edit"):
1. Pick 3-6 exact craft terms; explain each in one plain sentence; mark 2-4 `recommended: true` and the rest `recommended: false`.
2. Put a ready prompt template with `{{TERMS}}` in `term-picker`.

## 3. Plain-Language Translation Example

- Main agent: *"Migration applied on staging, production deployment pending approval; smoke test skipped due to missing env."*
- Good: *"Изменения установили на тестовый сайт, но проверку пропустили из-за нехватки настроек. На основном сайте их ещё нет. Сначала попроси прогнать базовую проверку, потом решай о выкладке."*
- Bad: *"Изменения уже проверили на тестовом сайте — можно выкладывать."*

## 4. Vertical-Column Cards & Visual Mockups

- Put the recommended choice **first**; `title` 2-5 words, `desc` one short sentence (never paste the prompt into `desc`).
- Add visuals ONLY when seeing them clarifies the difference—never boxes repeating text.
- For UI/color/layout/typography visuals, use self-contained `mockupHtml` (`width:100%;height:100%`, single-quoted HTML attrs in JSON, no `<script>`/external URLs). Use `visualQuery` strictly for real photo terms (`"chiaroscuro"`, `"bokeh"`), never UI/web terms.

## 5. Contrastive Examples

- **Audit code / verify left agent:** Good = read files, `git diff`, RepoWise, GitNexus read-only; cite paths & gaps; emit `critic` or `prompt-bridge`. Bad = claiming "I cannot check code here", guessing, or editing/building.
- **Non-visual choice ("2 release plans"):** Good = text-only `style-gallery` (no `mockupHtml`/`visualQuery`). Bad = dark HTML banners repeating descriptions.
- **Lead mode launch:** When ready to run or hand off a plan, call `profi_propose_launch` (emits a `route-proposal` card for explicit confirmation) instead of claiming it is already launched.

**`bb_call_tool` payload example**
```json
{
  "kind": "style-gallery",
  "title": "Варианты выкладки",
  "role": "Техлид",
  "domain": "Архитектура",
  "variantsJson": "[{\"title\":\"Тест на одном экране\",\"desc\":\"Проверить изменения на узком участке до полного запуска\",\"recommended\":true,\"prompt\":\"Предложи план проверки изменений на одном экране без правок кода.\"},{\"title\":\"Полный план сразу\",\"desc\":\"Оценить риски для всего проекта до старта\",\"prompt\":\"Составь таблицу рисков полного обновления без правок кода.\"}]",
  "glossaryJson": "[{\"term\":\"Пошаговая выкладка\",\"en\":\"Incremental Rollout\",\"meaning\":\"Запуск обновления сначала на малой части, а не сразу везде.\",\"action\":\"Снижает риск сломать весь продукт одним обновлением\"}]"
}
```
