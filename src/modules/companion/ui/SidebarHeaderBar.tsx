import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CompanionHistoryGroup, CompanionSummary } from "../../../client-contract";
import type { I18nKey, Locale } from "../../i18n/index";
import {
  filterGroupedCompanions,
  partitionCompanionGroups,
} from "../models/history-grouping";

export type SidebarTabId = "chat" | "prompts" | "roles" | "glossary";

export interface SidebarHeaderBarProps {
  icon: ReactNode;
  activeTab: SidebarTabId;
  onSelectTab: (tab: SidebarTabId) => void;
  isCallOpen: boolean;
  onToggleCall: () => void;
  historyOpen: boolean;
  onToggleHistory: () => void;
  historyItems: readonly CompanionSummary[];
  hasMainThread: boolean;
  activeCompanionId: string | null;
  onSelectCompanion: (id: string) => void;
  onArchiveCompanion?: (id: string) => Promise<void> | void;
  onReset: () => void;
  settingsOpen: boolean;
  onOpenSettings: () => void;
  locale: Locale;
  currentScopeKey: string;
  currentMainThreadId: string | null;
  tr: (key: I18nKey, vars?: Record<string, string | number>) => string;
  /** Optional slot for Phase 2 per-left-chat mode switcher («Выкл / Слежу / Веду»). */
  modeSwitcherSlot?: ReactNode;
  /** Optional slot for Phase 3 Lead project cycle progress strip. */
  progressSlot?: ReactNode;
}

const GROUP_TITLE_KEYS: Record<CompanionHistoryGroup, I18nKey> = {
  "this-thread": "historyGroupThisThread",
  "this-section": "historyGroupThisSection",
  "whole-project": "historyGroupWholeProject",
};

