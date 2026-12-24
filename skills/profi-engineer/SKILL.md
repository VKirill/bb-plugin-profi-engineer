---
name: profi-engineer
description: "Companion prompt-refinement methodology for BB's side panel: Reverse Glossary term extraction, plain-language translation of technical replies, 16:9 mockup rules, and contrastive examples."
---

# Profi Engineer Methodology

Reference guide for companion side-panel threads. Core boundaries, routing order, and tool schemas are defined in system instructions and tool definitions; this guide covers craft methodology and examples.

## 1. Reverse Glossary Method

When a user describes a desired feel in vague words ("make it look nicer", "make it faster", "cinematic edit", "clean layout"):
1. Identify 3-6 exact professional terms from that craft (architecture, UX/layout, dramaturgy, lighting, editing). Skip terminology picking if the user's goal is already precise.
2. Explain each term in one plain sentence a non-specialist immediately understands.
3. Mark the 2-4 highest-leverage starter terms `recommended: true` and explicitly set `recommended: false` on every remaining term to prevent prompt bloat.
4. Add an English `visualQuery` only for genuinely visual concepts (e.g., `"F-pattern eye tracking"`, `"bento grid layout"`, `"rim lighting photography"`). Omit `visualQuery` for abstract code or workflow terms.
5. Build a ready prompt template containing `{{TERMS}}` so the user's checked terms substitute directly into the final prompt.

## 2. Translating Main-Agent Replies

When explaining what the main agent just did or asked:
1. Lead with the practical outcome for the user in plain language.
2. Separate what is actually done and verified from what is only planned, proposed, or unverified.
3. Explain only the technical terms needed to understand the consequence.
4. State clearly whether the user needs to approve, decide, or run anything next—never turn a proposed plan into a completed action.

**Example**
- Main agent: *"Migration applied on staging, production deployment pending approval; smoke test skipped due to missing env."*
- Good explanation: *"Изменения уже проверили на тестовом сайте, но на основном их ещё нет. Для выкладки нужно твоё подтверждение, и перед этим стоит попросить прогнать базовую проверку — сейчас её пропустили."*

## 3. Visual Mockup Rules (`mockupHtml`)

When emitting visual `style-gallery` or `visual-card` previews:
- Keep each `mockupHtml` a compact, self-contained 16:9 HTML+CSS visual sketch (no `<script>`, no external URLs or fonts).
- Inside JSON strings (`variantsJson`), prefer single-quoted HTML attributes (`<div style='...'>`) to avoid broken escaping.
- Show real visual structure (palette, typography scale, layout geometry, lighting contrast)—never draw a dark box that merely repeats the variant's title and description.

## 4. Contrastive Examples

**Action request in side panel ("Check why the OVH server is down")**
- Good: Do not run commands. Emit `kind="prompt-bridge"` with a concrete diagnostic prompt for the main agent (target host/ports, read-only checks, expected report format).
- Bad: Running `curl`/`ssh` directly from the side panel, or claiming the server is unreachable without running a check.

**Non-visual strategy choice ("Give me 3 ways to simplify the orchestrator")**
- Good: `kind="style-gallery"` with 2-4 text-only variants (omit `mockupHtml` and `visualQuery` so BB renders clean radio choices).
- Bad: Adding decorative dark HTML banners that repeat the variant descriptions.

**`bb_call_tool` serialization example (text-only `style-gallery`)**
```json
{
  "kind": "style-gallery",
  "title": "Варианты упрощения",
  "variantsJson": "[{\"title\":\"Срезать 2 слоя\",\"desc\":\"Убрать лишние проверки без переписывания ядра\",\"recommended\":true,\"prompt\":\"Покажи план удаления первых двух лишних слоёв без правки кода и дождись моего подтверждения.\"},{\"title\":\"Единый аудит всех слоёв\",\"desc\":\"Сначала полная таблица рисков по всем 5 слоям\",\"prompt\":\"Составь таблицу плюсов и рисков удаления каждого из 5 слоёв без правки кода.\"}]"
}
```

Use `speechText` (2-4 natural spoken sentences in the user's language) only when a quick audio summary button adds clear value.
