import type { CardGlossaryEntry, ProfiCardKind, ProfiCardProposal, StyleVariant, TermItem } from "./types";

const HINDSIGHT_RE = /<hindsight-memory[\s\S]*?<\/hindsight-memory>/gi;

export interface ExtractedMessage {
  role: "user" | "assistant" | "agent_initiator";
  text: string;
  replyEventId?: string;
}

/**
 * Escapes closing XML/HTML tags matching `tagName` (including optional whitespace/newlines
 * inside `</ tagName >`) so untrusted thread text / drafts cannot break out of data boundaries.
 */
export function escapeBoundaryTag(text: string, tagName: string): string {
  const re = new RegExp(`</\\s*(${tagName})\\s*>`, "gi");
  return text.replace(re, "<\\/$1>");
}

/**
 * Extracts readable user/assistant turns from real BB thread events
 * (`client/turn/requested` and `item/completed` with `item.type === "agentMessage"`).
 * Preserves agent-initiated prompts and flags non-text attachments instead of dropping them.
 */
export function extractMessagesFromEvents(
  events: readonly unknown[],
  limit: number,
): ExtractedMessage[] {
  const collected: ExtractedMessage[] = [];

  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const ev = raw as Record<string, unknown>;
    const type = String(ev.type ?? ev.kind ?? "");
    const data = (
      ev.data && typeof ev.data === "object"
        ? ev.data
        : ev.payload && typeof ev.payload === "object"
          ? ev.payload
          : ev
    ) as Record<string, unknown>;

    let role: ExtractedMessage["role"] | null = null;
    let text = "";
    let replyEventId: string | undefined;

    if (type === "client/turn/requested") {
      role = data.initiator && data.initiator !== "user" ? "agent_initiator" : "user";
      if (Array.isArray(data.input)) {
        const parts: string[] = [];
        let attachmentCount = 0;
        for (const part of data.input) {
          if (!part || typeof part !== "object") continue;
          const rec = part as Record<string, unknown>;
          if (rec.visibility === "agent-only") continue;
          if (typeof rec.text === "string") {
            const clean = rec.text.replace(HINDSIGHT_RE, "").trim();
            if (clean) parts.push(clean);
          } else {
            attachmentCount += 1;
          }
        }
        if (attachmentCount > 0) {
          parts.push(attachmentCount === 1 ? "[attachment omitted]" : `[${attachmentCount} attachments omitted]`);
        }
        text = parts.join("\n");
      } else if (typeof data.prompt === "string") {
        text = data.prompt.replace(HINDSIGHT_RE, "").trim();
      }
    } else if (type === "item/completed") {
      const item = data.item && typeof data.item === "object" ? (data.item as Record<string, unknown>) : null;
      if (!item || item.type !== "agentMessage") continue;
      role = "assistant";
      if (typeof item.text === "string") text = item.text;
      const rawSeq = ev.seq ?? ev.sequence;
      if (typeof rawSeq === "number" || (typeof rawSeq === "string" && rawSeq.trim())) {
        replyEventId = `seq:${rawSeq}`;
      } else if (typeof item.id === "string" && item.id.trim()) {
        replyEventId = `item:${item.id}`;
      }
    } else {
      const lower = type.toLowerCase();
      if (lower.includes("user") || data.role === "user") role = "user";
      else if (lower.includes("assistant") || lower.includes("agent") || data.role === "assistant") role = "assistant";
      if (typeof data.text === "string") text = data.text;
      else if (typeof data.content === "string") text = data.content;
    }

    if (!role) continue;
    const cleaned = text.trim();
    if (!cleaned) continue;
    collected.push({ role, text: cleaned, ...(replyEventId ? { replyEventId } : {}) });
    if (collected.length >= limit) break;
  }

  return collected.reverse();
}

function validateVariantList(rawList: unknown[]): { ok: true; value: StyleVariant[] } | { ok: false; error: string } {
  const out: StyleVariant[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object") {
      return {
        ok: false,
        error: `variants[${i}] is null or not an object (when calling via bb_call_tool, pass variantsJson as a JSON string instead of variants).`,
      };
    }
    const v = item as Record<string, unknown>;
    const title = typeof v.title === "string" ? v.title.trim() : "";
    const desc = typeof v.desc === "string" ? v.desc.trim() : "";
    const prompt = typeof v.prompt === "string" ? v.prompt.trim() : "";
    if (!title) return { ok: false, error: `variants[${i}].title is required and must be non-empty.` };
    if (!desc) return { ok: false, error: `variants[${i}].desc is required and must be non-empty.` };
    if (!prompt) return { ok: false, error: `variants[${i}].prompt is required and must be non-empty.` };
    out.push({
      title,
      desc,
      prompt,
      tag: typeof v.tag === "string" && v.tag.trim() ? v.tag.trim() : undefined,
      recommended: typeof v.recommended === "boolean" ? v.recommended : undefined,
      mockupHtml: typeof v.mockupHtml === "string" && v.mockupHtml.trim() ? v.mockupHtml : undefined,
      visualQuery: typeof v.visualQuery === "string" && v.visualQuery.trim() ? v.visualQuery.trim() : undefined,
    });
  }
  return { ok: true, value: out };
}