function formatShortTime(ts: number, locale: Locale): string {
  try {
    return new Date(ts).toLocaleString(locale === "en" ? "en-US" : "ru-RU", {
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
  isCallOpen,
  onToggleCall,
  historyOpen,
  onToggleHistory,
  historyItems,
  activeCompanionId,
  onSelectCompanion,
  onArchiveCompanion,
  onReset,
  settingsOpen,
  onOpenSettings,
  locale,
  currentScopeKey,
  currentMainThreadId,
  tr,
  modeSwitcherSlot,
  progressSlot,
}: SidebarHeaderBarProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const historyAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!historyOpen) {
      setSearchQuery("");
      setConfirmArchiveId(null);
      return;
    }
    searchInputRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onToggleHistory();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      const anchor = historyAnchorRef.current;
      if (anchor && !anchor.contains(event.target as Node)) {
        onToggleHistory();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [historyOpen, onToggleHistory]);

  const groups = useMemo(() => {
    const filtered = filterGroupedCompanions(historyItems, searchQuery);
    return partitionCompanionGroups(filtered);
  }, [historyItems, searchQuery]);

  const handleConfirmArchive = async (id: string) => {
    if (!onArchiveCompanion || archivingId) return;
    setArchivingId(id);
    try {
      await onArchiveCompanion(id);
      setConfirmArchiveId((prev) => (prev === id ? null : prev));
    } finally {
      setArchivingId((prev) => (prev === id ? null : prev));
    }
  };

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
          <div className="pe-history-anchor" ref={historyAnchorRef}>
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
                  <span>{tr("historyMenuHeader")}</span>
                  <button
                    type="button"
                    className="pe-link-btn"
                    onClick={onReset}
                  >
                    {tr("historyNew")}
                  </button>
                </div>
                {historyItems.length > 0 && (
                  <div className="pe-history-search-wrap">
                    <input
                      ref={searchInputRef}
                      type="search"
                      className="pe-history-search-input"
                      placeholder={tr("historySearchPlaceholder")}
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        setConfirmArchiveId(null);
                      }}
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className="pe-history-search-clear"
                        aria-label={tr("historySearchClearAria")}
                        onClick={() => {
                          setSearchQuery("");
                          setConfirmArchiveId(null);
                          searchInputRef.current?.focus();
                        }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                )}
                {historyItems.length === 0 ? (
                  <div className="pe-history-empty">{tr("historyEmpty")}</div>
                ) : groups.length === 0 ? (
                  <div className="pe-history-empty">{tr("historyNoMatches")}</div>
                ) : (
                  <div className="pe-history-list">
                    {groups.map((group) => (
                      <div key={group.group} className="pe-history-group">
                        <div className="pe-history-group-head">
                          <span>{tr(GROUP_TITLE_KEYS[group.group])}</span>
                          <span>{group.items.length}</span>
                        </div>
                        {group.items.map((item) => {
                          const isHere =
                            item.id === activeCompanionId ||
                            item.boundScopeKey === currentScopeKey;
                          const boundLabel = isHere
                            ? tr("historyBoundHere")
                            : item.boundScopeKey?.startsWith("new-thread:")
                              ? tr("historyBoundNewThread")
                              : item.boundMainThreadId
                                ? tr("historyBoundPrefix", {
                                    title: item.boundMainTitle || item.boundMainThreadId,
                                  })
                                : tr("historyBoundDetached");
                          const showLegacyBadge =
                            item.legacyLifecycleOwnerId != null &&
                            item.legacyLifecycleOwnerId !== "" &&
                            item.legacyLifecycleOwnerId !== currentMainThreadId;

                          const isConfirming = confirmArchiveId === item.id;
                          const isArchiving = archivingId === item.id;

                          return (
                            <div
                              key={item.id}
                              className={`pe-history-row ${item.id === activeCompanionId ? "active" : ""} ${isConfirming ? "is-confirming" : ""}`}
                            >
                              <button
                                type="button"
                                className={`pe-history-item ${item.id === activeCompanionId ? "active" : ""}`}
                                onClick={() => onSelectCompanion(item.id)}
                              >
                                <div className="pe-history-item-top">
                                  <span className="pe-history-title">{item.title}</span>
                                  <span className="pe-history-time">
                                    {formatShortTime(item.updatedAt ?? item.createdAt, locale)}
                                  </span>
                                </div>
                                <div className="pe-history-item-meta">
                                  <span
                                    className={`pe-history-bound-chip ${isHere ? "is-here" : ""}`}
                                    title={boundLabel}
                                  >
                                    {boundLabel}
                                  </span>
                                  {showLegacyBadge && (
                                    <span
                                      className="pe-history-legacy-badge"
                                      title={tr("historyLegacyOwnerHint")}
                                    >
                                      ⚠ {tr("historyLegacyOwnerBadge")}
                                    </span>
                                  )}
                                </div>
                              </button>
                              {onArchiveCompanion && (
                                <button
                                  type="button"
                                  className={`pe-history-archive-btn ${isConfirming ? "active" : ""}`}
                                  title={tr("historyArchiveBtn")}
                                  aria-label={tr("historyArchiveAria", { title: item.title })}
                                  aria-expanded={isConfirming}
                                  disabled={isArchiving}
                                  onClick={() =>
                                    setConfirmArchiveId((prev) =>
                                      prev === item.id ? null : item.id,
                                    )
                                  }
                                >
                                  <svg
                                    width="14"
                                    height="14"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.9"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    aria-hidden="true"
                                  >
                                    <rect x="2" y="4" width="20" height="5" rx="1" />
                                    <path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9" />
                                    <path d="M10 13h4" />
                                  </svg>
                                </button>
                              )}
                              {isConfirming && (
                                <div className="pe-history-archive-confirm" role="group" aria-label={tr("historyArchiveConfirmPrompt")}>
                                  <span className="pe-history-archive-confirm-text">
                                    {tr("historyArchiveConfirmPrompt")}
                                  </span>
                                  <div className="pe-history-archive-confirm-actions">
                                    <button
                                      type="button"
                                      className="pe-history-archive-confirm-yes"
                                      disabled={isArchiving}
                                      onClick={() => void handleConfirmArchive(item.id)}
                                    >
                                      {isArchiving
                                        ? tr("historyArchiveBusy")
                                        : tr("historyArchiveConfirmYes")}
                                    </button>
                                    <button
                                      type="button"
                                      className="pe-history-archive-confirm-cancel"
                                      disabled={isArchiving}
                                      onClick={() => setConfirmArchiveId(null)}
                                    >
                                      {tr("historyArchiveConfirmCancel")}
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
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
