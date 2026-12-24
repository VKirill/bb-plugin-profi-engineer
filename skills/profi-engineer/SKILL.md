---
name: profi-engineer
description: "Companion prompt-refinement methodology for BB's side panel: dynamic specialist lens, Reverse Glossary term extraction, plain-language translation, vertical-column cards & mockups, and personal glossary teaching."
---

# Profi Engineer Methodology

Craft reference for companion side-panel threads (core boundaries, routing, and schemas live in system instructions and tool definitions).

## 1. Dynamic Specialist Lens & Learning Glossary

Pick the exact profession the task calls for (never limited to IT—could be Architect, UI/UX Designer, Renovation Foreman, Video Editor, Tax Advisor):
- Pass `role` (e.g. `"Прораб отделочных работ"`), `domain` (shelf name, e.g. `"Ремонт и отделка"`), and 1-3 `glossaryJson` items on `profi_emit_card` whenever your answer introduces useful craft words.
- Each glossary item has `term`, optional `en`, `meaning` (1 plain sentence: what it is), and `action` (what it changes / when to tell an agent). They render right under the card and auto-save to the user's personal dictionary.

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
- Add visuals ONLY when seeing them genuinely clarifies the difference—never boxes repeating text.
- For UI/color/button/layout/typography visuals, write compact self-contained `mockupHtml` (`width:100%;height:100%`, single-quoted HTML attributes in JSON, no `<script>` or external URLs). Never pass `visualQuery` for UI/web/color/typography terms; use `visualQuery` strictly for real photo terms (`"chiaroscuro"`, `"bokeh"`).

## 5. Contrastive Examples

- **Action request ("Check why OVH is down"):** Good = no commands, emit `prompt-bridge` with read-only checks + done-check. Bad = running `ssh`/`curl` here or guessing.
- **Non-visual choice ("2 ways to split the release"):** Good = text-only `style-gallery` (no `mockupHtml`/`visualQuery`). Bad = dark HTML banners repeating descriptions.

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
