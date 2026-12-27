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

export interface LeadSummaryFallback {
  route: CopilotRoute;
  stage: LeadStage;
  locale: "en" | "ru";
  error?: string;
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

  const defaultDecision = errorText
    ? isRu
      ? "Решите, повторить ли шаг или скорректировать задачу."
      : "Decide whether to retry this step or adjust the task."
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
          const decisionNeeded =
            cleanStringField(parsed.decisionNeeded) ?? cleanStringField(parsed.decision_needed);
          if (done || unverified || decisionNeeded) {
            return {
              done: done ?? defaultDone,
              unverified: unverified ?? defaultUnverified,
              decisionNeeded: decisionNeeded ?? defaultDecision,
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
