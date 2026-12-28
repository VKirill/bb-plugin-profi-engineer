import {
  DEFAULT_WATCH_MANDATE_MAX_MESSAGES,
  MAX_WATCH_MANDATE_MAX_MESSAGES,
  MIN_WATCH_MANDATE_MAX_MESSAGES,
} from "../../../types.ts";
import {
  MAX_WATCH_MANDATE_RECENT_QUEUE_IDS,
  MAX_WATCH_MANDATE_SENT_SEQUENCES,
  type WatchMandatePauseReason,
  type WatchMandateState,
  type WatchMandateStatus,
  type WatchMandateStopReason,
  type WatchMandateSummary,
} from "./types.ts";

export const WATCH_MANDATE_SIGNATURE_RU = "[Профи · по поручению владельца]";
export const WATCH_MANDATE_SIGNATURE_EN = "[Profi · on owner's behalf]";

const VALID_STATUSES = new Set<WatchMandateStatus>(["active", "paused", "completed", "stopped"]);
const VALID_PAUSE_REASONS = new Set<WatchMandatePauseReason>([
  "owner_intervened",
  "companion_rebound",
  "thread_closed",
  "watch_disabled",
  "needs_owner",
  "owner_paused",
  "left_failed",
  "left_interrupted",
  "send_failed",
]);
const VALID_STOP_REASONS = new Set<WatchMandateStopReason>([
  "owner_stopped",
  "limit_reached",
  "agent_stopped",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmed(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function asNonNegInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

export function clampWatchMandateMaxMessages(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_WATCH_MANDATE_MAX_MESSAGES;
  }
  const rounded = Math.round(value);
  return Math.max(
    MIN_WATCH_MANDATE_MAX_MESSAGES,
    Math.min(MAX_WATCH_MANDATE_MAX_MESSAGES, rounded),
  );
}

/**
 * Strict server-verified owner-row predicate matching BB Core's `message.dispatch`
 * and `ThreadQueuedMessage` provenance fields:
 * - `initiator === "user"` (rules out `agent` / `bb thread tell` and `system` / retries)
 * - `senderThreadId === null` (rules out thread-to-thread calls)
 * - `origin === null && originPluginId === null` (rules out Watch relays, automations,
 *   and every other plugin calling `bb.sdk.threads.send` or `spawn`).
 *
 * Fails closed whenever any field is missing or non-null.
 */
export function isPureOwnerDispatchRow(raw: unknown): boolean {
  const row = asRecord(raw);
  if (!row) return false;
  return (
    row.initiator === "user" &&
    row.senderThreadId === null &&
    row.origin === null &&
    row.originPluginId === null
  );
}

/**
 * Extracts only visible (non-`agent-only`) text blocks from a dispatch input
 * (`PromptInput[]` or `{ blocks: PromptInput[] }`) so hidden Watch relays or
 * system notices can never leak into `ownerRequestText`.
 */
export function extractVisibleDispatchText(input: unknown, maxLen = 500): string {
  const blocks = Array.isArray(input)
    ? input
    : Array.isArray(asRecord(input)?.blocks)
      ? (asRecord(input)?.blocks as unknown[])
      : [];
  const parts: string[] = [];
  for (const raw of blocks) {
    const rec = asRecord(raw);
    if (!rec || rec.type !== "text") continue;
    if (rec.visibility === "agent-only") continue;
    if (typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  if (parts.length === 0) {
    const fallbackText = asRecord(input)?.text;
    if (typeof fallbackText === "string" && fallbackText.trim()) {
      return fallbackText.trim().slice(0, maxLen);
    }
    return "";
  }
  return parts.join("\n").trim().slice(0, maxLen);
}

export function hasMandateSignaturePrefix(text: string): boolean {
  const trimmed = (text ?? "").trimStart();
  return (
    trimmed.startsWith(WATCH_MANDATE_SIGNATURE_RU) ||
    trimmed.startsWith(WATCH_MANDATE_SIGNATURE_EN)
  );
}

export function formatSignedMandateLeftMessage(message: string, locale: "ru" | "en"): string {
  const clean = message.trim();
  if (!clean) return "";
  if (hasMandateSignaturePrefix(clean)) return clean;
  const prefix = locale === "en" ? WATCH_MANDATE_SIGNATURE_EN : WATCH_MANDATE_SIGNATURE_RU;
  return `${prefix}\n\n${clean}`;
}

export function normalizeWatchMandateSummary(raw: unknown): WatchMandateSummary | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const done = asTrimmed(rec.done, 1200) ?? "";
  const verified = asTrimmed(rec.verified, 1200) ?? "";
  const remaining = asTrimmed(rec.remaining, 1200) ?? "";
  if (!done && !verified && !remaining) return undefined;
  return { done, verified, remaining };
}

/**
 * Normalizes a `WatchMandateState` record into strict JSON (zero `undefined` keys).
 */
export function normalizeWatchMandateState(
  raw: unknown,
  fallbackScopeKey?: string,
): WatchMandateState | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const mandateId = asTrimmed(rec.mandateId, 120);
  const scopeKey = asTrimmed(rec.scopeKey, 160) ?? fallbackScopeKey?.trim();
  const mainThreadId = asTrimmed(rec.mainThreadId, 120);
  const companionThreadId = asTrimmed(rec.companionThreadId, 120);
  const status =
    typeof rec.status === "string" && VALID_STATUSES.has(rec.status as WatchMandateStatus)
      ? (rec.status as WatchMandateStatus)
      : null;
  const goal = asTrimmed(rec.goal, 400);
  const doneCriteria = asTrimmed(rec.doneCriteria, 600);
  if (!mandateId || !scopeKey || !mainThreadId || !companionThreadId || !status || !goal || !doneCriteria) {
    return null;
  }

  const ownerRequestText = asTrimmed(rec.ownerRequestText, 500) ?? "";
  const bindingEpoch = asNonNegInt(rec.bindingEpoch, 0);
  const sentCount = asNonNegInt(rec.sentCount, 0);
  const maxMessages = clampWatchMandateMaxMessages(rec.maxMessages);
  const lastSentForTurnKey = asTrimmed(rec.lastSentForTurnKey, 200);
  const currentTriggerTurnKey = asTrimmed(rec.currentTriggerTurnKey, 200);
  const pendingQueuedMessageId = asTrimmed(rec.pendingQueuedMessageId, 160);
  const recentQueuedMessageIds = Array.isArray(rec.recentQueuedMessageIds)
    ? rec.recentQueuedMessageIds
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim())
        .slice(-MAX_WATCH_MANDATE_RECENT_QUEUE_IDS)
    : [];
  const sentMessageSequences = Array.isArray(rec.sentMessageSequences)
    ? rec.sentMessageSequences
        .filter((x): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0)
        .slice(-MAX_WATCH_MANDATE_SENT_SEQUENCES)
    : [];
  const allowedSensitiveActions = Array.isArray(rec.allowedSensitiveActions)
    ? rec.allowedSensitiveActions
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim().slice(0, 120))
        .slice(0, 10)
    : [];
  const lastSentAt =
    typeof rec.lastSentAt === "number" && Number.isFinite(rec.lastSentAt) && rec.lastSentAt > 0
      ? rec.lastSentAt
      : undefined;
  const lastNotifiedInteractionId = asTrimmed(rec.lastNotifiedInteractionId, 160);
  const lastDirectTellAt =
    typeof rec.lastDirectTellAt === "number" &&
    Number.isFinite(rec.lastDirectTellAt) &&
    rec.lastDirectTellAt > 0
      ? rec.lastDirectTellAt
      : undefined;
  const pauseReason =
    status === "paused" &&
    typeof rec.pauseReason === "string" &&
    VALID_PAUSE_REASONS.has(rec.pauseReason as WatchMandatePauseReason)
      ? (rec.pauseReason as WatchMandatePauseReason)
      : undefined;
  const pauseDetail = status === "paused" ? asTrimmed(rec.pauseDetail, 400) : undefined;
  const stopReason =
    status === "stopped" &&
    typeof rec.stopReason === "string" &&
    VALID_STOP_REASONS.has(rec.stopReason as WatchMandateStopReason)
      ? (rec.stopReason as WatchMandateStopReason)
      : undefined;
  const summary = normalizeWatchMandateSummary(rec.summary);

  return {
    mandateId,
    scopeKey,
    mainThreadId,
    companionThreadId,
    bindingEpoch,
    status,
    goal,
    doneCriteria,
    ownerRequestText,
    ...(rec.activatedInMixedTurn === true ? { activatedInMixedTurn: true } : {}),
    ...(allowedSensitiveActions.length > 0 ? { allowedSensitiveActions } : {}),
    sentCount,
    maxMessages,
    ...(lastSentForTurnKey ? { lastSentForTurnKey } : {}),
    ...(currentTriggerTurnKey ? { currentTriggerTurnKey } : {}),
    ...(pendingQueuedMessageId ? { pendingQueuedMessageId } : {}),
    ...(recentQueuedMessageIds.length > 0 ? { recentQueuedMessageIds } : {}),
    ...(sentMessageSequences.length > 0 ? { sentMessageSequences } : {}),
    ...(lastSentAt ? { lastSentAt } : {}),
    ...(pauseReason ? { pauseReason } : {}),
    ...(pauseDetail ? { pauseDetail } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(summary ? { summary } : {}),
    ...(rec.ownerInterventionNotified === true ? { ownerInterventionNotified: true } : {}),
    ...(lastNotifiedInteractionId ? { lastNotifiedInteractionId } : {}),
    ...(lastDirectTellAt ? { lastDirectTellAt } : {}),
    createdAt: asNonNegInt(rec.createdAt, 0),
    updatedAt: asNonNegInt(rec.updatedAt, 0),
  };
}

export function buildWatchMandateCompanionInstructions(opts: {
  mode: "watch";
  mandate: WatchMandateState | null;
  locale: "ru" | "en";
}): string {
  const { mandate, locale } = opts;
  if (locale === "ru") {
    const base = [
      "Режим «Слежу» активен для этого чата.",
      "- Если владелец прямо просит тебя довести работу слева до готового результата (например, «доведи до конца», «доделай весь перевод/локализацию»), вызови `profi_manage_watch_mandate` с `action: \"start\"` (укажи `goal` и `doneCriteria`), коротко повтори цель и признак готовности и сразу отправь первый шаг через `profi_send_to_left_thread`. Если цель неясна — сначала задай один короткий вопрос, поручение не включай.",
      "- Без активного поручения НЕ отправляй сообщения в левый чат (в т.ч. через `bb thread tell`).",
      "- При активном поручении пиши в левый чат ТОЛЬКО через `profi_send_to_left_thread` (НИКОГДА через `bb thread tell`, иначе обойдёшь предел сообщений и кнопку остановки).",
      "- Обычные рабочие/технические вопросы левого агента решай сам. Останавливай поручение (`pause` или `complete`) и зови владельца, если: (1) цель достигнута и проверена; (2) нужны публикация, выпуск, удаление данных, оплата, секреты или доступы, не названные владельцем в поручении; (3) нужно выбрать между разными по смыслу вариантами; (4) одна и та же ошибка повторилась 3 раза подряд или за 3 ответа слева нет продвижения; (5) достигнут предел сообщений.",
      "- При завершении (`complete`) или остановке дай один чёткий итог для владельца: (1) что сделано, (2) чем проверено, (3) что осталось.",
    ];
    if (mandate?.status === "active") {
      base.push(
        `АКТИВНОЕ ПОРУЧЕНИЕ: цель — «${mandate.goal}»; признак готовности — «${mandate.doneCriteria}»; отправлено ${mandate.sentCount} из ${mandate.maxMessages}.`,
      );
    } else if (mandate?.status === "paused") {
      base.push(
        `ПОРУЧЕНИЕ НА ПАУЗЕ (${mandate.pauseReason ?? "paused"}): цель — «${mandate.goal}». Не пиши влево, пока владелец не попросит продолжить (тогда вызови \`profi_manage_watch_mandate\` с \`action: "resume"\`).`,
      );
    }
    return base.join("\n");
  }

  const base = [
    "Copilot Watch mode is active for this chat.",
    "- If the owner explicitly asks you to drive the left chat to a finished result (e.g. 'take it to completion', 'finish the whole localization'), call `profi_manage_watch_mandate` with `action: \"start\"` (`goal` and `doneCriteria`), briefly restate the goal and done criteria, and immediately send the first step via `profi_send_to_left_thread`. If the goal is unclear, ask one short clarifying question first without starting a mandate.",
    "- Without an active mandate, NEVER message the left chat (including via `bb thread tell`).",
    "- While a mandate is active, message the left chat ONLY through `profi_send_to_left_thread` (NEVER via `bb thread tell`, which would bypass the message cap and Stop button).",
    "- Handle routine technical questions from the left agent yourself. Stop/pause the mandate (`pause` or `complete`) and notify the owner if: (1) the goal is achieved and verified; (2) publishing, releasing, deleting data, payment, secrets, or access not explicitly allowed by the owner is needed; (3) a meaningful product/direction choice is required; (4) the same error repeats 3 times in a row or 3 left replies make no progress; (5) the message limit is reached.",
    "- When finishing (`complete`) or stopping, give the owner one concise summary: (1) what was done, (2) how it was verified, (3) what remains.",
  ];
  if (mandate?.status === "active") {
    base.push(
      `ACTIVE MANDATE: goal "${mandate.goal}"; done criteria "${mandate.doneCriteria}"; sent ${mandate.sentCount} of ${mandate.maxMessages}.`,
    );
  } else if (mandate?.status === "paused") {
    base.push(
      `MANDATE PAUSED (${mandate.pauseReason ?? "paused"}): goal "${mandate.goal}". Do not message the left chat until the owner asks to continue (then call \`profi_manage_watch_mandate\` with \`action: "resume"\`).`,
    );
  }
  return base.join("\n");
}
