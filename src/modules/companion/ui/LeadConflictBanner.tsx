import type { LeadBlockingRunSummary } from "../../../client-contract";
import type { I18nKey } from "../../i18n/index";

export interface LeadConflictBannerProps {
  action: "select" | "reset" | "archive";
  runs: readonly LeadBlockingRunSummary[];
  busy?: boolean;
  onWait: () => void;
  onStopAndProceed: () => void;
  tr: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

const STAGE_LABEL_KEYS: Record<string, I18nKey> = {
  explore: "copilot.lead.stage.explore",
  plan: "copilot.lead.stage.plan",
  improve: "copilot.lead.stage.improve",
  implement: "copilot.lead.stage.implement",
  verify: "copilot.lead.stage.verify",
  commit: "copilot.lead.stage.commit",
};

const MAX_VISIBLE_RUNS = 3;

export function LeadConflictBanner({
  action,
  runs,
  busy = false,
  onWait,
  onStopAndProceed,
  tr,
}: LeadConflictBannerProps) {
  const visibleRuns = runs.slice(0, MAX_VISIBLE_RUNS);

  return (
    <div className="pe-lead-conflict-banner" role="alert">
      <div className="pe-lead-conflict-head">
        <span>⚠ {tr("leadConflictTitle")}</span>
      </div>
      <p className="pe-lead-conflict-body">
        {tr("leadConflictBody", { count: runs.length })}
      </p>
      {visibleRuns.length > 0 && (
        <ul className="pe-lead-conflict-runs">
          {visibleRuns.map((run) => {
            const stageKey = STAGE_LABEL_KEYS[run.stage];
            const stageLabel = stageKey ? tr(stageKey) : run.stage;
            const detail = run.title?.trim() || run.route;
            return (
              <li key={run.proposalId}>
                <strong>{stageLabel}</strong>
                {detail ? ` · ${detail}` : ""}
              </li>
            );
          })}
        </ul>
      )}
      <div className="pe-lead-conflict-actions">
        <button
          type="button"
          className="pe-btn-secondary"
          disabled={busy}
          onClick={onWait}
        >
          {tr("leadConflictWaitBtn")}
        </button>
        <button
          type="button"
          className="pe-btn-primary"
          disabled={busy}
          onClick={onStopAndProceed}
        >
          {action === "reset"
            ? tr("leadConflictStopResetBtn")
            : action === "archive"
              ? tr("leadConflictStopArchiveBtn")
              : tr("leadConflictStopBtn")}
        </button>
      </div>
    </div>
  );
}
