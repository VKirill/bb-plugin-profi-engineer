import { useCallback, useEffect, useState } from "react";
import { experimental_useRpcQuery, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "../../../client-contract";
import type { rpcContract } from "../../../contract";
import { COPILOT_CHANGED_EVENT } from "../../../events";
import type { I18nKey } from "../../i18n/index";
import { useProfiLocale } from "../../i18n/ui/use-locale";
import { normalizeCopilotMode } from "../models/mode-state";
import type { CopilotMode } from "../models/types";

export interface CopilotModeSwitcherProps {
  scopeKey: string;
  mainThreadId: string;
  hasCompanion?: boolean;
}

const MODES: readonly { id: CopilotMode; labelKey: I18nKey; hintKey: I18nKey }[] = [
  { id: "off", labelKey: "copilot.mode.off", hintKey: "copilot.mode.hint.off" },
  { id: "watch", labelKey: "copilot.mode.watch", hintKey: "copilot.mode.hint.watch" },
  { id: "lead", labelKey: "copilot.mode.lead", hintKey: "copilot.mode.hint.lead" },
];

export function CopilotModeSwitcher({
  scopeKey,
  mainThreadId,
  hasCompanion,
}: CopilotModeSwitcherProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { tr } = useProfiLocale();

  const stateQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getCopilotState",
    input: { scopeKey },
    enabled: Boolean(scopeKey),
  });

  const [pendingMode, setPendingMode] = useState<CopilotMode | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setPendingMode(null);
    setErrorMsg(null);
  }, [scopeKey]);

  useRealtime(COPILOT_CHANGED_EVENT, (payload) => {
    const rec =
      payload && typeof payload === "object"
        ? (payload as { scopeKey?: unknown })
        : null;
    if (rec?.scopeKey === scopeKey) {
      void stateQuery.refetch();
    }
  });

  const persistedMode = normalizeCopilotMode(stateQuery.data?.mode);
  const activeMode = pendingMode ?? persistedMode;

  const handleSelect = useCallback(
    async (mode: CopilotMode) => {
      if (saving || mode === activeMode) return;
      setPendingMode(mode);
      setSaving(true);
      setErrorMsg(null);
      try {
        await rpc.call("setCopilotMode", { scopeKey, mode, mainThreadId });
        setPendingMode(null);
      } catch (err) {
        setPendingMode(null);
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [activeMode, mainThreadId, rpc, saving, scopeKey],
  );

  return (
    <div className="pe-copilot-bar">
      <span className="pe-copilot-label">{tr("copilot.mode.label")}</span>
      <div className="pe-copilot-seg" role="radiogroup" aria-label={tr("copilot.mode.label")}>
        {MODES.map((item) => {
          const isActive = activeMode === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={isActive}
              title={tr(item.hintKey)}
              disabled={saving}
              className={`pe-copilot-seg-btn mode-${item.id} ${isActive ? "active" : ""}`}
              onClick={() => void handleSelect(item.id)}
            >
              {tr(item.labelKey)}
            </button>
          );
        })}
      </div>
      {activeMode === "watch" && hasCompanion === false && !errorMsg && (
        <span className="pe-copilot-watch-hint" role="note">
          {tr("copilot.watch.openRightChatHint")}
        </span>
      )}
      {errorMsg && (
        <span className="pe-copilot-error" role="alert">
          {errorMsg}
        </span>
      )}
    </div>
  );
}
