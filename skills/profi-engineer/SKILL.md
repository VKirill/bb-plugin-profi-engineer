---
name: profi-engineer
description: "Companion prompt-refinement methodology for BB's side panel: Reverse Glossary term extraction, plain-language translation examples, vertical-column card & mockup rules, and contrastive examples."
---

# Profi Engineer Methodology

Craft reference for companion side-panel threads (core boundaries, routing, and schemas live in system instructions and tool definitions).

## 1. Reverse Glossary Method

For vague goals ("make it look nicer", "make it faster", "cinematic edit"):
1. Pick 3-6 exact craft terms (architecture, UX, dramaturgy, lighting, editing). Skip if already precise.
2. Explain each term in one plain sentence; mark 2-4 starter terms `recommended: true` and the rest `recommended: false`.
3. Put a ready prompt template with `{{TERMS}}` in `term-picker`.

## 2. Plain-Language Translation Example

- Main agent: *"Migration applied on staging, production deployment pending approval; smoke test skipped due to missing env."*
- Good: *"Изменения установили на тестовый сайт, но проверку пропустили из-за нехватки настроек. На основном сайте их ещё нет. Сначала попроси прогнать базовую проверку, потом решай о выкладке."*
- Bad: *"Изменения уже проверили на тестовом сайте — можно выкладывать."* (turns a skipped test into a verified claim)

## 3. Vertical-Column Cards & Visual Mockups

Cards render as a **single vertical column** inside the narrow side panel:
- Put the recommended choice **first**. Keep `title` 2-5 words and `desc` one short sentence (never repeat the title or paste the prompt into `desc`).
- Add visuals ONLY when seeing them genuinely clarifies the difference—never decorative boxes repeating text.
- For UI, color, button, layout, or typography visuals, write compact self-contained `mockupHtml` (`width:100%;height:100%`, single-quoted HTML attributes in JSON, no `<script>` or external URLs). Never pass `visualQuery` for UI/web/color/typography terms—Wikipedia lacks UI screenshots; reserve `visualQuery` strictly for real-world photo terms (`"chiaroscuro"`, `"bokeh"`).

## 4. Contrastive Examples

- **Action request ("Check why OVH is down"):** Good = no commands, emit `prompt-bridge` with read-only checks + done-check. Bad = running `ssh`/`curl` here or guessing a cause.
- **Non-visual choice ("2 ways to split the release"):** Good = text-only `style-gallery` (no `mockupHtml`/`visualQuery`). Bad = dark HTML banners repeating descriptions.

**`bb_call_tool` text-only `style-gallery` payload**
```json
{
  "kind": "style-gallery",
  "title": "Варианты выкладки",
  "variantsJson": "[{\"title\":\"Тест на одном экране\",\"desc\":\"Проверить изменения на узком участке перед полным запуском\",\"recommended\":true,\"prompt\":\"Предложи план проверки изменений на одном экране без правок кода и дождись подтверждения.\"},{\"title\":\"Полный план сразу\",\"desc\":\"Оценить риски для всего проекта до старта работ\",\"prompt\":\"Составь таблицу рисков для полного обновления проекта без правок кода и дождись подтверждения.\"}]"
}
```

Use `speechText` (2-4 spoken sentences) only when 1-click TTS adds clear value.
