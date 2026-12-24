import { escapeBoundaryTag } from "./event-parser.ts";
import type {
  CardGlossaryEntry,
  ProfiCardPayload,
  StoredGlossaryItem,
} from "./types.ts";

export interface ExtractedGlossaryCandidate {
  existingId: string | null;
  term: string;
  en?: string;
  meaning?: string;
  action?: string;
  domain?: string;
}

export interface PartitionedGlossaryResult {
  /** Genuinely new terms not yet present in ANY domain of the user's personal dictionary. */
  newEntries: Array<CardGlossaryEntry & { domain?: string }>;
  /** Already-known terms found in the card (deduplicated across all domains, rendered BELOW new terms). */
  repeatEntries: Array<CardGlossaryEntry & { existingId: string; domain: string }>;
}

/**
 * Normalizes a term/alias key for cross-domain deduplication:
 * lowercase, collapses hyphens/underscores/punctuation/spaces so "Force-Push",
 * "force_push", and "force push" resolve to the same canonical key.
 */
export function normalizeTermKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[«»"'`()[\]{}]/g, " ")
    .replace(/[-_—–/\\.,:;!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts normalized lookup keys from a term and its optional English/abbreviation counterpart.
 * E.g. term="Запрос на слияние (PR)", en="Pull Request (PR)" ->
 * ["запрос на слияние pr", "запрос на слияние", "pr", "pull request pr", "pull request"]
 */
export function extractTermKeys(term: string, en?: string): string[] {
  const keys = new Set<string>();
  const addPieces = (raw?: string) => {
    if (!raw || !raw.trim()) return;
    const full = normalizeTermKey(raw);
    if (full) keys.add(full);

    // Extract text inside parentheses as standalone alias (e.g. "Pull Request (PR)" -> "pr")
    const parenRe = /\(([^()]{2,40})\)/g;
    let m: RegExpExecArray | null;
    while ((m = parenRe.exec(raw)) !== null) {
      const inner = normalizeTermKey(m[1]);
      if (inner) keys.add(inner);
    }

    // Also add text outside parentheses (e.g. "Pull Request (PR)" -> "pull request")
    const outside = normalizeTermKey(raw.replace(/\([^()]*\)/g, " "));
    if (outside) keys.add(outside);
  };

  addPieces(term);
  addPieces(en);
  return [...keys];
}

/**
 * Deterministically partitions incoming glossary candidates against the full cross-domain
 * personal dictionary so:
 * 1) No term is ever duplicated across domains (matched by existingId, normalized term, en, or alias).
 * 2) Genuinely new terms go into `newEntries` (rendered FIRST & saved to personal dictionary).
 * 3) Already-known terms go into `repeatEntries` (rendered BELOW new terms for reinforcement only).
 */
export function classifyAndPartitionGlossary(
  incoming: readonly (ExtractedGlossaryCandidate | CardGlossaryEntry)[],
  existingGlossary: readonly StoredGlossaryItem[],
): PartitionedGlossaryResult {
  const byId = new Map<string, StoredGlossaryItem>();
  const byKey = new Map<string, StoredGlossaryItem>();

  for (const item of existingGlossary) {
    byId.set(item.id, item);
    for (const k of extractTermKeys(item.term, item.en)) {
      if (!byKey.has(k)) byKey.set(k, item);
    }
  }

  const newEntries: Array<CardGlossaryEntry & { domain?: string }> = [];
  const repeatEntries: Array<CardGlossaryEntry & { existingId: string; domain: string }> = [];
  const seenNewKeys = new Set<string>();
  const seenRepeatIds = new Set<string>();

  for (const raw of incoming) {
    const term = typeof raw.term === "string" ? raw.term.trim() : "";
    const en = typeof raw.en === "string" && raw.en.trim() ? raw.en.trim() : undefined;
    const existingId = "existingId" in raw && typeof raw.existingId === "string" && raw.existingId.trim()
      ? raw.existingId.trim()
      : null;

    if (!term && !existingId) continue;

    // 1. Try matching an existing item across ALL domains (by ID first, then by normalized key/alias)
    let matched: StoredGlossaryItem | undefined = existingId ? byId.get(existingId) : undefined;
    if (!matched) {
      const candidateKeys = extractTermKeys(term, en);
      for (const k of candidateKeys) {
        const hit = byKey.get(k);
        if (hit) {
          matched = hit;
          break;
        }
      }
    }

    if (matched) {
      if (!seenRepeatIds.has(matched.id)) {
        seenRepeatIds.add(matched.id);
        repeatEntries.push({
          existingId: matched.id,
          term: matched.term,
          en: matched.en,
          meaning: matched.meaning,
          action: matched.action,
          domain: matched.domain,
        });
      }
      continue;
    }

    // 2. Genuinely new term — require a non-empty meaning and deduplicate within this batch
    const meaning = typeof raw.meaning === "string" ? raw.meaning.trim() : "";
    if (!term || !meaning) continue;
    const candidateKeys = extractTermKeys(term, en);
    if (candidateKeys.some((k) => seenNewKeys.has(k))) continue;
    for (const k of candidateKeys) seenNewKeys.add(k);

    const action = typeof raw.action === "string" && raw.action.trim() ? raw.action.trim() : undefined;
    const domain =
      "domain" in raw && typeof raw.domain === "string" && raw.domain.trim()
        ? raw.domain.trim()
        : undefined;

    newEntries.push({
      term,
      ...(en ? { en } : {}),
      meaning,
      ...(action ? { action } : {}),
      ...(domain ? { domain } : {}),
    });
  }

  return { newEntries, repeatEntries };
}

/** Collects all human-readable text from a card so the fast glossary worker misses zero jargon. */
export function buildCardTextForExtraction(card: ProfiCardPayload): string {
  const parts: string[] = [];
  if (card.title) parts.push(`Title: ${card.title}`);
  if (card.subtitle) parts.push(`Subtitle: ${card.subtitle}`);
  if (card.before) parts.push(`Before:\n${card.before}`);
  if (card.after) parts.push(`After:\n${card.after}`);
  if (card.prompt) parts.push(`Prompt:\n${card.prompt}`);
  if (card.variants && card.variants.length > 0) {
    parts.push(
      "Variants:\n" +
        card.variants
          .map((v, i) => `${i + 1}. ${v.title}: ${v.desc}\nPrompt: ${v.prompt}`)
          .join("\n\n"),
    );
  }
  if (card.terms && card.terms.length > 0) {
    parts.push(
      "Terms:\n" +
        card.terms.map((t) => `- ${t.name}${t.en ? ` (${t.en})` : ""}: ${t.desc}`).join("\n"),
    );
  }
  if (card.weaknesses && card.weaknesses.length > 0) {
    parts.push("Weaknesses:\n" + card.weaknesses.map((w) => `- ${w}`).join("\n"));
  }
  return parts.join("\n\n").slice(0, 8000);
}

export function buildGlossaryWorkerInstructions(): string {
  return [
    "You are an ultra-fast terminology auditor for a non-programmer user.",
    "You have NO tools. Do not run commands, do not apologize, do not add explanations.",
    "Reply with ONLY a valid raw JSON array (no markdown prose, no backticks).",
    "Extract EVERY specific craft term, professional concept, English jargon phrase, or abbreviation in <card_text> that a non-specialist might not know (e.g. force push, PR, Pull Request, default branch, Structured Modules, migration, staging, subsurface scattering, обмазочная гидроизоляция).",
    "Skip trivial everyday words and plain filenames/repo names.",
    "Cross-check EVERY extracted term against <existing_glossary> across ALL domains (including abbreviations and Russian/English equivalents like PR <-> Pull Request).",
    '- If it ALREADY exists in <existing_glossary> (even in another domain), emit ONLY: {"existingId":"<id>","term":"<term>"}',
    '- If it is genuinely NEW (not in <existing_glossary> in any domain), emit: {"existingId":null,"term":"<term in user language>","en":"<optional English/craft counterpart>","meaning":"<1 short plain sentence: universal meaning>","action":"<1 short phrase: general effect or when to use it>","domain":"<broad domain shelf>"}',
    "CRITICAL: Keep every meaning and action UNIVERSAL to the craft/discipline—NEVER tie a general term to a specific plugin, repo, slash command, or one-off tool from this chat (e.g. define 'Initialization' as preparing any project/system for first use, NOT 'AI Factory runs /aif').",
    "Match the user's language in <card_text> (usually Russian). Return [] if no specific craft terms appear.",
  ].join("\n");
}

export function buildGlossaryWorkerPrompt(input: {
  cardText: string;
  existingGlossary: readonly StoredGlossaryItem[];
  role?: string;
  domain?: string;
}): string {
  const catalogLines = input.existingGlossary
    .slice(0, 300)
    .map(
      (item) =>
        `- [${item.id}] ${item.term}${item.en ? ` (${item.en})` : ""} {${item.domain}}`,
    )
    .join("\n");

  const safeCard = escapeBoundaryTag(input.cardText, "card_text");
  const safeCatalog = escapeBoundaryTag(catalogLines || "(empty)", "existing_glossary");

  return [
    `Active role: ${input.role || "auto"} | Default domain shelf: ${input.domain || "Общее"}`,
    "",
    "<existing_glossary>",
    safeCatalog,
    "</existing_glossary>",
    "",
    "<card_text>",
    safeCard,
    "</card_text>",
    "",
    "Return ONLY the raw JSON array now.",
  ].join("\n");
}

/** Robustly parses the JSON array from a fast model's reply (handles optional ```json fences). */
export function parseGlossaryWorkerOutput(rawText: string | null | undefined): ExtractedGlossaryCandidate[] {
  if (!rawText || !rawText.trim()) return [];
  let cleaned = rawText.trim();

  // Strip fenced code block if present
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  // Locate outermost JSON array
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  const slice = cleaned.slice(start, end + 1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: ExtractedGlossaryCandidate[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const existingId =
      typeof obj.existingId === "string" && obj.existingId.trim() ? obj.existingId.trim() : null;
    const term =
      typeof obj.term === "string"
        ? obj.term.trim()
        : typeof obj.name === "string"
          ? obj.name.trim()
          : "";
    const en = typeof obj.en === "string" && obj.en.trim() ? obj.en.trim() : undefined;
    const meaning =
      typeof obj.meaning === "string" && obj.meaning.trim()
        ? obj.meaning.trim()
        : typeof obj.desc === "string" && obj.desc.trim()
          ? obj.desc.trim()
          : undefined;
    const action =
      typeof obj.action === "string" && obj.action.trim() ? obj.action.trim() : undefined;
    const domain =
      typeof obj.domain === "string" && obj.domain.trim() ? obj.domain.trim() : undefined;

    if (!existingId && (!term || !meaning)) continue;
    out.push({ existingId, term, en, meaning, action, domain });
  }
  return out;
}
