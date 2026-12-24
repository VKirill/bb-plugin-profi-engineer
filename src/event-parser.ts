import type { StyleVariant, TermItem } from "./types";

const HINDSIGHT_RE = /<hindsight-memory[\s\S]*?<\/hindsight-memory>/gi;

/**
 * Extracts readable user/assistant turns from real BB thread events
 * (`client/turn/requested` and `item/completed` with `item.type === "agentMessage"`).
 */
export function extractMessagesFromEvents(
  events: readonly unknown[],
  limit: number,
): Array<{ role: "user" | "assistant"; text: string }> {
  const collected: Array<{ role: "user" | "assistant"; text: string }> = [];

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

    let role: "user" | "assistant" | null = null;
    let text = "";

    if (type === "client/turn/requested") {
      if (data.initiator && data.initiator !== "user") continue;
      role = "user";
      if (Array.isArray(data.input)) {
        text = data.input
          .map((part) => {
            if (!part || typeof part !== "object") return "";
            const rec = part as Record<string, unknown>;
            if (typeof rec.text !== "string") return "";
            return rec.text.replace(HINDSIGHT_RE, "").trim();
          })
          .filter(Boolean)
          .join("\n");
      } else if (typeof data.prompt === "string") {
        text = data.prompt.replace(HINDSIGHT_RE, "").trim();
      }
    } else if (type === "item/completed") {
      const item = data.item && typeof data.item === "object" ? (data.item as Record<string, unknown>) : null;
      if (!item || item.type !== "agentMessage") continue;
      role = "assistant";
      if (typeof item.text === "string") text = item.text;
    } else {
      // Legacy fallback shape
      const lower = type.toLowerCase();
      if (lower.includes("user") || data.role === "user") role = "user";
      else if (lower.includes("assistant") || lower.includes("agent") || data.role === "assistant") role = "assistant";
      if (typeof data.text === "string") text = data.text;
      else if (typeof data.content === "string") text = data.content;
    }

    if (!role) continue;
    const cleaned = text.trim();
    if (!cleaned) continue;
    // Keep the most recent 3 messages full enough (up to 6,000 chars) so long replies aren't truncated mid-list.
    const maxLen = collected.length < 3 ? 6000 : 2000;
    collected.push({ role, text: cleaned.slice(0, maxLen) });
    if (collected.length >= limit) break;
  }

  return collected.reverse();
}

/**
 * Parses `variants` / `terms` from either native arrays or JSON strings
 * (`variantsJson` / `termsJson` — required because Antigravity's `bb_call_tool`
 * protobuf bridge nulls nested arrays of objects).
 */
export function resolveVariantsInput(
  variants?: StyleVariant[],
  variantsJson?: string,
): { ok: true; value: StyleVariant[] | undefined } | { ok: false; error: string } {
  if (typeof variantsJson === "string" && variantsJson.trim()) {
    try {
      const parsed = JSON.parse(variantsJson);
      if (!Array.isArray(parsed)) {
        return { ok: false, error: "variantsJson должен быть JSON-массивом объектов." };
      }
      const clean = parsed.filter(
        (v): v is StyleVariant =>
          Boolean(v) &&
          typeof v === "object" &&
          typeof (v as Record<string, unknown>).title === "string" &&
          typeof (v as Record<string, unknown>).desc === "string" &&
          typeof (v as Record<string, unknown>).prompt === "string",
      );
      if (clean.length < 2) {
        return { ok: false, error: "variantsJson должен содержать минимум 2 варианта с полями title, desc, prompt." };
      }
      return { ok: true, value: clean.slice(0, 4) };
    } catch (err) {
      return { ok: false, error: `Некорректный JSON в variantsJson: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (Array.isArray(variants)) {
    const clean = variants.filter((v): v is StyleVariant => Boolean(v) && typeof v === "object");
    return { ok: true, value: clean.length > 0 ? clean.slice(0, 4) : undefined };
  }
  return { ok: true, value: undefined };
}

export function resolveTermsInput(
  terms?: TermItem[],
  termsJson?: string,
): { ok: true; value: TermItem[] | undefined } | { ok: false; error: string } {
  if (typeof termsJson === "string" && termsJson.trim()) {
    try {
      const parsed = JSON.parse(termsJson);
      if (!Array.isArray(parsed)) {
        return { ok: false, error: "termsJson должен быть JSON-массивом объектов." };
      }
      const clean = parsed.filter(
        (t): t is TermItem =>
          Boolean(t) &&
          typeof t === "object" &&
          typeof (t as Record<string, unknown>).name === "string" &&
          typeof (t as Record<string, unknown>).desc === "string",
      );
      return { ok: true, value: clean.slice(0, 10) };
    } catch (err) {
      return { ok: false, error: `Некорректный JSON в termsJson: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (Array.isArray(terms)) {
    const clean = terms.filter((t): t is TermItem => Boolean(t) && typeof t === "object");
    return { ok: true, value: clean.length > 0 ? clean.slice(0, 10) : undefined };
  }
  return { ok: true, value: undefined };
}
