import type { ReactNode } from "react";
import type { CompanionSummary } from "../../../client-contract";
import type { I18nKey } from "../../i18n/index";

export type SidebarTabId = "chat" | "prompts" | "roles" | "glossary";

export interface SidebarHeaderBarProps {
  icon: ReactNode;
  activeTab: SidebarTabId;
  onSelectTab: (tab: SidebarTabId) => void;
  promptsCount: number;
  rolesCount: number;
  glossaryCount: number;
  isCallOpen: boolean;
  onToggleCall: () => void;
  historyOpen: boolean;
  onToggleHistory: () => void;
  historyItems: readonly CompanionSummary[];
  hasMainThread: boolean;
  activeCompanionId: string | null;
  onSelectCompanion: (id: string) => void;
  onReset: () => void;
  settingsOpen: boolean;
  onOpenSettings: () => void;
  tr: (key: I18nKey, vars?: Record<string, string | number>) => string;
  /** Optional slot for Phase 2 per-left-chat mode switcher («Выкл / Слежу / Веду»). */
  modeSwitcherSlot?: ReactNode;
  /** Optional slot for Phase 3 Lead project cycle progress strip. */
  progressSlot?: ReactNode;
}

function formatShortTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function SidebarHeaderBar({
  icon,
  activeTab,
  onSelectTab,
  promptsCount,
  rolesCount,
  glossaryCount,
  isCallOpen,
  onToggleCall,
  historyOpen,
  onToggleHistory,
  historyItems,
  hasMainThread,
  activeCompanionId,
  onSelectCompanion,
  onReset,
  settingsOpen,
  onOpenSettings,
  tr,
  modeSwitcherSlot,
  progressSlot,
}: SidebarHeaderBarProps) {
  return (
    <>
      <div className="pe-topbar">
        <div className="pe-topbar-left">
          {icon}
          <div className="pe-seg-tabs" role="tablist" aria-label={tr("tablistAria")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "chat"}
              className={`pe-seg-tab ${activeTab === "chat" ? "active" : ""}`}
              onClick={() => onSelectTab("chat")}
            >
              <span className="pe-seg-tab-head">
                <span className="pe-seg-tab-icon" aria-hidden="true">💬</span>
              </span>
              <span className="pe-seg-tab-label">{tr("tabChat")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "prompts"}
              className={`pe-seg-tab ${activeTab === "prompts" ? "active" : ""}`}
              onClick={() => onSelectTab("prompts")}
            >
              <span className="pe-seg-tab-head">
                <span className="pe-seg-tab-icon" aria-hidden="true">⭐</span>
                {promptsCount > 0 && <span className="pe-seg-tab-count">{promptsCount}</span>}
              </span>
              <span className="pe-seg-tab-label">{tr("tabPrompts")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "roles"}
              className={`pe-seg-tab ${activeTab === "roles" ? "active" : ""}`}
              onClick={() => onSelectTab("roles")}
            >
              <span className="pe-seg-tab-head">
                <span className="pe-seg-tab-icon" aria-hidden="true">🎭</span>
                {rolesCount > 0 && <span className="pe-seg-tab-count">{rolesCount}</span>}
              </span>
              <span className="pe-seg-tab-label">{tr("tabRoles")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "glossary"}
              className={`pe-seg-tab ${activeTab === "glossary" ? "active" : ""}`}
              onClick={() => onSelectTab("glossary")}
            >
              <span className="pe-seg-tab-head">
                <span className="pe-seg-tab-icon" aria-hidden="true">📚</span>
                {glossaryCount > 0 && <span className="pe-seg-tab-count">{glossaryCount}</span>}
              </span>
              <span className="pe-seg-tab-label">{tr("tabGlossary")}</span>
            </button>
          </div>
        </div>
        <div className="pe-topbar-actions">
          <button
            type="button"
            className={`pe-call-btn ${isCallOpen ? "active" : ""}`}
            onClick={onToggleCall}
          >
            {isCallOpen ? tr("callEnd") : tr("callStart")}
          </button>
          <div className="pe-history-anchor">
            <button
              type="button"
              className={`pe-icon-btn ${historyOpen ? "active" : ""}`}
              title={tr("historyTitle")}
              aria-label={tr("historyAria")}
              onClick={onToggleHistory}
            >
              🕒{historyItems.length > 0 ? ` ${historyItems.length}` : ""}
            </button>
            {historyOpen && (
              <div className="pe-history-menu">
                <div className="pe-history-head">
                  <span>{hasMainThread ? tr("historySubthreads") : tr("historyProjectDialogs")}</span>
                  <button
                    type="button"
                    className="pe-link-btn"
                    onClick={onReset}
                  >
                    {tr("historyNew")}
                  </button>
                </div>
                {historyItems.length === 0 ? (
                  <div className="pe-history-empty">{tr("historyEmpty")}</div>
                ) : (
                  <div className="pe-history-list">
                    {historyItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`pe-history-item ${item.id === activeCompanionId ? "active" : ""}`}
                        onClick={() => onSelectCompanion(item.id)}
                      >
                        <span className="pe-history-title">{item.title}</span>
                        <span className="pe-history-time">{formatShortTime(item.createdAt)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className={`pe-icon-btn ${settingsOpen ? "active" : ""}`}
            title={tr("settingsTitle")}
            aria-label={tr("settingsAria")}
            onClick={onOpenSettings}
          >
            ⚙
          </button>
          {activeCompanionId && (
            <button
              type="button"
              className="pe-icon-btn"
              title={tr("newDialogTitle")}
              aria-label={tr("newDialogAria")}
              onClick={onReset}
            >
              ＋
            </button>
          )}
        </div>
      </div>
      {modeSwitcherSlot}
      {progressSlot}
    </>
  );
}
