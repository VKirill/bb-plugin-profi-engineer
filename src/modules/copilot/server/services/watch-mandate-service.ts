import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { escapeBoundaryTag } from "../../../../event-parser.ts";
import type { ProfiPrefs } from "../../../../types.ts";
import type { CompanionRepository } from "../../../companion/index.ts";
import {
  MAX_WATCH_MANDATE_RECENT_QUEUE_IDS,
  MAX_WATCH_MANDATE_SENT_SEQUENCES,
  type WatchMandatePauseReason,
  type WatchMandateState,
  type WatchMandateStopReason,
  type WatchMandateSummary,
} from "../../models/types.ts";
import {
  clampWatchMandateMaxMessages,
  extractVisibleDispatchText,
  formatSignedMandateLeftMessage,
  hasMandateSignaturePrefix,
  isPureOwnerDispatchRow,
  normalizeWatchMandateSummary,
} from "../../models/watch-mandate.ts";
import type { CopilotRepository } from "../repositories/copilot-repository.ts";
import type { WatchMandateRepository } from "../repositories/watch-mandate-repository.ts";

const LOG_PREFIX = "[copilot.mandate]";

export interface TurnAuthorityRecord {
  authorized: boolean;
  mixed: boolean;
  ownerRequestText: string;
  turnKey: string;
  boundScopeKey: string | null;
  boundMainThreadId: string | null;
  boundBindingEpoch: number | null;
  startedAt: number;
}

export type WatchMandateRelayContext =
  | { kind: "none" }
  | { kind: "active"; mandate: WatchMandateState }
  | { kind: "paused-owner-intervened"; mandate: WatchMandateState };

export interface ManageWatchMandateParams {
  action: "start" | "pause" | "resume" | "complete" | "stop";
  goal?: string;
  doneCriteria?: string;
  allowedSensitiveActions?: string[];
  reason?: string;
  summary?: {
    done?: string;
    verified?: string;
    remaining?: string;
  };
}

export interface SendToLeftThreadParams {
  message: string;
}

export interface WatchMandateServiceDeps {
  bb: Pick<BbPluginApi, "sdk" | "pluginId" | "log">;
  mandateRepo: WatchMandateRepository;
  copilotRepo: Pick<CopilotRepository, "getState">;
  companionRepo: Pick<CompanionRepository, "getCompanionId" | "getCompanionOwner">;
  getPrefs: () => Promise<ProfiPrefs>;
}

