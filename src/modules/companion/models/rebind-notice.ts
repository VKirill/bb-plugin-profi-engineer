import { escapeBoundaryTag } from "../../../event-parser.ts";
import type { RebindNoticeMetadata } from "./types.ts";

export interface BuildAgentRebindNoticeParams {
  toScopeKey: string;
  toMainThreadId: string | null;
  toMainTitle?: string | null;
  locale?: "en" | "ru";
}

function describeTarget(
  toMainThreadId: string | null,
  toMainTitle: string | null | undefined,
  locale: "en" | "ru",
): string {
  const cleanTitle = toMainTitle?.replace(/\s+/g, " ").trim();
  if (!toMainThreadId) {
    return locale === "ru" ? "экран «Новый тред»" : "New Thread screen";
  }
  if (cleanTitle) {
    return `"${cleanTitle}" (${toMainThreadId})`;
  }
  return toMainThreadId;
}

export function buildAgentRebindNoticeMessage(params: BuildAgentRebindNoticeParams): string {
  const locale = params.locale === "en" ? "en" : "ru";
  const target = describeTarget(params.toMainThreadId, params.toMainTitle, locale);

  if (locale === "en") {
    return [
      `[System notice: Companion rebound to ${target} (scope: ${params.toScopeKey})]`,
      "- Keep your own conversation memory from this Profi thread.",
      "- Do NOT read or rely on the previous left thread's state.",
      "- Use `profi_read_main_thread` only when needed for the NEW left thread.",
      "- Do NOT call tools or emit cards in response to this notice — reply with at most one short confirmation line in English.",
    ].join("\n");
  }

  return [
    `[Системное уведомление: чат Профи перепривязан к ${target} (scope: ${params.toScopeKey})]`,
    "- Сохрани собственную память диалога из этого треда Профи.",
    "- НЕ читай и НЕ опирайся на состояние предыдущего левого треда.",
    "- Вызывай `profi_read_main_thread` только при необходимости для НОВОГО левого треда.",
    "- НЕ вызывай инструменты и НЕ отправляй карточки в ответ на это уведомление — ответь максимум одной короткой строкой подтверждения на русском.",
  ].join("\n");
}

export function formatRebindPromptBlock(
  notice: RebindNoticeMetadata | null | undefined,
): string {
  if (!notice) return "";

  const safeTitle = notice.toMainTitle
    ? escapeBoundaryTag(notice.toMainTitle.replace(/\s+/g, " ").trim(), "rebind_notice")
    : "";
  const safeToScope = escapeBoundaryTag(notice.toScopeKey, "rebind_notice");
  const safeToThread = notice.toMainThreadId
    ? escapeBoundaryTag(notice.toMainThreadId, "rebind_notice")
    : "new-thread";

  const targetLine = safeTitle
    ? `New left context: "${safeTitle}" (${safeToThread}, scope ${safeToScope}).`
    : `New left context: ${safeToThread} (scope ${safeToScope}).`;

  return [
    "<rebind_notice>",
    targetLine,
    "This Profi thread was moved from another left chat. Keep your own Profi dialogue memory, do not rely on the previous left thread, and use `profi_read_main_thread` only for the new left context when needed.",
    "</rebind_notice>",
  ].join("\n");
}
