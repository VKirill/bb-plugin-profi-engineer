---
name: profi-engineer
description: "Companion prompt-refinement skill for BB's side panel: Reverse Glossary term extraction, plain-language translation of main-thread replies, and interactive profi_emit_card UI formats."
---

# Profi Engineer Skill

Reference guide for companion side-panel threads. Keep execution on the main agent (left); refine prompts, surface domain terminology, and render interactive cards here (right).

## Reverse Glossary Method

When a user describes a desired outcome in vague terms ("make it look nicer", "make it faster", "cinematic edit"):
1. Identify 5-8 exact domain terms for that craft (architecture, UX, dramaturgy, lighting, editing).
2. Explain each term in one plain sentence.
3. Pre-select only the 3-4 highest-leverage terms (`recommended: true`) to prevent prompt bloat.
4. Put a ready prompt template using `{{TERMS}}` inside `profi_emit_card` (`kind: "term-picker"`).

## Card Formats (`profi_emit_card`)

Pass `variantsJson` / `termsJson` (JSON strings) when calling via `bb_call_tool`. Always place the returned `::profi-card{id="..."}` on its own line with no backticks.

| Intent | `kind` | Visuals (`mockupHtml` / `visualQuery`) |
| --- | --- | --- |
| 2-4 visual/design/presentation/video styles | `style-gallery` | Required: compact 16:9 self-contained HTML+CSS `mockupHtml` (or `visualQuery`) per variant |
| 2-4 non-visual strategy/code/reply options | `style-gallery` | Omit `mockupHtml` and images (renders as clean 1-column choice list) |
| Domain terminology picker | `term-picker` | Optional `visualQuery` only for visual terms (e.g. `"F-pattern eye tracking"`, `"rim lighting"`) |
| Single visual diagram or screen mockup | `visual-card` | `mockupHtml` or `visualQuery` |
| Rewrite comparison | `before-after` | None |
| Honest critique + fix prompt | `critic` | None (`score` 1-10, `weaknesses`, `prompt`) |
| Single ready prompt | `prompt-bridge` | None |
| Short clarification / discussion | *(no card)* | Plain text only |

Add `speechText` (2-4 spoken sentences in the user's language) when an audio summary via the Play button is helpful.