function validateTermList(rawList: unknown[]): { ok: true; value: TermItem[] } | { ok: false; error: string } {
  const out: TermItem[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object") {
      return {
        ok: false,
        error: `terms[${i}] is null or not an object (when calling via bb_call_tool, pass termsJson as a JSON string instead of terms).`,
      };
    }
    const t = item as Record<string, unknown>;
    const name = typeof t.name === "string" ? t.name.trim() : "";
    const desc = typeof t.desc === "string" ? t.desc.trim() : "";
    if (!name) return { ok: false, error: `terms[${i}].name is required and must be non-empty.` };
    if (!desc) return { ok: false, error: `terms[${i}].desc is required and must be non-empty.` };
    out.push({
      name,
      desc,
      en: typeof t.en === "string" && t.en.trim() ? t.en.trim() : undefined,
      recommended: typeof t.recommended === "boolean" ? t.recommended : undefined,
      mockupHtml: typeof t.mockupHtml === "string" && t.mockupHtml.trim() ? t.mockupHtml : undefined,
      visualQuery: typeof t.visualQuery === "string" && t.visualQuery.trim() ? t.visualQuery.trim() : undefined,
    });
  }
  return { ok: true, value: out };
}

/**
 * Parses `variants` / `terms` from either native arrays or JSON strings
 * (`variantsJson` / `termsJson` — required because Antigravity's `bb_call_tool`
 * protobuf bridge nulls nested arrays of objects). Never silently drops malformed items.
 */
export function resolveVariantsInput(
  variants?: unknown[] | null,
  variantsJson?: string | null,
): { ok: true; value: StyleVariant[] | undefined } | { ok: false; error: string } {
  if (typeof variantsJson === "string" && variantsJson.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(variantsJson);
    } catch (err) {
      return { ok: false, error: `Invalid JSON in variantsJson: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, error: "variantsJson must be a JSON array of objects." };
    }
    return validateVariantList(parsed);
  }
  if (Array.isArray(variants)) {
    return validateVariantList(variants);
  }
  return { ok: true, value: undefined };
}

export function resolveTermsInput(
  terms?: unknown[] | null,
  termsJson?: string | null,
): { ok: true; value: TermItem[] | undefined } | { ok: false; error: string } {
  if (typeof termsJson === "string" && termsJson.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(termsJson);
    } catch (err) {
      return { ok: false, error: `Invalid JSON in termsJson: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, error: "termsJson must be a JSON array of objects." };
    }
    return validateTermList(parsed);
  }
  if (Array.isArray(terms)) {
    return validateTermList(terms);
  }
  return { ok: true, value: undefined };
}

function validateGlossaryList(rawList: unknown[]): { ok: true; value: CardGlossaryEntry[] } | { ok: false; error: string } {
  const out: CardGlossaryEntry[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object") {
      return {
        ok: false,
        error: `glossary[${i}] is null or not an object (via bb_call_tool, pass glossaryJson as a JSON string).`,
      };
    }
    const g = item as Record<string, unknown>;
    const term = typeof g.term === "string" ? g.term.trim() : typeof g.name === "string" ? g.name.trim() : "";
    const meaning =
      typeof g.meaning === "string"
        ? g.meaning.trim()
        : typeof g.desc === "string"
          ? g.desc.trim()
          : "";
    if (!term) return { ok: false, error: `glossary[${i}].term is required and must be non-empty.` };
    if (!meaning) return { ok: false, error: `glossary[${i}].meaning is required and must be non-empty.` };
    const action = typeof g.action === "string" && g.action.trim() ? g.action.trim() : undefined;
    const en = typeof g.en === "string" && g.en.trim() ? g.en.trim() : undefined;
    out.push({ term, en, meaning, action });
  }
  return { ok: true, value: out };
}

