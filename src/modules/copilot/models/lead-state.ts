import type {
  CopilotProposal,
  CopilotRoute,
  LeadCycleState,
  LeadStage,
} from "./types.ts";

export const LEAD_STAGES: readonly LeadStage[] = [
  "explore",
  "plan",
  "improve",
  "implement",
  "verify",
  "commit",
];

export function createDefaultLeadCycleState(now = Date.now()): LeadCycleState {
  return {
    currentStage: "explore",
    completedStages: [],
    updatedAt: now,
  };
}

export function advanceLeadStage(
  cycle: LeadCycleState | undefined,
  targetStage: LeadStage,
  now = Date.now(),
): LeadCycleState {
  const targetIdx = LEAD_STAGES.indexOf(targetStage);
  const completedSet = new Set<LeadStage>(cycle?.completedStages ?? []);
  for (let i = 0; i < targetIdx; i += 1) {
    completedSet.add(LEAD_STAGES[i]);
  }
  const completedStages = LEAD_STAGES.filter((s) => completedSet.has(s));
  return {
    currentStage: targetStage,
    completedStages,
    updatedAt: now,
  };
}

/**
 * Advances the active stage forward for automatic run/dispatch transitions
 * without rewinding past a later stage that is already in progress.
 */
export function progressLeadStage(
  cycle: LeadCycleState | undefined,
  targetStage: LeadStage,
  now = Date.now(),
): LeadCycleState {
  const targetIdx = LEAD_STAGES.indexOf(targetStage);
  const currentIdx = cycle ? LEAD_STAGES.indexOf(cycle.currentStage) : -1;
  const completedSet = new Set<LeadStage>(cycle?.completedStages ?? []);
  for (let i = 0; i < targetIdx; i += 1) {
    completedSet.add(LEAD_STAGES[i]);
  }
  const completedStages = LEAD_STAGES.filter((s) => completedSet.has(s));
  const nextStage: LeadStage =
    currentIdx > targetIdx ? cycle!.currentStage : targetStage;
  return {
    currentStage: nextStage,
    completedStages,
    updatedAt: now,
  };
}

export function completeLeadStage(
  cycle: LeadCycleState | undefined,
  stage: LeadStage,
  now = Date.now(),
): LeadCycleState {
  const stageIdx = LEAD_STAGES.indexOf(stage);
  const completedSet = new Set<LeadStage>(cycle?.completedStages ?? []);
  completedSet.add(stage);
  const completedStages = LEAD_STAGES.filter((s) => completedSet.has(s));
  const candidateNextStage: LeadStage =
    stageIdx >= 0 && stageIdx + 1 < LEAD_STAGES.length
      ? LEAD_STAGES[stageIdx + 1]
      : "commit";
  const currentIdx = cycle ? LEAD_STAGES.indexOf(cycle.currentStage) : -1;
  const candidateIdx = LEAD_STAGES.indexOf(candidateNextStage);
  const nextStage: LeadStage =
    currentIdx > candidateIdx ? cycle!.currentStage : candidateNextStage;
  return {
    currentStage: nextStage,
    completedStages,
    updatedAt: now,
  };
}

export type ConfirmProposalCheckResult =
  | { ok: true }
  | {
      ok: false;
      code: "not-found" | "already-confirmed" | "already-rejected" | "invalid-state";
    };

export function canConfirmProposal(
  proposal: CopilotProposal | undefined,
): ConfirmProposalCheckResult {
  if (!proposal) {
    return { ok: false, code: "not-found" };
  }
  switch (proposal.status) {
    case "pending":
      return { ok: true };
    case "rejected":
      return { ok: false, code: "already-rejected" };
    case "launching":
    case "running":
    case "awaiting_decision":
    case "completed":
    case "failed":
      return { ok: false, code: "already-confirmed" };
    default:
      return { ok: false, code: "invalid-state" };
  }
}

export type ValidateRelativePlanPathResult =
  | { ok: true; planPath: string }
  | { ok: false; code: "empty" | "absolute" | "traversal" | "not-markdown" };

