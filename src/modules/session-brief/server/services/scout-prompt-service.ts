import { escapeBoundaryTag } from "../../../../event-parser.ts";
import type { PersonaLens } from "../../../../types.ts";
import type { CompiledRubricResult, DomainMasterySummary } from "../../models/types.ts";

/**
 * Minimal, zero-tool system instruction for the fast Pre-Flight Scout worker (e.g. Gemini 4 Hydrogen).
 * Produces an operational decision rubric (quality criteria, red flags, craft terms, context snapshot)
 * instead of theatrical role-play fluff (which empirical 2024-2026 research shows hurts accuracy).
 */
export function buildScoutInstructions(): string {
  return [
    "You are a fast context compiler building an independent, industry-standard professional rubric for a specialist companion.",
    "You have NO tools. Reply with ONLY a valid raw JSON object (no prose, no markdown fences).",
    "Never write theatrical role-play ('You are a 10x genius'). Output concrete, measurable craft standards instead.",
    "CRITICAL SEPARATION OF LAYERS:",
    "- Use <conversation_context> and <user_draft> ONLY to (1) choose the right profession/domain and (2) write contextSnapshot.",
    "- Write vocabularyFocus, qualityCriteria, redFlags, and craftTerms STRICTLY as independent, universal industry standards of that profession—what a seasoned specialist brings to ANY client before hearing chat preferences. Do NOT copy or echo chat-specific numbers, user preferences, or one-off thread agreements into qualityCriteria or redFlags (those belong ONLY in contextSnapshot).",
    "Match the user's language in <conversation_context> or <requested_role> (default Russian).",
    "Required JSON shape:",
    '{',
    '  "role": "Exact specialist title for this discipline (2-4 words, e.g. Режиссёр видеомонтажа, Архитектор систем, Прораб отделочных работ)",',
    '  "domain": "Broad domain shelf for dictionary grouping (1-3 words, e.g. Видео и монтаж, Архитектура, Ремонт и отделка)",',
    '  "vocabularyFocus": "1 concise sentence describing this profession\'s independent craft standards and mental model",',
    '  "qualityCriteria": ["3-4 universal industry criteria of professional quality in this craft (NOT chat-specific rules, max 12 words each)"],',
    '  "redFlags": ["3-4 classic professional mistakes, anti-patterns, or defects in this craft (NOT chat quotes, max 12 words each)"],',
    '  "craftTerms": ["4-6 canonical craft terms that anchor high-quality work in this profession"],',
    '  "contextSnapshot": "Optional 2-3 short lines summarizing current facts, user preferences, and open decision in THIS specific chat (omit or empty string if no conversation context)"',
    '}',
  ].join("\n");
}

export function buildScoutPrompt(input: {
  mainThreadSummary?: string;
  mainDraftText?: string;
  requestedRole?: string;
  requestedDomain?: string;
  userProfile?: string;
  existingDomains?: readonly string[];
}): string {
  const blocks: string[] = [];

  if (input.requestedRole?.trim()) {
    blocks.push(
      `Pinned specialist role requested by user: ${escapeBoundaryTag(input.requestedRole.trim(), "requested_role")}` +
        (input.requestedDomain?.trim()
          ? ` | Preferred domain shelf: ${escapeBoundaryTag(input.requestedDomain.trim(), "requested_role")}`
          : "") +
        "\nPreserve this exact role title and build its operational qualityCriteria, redFlags, craftTerms, and vocabularyFocus.",
    );
  }

  if (input.existingDomains && input.existingDomains.length > 0) {
    blocks.push(
      `Existing dictionary shelves (reuse an existing shelf name if it fits): ${input.existingDomains.slice(0, 20).join(", ")}`,
    );
  }

  if (input.userProfile?.trim()) {
    blocks.push(
      `<user_profile>\n${escapeBoundaryTag(input.userProfile.trim().slice(0, 600), "user_profile")}\n</user_profile>`,
    );
  }

  if (input.mainThreadSummary?.trim()) {
    blocks.push(
      `<conversation_context>\n${escapeBoundaryTag(input.mainThreadSummary.trim().slice(0, 5000), "conversation_context")}\n</conversation_context>`,
    );
  }

  if (input.mainDraftText?.trim()) {
    blocks.push(
      `<user_draft>\n${escapeBoundaryTag(input.mainDraftText.trim().slice(0, 1500), "user_draft")}\n</user_draft>`,
    );
  }

  blocks.push("Return ONLY the raw JSON object now.");
  return blocks.join("\n\n");
}