export interface WatchMandateService {
  recordMessageDispatch(ctx: unknown): Promise<void>;
  recordMessageDispatched(entry: unknown): Promise<void>;
  recordMessageCancelled(entry: unknown): Promise<void>;
  authorizeOwnerFirstCompanionTurn(
    companionThreadId: string,
    ownerRequestText: string,
    binding?: { scopeKey: string; mainThreadId: string; bindingEpoch: number },
  ): Promise<void>;
  clearTurnAuthority(threadId: string): void;
  getTurnAuthority(threadId: string): TurnAuthorityRecord | null;
  getMandate(scopeKey: string): Promise<WatchMandateState | null>;
  getCachedMandate(scopeKey: string): WatchMandateState | null;
  getRelayContext(
    scopeKey: string,
    companionThreadId: string,
    latestLeftTurnKey: string,
  ): Promise<WatchMandateRelayContext>;
  advanceTriggerOnDirectTell(
    scopeKey: string,
    companionThreadId: string,
    turnKey: string,
    turnStartedAt?: number,
  ): Promise<void>;
  onLeftThreadFailed(threadId: string, errorMessage?: string | null): Promise<boolean>;
  onLeftThreadInterruptedIfApplicable(threadId: string): Promise<boolean>;
  onLeftInteractionPending(threadId: string, interaction: unknown): Promise<boolean>;
  isMandateOwnedLeftTurn(
    scopeKey: string,
    companionThreadId: string,
    turn: {
      originPluginId?: string | null;
      ownerMessage?: string;
      turnStartedAt?: number;
      requestSequence?: number | null;
    },
  ): Promise<boolean>;
  manageMandateTool(
    params: ManageWatchMandateParams,
    ctx: { threadId: string },
  ): Promise<Record<string, unknown>>;
  sendToLeftThreadTool(
    params: SendToLeftThreadParams,
    ctx: { threadId: string },
  ): Promise<Record<string, unknown>>;
  stopMandate(
    scopeKey: string,
    reason?: WatchMandateStopReason,
    summary?: WatchMandateSummary,
  ): Promise<{ ok: boolean; cancelledQueuedCount: number; mandate: WatchMandateState | null }>;
  pauseForScopeEvent(
    scopeKey: string,
    reason: WatchMandatePauseReason,
    detail?: string,
  ): Promise<WatchMandateState | null>;
  onCompanionClosedOrRebound(
    companionThreadId: string,
    reason: "companion_rebound" | "thread_closed",
  ): Promise<void>;
  onThreadClosed(threadId: string): Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function resolveLocale(prefs: ProfiPrefs | null, sampleText: string): "ru" | "en" {
  if (prefs?.uiLocale === "en") return "en";
  if (prefs?.uiLocale === "ru") return "ru";
  return /[а-яёА-ЯЁ]/.test(sampleText) ? "ru" : "en";
}

function sanitizeSensitiveActions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().slice(0, 120);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

function appendUniqueCapped<T>(arr: readonly T[] | undefined, value: T, max: number): T[] {
  const base = Array.isArray(arr) ? arr.filter((item) => item !== value) : [];
  base.push(value);
  return base.slice(-max);
}

function describePendingInteraction(rawInteraction: unknown, locale: "ru" | "en"): {
  id: string;
  summary: string;
} {
  const inter = asRecord(rawInteraction);
  const id = typeof inter?.id === "string" && inter.id.trim() ? inter.id.trim() : "";
  const payload = asRecord(inter?.payload);
  const kind = typeof payload?.kind === "string" ? payload.kind.trim() : "";

  const firstQuestion = (() => {
    if (!Array.isArray(payload?.questions)) return "";
    for (const q of payload.questions) {
      const qr = asRecord(q);
      const text =
        typeof qr?.question === "string"
          ? qr.question.trim()
          : typeof qr?.text === "string"
            ? qr.text.trim()
            : typeof qr?.prompt === "string"
              ? qr.prompt.trim()
              : "";
      if (text) return text;
    }
    return "";
  })();

  const title = typeof payload?.title === "string" ? payload.title.trim() : "";
  const command = typeof payload?.command === "string" ? payload.command.trim() : "";
  const description = typeof payload?.description === "string" ? payload.description.trim() : "";
  const toolName = typeof payload?.toolName === "string" ? payload.toolName.trim() : "";

  let summary = "";
  if (kind === "approval") {
    const detail = command || title || description || toolName;
    summary =
      locale === "ru"
        ? detail
          ? `подтверждения действия: ${detail}`
          : "подтверждения действия"
        : detail
          ? `action approval: ${detail}`
          : "action approval";
  } else if (firstQuestion) {
    summary =
      locale === "ru"
        ? `ответа на вопрос: ${firstQuestion}`
        : `answer to a question: ${firstQuestion}`;
  } else if (title || description) {
    const detail = title || description;
    summary =
      locale === "ru"
        ? `ответа в форме: ${detail}`
        : `form input: ${detail}`;
  } else {
    summary =
      locale === "ru"
        ? "ответа владельца в форме или подтверждения"
        : "owner input or approval";
  }

  return { id, summary: summary.slice(0, 320) };
}

export function createWatchMandateService(
  deps: WatchMandateServiceDeps,
): WatchMandateService {
  const { bb, mandateRepo, copilotRepo, companionRepo, getPrefs } = deps;
  const activeTurnAuthority = new Map<string, TurnAuthorityRecord>();
  const opEpochs = new Map<string, number>();

  const getOpEpoch = (scopeKey: string): number => opEpochs.get(scopeKey) ?? 0;
  const bumpOpEpoch = (scopeKey: string): number => {
    const next = getOpEpoch(scopeKey) + 1;
    opEpochs.set(scopeKey, next);
    return next;
  };

  const cancelQueuedMandateMessages = async (
    mandate: WatchMandateState,
  ): Promise<{ cancelledCount: number; failedQueueIds: string[] }> => {
    const queue = bb.sdk?.threads?.queuedMessages;
    const candidateIds = new Set<string>();
    if (mandate.pendingQueuedMessageId) candidateIds.add(mandate.pendingQueuedMessageId);
    for (const id of mandate.recentQueuedMessageIds ?? []) {
      if (id) candidateIds.add(id);
    }

    if (!queue || typeof queue.delete !== "function") {
      return {
        cancelledCount: 0,
        failedQueueIds: mandate.pendingQueuedMessageId ? [mandate.pendingQueuedMessageId] : [],
      };
    }

    const toDelete = new Set<string>();
    let listFailed = false;
    if (typeof queue.list === "function") {
      try {
        const rows = await queue.list({ threadId: mandate.mainThreadId });
        if (Array.isArray(rows)) {
          for (const raw of rows) {
            const row = asRecord(raw);
            if (!row || typeof row.id !== "string" || !row.id) continue;
            if (candidateIds.has(row.id)) {
              toDelete.add(row.id);
              continue;
            }
            if (row.originPluginId === bb.pluginId) {
              const text = extractVisibleDispatchText(row.content);
              if (hasMandateSignaturePrefix(text)) {
                toDelete.add(row.id);
              }
            }
          }
        }
      } catch (err) {
        listFailed = true;
        bb.log.warn(
          `${LOG_PREFIX} queue-list-failed thread=${mandate.mainThreadId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (mandate.pendingQueuedMessageId) {
          toDelete.add(mandate.pendingQueuedMessageId);
        }
      }
    } else if (mandate.pendingQueuedMessageId) {
      toDelete.add(mandate.pendingQueuedMessageId);
    }

    let cancelledCount = 0;
    const failedQueueIds: string[] = [];
    for (const queuedMessageId of toDelete) {
      let deleted = false;
      try {
        const res = (await queue.delete({
          threadId: mandate.mainThreadId,
          queuedMessageId,
        })) as { ok?: boolean; progress?: string } | null | undefined;
        if (res?.ok !== false && res?.progress !== "in-progress") {
          deleted = true;
          cancelledCount += 1;
        }
      } catch (err) {
        bb.log.warn(
          `${LOG_PREFIX} queue-delete-failed thread=${mandate.mainThreadId} id=${queuedMessageId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!deleted) {
        // Confirm via queue.list whether the row actually disappeared (e.g. raced dispatch) or is still queued.
        let stillPresent = true;
        if (typeof queue.list === "function") {
          try {
            const afterRows = await queue.list({ threadId: mandate.mainThreadId });
            if (
              Array.isArray(afterRows) &&
              !afterRows.some((raw) => asRecord(raw)?.id === queuedMessageId)
            ) {
              stillPresent = false;
            }
          } catch {
            stillPresent = true;
          }
        }
        if (stillPresent) {
          failedQueueIds.push(queuedMessageId);
        }
      }
    }
    if (listFailed && toDelete.size === 0 && mandate.pendingQueuedMessageId) {
      failedQueueIds.push(mandate.pendingQueuedMessageId);
    }
    return { cancelledCount, failedQueueIds };
  };

  const revokeTurnAuthority = (companionThreadId: string): void => {
    const cleanId = companionThreadId.trim();
    if (!cleanId) return;
    const prev = activeTurnAuthority.get(cleanId);
    if (prev) {
      activeTurnAuthority.set(cleanId, {
        ...prev,
        authorized: false,
        mixed: false,
      });
    }
  };

  const pauseForScopeEvent = async (
    scopeKey: string,
    reason: WatchMandatePauseReason,
    detail?: string,
  ): Promise<WatchMandateState | null> => {
    if (!scopeKey) return null;
    const existing = await mandateRepo.get(scopeKey).catch(() => null);
    if (!existing || existing.status !== "active") return existing;

    // Persist paused state & revoke turn authority FIRST under scope lock so concurrent
    // profi_send_to_left_thread or re-start calls cannot slip in while cancelling queued rows.
    bumpOpEpoch(scopeKey);
    revokeTurnAuthority(existing.companionThreadId);
    const cleanDetail =
      typeof detail === "string" && detail.trim() ? detail.trim().slice(0, 400) : undefined;
    const paused = await mandateRepo.update(scopeKey, (current) => {
      if (!current || current.status !== "active") return null;
      const {
        stopReason: _dropStop,
        ownerInterventionNotified: _dropNotified,
        pauseDetail: _dropDetail,
        ...rest
      } = current;
      return {
        ...rest,
        status: "paused",
        pauseReason: reason,
        ...(cleanDetail ? { pauseDetail: cleanDetail } : {}),
        updatedAt: Date.now(),
      };
    });

    const cancelRes = await cancelQueuedMandateMessages(paused ?? existing);
    let finalState = paused;
    if (cancelRes.failedQueueIds.length === 0 && paused?.pendingQueuedMessageId) {
      finalState = await mandateRepo.update(scopeKey, (current) => {
        if (!current || !current.pendingQueuedMessageId) return null;
        const { pendingQueuedMessageId: _dropPending, ...rest } = current;
        return { ...rest, updatedAt: Date.now() };
      });
    }
    bb.log.info(
      `${LOG_PREFIX} paused scope=${scopeKey} reason=${reason} cancelledQueued=${cancelRes.cancelledCount} failedQueued=${cancelRes.failedQueueIds.length}`,
    );
    return finalState;
  };

  const stopMandate = async (
    scopeKey: string,
    reason: WatchMandateStopReason = "owner_stopped",
    summary?: WatchMandateSummary,
  ): Promise<{ ok: boolean; cancelledQueuedCount: number; mandate: WatchMandateState | null }> => {
    if (!scopeKey) {
      return { ok: false, cancelledQueuedCount: 0, mandate: null };
    }
    // Step 1: Bump epoch, revoke active turn authority, and persist stopped state FIRST
    // so no concurrent send or re-start can slip past Stop while queuedMessages.list/delete run.
    bumpOpEpoch(scopeKey);
    const existing = await mandateRepo.get(scopeKey).catch(() => null);
    if (!existing) {
      return { ok: true, cancelledQueuedCount: 0, mandate: null };
    }
    revokeTurnAuthority(existing.companionThreadId);

    const stopped = await mandateRepo.update(scopeKey, (current) => {
      if (!current) return null;
      if (current.status === "stopped" || current.status === "completed") return current;
      const {
        pauseReason: _dropPause,
        pauseDetail: _dropDetail,
        ownerInterventionNotified: _dropNotified,
        ...rest
      } = current;
      return {
        ...rest,
        status: "stopped",
        stopReason: reason,
        ...(summary ? { summary } : {}),
        updatedAt: Date.now(),
      };
    });

    // Step 2: Cancel queued mandate messages AFTER stopped is persisted; fail closed (ok: false)
    // and retain pendingQueuedMessageId if any queued row could not be confirmed deleted.
    const cancelRes = await cancelQueuedMandateMessages(stopped ?? existing);
    let finalMandate = stopped;
    if (cancelRes.failedQueueIds.length === 0 && stopped?.pendingQueuedMessageId) {
      finalMandate = await mandateRepo.update(scopeKey, (current) => {
        if (!current || !current.pendingQueuedMessageId) return null;
        const { pendingQueuedMessageId: _dropPending, ...rest } = current;
        return { ...rest, updatedAt: Date.now() };
      });
    } else if (cancelRes.failedQueueIds.length > 0) {
      finalMandate = await mandateRepo.update(scopeKey, (current) => {
        if (!current) return null;
        return {
          ...current,
          pendingQueuedMessageId: cancelRes.failedQueueIds[0]!,
          updatedAt: Date.now(),
        };
      });
    }

    const ok = cancelRes.failedQueueIds.length === 0;
    bb.log.info(
      `${LOG_PREFIX} stopped scope=${scopeKey} reason=${reason} ok=${ok} cancelledQueued=${cancelRes.cancelledCount} failedQueued=${cancelRes.failedQueueIds.length}`,
    );
    return {
      ok,
      cancelledQueuedCount: cancelRes.cancelledCount,
      mandate: finalMandate,
    };
  };

  const resolveDispatchBinding = async (
    threadId: string,
  ): Promise<{
    boundScopeKey: string | null;
    boundMainThreadId: string | null;
    boundBindingEpoch: number | null;
  }> => {
    const owner = await companionRepo.getCompanionOwner(threadId).catch(() => null);
    if (!owner || !owner.scopeKey.startsWith("thread:") || !owner.mainThreadId) {
      return { boundScopeKey: null, boundMainThreadId: null, boundBindingEpoch: null };
    }
    return {
      boundScopeKey: owner.scopeKey,
      boundMainThreadId: owner.mainThreadId,
      boundBindingEpoch: owner.bindingEpoch,
    };
  };

  const recordMessageDispatch = async (rawCtx: unknown): Promise<void> => {
    const ctx = asRecord(rawCtx);
    if (!ctx) return;
    const thread = asRecord(ctx.thread);
    const threadId = typeof thread?.id === "string" ? thread.id.trim() : "";
    if (!threadId) return;

    const attempt = ctx.attempt;
    const queuedRows = Array.isArray(ctx.queuedMessages) ? ctx.queuedMessages : [];

    // 1. Track turn authority for companion right-chat turns (start-turn only; join-turn never elevates).
    if (attempt === "start-turn") {
      if (queuedRows.length > 0) {
        const ownerRows = queuedRows.filter(isPureOwnerDispatchRow);
        const hasOwner = ownerRows.length > 0;
        const allOwner = ownerRows.length === queuedRows.length;
        if (hasOwner) {
          const binding = await resolveDispatchBinding(threadId);
          const ownerRequestText = ownerRows
            .map((row) => extractVisibleDispatchText(asRecord(row)?.content))
            .filter(Boolean)
            .join("\n")
            .trim()
            .slice(0, 500);
          activeTurnAuthority.set(threadId, {
            authorized: true,
            mixed: !allOwner,
            ownerRequestText,
            turnKey: `owner:${randomUUID().slice(0, 12)}`,
            ...binding,
            startedAt: Date.now(),
          });
        } else {
          activeTurnAuthority.set(threadId, {
            authorized: false,
            mixed: false,
            ownerRequestText: "",
            turnKey: "",
            boundScopeKey: null,
            boundMainThreadId: null,
            boundBindingEpoch: null,
            startedAt: Date.now(),
          });
        }
      } else if (isPureOwnerDispatchRow(ctx)) {
        const binding = await resolveDispatchBinding(threadId);
        const ownerRequestText = extractVisibleDispatchText(ctx.input);
        activeTurnAuthority.set(threadId, {
          authorized: true,
          mixed: false,
          ownerRequestText,
          turnKey: `owner:${randomUUID().slice(0, 12)}`,
          ...binding,
          startedAt: Date.now(),
        });
      } else {
        activeTurnAuthority.set(threadId, {
          authorized: false,
          mixed: false,
          ownerRequestText: "",
          turnKey: "",
          boundScopeKey: null,
          boundMainThreadId: null,
          boundBindingEpoch: null,
          startedAt: Date.now(),
        });
      }
    }

    // 2. Detect owner intervention in the left chat -> pause active mandate immediately.
    const leftScopeKey = `thread:${threadId}`;
    const hasOwnerMessageForLeft =
      queuedRows.length > 0 ? queuedRows.some(isPureOwnerDispatchRow) : isPureOwnerDispatchRow(ctx);
    if (hasOwnerMessageForLeft) {
      const mandate = await mandateRepo.get(leftScopeKey).catch(() => null);
      if (mandate && mandate.status === "active" && mandate.mainThreadId === threadId) {
        await pauseForScopeEvent(leftScopeKey, "owner_intervened");
      }
    }

    // 3. Direct `bb thread tell` from left chat to its bound right companion during an active
    // mandate unlocks one next send immediately (so Profi does not stall on already_sent_for_turn
    // when Watch skips the duplicate relay).
    const directTellSenders = new Set<string>();
    if (queuedRows.length > 0) {
      for (const rawRow of queuedRows) {
        const row = asRecord(rawRow);
        if (
          row?.initiator === "agent" &&
          typeof row.senderThreadId === "string" &&
          row.senderThreadId.trim()
        ) {
          directTellSenders.add(row.senderThreadId.trim());
        }
      }
    } else if (
      ctx.initiator === "agent" &&
      typeof ctx.senderThreadId === "string" &&
      ctx.senderThreadId.trim()
    ) {
      directTellSenders.add(ctx.senderThreadId.trim());
    }
    for (const senderLeftId of directTellSenders) {
      const senderScope = `thread:${senderLeftId}`;
      const mandate = await mandateRepo.get(senderScope).catch(() => null);
      if (
        mandate &&
        mandate.status === "active" &&
        mandate.mainThreadId === senderLeftId &&
        mandate.companionThreadId === threadId
      ) {
        const now = Date.now();
        await mandateRepo
          .update(senderScope, (current) => {
            if (
              !current ||
              current.status !== "active" ||
              current.companionThreadId !== threadId
            ) {
              return null;
            }
            return {
              ...current,
              currentTriggerTurnKey: `left-tell:${randomUUID().slice(0, 12)}`,
              lastDirectTellAt: now,
              updatedAt: now,
            };
          })
          .catch(() => undefined);
      }
    }
  };

  const recordMessageDispatched = async (rawEntry: unknown): Promise<void> => {
    const entry = asRecord(rawEntry);
    if (!entry) return;
    const threadId = typeof entry.threadId === "string" ? entry.threadId.trim() : "";
    const entryId = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!threadId) return;

    // Handle Send-now (which bypasses message.dispatch) ONLY when no active turn authority entry
    // already exists for this thread (so a join-turn steer during an auto-relay turn, or a consumed/
    // stopped turn, can NEVER be escalated to authorized: true!).
    if (isPureOwnerDispatchRow(entry)) {
      if (!activeTurnAuthority.has(threadId)) {
        const binding = await resolveDispatchBinding(threadId);
        activeTurnAuthority.set(threadId, {
          authorized: true,
          mixed: false,
          ownerRequestText: extractVisibleDispatchText(entry.content),
          turnKey: `owner:${randomUUID().slice(0, 12)}`,
          ...binding,
          startedAt: Date.now(),
        });
      }
      const leftScopeKey = `thread:${threadId}`;
      const mandate = await mandateRepo.get(leftScopeKey).catch(() => null);
      if (mandate && mandate.status === "active" && mandate.mainThreadId === threadId) {
        await pauseForScopeEvent(leftScopeKey, "owner_intervened");
      }
    }

    if (entryId) {
      const leftScopeKey = `thread:${threadId}`;
      const cached = mandateRepo.getCached(leftScopeKey);
      if (cached?.pendingQueuedMessageId === entryId) {
        await mandateRepo
          .update(leftScopeKey, (current) => {
            if (!current || current.pendingQueuedMessageId !== entryId) return null;
            const { pendingQueuedMessageId: _drop, ...rest } = current;
            return { ...rest, updatedAt: Date.now() };
          })
          .catch(() => undefined);
      }
    }
  };

  const recordMessageCancelled = async (rawEntry: unknown): Promise<void> => {
    const entry = asRecord(rawEntry);
    if (!entry) return;
    const threadId = typeof entry.threadId === "string" ? entry.threadId.trim() : "";
    const entryId = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!threadId || !entryId) return;

    const leftScopeKey = `thread:${threadId}`;
    const cached = mandateRepo.getCached(leftScopeKey);
    if (cached?.pendingQueuedMessageId === entryId) {
      await mandateRepo
        .update(leftScopeKey, (current) => {
          if (!current || current.pendingQueuedMessageId !== entryId) return null;
          const { pendingQueuedMessageId: _drop, ...rest } = current;
          return { ...rest, updatedAt: Date.now() };
        })
        .catch(() => undefined);
    }
  };

  const authorizeOwnerFirstCompanionTurn = async (
    companionThreadId: string,
    ownerRequestText: string,
    binding?: { scopeKey: string; mainThreadId: string; bindingEpoch: number },
  ): Promise<void> => {
    const cleanId = companionThreadId.trim();
    if (!cleanId) return;
    const resolved = binding
      ? {
          boundScopeKey: binding.scopeKey,
          boundMainThreadId: binding.mainThreadId,
          boundBindingEpoch: binding.bindingEpoch,
        }
      : await resolveDispatchBinding(cleanId);
    activeTurnAuthority.set(cleanId, {
      authorized: true,
      mixed: false,
      ownerRequestText: ownerRequestText.trim().slice(0, 500),
      turnKey: `owner:first:${randomUUID().slice(0, 12)}`,
      ...resolved,
      startedAt: Date.now(),
    });
  };

  const clearTurnAuthority = (threadId: string): void => {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (cleanId) activeTurnAuthority.delete(cleanId);
  };

  const getTurnAuthority = (threadId: string): TurnAuthorityRecord | null => {
    return activeTurnAuthority.get(threadId) ?? null;
  };

  const getMandate = (scopeKey: string): Promise<WatchMandateState | null> =>
    mandateRepo.get(scopeKey);

  const getCachedMandate = (scopeKey: string): WatchMandateState | null =>
    mandateRepo.getCached(scopeKey);

  const getRelayContext = async (
    scopeKey: string,
    companionThreadId: string,
    latestLeftTurnKey: string,
  ): Promise<WatchMandateRelayContext> => {
    const mandate = await mandateRepo.get(scopeKey).catch(() => null);
    if (!mandate || mandate.companionThreadId !== companionThreadId) {
      return { kind: "none" };
    }
    if (mandate.status === "active") {
      const triggerKey = `left:${latestLeftTurnKey}`;
      const updated = await mandateRepo.update(scopeKey, (current) => {
        if (!current || current.status !== "active" || current.companionThreadId !== companionThreadId) {
          return null;
        }
        if (current.currentTriggerTurnKey === triggerKey) return current;
        return {
          ...current,
          currentTriggerTurnKey: triggerKey,
          updatedAt: Date.now(),
        };
      });
      if (updated && updated.status === "active") {
        return { kind: "active", mandate: updated };
      }
      return { kind: "none" };
    }
    if (
      mandate.status === "paused" &&
      mandate.pauseReason === "owner_intervened" &&
      mandate.ownerInterventionNotified !== true
    ) {
      const updated = await mandateRepo.update(scopeKey, (current) => {
        if (
          !current ||
          current.status !== "paused" ||
          current.pauseReason !== "owner_intervened" ||
          current.ownerInterventionNotified === true
        ) {
          return null;
        }
        return {
          ...current,
          ownerInterventionNotified: true,
          updatedAt: Date.now(),
        };
      });
      if (updated) {
        return { kind: "paused-owner-intervened", mandate: updated };
      }
    }
    return { kind: "none" };
  };

  const sendCompanionAgentOnlyNotice = async (
    companionThreadId: string,
    text: string,
  ): Promise<boolean> => {
    try {
      await bb.sdk.threads.send({
        threadId: companionThreadId,
        input: [{ type: "text", text, mentions: [], visibility: "agent-only" }],
        mode: "queue-if-active",
      });
      return true;
    } catch (err) {
      bb.log.warn(
        `${LOG_PREFIX} companion-notice-failed companion=${companionThreadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  };

  const advanceTriggerOnDirectTell = async (
    scopeKey: string,
    companionThreadId: string,
    turnKey: string,
    turnStartedAt = 0,
  ): Promise<void> => {
    const mandate = await mandateRepo.get(scopeKey).catch(() => null);
    if (!mandate || mandate.status !== "active" || mandate.companionThreadId !== companionThreadId) {
      return;
    }
    const nextTrigger = `left:${turnKey}`;
    await mandateRepo
      .update(scopeKey, (current) => {
        if (
          !current ||
          current.status !== "active" ||
          current.companionThreadId !== companionThreadId
        ) {
          return null;
        }
        // If message.dispatch already unlocked this direct-tell reply, do NOT grant a second send
        // for the same left turn when thread.idle settles (allow minor clock skew).
        if (
          current.lastDirectTellAt &&
          (turnStartedAt > 0
            ? current.lastDirectTellAt >= turnStartedAt - 2_000
            : Boolean(current.currentTriggerTurnKey?.startsWith("left-tell:")))
        ) {
          return null;
        }
        if (current.currentTriggerTurnKey === nextTrigger) return null;
        return {
          ...current,
          currentTriggerTurnKey: nextTrigger,
          updatedAt: Date.now(),
        };
      })
      .catch(() => undefined);
  };

  const onLeftThreadFailed = async (
    threadId: string,
    errorMessage?: string | null,
  ): Promise<boolean> => {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return false;
    const scopeKey = `thread:${cleanId}`;
    const existing = await mandateRepo.get(scopeKey).catch(() => null);
    if (!existing || existing.status !== "active" || existing.mainThreadId !== cleanId) {
      return false;
    }

    const detail =
      typeof errorMessage === "string" && errorMessage.trim()
        ? errorMessage.trim().slice(0, 320)
        : undefined;
    // Atomically transition active -> paused; only the caller that won the transition notifies once.
    bumpOpEpoch(scopeKey);
    revokeTurnAuthority(existing.companionThreadId);
    let transitioned = false;
    const paused = await mandateRepo.update(scopeKey, (current) => {
      if (!current || current.status !== "active" || current.mainThreadId !== cleanId) {
        return null;
      }
      transitioned = true;
      const { stopReason: _dropStop, ownerInterventionNotified: _dropNotified, ...rest } = current;
      return {
        ...rest,
        status: "paused",
        pauseReason: "left_failed",
        ...(detail ? { pauseDetail: detail } : {}),
        updatedAt: Date.now(),
      };
    });
    if (!transitioned || !paused) return false;
    await cancelQueuedMandateMessages(paused).catch(() => undefined);

    const prefs = await getPrefs().catch(() => null);
    const locale = resolveLocale(prefs, `${paused.goal}\n${detail ?? ""}`);
    const safeGoal = escapeBoundaryTag(paused.goal, "mandate_goal");
    const safeErr = detail ? escapeBoundaryTag(detail, "error_details") : "";
    const notice =
      locale === "ru"
        ? [
            "УВЕДОМЛЕНИЕ ПОРУЧЕНИЯ «СЛЕЖУ» (не является сообщением владельца):",
            `- Левый чат завершился с ошибкой, поэтому поручение («${safeGoal}») поставлено на паузу.`,
            safeErr ? `<error_details>\n${safeErr}\n</error_details>` : null,
            "- Коротко и простыми словами сообщи владельцу справа, что левый чат упал, в чём причина (если указана) и что поручение на паузе до его решения.",
            "- НЕ отправляй ничего в левый чат, пока владелец сам не попросит продолжить.",
          ]
            .filter(Boolean)
            .join("\n")
        : [
            "WATCH MANDATE NOTICE (not written by the owner):",
            `- The left chat failed, so the Watch mandate ("${safeGoal}") has been paused.`,
            safeErr ? `<error_details>\n${safeErr}\n</error_details>` : null,
            "- Briefly tell the owner in plain language that the left chat failed, include the error if shown, and note that the mandate is paused until they decide how to proceed.",
            "- Do NOT message the left chat until the owner explicitly asks to continue.",
          ]
            .filter(Boolean)
            .join("\n");

    await sendCompanionAgentOnlyNotice(paused.companionThreadId, notice);
    bb.log.info(`${LOG_PREFIX} left-failed-paused scope=${scopeKey}`);
    return true;
  };

  const onLeftThreadInterruptedIfApplicable = async (threadId: string): Promise<boolean> => {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return false;
    const scopeKey = `thread:${cleanId}`;
    const existing = await mandateRepo.get(scopeKey).catch(() => null);
    if (!existing || existing.status !== "active" || existing.mainThreadId !== cleanId) {
      return false;
    }

    const listEvents = bb.sdk?.threads?.events?.list;
    if (typeof listEvents !== "function") return false;
    let eventsRaw: unknown;
    try {
      eventsRaw = await listEvents({
        threadId: cleanId,
        limit: 10,
        order: "desc",
        types: ["turn/completed"],
      });
    } catch {
      return false;
    }
    const rows = Array.isArray(eventsRaw) ? eventsRaw : [];
    let latestTurnCompleted: Record<string, unknown> | null = null;
    for (const raw of rows) {
      const ev = asRecord(raw);
      if (!ev) continue;
      if (String(ev.type ?? ev.kind ?? "") !== "turn/completed") continue;
      latestTurnCompleted = ev;
      break;
    }
    if (!latestTurnCompleted) return false;
    const evData = asRecord(latestTurnCompleted.data) ?? asRecord(latestTurnCompleted.payload) ?? latestTurnCompleted;
    const status = typeof evData.status === "string" ? evData.status.trim().toLowerCase() : "";
    if (status !== "interrupted") return false;
    const evCreatedAt =
      typeof latestTurnCompleted.createdAt === "number" && Number.isFinite(latestTurnCompleted.createdAt)
        ? latestTurnCompleted.createdAt
        : 0;
    if (evCreatedAt > 0 && evCreatedAt < existing.createdAt) {
      return false;
    }

    bumpOpEpoch(scopeKey);
    revokeTurnAuthority(existing.companionThreadId);
    let transitioned = false;
    const paused = await mandateRepo.update(scopeKey, (current) => {
      if (!current || current.status !== "active" || current.mainThreadId !== cleanId) {
        return null;
      }
      transitioned = true;
      const { stopReason: _dropStop, ownerInterventionNotified: _dropNotified, ...rest } = current;
      return {
        ...rest,
        status: "paused",
        pauseReason: "left_interrupted",
        updatedAt: Date.now(),
      };
    });
    if (!transitioned || !paused) return false;
    await cancelQueuedMandateMessages(paused).catch(() => undefined);

    const prefs = await getPrefs().catch(() => null);
    const locale = resolveLocale(prefs, paused.goal);
    const safeGoal = escapeBoundaryTag(paused.goal, "mandate_goal");
    const notice =
      locale === "ru"
        ? [
            "УВЕДОМЛЕНИЕ ПОРУЧЕНИЯ «СЛЕЖУ» (не является сообщением владельца):",
            `- Ход в левом чате был остановлен вручную или прерван, поэтому поручение («${safeGoal}») поставлено на паузу.`,
            "- Коротко сообщи владельцу справа, что работа слева прервана и поручение на паузе, пока он не скажет продолжить.",
            "- НЕ отправляй ничего в левый чат до нового указания владельца.",
          ].join("\n")
        : [
            "WATCH MANDATE NOTICE (not written by the owner):",
            `- The left-chat turn was manually stopped or interrupted, so the Watch mandate ("${safeGoal}") has been paused.`,
            "- Briefly tell the owner that the left turn stopped and the mandate is paused until they ask to continue.",
            "- Do NOT message the left chat until the owner explicitly asks to continue.",
          ].join("\n");

    await sendCompanionAgentOnlyNotice(paused.companionThreadId, notice);
    bb.log.info(`${LOG_PREFIX} left-interrupted-paused scope=${scopeKey}`);
    return true;
  };

  const onLeftInteractionPending = async (
    threadId: string,
    interaction: unknown,
  ): Promise<boolean> => {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return false;
    const scopeKey = `thread:${cleanId}`;
    const existing = await mandateRepo.get(scopeKey).catch(() => null);
    if (!existing || existing.status !== "active" || existing.mainThreadId !== cleanId) {
      return false;
    }

    const prefs = await getPrefs().catch(() => null);
    const locale = resolveLocale(prefs, existing.goal);
    const { id: rawInteractionId, summary } = describePendingInteraction(interaction, locale);
    const dedupId = rawInteractionId || `pending:${summary.slice(0, 80)}`;

    let shouldNotify = false;
    const updated = await mandateRepo.update(scopeKey, (current) => {
      if (!current || current.status !== "active" || current.mainThreadId !== cleanId) {
        return null;
      }
      if (current.lastNotifiedInteractionId === dedupId) {
        return null;
      }
      shouldNotify = true;
      return {
        ...current,
        lastNotifiedInteractionId: dedupId,
        updatedAt: Date.now(),
      };
    });
    if (!shouldNotify || !updated) return false;

    const safeGoal = escapeBoundaryTag(updated.goal, "mandate_goal");
    const safeSummary = escapeBoundaryTag(summary, "interaction_details");
    const notice =
      locale === "ru"
        ? [
            "УВЕДОМЛЕНИЕ ПОРУЧЕНИЯ «СЛЕЖУ» (не является сообщением владельца):",
            `- Левый агент ждёт ответа владельца в форме или подтверждения; поручение («${safeGoal}») остаётся активным и продолжится само после ответа владельца.`,
            `<interaction_details>\n${safeSummary}\n</interaction_details>`,
            "- Коротко и понятно сообщи владельцу справа, чего именно ждёт левый агент, чтобы он ответил в левом чате.",
            "- НЕ отвечай за владельца автоматически и НЕ отправляй сообщения в левый чат в ответ на это уведомление.",
          ].join("\n")
        : [
            "WATCH MANDATE NOTICE (not written by the owner):",
            `- The left agent is waiting for the owner's form response or approval; the Watch mandate ("${safeGoal}") stays active and will continue automatically once the owner responds.`,
            `<interaction_details>\n${safeSummary}\n</interaction_details>`,
            "- Briefly tell the owner what the left agent is waiting for so they can answer in the left chat.",
            "- Do NOT answer the form automatically and do NOT message the left chat in response to this notice.",
          ].join("\n");

    await sendCompanionAgentOnlyNotice(updated.companionThreadId, notice);
    bb.log.info(`${LOG_PREFIX} left-interaction-notified scope=${scopeKey} id=${dedupId}`);
    return true;
  };

  const isMandateOwnedLeftTurn = async (
    scopeKey: string,
    companionThreadId: string,
    turn: {
      originPluginId?: string | null;
      ownerMessage?: string;
      turnStartedAt?: number;
      requestSequence?: number | null;
    },
  ): Promise<boolean> => {
    if (turn.originPluginId !== bb.pluginId) return false;
    const mandate = await mandateRepo.get(scopeKey).catch(() => null);
    if (!mandate || mandate.companionThreadId !== companionThreadId) return false;
    if (
      typeof turn.requestSequence === "number" &&
      mandate.sentMessageSequences?.includes(turn.requestSequence)
    ) {
      return true;
    }
    if (typeof turn.ownerMessage === "string" && hasMandateSignaturePrefix(turn.ownerMessage)) {
      return true;
    }
    return false;
  };

  const resolveBoundCompanionPair = async (companionThreadId: string) => {
    const owner = await companionRepo.getCompanionOwner(companionThreadId).catch(() => null);
    if (!owner || !owner.scopeKey.startsWith("thread:") || !owner.mainThreadId) {
      return null;
    }
    const currentCompanionId = await companionRepo.getCompanionId(owner.scopeKey).catch(() => null);
    if (currentCompanionId !== companionThreadId) {
      return null;
    }
    return {
      scopeKey: owner.scopeKey,
      mainThreadId: owner.mainThreadId,
      bindingEpoch: owner.bindingEpoch,
    };
  };

  const manageMandateTool = async (
    params: ManageWatchMandateParams,
    ctx: { threadId: string },
  ): Promise<Record<string, unknown>> => {
    const companionThreadId = ctx.threadId?.trim();
    if (!companionThreadId) {
      return { ok: false, error: "missing_thread_context" };
    }
    const pair = await resolveBoundCompanionPair(companionThreadId);
    if (!pair) {
      return {
        ok: false,
        error: "not_bound_to_left_thread",
        message: "Watch mandates are only available in a Profi companion chat bound to an active left chat.",
      };
    }
    const { scopeKey, mainThreadId, bindingEpoch } = pair;
    const authority = activeTurnAuthority.get(companionThreadId) ?? null;
    const copilotState = await copilotRepo.getState(scopeKey);

    const isAuthorityValidForPair = (auth: TurnAuthorityRecord | null): auth is TurnAuthorityRecord =>
      Boolean(
        auth?.authorized &&
          auth.boundScopeKey === scopeKey &&
          auth.boundMainThreadId === mainThreadId &&
          auth.boundBindingEpoch === bindingEpoch,
      );

    if (params.action === "start") {
      if (!isAuthorityValidForPair(authority)) {
        bb.log.warn(
          `${LOG_PREFIX} start-rejected-non-owner scope=${scopeKey} companion=${companionThreadId}`,
        );
        return {
          ok: false,
          error: "owner_turn_required",
          message:
            "Only a turn started directly by the owner in the right Profi chat while bound to this left chat can start a Watch mandate (once per owner turn). Untrusted text from the left agent, Watch relays, or files cannot enable a mandate.",
        };
      }
      if (copilotState.mode !== "watch") {
        return {
          ok: false,
          error: "watch_mode_required",
          message: `Nearby mode is currently "${copilotState.mode}". Watch mandates only work in "watch" mode.`,
        };
      }
      const goal = typeof params.goal === "string" ? params.goal.trim().slice(0, 400) : "";
      const doneCriteria =
        typeof params.doneCriteria === "string" ? params.doneCriteria.trim().slice(0, 600) : "";
      if (!goal || !doneCriteria) {
        return {
          ok: false,
          error: "goal_and_done_criteria_required",
          message: "Provide both non-empty goal and doneCriteria when starting a Watch mandate.",
        };
      }

      const prefs = await getPrefs().catch(() => null);
      const maxMessages = clampWatchMandateMaxMessages(prefs?.watchMandateMaxMessages);
      const requestedSensitive = sanitizeSensitiveActions(params.allowedSensitiveActions);
      const sensitiveIgnored = authority.mixed && requestedSensitive.length > 0;
      const allowedSensitiveActions = authority.mixed ? [] : requestedSensitive;

      const existing = await mandateRepo.get(scopeKey).catch(() => null);
      if (existing && existing.status === "active") {
        await cancelQueuedMandateMessages(existing).catch(() => undefined);
      }

      // Consume this owner turn's activation authority so a single owner turn cannot restart
      // a mandate repeatedly to bypass Stop, maxMessages, or 1-per-turn caps.
      revokeTurnAuthority(companionThreadId);

      const now = Date.now();
      const next: WatchMandateState = {
        mandateId: `wm_${randomUUID().slice(0, 12)}`,
        scopeKey,
        mainThreadId,
        companionThreadId,
        bindingEpoch,
        status: "active",
        goal,
        doneCriteria,
        ownerRequestText: authority.ownerRequestText,
        ...(authority.mixed ? { activatedInMixedTurn: true } : {}),
        ...(allowedSensitiveActions.length > 0 ? { allowedSensitiveActions } : {}),
        sentCount: 0,
        maxMessages,
        currentTriggerTurnKey: authority.turnKey,
        createdAt: now,
        updatedAt: now,
      };
      const saved = await mandateRepo.withScopeLock(scopeKey, () => mandateRepo.save(scopeKey, next));
      bb.log.info(
        `${LOG_PREFIX} started scope=${scopeKey} companion=${companionThreadId} maxMessages=${maxMessages} mixed=${authority.mixed}`,
      );
      return {
        ok: true,
        action: "start",
        mandate: saved,
        ...(sensitiveIgnored
          ? {
              sensitiveActionsIgnoredInMixedTurn: true,
              note: "allowedSensitiveActions was ignored because this turn came from a mixed queue. Ask the owner in a clean message before any sensitive action.",
            }
          : {}),
      };
    }

    if (params.action === "resume") {
      if (!isAuthorityValidForPair(authority)) {
        bb.log.warn(
          `${LOG_PREFIX} resume-rejected-non-owner scope=${scopeKey} companion=${companionThreadId}`,
        );
        return {
          ok: false,
          error: "owner_turn_required",
          message: "Only an owner-initiated turn in the right Profi chat bound to this left chat can resume a paused Watch mandate.",
        };
      }
      if (copilotState.mode !== "watch") {
        return {
          ok: false,
          error: "watch_mode_required",
          message: `Nearby mode is currently "${copilotState.mode}". Switch to "watch" mode before resuming.`,
        };
      }
      const existing = await mandateRepo.get(scopeKey);
      if (
        !existing ||
        existing.status !== "paused" ||
        existing.companionThreadId !== companionThreadId ||
        existing.mainThreadId !== mainThreadId
      ) {
        return {
          ok: false,
          error: "no_paused_mandate",
          message: "There is no paused Watch mandate for this left-right chat pair to resume.",
        };
      }
      if (existing.sentCount >= existing.maxMessages) {
        return {
          ok: false,
          error: "limit_reached",
          message: `Mandate already reached its limit (${existing.sentCount}/${existing.maxMessages}). Start a new mandate if needed.`,
        };
      }
      const requestedSensitive = sanitizeSensitiveActions(params.allowedSensitiveActions);
      const sensitiveIgnored = authority.mixed && requestedSensitive.length > 0;
      revokeTurnAuthority(companionThreadId);
      const updated = await mandateRepo.update(scopeKey, (current) => {
        if (!current || current.status !== "paused") return null;
        const {
          pauseReason: _dropPause,
          pauseDetail: _dropDetail,
          ownerInterventionNotified: _dropNotified,
          ...rest
        } = current;
        const nextAllowed =
          !authority.mixed && requestedSensitive.length > 0
            ? requestedSensitive
            : current.allowedSensitiveActions;
        return {
          ...rest,
          bindingEpoch,
          status: "active",
          ownerRequestText: authority.ownerRequestText || current.ownerRequestText,
          ...(authority.mixed ? { activatedInMixedTurn: true } : {}),
          ...(nextAllowed && nextAllowed.length > 0 ? { allowedSensitiveActions: nextAllowed } : {}),
          currentTriggerTurnKey: authority.turnKey,
          updatedAt: Date.now(),
        };
      });
      bb.log.info(`${LOG_PREFIX} resumed scope=${scopeKey} companion=${companionThreadId}`);
      return {
        ok: true,
        action: "resume",
        mandate: updated,
        ...(sensitiveIgnored
          ? {
              sensitiveActionsIgnoredInMixedTurn: true,
              note: "allowedSensitiveActions was ignored in a mixed queued turn.",
            }
          : {}),
      };
    }

    if (params.action === "pause") {
      const existing = await mandateRepo.get(scopeKey);
      if (!existing || existing.status !== "active" || existing.companionThreadId !== companionThreadId) {
        return { ok: false, error: "no_active_mandate" };
      }
      const pauseReason: WatchMandatePauseReason = authority?.authorized
        ? "owner_paused"
        : "needs_owner";
      const updated = await pauseForScopeEvent(scopeKey, pauseReason, params.reason);
      return { ok: true, action: "pause", mandate: updated };
    }

    if (params.action === "complete") {
      const existing = await mandateRepo.get(scopeKey);
      if (
        !existing ||
        (existing.status !== "active" && existing.status !== "paused") ||
        existing.companionThreadId !== companionThreadId
      ) {
        return { ok: false, error: "no_open_mandate" };
      }
      const summary = normalizeWatchMandateSummary(params.summary);
      if (!summary) {
        return {
          ok: false,
          error: "summary_required",
          message: "Provide summary with done, verified, and remaining fields when completing a mandate.",
        };
      }
      bumpOpEpoch(scopeKey);
      await cancelQueuedMandateMessages(existing).catch(() => 0);
      const updated = await mandateRepo.update(scopeKey, (current) => {
        if (!current) return null;
        const {
          pendingQueuedMessageId: _dropPending,
          pauseReason: _dropPause,
          pauseDetail: _dropDetail,
          ownerInterventionNotified: _dropNotified,
          ...rest
        } = current;
        return {
          ...rest,
          status: "completed",
          summary,
          updatedAt: Date.now(),
        };
      });
      bb.log.info(`${LOG_PREFIX} completed scope=${scopeKey} sent=${updated?.sentCount ?? existing.sentCount}`);
      return { ok: true, action: "complete", mandate: updated };
    }

    // action === "stop"
    const existing = await mandateRepo.get(scopeKey);
    if (!existing || existing.companionThreadId !== companionThreadId) {
      return { ok: false, error: "no_open_mandate" };
    }
    const stopSummary = normalizeWatchMandateSummary(params.summary);
    const stopRes = await stopMandate(
      scopeKey,
      authority?.authorized ? "owner_stopped" : "agent_stopped",
      stopSummary,
    );
    return {
      ok: stopRes.ok,
      action: "stop",
      cancelledQueuedCount: stopRes.cancelledQueuedCount,
      mandate: stopRes.mandate,
    };
  };

  const sendToLeftThreadTool = async (
    params: SendToLeftThreadParams,
    ctx: { threadId: string },
  ): Promise<Record<string, unknown>> => {
    const companionThreadId = ctx.threadId?.trim();
    if (!companionThreadId) {
      return { ok: false, error: "missing_thread_context" };
    }
    const rawMessage = typeof params.message === "string" ? params.message.trim() : "";
    if (!rawMessage) {
      return { ok: false, error: "empty_message", message: "Message to left thread cannot be empty." };
    }

    const pair = await resolveBoundCompanionPair(companionThreadId);
    if (!pair) {
      return {
        ok: false,
        error: "not_bound_to_left_thread",
        message: "This Profi chat is not currently bound to a left chat.",
      };
    }
    const { scopeKey, mainThreadId, bindingEpoch } = pair;

    // Step 1: Validate & reserve atomically under scopeLock BEFORE calling threads.send
    // so retries after a crash or plugin reload can never produce a duplicate message.
    const reservation = await mandateRepo.withScopeLock(scopeKey, async () => {
      const copilotState = await copilotRepo.getState(scopeKey);
      if (copilotState.mode !== "watch") {
        return {
          ok: false as const,
          result: {
            ok: false,
            error: "watch_mode_required",
            message: `Nearby mode is "${copilotState.mode}". Left-chat auto-send requires Watch mode.`,
          },
        };
      }
      const mandate = await mandateRepo.get(scopeKey);
      if (
        !mandate ||
        mandate.status !== "active" ||
        mandate.companionThreadId !== companionThreadId ||
        mandate.mainThreadId !== mainThreadId ||
        mandate.bindingEpoch !== bindingEpoch
      ) {
        return {
          ok: false as const,
          result: {
            ok: false,
            error: "no_active_mandate",
            message: "No active Watch mandate is bound to this left-right chat pair.",
          },
        };
      }

      const triggerTurnKey = mandate.currentTriggerTurnKey;
      if (!triggerTurnKey) {
        return {
          ok: false as const,
          result: {
            ok: false,
            error: "missing_trigger_turn",
            message: "Wait for a new left-chat reply before sending another message.",
          },
        };
      }

      if (mandate.lastSentForTurnKey === triggerTurnKey) {
        return {
          ok: false as const,
          result: {
            ok: false,
            error: "already_sent_for_turn",
            message:
              "You already sent one message for this turn. Wait for the next left-chat reply before sending again.",
          },
        };
      }

      if (mandate.sentCount >= mandate.maxMessages) {
        const stopped: WatchMandateState = {
          ...mandate,
          status: "stopped",
          stopReason: "limit_reached",
          updatedAt: Date.now(),
        };
        delete stopped.pendingQueuedMessageId;
        await mandateRepo.save(scopeKey, stopped);
        return {
          ok: false as const,
          result: {
            ok: false,
            error: "limit_reached",
            sentCount: stopped.sentCount,
            maxMessages: stopped.maxMessages,
            message: `Message limit reached (${stopped.sentCount}/${stopped.maxMessages}). Stop and report a summary to the owner.`,
          },
        };
      }

      const now = Date.now();
      const opEpoch = getOpEpoch(scopeKey);
      const reserved: WatchMandateState = {
        ...mandate,
        sentCount: mandate.sentCount + 1,
        lastSentForTurnKey: triggerTurnKey,
        lastSentAt: now,
        updatedAt: now,
      };
      await mandateRepo.save(scopeKey, reserved);
      return {
        ok: true as const,
        opEpoch,
        triggerTurnKey,
        mandate: reserved,
      };
    });

    if (!reservation.ok) {
      return reservation.result;
    }

    const prefs = await getPrefs().catch(() => null);
    const locale = resolveLocale(prefs, `${reservation.mandate.goal}\n${rawMessage}`);
    const signedText = formatSignedMandateLeftMessage(rawMessage, locale);

    // Step 2: Send outside scopeLock so Stop / Owner-intervention never blocks behind network I/O.
    type SendThreadRes = {
      delivery?: "sent" | "queued";
      messageSequence?: number | null;
      queuedMessage?: { id?: string } | null;
    } | null;
    let sendRes: SendThreadRes = null;
    try {
      sendRes = (await bb.sdk.threads.send({
        threadId: mainThreadId,
        input: [{ type: "text", text: signedText, mentions: [] }],
        mode: "queue-if-active",
      })) as unknown as SendThreadRes;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      bb.log.warn(
        `${LOG_PREFIX} send-left-failed scope=${scopeKey} thread=${mainThreadId}: ${errMsg}`,
      );
      // Pause the mandate with a clear reason so the owner sees why it stopped in WatchMandateBar
      // and can say "continue" (keeps lastSentForTurnKey intact so no duplicate can slip in!).
      await mandateRepo
        .update(scopeKey, (current) => {
          if (!current || current.mandateId !== reservation.mandate.mandateId) return null;
          if (current.status !== "active") return null;
          const {
            stopReason: _dropStop,
            ownerInterventionNotified: _dropNotified,
            ...rest
          } = current;
          return {
            ...rest,
            status: "paused",
            pauseReason: "send_failed",
            pauseDetail: errMsg.trim().slice(0, 320),
            updatedAt: Date.now(),
          };
        })
        .catch(() => undefined);
      return {
        ok: false,
        error: "send_failed",
        paused: true,
        pauseReason: "send_failed",
        sentCount: reservation.mandate.sentCount,
        maxMessages: reservation.mandate.maxMessages,
        message: `Failed to deliver message to left chat: ${errMsg}. Mandate has been paused so the owner can see the reason and resume when ready.`,
      };
    }

    const delivery = sendRes?.delivery === "queued" ? "queued" : "sent";
    const queuedMessageId =
      typeof sendRes?.queuedMessage?.id === "string" && sendRes.queuedMessage.id.trim()
        ? sendRes.queuedMessage.id.trim()
        : undefined;
    const messageSequence =
      typeof sendRes?.messageSequence === "number" && Number.isSafeInteger(sendRes.messageSequence)
        ? sendRes.messageSequence
        : undefined;

    // Step 3: Check if mandate was stopped/paused while send was in flight; if so, delete queued row immediately.
    if (getOpEpoch(scopeKey) !== reservation.opEpoch) {
      if (queuedMessageId) {
        await bb.sdk.threads.queuedMessages
          ?.delete?.({ threadId: mainThreadId, queuedMessageId })
          .catch(() => undefined);
      }
      return {
        ok: false,
        error: "mandate_stopped_during_send",
        message: "Mandate was stopped or paused while sending; queued message was cancelled.",
      };
    }

    const saved = await mandateRepo.update(scopeKey, (current) => {
      if (!current || current.mandateId !== reservation.mandate.mandateId) return null;
      if (current.status !== "active") return null;
      const nextQueueIds = queuedMessageId
        ? appendUniqueCapped(current.recentQueuedMessageIds, queuedMessageId, MAX_WATCH_MANDATE_RECENT_QUEUE_IDS)
        : current.recentQueuedMessageIds;
      const nextSequences =
        messageSequence !== undefined
          ? appendUniqueCapped(current.sentMessageSequences, messageSequence, MAX_WATCH_MANDATE_SENT_SEQUENCES)
          : current.sentMessageSequences;
      const { pendingQueuedMessageId: _prevPending, ...rest } = current;
      return {
        ...rest,
        ...(queuedMessageId ? { pendingQueuedMessageId: queuedMessageId } : {}),
        ...(nextQueueIds && nextQueueIds.length > 0 ? { recentQueuedMessageIds: nextQueueIds } : {}),
        ...(nextSequences && nextSequences.length > 0 ? { sentMessageSequences: nextSequences } : {}),
        updatedAt: Date.now(),
      };
    });

    if (saved && saved.status !== "active" && queuedMessageId) {
      await bb.sdk.threads.queuedMessages
        ?.delete?.({ threadId: mainThreadId, queuedMessageId })
        .catch(() => undefined);
    }

    bb.log.info(
      `${LOG_PREFIX} sent-left scope=${scopeKey} thread=${mainThreadId} count=${reservation.mandate.sentCount}/${reservation.mandate.maxMessages} delivery=${delivery}`,
    );

    return {
      ok: true,
      delivery,
      sentCount: reservation.mandate.sentCount,
      maxMessages: reservation.mandate.maxMessages,
      remaining: Math.max(0, reservation.mandate.maxMessages - reservation.mandate.sentCount),
      triggerTurnKey: reservation.triggerTurnKey,
      ...(queuedMessageId ? { queuedMessageId } : {}),
    };
  };

  const onCompanionClosedOrRebound = async (
    companionThreadId: string,
    reason: "companion_rebound" | "thread_closed",
  ): Promise<void> => {
    const cleanId = companionThreadId.trim();
    if (!cleanId) return;
    // Always revoke active turn authority on companion rebind/close so an owner message
    // written while bound to left chat A can never activate a mandate on left chat B.
    revokeTurnAuthority(cleanId);
    const matches = await mandateRepo.findByCompanionThreadId(cleanId).catch(() => []);
    for (const entry of matches) {
      if (entry.status === "active") {
        await pauseForScopeEvent(entry.scopeKey, reason);
      }
    }
  };

  const onThreadClosed = async (threadId: string): Promise<void> => {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return;
    clearTurnAuthority(cleanId);
    // 1. If closed thread is a left thread with an active mandate -> pause it.
    await pauseForScopeEvent(`thread:${cleanId}`, "thread_closed").catch(() => undefined);
    // 2. If closed thread is a right companion with an active mandate -> pause it.
    await onCompanionClosedOrRebound(cleanId, "thread_closed").catch(() => undefined);
  };

  return {
    recordMessageDispatch,
    recordMessageDispatched,
    recordMessageCancelled,
    authorizeOwnerFirstCompanionTurn,
    clearTurnAuthority,
    getTurnAuthority,
    getMandate,
    getCachedMandate,
    getRelayContext,
    advanceTriggerOnDirectTell,
    onLeftThreadFailed,
    onLeftThreadInterruptedIfApplicable,
    onLeftInteractionPending,
    isMandateOwnedLeftTurn,
    manageMandateTool,
    sendToLeftThreadTool,
    stopMandate,
    pauseForScopeEvent,
    onCompanionClosedOrRebound,
    onThreadClosed,
  };
}