export function validateRelativePlanPath(rawPath: string): ValidateRelativePlanPathResult {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    return { ok: false, code: "empty" };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) {
    return { ok: false, code: "absolute" };
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "..")) {
    return { ok: false, code: "traversal" };
  }
  if (!normalized.toLowerCase().endsWith(".md")) {
    return { ok: false, code: "not-markdown" };
  }
  return { ok: true, planPath: normalized };
}

export function mapHandoffStatusToLeadStage(handoffStatus: string | undefined): LeadStage | null {
  if (typeof handoffStatus !== "string") return null;
  const normalized = handoffStatus.trim().toLowerCase();
  if (!normalized) return null;

  switch (normalized) {
    case "explore":
    case "exploring":
    case "research":
    case "researching":
      return "explore";
    case "plan":
    case "planning":
    case "queued":
    case "pending":
      return "plan";
    case "improve":
    case "improving":
    case "refine":
    case "refining":
      return "improve";
    case "implement":
    case "implementing":
    case "running":
    case "in_progress":
    case "in-progress":
    case "working":
      return "implement";
    case "verify":
    case "verifying":
    case "review":
    case "reviewing":
    case "testing":
      return "verify";
    case "done":
    case "verified":
    case "completed":
    case "complete":
    case "finished":
    case "commit":
    case "committed":
      return "commit";
    default:
      return null;
  }
}

export interface LeadReturnSummaryInput {
  route: CopilotRoute;
  stage: LeadStage;
  done: string;
  unverified: string;
  decisionNeeded: string;
  locale: "en" | "ru";
}

export function formatLeadReturnSummary(input: LeadReturnSummaryInput): string {
  const isRu = input.locale === "ru";
  const done = input.done.trim() || (isRu ? "Нет подробностей." : "No details reported.");
  const unverified = input.unverified.trim() || (isRu ? "Не указано." : "Not specified.");
  const decisionNeeded =
    input.decisionNeeded.trim() ||
    (isRu ? "Подтвердите переход к следующему шагу." : "Confirm moving to the next step.");

  if (isRu) {
    return [
      `Что сделано: ${done}`,
      `Что не проверено: ${unverified}`,
      `Какое решение нужно: ${decisionNeeded}`,
    ].join("\n");
  }

  return [
    `What was done: ${done}`,
    `What is unverified: ${unverified}`,
    `Decision needed: ${decisionNeeded}`,
  ].join("\n");
}

function extractJsonCandidate(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    const inner = fenced[1].trim();
    if (inner) return inner;
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }

  return null;
}

function cleanStringField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

const STAGE_DISPLAY_LABELS: Record<"en" | "ru", Record<LeadStage, string>> = {
  en: {
    explore: "Explore",
    plan: "Plan",
    improve: "Improve",
    implement: "Implement",
    verify: "Verify",
    commit: "Commit",
  },
  ru: {
    explore: "Изучение",
    plan: "План",
    improve: "Улучшение",
    implement: "Реализация",
    verify: "Проверка",
    commit: "Фиксация",
  },
};

const MANUAL_REVIEW_REASON_LABELS: Record<"en" | "ru", Record<string, string>> = {
  en: {
    max_iterations: "Automatic review reached its iteration limit.",
    new_blockers_after_rework: "New blocking review findings appeared after rework.",
    malformed_review_output_fallback:
      "Reviewer returned an unstructured report — manual review is required.",
  },
  ru: {
    max_iterations: "Достигнут лимит итераций автоматического ревью.",
    new_blockers_after_rework: "После доработки появились новые блокирующие замечания.",
    malformed_review_output_fallback:
      "Ревьюер вернул неструктурированный отчёт — требуется ручная проверка.",
  },
};

export function formatHandoffManualReviewReason(
  rawReason: string | undefined,
  locale: "en" | "ru",
): string | undefined {
  const cleaned = cleanStringField(rawReason);
  if (!cleaned) return undefined;
  const normalized = cleaned.toLowerCase();
  const known = MANUAL_REVIEW_REASON_LABELS[locale][normalized];
  if (known) return known;
  if (/^[a-z0-9_]+$/.test(normalized) && normalized.includes("_")) {
    const humanized = normalized.replace(/_/g, " ");
    return locale === "ru"
      ? `Требуется ручная проверка (${humanized}).`
      : `Manual review required (${humanized}).`;
  }
  return cleaned;
}

