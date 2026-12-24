import { escapeBoundaryTag } from "../../../../event-parser.ts";
import type { PersonaLens } from "../../../../types.ts";
import type { CompiledRubricResult, DomainMasterySummary } from "../../models/types.ts";

export interface ClassifiedSessionResult {
  role: string;
  domain: string;
  contextSnapshot?: string;
}

export interface IndependentRubricPayload {
  vocabularyFocus: string;
  qualityCriteria: string[];
  redFlags: string[];
  craftTerms: string[];
}

export function normalizeRoleCacheKey(role: string): string {
  return role
    .toLowerCase()
    .replace(/[^a-zа-яё0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * STAGE 1 (Chat-Aware): Reads the conversation ONLY to pick the right profession/domain
 * and summarize the current thread state. NEVER generates craft criteria or red flags.
 */
export function buildClassifierInstructions(): string {
  return [
    "You are a fast topic classifier and thread summarizer.",
    "You have NO tools. Reply with ONLY a valid raw JSON object (no prose, no markdown fences).",
    "Read <conversation_context> and <user_draft>, pick the most fitting specialist profession and broad dictionary shelf, and write a concise 2-3 sentence summary of the current chat state.",
    "Match the user's language (default Russian).",
    "Required JSON shape:",
    "{",
    '  "role": "Exact specialist title for this discipline (2-4 words, e.g. Режиссёр видеомонтажа, Инженер надёжности систем, Прораб отделочных работ)",',
    '  "domain": "Broad domain shelf for dictionary grouping (1-3 words, e.g. Видео и монтаж, Разработка, Архитектура, Ремонт и отделка)",',
    '  "contextSnapshot": "2-3 short lines summarizing what is happening in THIS chat, current state, and the open decision (empty string if no conversation context)"',
    "}",
  ].join("\n");
}

export function buildClassifierPrompt(input: {
  mainThreadSummary?: string;
  mainDraftText?: string;
  existingDomains?: readonly string[];
}): string {
  const blocks: string[] = [];

  if (input.existingDomains && input.existingDomains.length > 0) {
    blocks.push(
      `Existing dictionary shelves (reuse an existing shelf name if it fits): ${input.existingDomains.slice(0, 20).join(", ")}`,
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

/**
 * STAGE 2 (STRICTLY CHAT-BLIND): Receives ONLY { role, domain }—ZERO chat history,
 * ZERO user draft, ZERO project details—making it structurally impossible to leak
 * chat-specific preferences or one-off bugs into professional craft standards.
 */
export function buildRubricInstructions(): string {
  return [
    "You are an independent senior craft standards compiler.",
    "You have NO tools. Reply with ONLY a valid raw JSON object (no prose, no markdown fences).",
    "Never write theatrical role-play ('You are a 10x genius'). Output timeless, universal, industry-standard professional criteria for the given profession—what a seasoned practitioner applies to ANY client or project.",
    "Match the language of the given role title (default Russian).",
    "Required JSON shape:",
    "{",
    '  "vocabularyFocus": "1 concise sentence describing this profession\'s core mental model and timeless standards",',
    '  "qualityCriteria": ["3-4 universal industry criteria of professional quality in this craft (max 12 words each)"],',
    '  "redFlags": ["3-4 classic professional mistakes, structural defects, or anti-patterns in this craft (max 12 words each)"],',
    '  "craftTerms": ["4-6 canonical professional terms that anchor high-quality work in this discipline"]',
    "}",
  ].join("\n");
}

/** Intentionally accepts ONLY role & domain—structural information barrier against chat leakage. */
export function buildRubricPrompt(input: { role: string; domain: string }): string {
  return [
    `Profession: ${escapeBoundaryTag(input.role.trim(), "profession")}`,
    `Domain shelf: ${escapeBoundaryTag(input.domain.trim(), "profession")}`,
    "",
    "Compile the independent, industry-standard professional rubric for this profession.",
    "Return ONLY the raw JSON object now.",
  ].join("\n");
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

function extractJsonObject(rawText: string | null | undefined): Record<string, unknown> | null {
  if (!rawText || !rawText.trim()) return null;
  let cleaned = rawText.trim();

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseClassifierOutput(
  rawText: string | null | undefined,
  fallback?: { role?: string; domain?: string },
): ClassifiedSessionResult | null {
  const obj = extractJsonObject(rawText);
  if (!obj) return null;

  const role =
    (typeof obj.role === "string" && obj.role.trim()) ||
    fallback?.role?.trim() ||
    "";
  if (!role) return null;

  const domain =
    (typeof obj.domain === "string" && obj.domain.trim()) ||
    fallback?.domain?.trim() ||
    role;

  const contextSnapshot =
    typeof obj.contextSnapshot === "string" && obj.contextSnapshot.trim()
      ? obj.contextSnapshot.trim().slice(0, 800)
      : undefined;

  return {
    role,
    domain,
    ...(contextSnapshot ? { contextSnapshot } : {}),
  };
}

export function parseRubricOutput(
  rawText: string | null | undefined,
  fallbackRole?: string,
): IndependentRubricPayload | null {
  const obj = extractJsonObject(rawText);
  if (!obj) return null;

  const qualityCriteria = cleanStringList(obj.qualityCriteria, 4);
  const redFlags = cleanStringList(obj.redFlags, 4);
  const craftTerms = cleanStringList(obj.craftTerms, 6, 80);

  if (qualityCriteria.length === 0 && redFlags.length === 0 && craftTerms.length === 0) {
    return null;
  }

  const vocabularyFocus =
    (typeof obj.vocabularyFocus === "string" && obj.vocabularyFocus.trim()) ||
    (craftTerms.length > 0 ? craftTerms.join(", ") : fallbackRole?.trim() || "");

  return {
    vocabularyFocus,
    qualityCriteria,
    redFlags,
    craftTerms,
  };
}

/** Legacy single-shot parser kept for backwards compatibility with older snapshots/tests. */
export function parseScoutOutput(
  rawText: string | null | undefined,
  fallback?: { role?: string; domain?: string },
): CompiledRubricResult | null {
  const classified = parseClassifierOutput(rawText, fallback);
  if (!classified) return null;
  const rubric = parseRubricOutput(rawText, classified.role);
  return {
    role: classified.role,
    domain: classified.domain,
    vocabularyFocus: rubric?.vocabularyFocus || classified.role,
    qualityCriteria: rubric?.qualityCriteria ?? [],
    redFlags: rubric?.redFlags ?? [],
    craftTerms: rubric?.craftTerms ?? [],
    ...(classified.contextSnapshot ? { contextSnapshot: classified.contextSnapshot } : {}),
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
