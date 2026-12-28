import { useState } from "react";
import { experimental_useRpcQuery, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "../../../client-contract";
import type { rpcContract } from "../../../contract";
import { COPILOT_CHANGED_EVENT } from "../../../events";
import type { I18nKey } from "../../i18n/index";
import type { WatchMandatePauseReason } from "../models/types";

export interface WatchMandateBarProps {
  scopeKey: string;
  tr: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

const PAUSE_REASON_KEYS: Record<WatchMandatePauseReason, I18nKey> = {
  owner_intervened: "copilot.mandate.pauseReason.ownerIntervened",
  companion_rebound: "copilot.mandate.pauseReason.companionRebound",
  thread_closed: "copilot.mandate.pauseReason.threadClosed",
  watch_disabled: "copilot.mandate.pauseReason.watchDisabled",
  needs_owner: "copilot.mandate.pauseReason.needsOwner",
  owner_paused: "copilot.mandate.pauseReason.ownerPaused",
  left_failed: "copilot.mandate.pauseReason.leftFailed",
  left_interrupted: "copilot.mandate.pauseReason.leftInterrupted",
  send_failed: "copilot.mandate.pauseReason.sendFailed",
};

export function WatchMandateBar({ scopeKey, tr }: WatchMandateBarProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
  const mandate = state?.watchMandate;
  if (!state || !mandate) return null;

  const hasUnconfirmedQueuedCancel =
    mandate.status === "stopped" && Boolean(mandate.pendingQueuedMessageId);
  const visible =
    mandate.status === "active" ||
    (state.mode === "watch" && mandate.status === "paused") ||
    hasUnconfirmedQueuedCancel;
  if (!visible) return null;

  const isPaused = mandate.status === "paused" || hasUnconfirmedQueuedCancel;
  const showOwnerRequest =
    Boolean(mandate.ownerRequestText.trim()) &&
    (mandate.activatedInMixedTurn === true ||
      mandate.ownerRequestText.trim() !== mandate.goal.trim());
  const pauseReasonLabel =
    isPaused && mandate.pauseReason ? tr(PAUSE_REASON_KEYS[mandate.pauseReason]) : null;

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    setError(null);
    try {
      const res = await rpc.call("stopWatchMandate", { scopeKey });
      if (!res.ok) {
        setError(tr("copilot.mandate.stopQueueError"));
      }
      void stateQuery.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  };

  return (
    <div
      className={`pe-mandate-bar ${isPaused ? "is-paused" : "is-active"}`}
      role="region"
      aria-label={tr("copilot.mandate.barAria")}
      data-testid="watch-mandate-bar"
    >
      <div className="pe-mandate-main">
        <div className="pe-mandate-top">
          <span className={`pe-mandate-badge ${isPaused ? "paused" : "active"}`}>
            {isPaused ? tr("copilot.mandate.statusPaused") : tr("copilot.mandate.statusActive")}
          </span>
          <span
            className="pe-mandate-count"
            title={tr("copilot.mandate.countTitle", {
              sent: mandate.sentCount,
              max: mandate.maxMessages,
            })}
          >
            {mandate.sentCount} / {mandate.maxMessages}
          </span>
          <button
            type="button"
            className="pe-mandate-stop-btn"
            disabled={stopping}
            onClick={() => void handleStop()}
          >
            {stopping ? tr("copilot.mandate.stopping") : tr("copilot.mandate.stopBtn")}
          </button>
        </div>

        <div className="pe-mandate-goal" title={mandate.goal}>
          {mandate.goal}
        </div>

        {showOwnerRequest && (
          <div className="pe-mandate-owner-req" title={mandate.ownerRequestText}>
            <span className="pe-mandate-owner-req-label">
              {tr("copilot.mandate.ownerRequestLabel")}
            </span>{" "}
            «{mandate.ownerRequestText}»
          </div>
        )}

        {pauseReasonLabel && (
          <div className="pe-mandate-pause-note">
            {pauseReasonLabel}
            {mandate.pauseDetail ? ` — ${mandate.pauseDetail}` : ""}
          </div>
        )}

        {error && (
          <div className="pe-mandate-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