function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod100 = Math.abs(n) % 100;
  if (mod100 >= 11 && mod100 <= 14) return many;
  const mod10 = mod100 % 10;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function formatRetryAfterLabel(
  rawRetryAfter: string | undefined,
  locale: "en" | "ru",
  opts?: { nowMs?: number },
): string | undefined {
  const cleaned = cleanStringField(rawRetryAfter);
  if (!cleaned) return undefined;
  // Parse ISO 8601 / RFC date strings while preserving already-human phrases as-is.
  const looksLikeTimestamp =
    /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}|$)/.test(cleaned) ||
    /^[A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}/.test(cleaned);
  if (!looksLikeTimestamp) return cleaned;
  const parsedMs = Date.parse(cleaned);
  if (!Number.isFinite(parsedMs)) return cleaned;

  const nowMs = opts?.nowMs ?? Date.now();
  const diffMs = parsedMs - nowMs;

  if (diffMs <= 30_000) {
    return locale === "ru" ? "в ближайшее время" : "soon";
  }

  const totalMinutes = Math.max(1, Math.round(diffMs / 60_000));
  if (totalMinutes < 60) {
    return locale === "ru"
      ? `примерно через ${totalMinutes} ${pluralRu(totalMinutes, "минуту", "минуты", "минут")}`
      : `in about ${totalMinutes} ${totalMinutes === 1 ? "minute" : "minutes"}`;
  }

  const totalHours = Math.round(diffMs / 3_600_000);
  if (totalHours < 24) {
    return locale === "ru"
      ? `примерно через ${totalHours} ${pluralRu(totalHours, "час", "часа", "часов")}`
      : `in about ${totalHours} ${totalHours === 1 ? "hour" : "hours"}`;
  }

  const totalDays = Math.max(1, Math.round(diffMs / 86_400_000));
  return locale === "ru"
    ? `примерно через ${totalDays} ${pluralRu(totalDays, "день", "дня", "дней")}`
    : `in about ${totalDays} ${totalDays === 1 ? "day" : "days"}`;
}

export interface LeadPauseNoticeInput {
  handoffStatus: string;
  stage: LeadStage;
  pauseReason?: string;
  retryAfter?: string;
  manualReviewRequired?: boolean;
  manualReviewReason?: string;
  nowMs?: number;
  locale: "en" | "ru";
}