function cleanStringList(raw: unknown, maxItems: number, maxLen = 140): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.replace(/\s+/g, " ").trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Robustly parses the JSON object returned by the fast Pre-Flight Scout worker. */
export function parseScoutOutput(
  rawText: string | null | undefined,
  fallback?: { role?: string; domain?: string },
): CompiledRubricResult | null {
  if (!rawText || !rawText.trim()) return null;
  let cleaned = rawText.trim();

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const role =
    (typeof obj.role === "string" && obj.role.trim()) ||
    fallback?.role?.trim() ||
    "";
  if (!role) return null;

  const domain =
    (typeof obj.domain === "string" && obj.domain.trim()) ||
    fallback?.domain?.trim() ||
    role;

  const qualityCriteria = cleanStringList(obj.qualityCriteria, 4);
  const redFlags = cleanStringList(obj.redFlags, 4);
  const craftTerms = cleanStringList(obj.craftTerms, 6, 80);

  const vocabularyFocus =
    (typeof obj.vocabularyFocus === "string" && obj.vocabularyFocus.trim()) ||
    (craftTerms.length > 0 ? craftTerms.join(", ") : role);

  const contextSnapshot =
    typeof obj.contextSnapshot === "string" && obj.contextSnapshot.trim()
      ? obj.contextSnapshot.trim().slice(0, 800)
      : undefined;

  return {
    role,
    domain,
    vocabularyFocus,
    qualityCriteria,
    redFlags,
    craftTerms,
    ...(contextSnapshot ? { contextSnapshot } : {}),
  };
}

/**
 * Formats the dynamic tail blocks (<user_profile>, <domain_mastery>, <active_persona>)
 * appended AFTER the static cached prompt prefix. Keeps token count lean (~250-400 tokens).
 */
export function formatDynamicContextTail(input: {
  userProfile?: string | null;
  mastery?: DomainMasterySummary | null;
  persona?: PersonaLens | null;
}): string {
  const sections: string[] = [];

  if (input.userProfile?.trim()) {
    sections.push(
      `<user_profile>\n${escapeBoundaryTag(input.userProfile.trim().slice(0, 600), "user_profile")}\n</user_profile>`,
    );
  }

  if (input.mastery) {
    const m = input.mastery;
    const lines = [
      `Domain: ${escapeBoundaryTag(m.domain, "domain_mastery")} | Level: ${m.level} (${m.levelLabel}) | Terms: ${m.totalTerms}, mastered: ${m.masteredCount}`,
      `Guidance: ${m.guidance}`,
    ];
    if (m.knownTerms.length > 0) {
      lines.push(`Already known (skip basic explanations): ${escapeBoundaryTag(m.knownTerms.join(", "), "domain_mastery")}`);
    }
    if (m.learningTerms.length > 0) {
      lines.push(`Currently learning (explain simply when used): ${escapeBoundaryTag(m.learningTerms.join(", "), "domain_mastery")}`);
    }
    sections.push(`<domain_mastery>\n${lines.join("\n")}\n</domain_mastery>`);
  }

  if (input.persona?.role) {
    const p = input.persona;
    const lines = [
      `Role: ${escapeBoundaryTag(p.role, "active_persona")}`,
      `Domain: ${escapeBoundaryTag(p.domain || p.role, "active_persona")}`,
      `Vocabulary focus: ${escapeBoundaryTag(p.vocabularyFocus || p.role, "active_persona")}`,
    ];
    if (p.qualityCriteria && p.qualityCriteria.length > 0) {
      lines.push(
        `Quality criteria:\n${p.qualityCriteria.map((c) => `- ${escapeBoundaryTag(c, "active_persona")}`).join("\n")}`,
      );
    }
    if (p.redFlags && p.redFlags.length > 0) {
      lines.push(
        `Red flags to catch:\n${p.redFlags.map((r) => `- ${escapeBoundaryTag(r, "active_persona")}`).join("\n")}`,
      );
    }
    if (p.craftTerms && p.craftTerms.length > 0) {
      lines.push(`Anchor craft terms: ${escapeBoundaryTag(p.craftTerms.join(", "), "active_persona")}`);
    }
    if (p.contextSnapshot) {
      lines.push(
        `Pre-warmed left-thread snapshot (reference data, re-read with profi_read_main_thread if user says something changed):\n${escapeBoundaryTag(p.contextSnapshot, "active_persona")}`,
      );
    }
    sections.push(`<active_persona mode="${p.mode}">\n${lines.join("\n")}\n</active_persona>`);
  }

  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}
