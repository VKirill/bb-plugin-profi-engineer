import { useCallback, useRef, useState } from "react";
import { Markdown, experimental_useRpcQuery, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "../../../client-contract";
import type { rpcContract } from "../../../contract";
import { COPILOT_CHANGED_EVENT } from "../../../events";
import type { ProfiCardProposal } from "../../../types";
import type { I18nKey } from "../../i18n/index";
import { useProfiLocale } from "../../i18n/ui/use-locale";
import { useCompanionTarget } from "../../companion/ui/companion-target-store";
import type { CopilotProposalStatus, CopilotRoute, LeadStage } from "../models/types";

export interface RouteProposalCardProps {
  proposal: ProfiCardProposal;
  companionThreadId?: string;
}

const ROUTE_LABEL_KEYS: Record<CopilotRoute, I18nKey> = {
  self: "copilot.lead.route.self",
  "left-thread": "copilot.lead.route.left-thread",
  "new-thread": "copilot.lead.route.new-thread",
  handoff: "copilot.lead.route.handoff",
};

const STAGE_LABEL_KEYS: Record<LeadStage, I18nKey> = {
  explore: "copilot.lead.stage.explore",
  plan: "copilot.lead.stage.plan",
  improve: "copilot.lead.stage.improve",
  implement: "copilot.lead.stage.implement",
  verify: "copilot.lead.stage.verify",
  commit: "copilot.lead.stage.commit",
};

const STATUS_LABEL_KEYS: Record<CopilotProposalStatus, I18nKey> = {
  pending: "copilot.lead.status.pending",
  launching: "copilot.lead.status.launching",
  running: "copilot.lead.status.running",
  awaiting_decision: "copilot.lead.status.awaiting_decision",
  completed: "copilot.lead.status.completed",
  failed: "copilot.lead.status.failed",
  rejected: "copilot.lead.status.rejected",
};

export function RouteProposalCard({ proposal, companionThreadId }: RouteProposalCardProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { locale, tr } = useProfiLocale();
  const activeTarget = useCompanionTarget(companionThreadId);
  const isOtherScope = Boolean(
    activeTarget &&
      activeTarget.scopeKey &&
      proposal.scopeKey &&
      activeTarget.scopeKey !== proposal.scopeKey,
  );

  const statusQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getCopilotProposalStatus",
    input: { scopeKey: proposal.scopeKey, proposalId: proposal.proposalId },
    enabled: Boolean(proposal.scopeKey && proposal.proposalId),
  });

  useRealtime(COPILOT_CHANGED_EVENT, (payload) => {
    const rec =
      payload && typeof payload === "object"
        ? (payload as { scopeKey?: unknown })
        : null;
    if (rec?.scopeKey === proposal.scopeKey) {
      void statusQuery.refetch();
    }
  });

  const [submitting, setSubmitting] = useState<"confirm" | "reject" | null>(null);
  const confirmingRef = useRef(false);
  const rejectingRef = useRef(false);
  const [optimisticStatus, setOptimisticStatus] = useState<CopilotProposalStatus | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const liveProposal = statusQuery.data?.proposal ?? null;
  const liveState = statusQuery.data?.state ?? null;

  const route: CopilotRoute = liveProposal?.route ?? proposal.route;
  const stage: LeadStage = liveProposal?.stage ?? proposal.stage;
  const reason = liveProposal?.reason ?? proposal.reason;
  const promptText = liveProposal?.prompt ?? proposal.prompt;
  const planPath = liveProposal?.planPath ?? proposal.planPath;
  const planTitle = liveProposal?.planTitle ?? proposal.planTitle;
  const aifChatAvailable = liveState?.aifChatAvailable ?? proposal.aifChatAvailable;
  const handoffBlocked = route === "handoff" && aifChatAvailable === false;
  const leadModeInactive = liveState !== null && liveState.mode !== "lead";

  const status: CopilotProposalStatus =
    optimisticStatus === "rejected" &&
    (liveProposal?.status === "pending" || liveProposal?.status === "awaiting_decision")
      ? "rejected"
      : liveProposal && liveProposal.status !== "pending"
        ? liveProposal.status
        : optimisticStatus ?? liveProposal?.status ?? "pending";

  const summary = liveProposal?.summary;
  const pauseReason = status === "awaiting_decision" ? liveProposal?.pauseReason : undefined;
  const displayError = errorMsg || (status === "failed" ? liveProposal?.error : undefined);

  const handleConfirm = useCallback(async () => {
    if (
      isOtherScope ||
      confirmingRef.current ||
      rejectingRef.current ||
      status !== "pending" ||
      handoffBlocked ||
      leadModeInactive
    ) {
      return;
    }
    confirmingRef.current = true;
    setSubmitting("confirm");
    setErrorMsg(null);
    let settledOutOfPending = false;
    try {
      const res = await rpc.call("confirmCopilotProposal", {
        locale,
        scopeKey: proposal.scopeKey,
        proposalId: proposal.proposalId,
      });
      if (res.proposal?.status) {
        setOptimisticStatus(res.proposal.status);
        settledOutOfPending = res.proposal.status !== "pending";
      } else if (res.ok) {
        setOptimisticStatus("launching");
        settledOutOfPending = true;
      }
      if (!res.ok) {
        setErrorMsg(res.error || tr("copilot.lead.status.failed"));
      }
      void statusQuery.refetch().catch(() => undefined);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(null);
      if (!settledOutOfPending) {
        confirmingRef.current = false;
      }
    }
  }, [handoffBlocked, isOtherScope, leadModeInactive, locale, proposal.proposalId, proposal.scopeKey, rpc, status, statusQuery, tr]);

  const handleReject = useCallback(async () => {
    if (
      isOtherScope ||
      rejectingRef.current ||
      submitting !== null ||
      (status !== "pending" && status !== "awaiting_decision")
    ) {
      return;
    }
    rejectingRef.current = true;
    setSubmitting("reject");
    setErrorMsg(null);
    let settled = false;
    try {
      const res = await rpc.call("rejectCopilotProposal", {
        scopeKey: proposal.scopeKey,
        proposalId: proposal.proposalId,
      });
      if (res.proposal?.status) {
        setOptimisticStatus(res.proposal.status);
        settled = res.proposal.status !== status;
      } else if (res.ok) {
        setOptimisticStatus("rejected");
        settled = true;
      }
      if (!res.ok) {
        setErrorMsg(res.error || tr("copilot.lead.status.failed"));
      }
      void statusQuery.refetch().catch(() => undefined);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(null);
      if (!settled) {
        rejectingRef.current = false;
      }
    }
  }, [isOtherScope, proposal.proposalId, proposal.scopeKey, rpc, status, statusQuery, submitting, tr]);

  const isPending = status === "pending";
  const isAwaitingDecision = status === "awaiting_decision";
  const confirmDisabled =
    Boolean(submitting) || !isPending || handoffBlocked || leadModeInactive || isOtherScope;
  const cancelDisabled =
    Boolean(submitting) || (!isPending && !isAwaitingDecision) || isOtherScope;

  return (
    <div className={`pe-proposal status-${status}`}>
      <div className="pe-proposal-meta">
        <span className={`pe-proposal-pill pe-proposal-route route-${route}`}>
          {tr(ROUTE_LABEL_KEYS[route])}
        </span>
        <span className="pe-proposal-pill pe-proposal-stage">
          {tr(STAGE_LABEL_KEYS[stage])}
        </span>
        <span className={`pe-proposal-pill pe-proposal-status status-${status}`}>
          {tr(STATUS_LABEL_KEYS[status])}
        </span>
      </div>

      {reason && (
        <div className="pe-proposal-section">
          <div className="pe-proposal-label">{tr("copilot.lead.reasonLabel")}</div>
          <div className="pe-proposal-reason">{reason}</div>
        </div>
      )}

      {(planPath || planTitle) && (
        <div className="pe-proposal-section">
          <div className="pe-proposal-label">{tr("copilot.lead.planLabel")}</div>
          <div className="pe-proposal-plan">
            {planTitle && <strong className="pe-proposal-plan-title">{planTitle}</strong>}
            {planPath && <code className="pe-proposal-plan-path">{planPath}</code>}
          </div>
        </div>
      )}

      {promptText && (
        <div className="pe-proposal-section">
          <div className="pe-proposal-label">{tr("copilot.lead.promptLabel")}</div>
          <div className="pe-proposal-prompt">
            <Markdown content={promptText} className="pe-md" />
          </div>
        </div>
      )}

      {isOtherScope && (
        <div className="pe-proposal-notice pe-proposal-notice-warn" role="status">
          {tr("routeProposalOtherThreadHint")}
        </div>
      )}

      {handoffBlocked && (
        <div className="pe-proposal-notice pe-proposal-notice-warn" role="status">
          {tr("copilot.lead.handoffUnavailable")}
        </div>
      )}

      {isPending && leadModeInactive && (
        <div className="pe-proposal-notice pe-proposal-notice-warn" role="status">
          {tr("copilot.lead.modeInactive")}
        </div>
      )}

      {pauseReason && (
        <div className="pe-proposal-notice pe-proposal-notice-warn" role="status">
          <strong>{tr("copilot.lead.pauseLabel")}:</strong> {pauseReason}
        </div>
      )}

      {displayError && (
        <div className="pe-proposal-error" role="alert">
          {displayError}
        </div>
      )}

      {isPending && (
        <div className="pe-proposal-actions">
          <button
            type="button"
            className="pe-btn-primary pe-proposal-confirm-btn"
            disabled={confirmDisabled}
            title={
              isOtherScope
                ? tr("routeProposalOtherThreadHint")
                : handoffBlocked
                  ? tr("copilot.lead.handoffUnavailable")
                  : undefined
            }
            onClick={() => void handleConfirm()}
          >
            {submitting === "confirm" ? tr("copilot.lead.confirming") : tr("copilot.lead.confirm")}
          </button>
          <button
            type="button"
            className="pe-btn-secondary pe-proposal-cancel-btn"
            disabled={cancelDisabled}
            onClick={() => void handleReject()}
          >
            {tr("copilot.lead.cancel")}
          </button>
        </div>
      )}

      {isAwaitingDecision && (
        <div className="pe-proposal-actions">
          <button
            type="button"
            className="pe-btn-secondary pe-proposal-stop-tracking-btn"
            disabled={cancelDisabled}
            onClick={() => void handleReject()}
          >
            {tr("copilot.lead.stopTracking")}
          </button>
        </div>
      )}

      {summary && (
        <div className="pe-proposal-summary" role="region" aria-label={tr("copilot.lead.summary.done")}>
          {summary}
        </div>
      )}
    </div>
  );
}
