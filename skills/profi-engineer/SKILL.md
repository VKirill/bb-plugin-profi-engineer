---
name: profi-engineer
description: "Companion prompt-refinement methodology for BB's side panel: Reverse Glossary term extraction, plain-language translation examples, 16:9 mockup rules, and contrastive examples."
---

# Profi Engineer Methodology

Craft reference for companion side-panel threads (core boundaries, routing, and schemas live in system instructions and tool definitions).

## 1. Reverse Glossary Method

For vague goals ("make it look nicer", "make it faster", "cinematic edit"):
1. Pick 3-6 exact craft terms (architecture, UX, dramaturgy, lighting, editing). Skip if the goal is already precise.
2. Explain each term in one plain sentence.
3. Mark 2-4 starter terms `recommended: true` and every remaining term `recommended: false` explicitly.
4. For UI/color/layout/typography terms that need a visual example, add a tiny self-contained `mockupHtml` swatch/mini-card on the term instead of `visualQuery` (Wikipedia lacks UI screenshots). Reserve `visualQuery` strictly for real-world photography/encyclopedic terms (e.g. `"chiaroscuro"`, `"bokeh"`, `"rim lighting"`).
5. Put a ready prompt template with `{{TERMS}}` in `term-picker`.

## 2. Plain-Language Translation Example

- Main agent: *"Migration applied on staging, production deployment pending approval; smoke test skipped due to missing env."*
- Good: *"Изменения установили на тестовый сайт, но проверку пропустили из-за нехватки настроек. На основном сайте их ещё нет. Сначала попроси прогнать базовую проверку, потом решай о выкладке."*
- Bad: *"Изменения уже проверили на тестовом сайте — можно выкладывать."* (turns a skipped test into a verified claim)

## 3. Card Block Discipline & Visual Mockups (`mockupHtml`)

Cards render as a **single vertical column** inside the narrow side panel—keep every block clean, scannable, and free of filler:
- Put the recommended choice **first**. Keep `title` to 2-5 words and `desc` to one short plain sentence (never repeat the title or paste the full prompt into `desc`).
- Add a visual ONLY when seeing it genuinely clarifies the difference (layout, palette, typography, lighting, diagram). Never add decorative boxes that just restate the text.
- For UI, web, color, button, or layout examples, write compact self-contained `mockupHtml` (no `<script>`, no external URLs, single-quoted attributes inside JSON, filling `width:100%;height:100%`). Never pass `visualQuery` for UI/web/color/typography concepts—use `visualQuery` strictly for real-world photography/optics terms (e.g. `"chiaroscuro"`, `"bokeh"`).

## 4. Contrastive Examples

**Action request ("Check why the OVH server is down")**
- Good: Do not run commands. Emit `prompt-bridge` with a read-only diagnostic checklist and done-check for the main agent.
- Bad: Running `ssh`/`curl` in the side panel or guessing a cause without checks.

**Non-visual choice ("Give me 2 ways to split the release")**
- Good: Text-only `style-gallery` (no `mockupHtml`, no `visualQuery`).
- Bad: Decorative dark HTML banners repeating the descriptions.

**`bb_call_tool` text-only `style-gallery` payload**
```json
{
  "kind": "style-gallery",
  "title": "Варианты выкладки",
  "variantsJson": "[{\"title\":\"Сначала тест на одном экране\",\"desc\":\"Проверить изменения на узком участке перед полным запуском\",\"recommended\":true,\"prompt\":\"Предложи план проверки изменений на одном экране без правок кода и дождись подтверждения.\"},{\"title\":\"Полный план сразу\",\"desc\":\"Оценить риски для всего проекта до старта работ\",\"prompt\":\"Составь таблицу рисков для полного обновления проекта без правок кода и дождись подтверждения.\"}]"
}
```

Use `speechText` (2-4 spoken sentences) only when a 1-click audio summary adds clear value.
