import { experimental_useRpcQuery, useRealtime } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "../../../client-contract";
import { COPILOT_CHANGED_EVENT } from "../../../events";
import type { I18nKey } from "../../i18n/index";
import { useProfiLocale } from "../../i18n/ui/use-locale";
import { LEAD_STAGES, createDefaultLeadCycleState } from "../models/lead-state";
import type { LeadStage } from "../models/types";

export interface LeadProgressBarProps {
  scopeKey: string;
}

const STAGE_LABEL_KEYS: Record<LeadStage, I18nKey> = {
  explore: "copilot.lead.stage.explore",
  plan: "copilot.lead.stage.plan",
  improve: "copilot.lead.stage.improve",
  implement: "copilot.lead.stage.implement",
  verify: "copilot.lead.stage.verify",
  commit: "copilot.lead.stage.commit",
};

export function LeadProgressBar({ scopeKey }: LeadProgressBarProps) {
  const { tr } = useProfiLocale();

  const stateQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getCopilotState",
    input: { scopeKey },
    enabled: Boolean(scopeKey),
  });

  useRealtime(COPILOT_CHANGED_EVENT, (payload) => {
    const rec =
      payload && typeof payload === "object"
        ? (payload as { scopeKey?: unknown })
        : null;
    if (rec?.scopeKey === scopeKey) {
      void stateQuery.refetch();
    }
  });

  const state = stateQuery.data;
  if (!state || state.mode !== "lead") {
    return null;
  }

  const cycle = state.leadCycle ?? createDefaultLeadCycleState();
  const completedSet = new Set<LeadStage>(cycle.completedStages);

  return (
    <nav className="pe-lead-progress" aria-label={tr("copilot.lead.progressLabel")}>
      <ol className="pe-lead-steps">
        {LEAD_STAGES.map((stage, idx) => {
          const isCurrent = stage === cycle.currentStage;
          const isCompleted = completedSet.has(stage) && (!isCurrent || stage === "commit");
          const stepState = isCompleted ? "completed" : isCurrent ? "active" : "upcoming";
          const label = tr(STAGE_LABEL_KEYS[stage]);

          return (
            <li
              key={stage}
              className={`pe-lead-step state-${stepState}`}
              aria-current={stepState === "active" ? "step" : undefined}
              title={label}
            >
              <span className="pe-lead-step-dot" aria-hidden="true">
                {isCompleted ? "✓" : idx + 1}
              </span>
              <span className="pe-lead-step-label">{label}</span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