export function resolveGlossaryInput(
  glossary?: unknown[] | null,
  glossaryJson?: string | null,
): { ok: true; value: CardGlossaryEntry[] | undefined } | { ok: false; error: string } {
  if (typeof glossaryJson === "string" && glossaryJson.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(glossaryJson);
    } catch (err) {
      return { ok: false, error: `Invalid JSON in glossaryJson: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, error: "glossaryJson must be a JSON array of objects." };
    }
    return validateGlossaryList(parsed);
  }
  if (Array.isArray(glossary)) {
    return validateGlossaryList(glossary);
  }
  return { ok: true, value: undefined };
}

export interface NormalizedCardInput {
  kind: ProfiCardKind;
  title: string;
  subtitle?: string;
  variants?: StyleVariant[];
  terms?: TermItem[];
  prompt?: string;
  before?: string;
  after?: string;
  visualQuery?: string;
  mockupHtml?: string;
  score?: number;
  weaknesses?: string[];
  proposal?: ProfiCardProposal;
  speechText?: string;
}

/**
 * Enforces per-kind required fields before saving a card so models never receive
 * "Card created" for a broken or empty card.
 */
export function validateCardByKind(
  input: NormalizedCardInput,
): { ok: true; value: NormalizedCardInput } | { ok: false; error: string } {
  const title = input.title.trim();
  if (!title) return { ok: false, error: "title is required and must be non-empty." };

  const prompt = input.prompt?.trim() || undefined;
  const before = input.before?.trim() || undefined;
  const after = input.after?.trim() || undefined;
  const mockupHtml = input.mockupHtml?.trim() || undefined;
  const visualQuery = input.visualQuery?.trim() || undefined;
  const weaknesses = input.weaknesses?.map((w) => w.trim()).filter(Boolean);

  switch (input.kind) {
    case "style-gallery": {
      if (!input.variants || input.variants.length < 2) {
        return {
          ok: false,
          error: "style-gallery requires 2-4 variants (each with title, desc, prompt). Pass variantsJson when using bb_call_tool.",
        };
      }
      if (input.variants.length > 4) {
        return {
          ok: false,
          error: `style-gallery accepts at most 4 variants (got ${input.variants.length}). Keep the top 2-4 choices.`,
        };
      }
      break;
    }
    case "term-picker": {
      if (!input.terms || input.terms.length < 2) {
        return {
          ok: false,
          error: "term-picker requires 2-10 terms (3-6 recommended by default, each with name, desc, recommended: true/false). Pass termsJson when using bb_call_tool.",
        };
      }
      if (input.terms.length > 10) {
        return {
          ok: false,
          error: `term-picker accepts at most 10 terms (got ${input.terms.length}). Keep 3-6 focused terms by default.`,
        };
      }
      if (!input.terms.some((t) => t.recommended === true)) {
        return {
          ok: false,
          error: "term-picker requires at least 1 term with recommended: true (and explicit false on the rest) so {{TERMS}} is pre-populated.",
        };
      }
      if (!prompt) {
        return {
          ok: false,
          error: "term-picker requires a non-empty prompt template containing {{TERMS}}.",
        };
      }
      if (!prompt.includes("{{TERMS}}")) {
        return {
          ok: false,
          error: "term-picker prompt must include the {{TERMS}} placeholder so checked terms substitute into the final prompt.",
        };
      }
      break;
    }
    case "prompt-bridge": {
      if (!prompt) {
        return { ok: false, error: "prompt-bridge requires a non-empty prompt field." };
      }
      break;
    }
    case "before-after": {
      if (!before) return { ok: false, error: "before-after requires a non-empty before field." };
      if (!after) return { ok: false, error: "before-after requires a non-empty after field." };
      break;
    }
    case "critic": {
      if (typeof input.score !== "number" || input.score < 1 || input.score > 10) {
        return { ok: false, error: "critic requires score (number from 1 to 10)." };
      }
      if (!weaknesses || weaknesses.length < 1) {
        return { ok: false, error: "critic requires at least 1 item in weaknesses." };
      }
      if (!prompt) {
        return { ok: false, error: "critic requires a non-empty prompt with the fix instructions." };
      }
      break;
    }
    case "visual-card": {
      if (!mockupHtml && !visualQuery) {
        return { ok: false, error: "visual-card requires either mockupHtml or visualQuery." };
      }
      break;
    }
    case "route-proposal": {
      if (!input.proposal) {
        return { ok: false, error: "route-proposal requires a proposal payload." };
      }
      if (
        !input.proposal.proposalId?.trim() ||
        !input.proposal.scopeKey?.trim() ||
        !input.proposal.reason?.trim()
      ) {
        return {
          ok: false,
          error: "route-proposal requires non-empty proposalId, scopeKey, and reason.",
        };
      }
      break;
    }
  }

  return {
    ok: true,
    value: {
      ...input,
      title,
      prompt: input.kind === "before-after" ? (prompt ?? after) : prompt,
      before,
      after,
      mockupHtml,
      visualQuery,
      weaknesses: weaknesses && weaknesses.length > 0 ? weaknesses : undefined,
    },
  };
}