export function formatLeadPauseNotice(input: LeadPauseNoticeInput): string {
  const isRu = input.locale === "ru";
  const normalized = input.handoffStatus.trim().toLowerCase();
  const stageLabel = STAGE_DISPLAY_LABELS[input.locale][input.stage];
  const reason =
    cleanStringField(input.pauseReason) ??
    formatHandoffManualReviewReason(input.manualReviewReason, input.locale);
  const retryAfter = formatRetryAfterLabel(input.retryAfter, input.locale, {
    nowMs: input.nowMs,
  });

  if (normalized === "stopped") {
    if (isRu) {
      return [
        "Handoff на паузе: цикл остановлен.",
        reason ? `Причина: ${reason}` : null,
        "Какое решение нужно: откройте тред Handoff, чтобы возобновить ту же задачу, или нажмите «Больше не следить» на карточке.",
      ]
        .filter(Boolean)
        .join("\n");
    }
    return [
      "Handoff paused: the run was stopped.",
      reason ? `Reason: ${reason}` : null,
      'Decision needed: open the Handoff thread to resume the same task, or click "Stop tracking" on the card.',
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (retryAfter) {
    if (isRu) {
      return [
        `Handoff на паузе на этапе «${stageLabel}» и повторит попытку сам (${retryAfter}).`,
        reason ? `Причина: ${reason}` : null,
        "Действие не обязательно — можно дождаться автоматического продолжения или открыть тред Handoff, чтобы вмешаться раньше.",
      ]
        .filter(Boolean)
        .join("\n");
    }
    return [
      `Handoff is paused at "${stageLabel}" and will retry automatically (${retryAfter}).`,
      reason ? `Reason: ${reason}` : null,
      "No action required — wait for the automatic retry or open the Handoff thread to intervene earlier.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (input.manualReviewRequired) {
    if (isRu) {
      return [
        `Handoff на паузе на этапе «${stageLabel}»: требуется ручная проверка.`,
        `Причина: ${reason ?? "нужно посмотреть замечания ревью в треде Handoff."}`,
        "Какое решение нужно: откройте тред Handoff, проверьте замечания и подтвердите результат или отправьте на доработку.",
      ].join("\n");
    }
    return [
      `Handoff is paused at "${stageLabel}": manual review is required.`,
      `Reason: ${reason ?? "review the blocking findings in the Handoff thread."}`,
      "Decision needed: open the Handoff thread, check the findings, and approve or request changes.",
    ].join("\n");
  }

  if (isRu) {
    return [
      `Handoff на паузе на этапе «${stageLabel}» и ждёт вашего решения.`,
      `Причина: ${reason ?? "нужно проверить замечание или ограничение в треде Handoff."}`,
      "Какое решение нужно: откройте тред Handoff, посмотрите причину паузы и продолжите или скорректируйте шаг.",
    ].join("\n");
  }
  return [
    `Handoff is paused at "${stageLabel}" and waiting for your decision.`,
    `Reason: ${reason ?? "review the blocker or pause note in the Handoff thread."}`,
    "Decision needed: open the Handoff thread, review the pause reason, and resume or adjust the step.",
  ].join("\n");
}

export interface LeadSummaryFallback {
  route: CopilotRoute;
  stage: LeadStage;
  locale: "en" | "ru";
  error?: string;
  awaitingOwnerApproval?: boolean;
}

export interface ParsedLeadSummary {
  done: string;
  unverified: string;
  decisionNeeded: string;
}

export function parseLeadSummaryOutput(
  rawText: string,
  fallback: LeadSummaryFallback,
): ParsedLeadSummary {
  const isRu = fallback.locale === "ru";
  const errorText = cleanStringField(fallback.error);

  const defaultDone = errorText
    ? isRu
      ? `Запуск на этапе «${fallback.stage}» завершился с ошибкой: ${errorText}`
      : `The "${fallback.stage}" step failed: ${errorText}`
    : isRu
      ? `Этап «${fallback.stage}» завершён (${fallback.route}).`
      : `The "${fallback.stage}" step finished (${fallback.route}).`;

  const defaultUnverified = errorText
    ? isRu
      ? "Изменения и проверки могли не выполниться полностью."
      : "Changes and checks may not have completed."
    : isRu
      ? "Результат ещё не проверен вручную."
      : "Result has not been manually verified yet.";

  const approvalDecision = isRu
    ? "Примите результат в Handoff (подтвердите завершение) или запросите доработку."
    : "Approve the finished work in Handoff or request changes.";

  const defaultDecision = errorText
    ? isRu
      ? "Решите, повторить ли шаг или скорректировать задачу."
      : "Decide whether to retry this step or adjust the task."
    : fallback.awaitingOwnerApproval
      ? approvalDecision
      : isRu
        ? "Подтвердите переход к следующему этапу или уточните правки."
        : "Confirm moving to the next step or request adjustments.";

  if (typeof rawText === "string" && rawText.trim()) {
    const candidate = extractJsonCandidate(rawText);
    if (candidate) {
      try {
        const parsed = JSON.parse(candidate) as Record<string, unknown> | null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const done = cleanStringField(parsed.done);
          const unverified = cleanStringField(parsed.unverified);
          const parsedDecision =
            cleanStringField(parsed.decisionNeeded) ?? cleanStringField(parsed.decision_needed);
          if (done || unverified || parsedDecision) {
            const decisionNeeded = fallback.awaitingOwnerApproval
              ? parsedDecision &&
                /(прим|приём|подтверд|одобр|handoff|approv|accept|review)/i.test(parsedDecision)
                ? parsedDecision
                : approvalDecision
              : parsedDecision ?? defaultDecision;
            return {
              done: done ?? defaultDone,
              unverified: unverified ?? defaultUnverified,
              decisionNeeded,
            };
          }
        }
      } catch {
        // fall through to fallback
      }
    }
  }

  return {
    done: defaultDone,
    unverified: defaultUnverified,
    decisionNeeded: defaultDecision,
  };
}
