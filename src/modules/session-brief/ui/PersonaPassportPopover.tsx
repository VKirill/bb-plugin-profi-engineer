import { useCallback, useEffect, useState } from "react";
import { experimental_useRpcQuery, useRpc } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "../../../client-contract";
import type { rpcContract } from "../../../contract";
import type { PersonaLens } from "../../../types";

function formatShortModelLabel(raw?: string | null): string {
  if (!raw) return "";
  const last = raw.split("/").pop() || raw;
  return last.replace(/-\d{4,}$/, "");
}

export function PersonaPassportPopover(props: {
  scopeKey: string;
  mainThreadId: string | null;
  projectId: string | null;
  companionId: string | null;
  activePersona: PersonaLens | null;
  userProfile: string;
  mainDraftText: string;
  fastModelLabel: string | null;
  onClose: () => void;
  onOpenSettings: () => void;
  onOpenRolesCatalog: () => void;
  onError: (msg: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();

  const masteryQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getDomainMastery",
    input: { domain: props.activePersona?.domain ?? props.activePersona?.role ?? null },
  });
  const mastery = masteryQuery.data?.mastery ?? null;

  const rolesQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "listRoles",
    input: {},
  });
  const savedRoles = rolesQuery.data?.items ?? [];

  const [customRoleInput, setCustomRoleInput] = useState("");
  const [customDomainInput, setCustomDomainInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [editingRubric, setEditingRubric] = useState(false);
  const [editCriteriaText, setEditCriteriaText] = useState("");
  const [editFlagsText, setEditFlagsText] = useState("");
  const [editTermsText, setEditTermsText] = useState("");

  const p = props.activePersona;
  const isFreshLoading =
    p?.status === "loading" && Date.now() - (p.updatedAt ?? 0) < 45_000;
  const isLoadingRubric = isFreshLoading || rebuilding;
  const shortCompiledBy = formatShortModelLabel(p?.compiledBy);
  const shortFastModel = formatShortModelLabel(props.fastModelLabel);

  useEffect(() => {
    if (!editingRubric || !p) return;
    setEditCriteriaText((p.qualityCriteria ?? []).join("\n"));
    setEditFlagsText((p.redFlags ?? []).join("\n"));
    setEditTermsText((p.craftTerms ?? []).join(", "));
  }, [editingRubric, p]);

  const handleRebuildBrief = useCallback(async () => {
    if (rebuilding) return;
    setRebuilding(true);
    try {
      await rpc.call("prepareSessionBrief", {
        scopeKey: props.scopeKey,
        mainThreadId: props.mainThreadId,
        projectId: props.projectId,
        companionThreadId: props.companionId,
        mainDraftText: props.mainDraftText,
        force: true,
      });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRebuilding(false);
    }
  }, [props, rebuilding, rpc]);

  const handleSaveCustomPersona = useCallback(async () => {
    const cleanRole = customRoleInput.trim();
    if (!cleanRole || saving) return;
    setSaving(true);
    try {
      await rpc.call("setPersona", {
        scopeKey: props.scopeKey,
        companionThreadId: props.companionId,
        mode: "manual",
        role: cleanRole,
        domain: customDomainInput.trim() || cleanRole,
        compileRubric: true,
      });
      setCustomRoleInput("");
      setCustomDomainInput("");
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [customDomainInput, customRoleInput, props, rpc, saving]);

  const handleSaveEditedRubric = useCallback(async () => {
    if (!p || saving) return;
    setSaving(true);
    try {
      const qualityCriteria = editCriteriaText
        .split(/\r?\n/)
        .map((s) => s.replace(/^[-•*]\s*/, "").trim())
        .filter(Boolean);
      const redFlags = editFlagsText
        .split(/\r?\n/)
        .map((s) => s.replace(/^[-•*]\s*/, "").trim())
        .filter(Boolean);
      const craftTerms = editTermsText
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);

      await rpc.call("setPersona", {
        scopeKey: props.scopeKey,
        companionThreadId: props.companionId,
        mode: "manual",
        role: p.role,
        domain: p.domain,
        vocabularyFocus: p.vocabularyFocus,
        qualityCriteria,
        redFlags,
        craftTerms,
        compileRubric: false,
      });
      setEditingRubric(false);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [editCriteriaText, editFlagsText, editTermsText, p, props, rpc, saving]);

  const handleSelectSavedRole = useCallback(
    async (roleId: string) => {
      if (saving) return;
      setSaving(true);
      try {
        await rpc.call("selectSavedRole", {
          scopeKey: props.scopeKey,
          companionThreadId: props.companionId,
          roleId,
        });
        props.onClose();
      } catch (err) {
        props.onError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [props, rpc, saving],
  );

  const handleResetToAuto = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    try {
      await rpc.call("setPersona", {
        scopeKey: props.scopeKey,
        companionThreadId: props.companionId,
        mode: "auto",
      });
      setEditingRubric(false);
    } finally {
      setSaving(false);
    }
  }, [props.companionId, props.scopeKey, rpc, saving]);

  return (
    <div className="pe-persona-popover pe-passport-popover">
      <div className="pe-persona-pop-head">
        <span>🎭 Паспорт амплуа и сессии</span>
        <div className="pe-passport-head-actions">
          {props.fastModelLabel && (
            <button
              type="button"
              className="pe-link-btn"
              disabled={isLoadingRubric}
              title={`Пересобрать рабочую рубрику через ${props.fastModelLabel}`}
              onClick={() => void handleRebuildBrief()}
            >
              {isLoadingRubric ? "✨ Собираю…" : "↻ Пересобрать"}
            </button>
          )}
          <button type="button" className="pe-link-btn" onClick={props.onClose}>
            ✕
          </button>
        </div>
      </div>

      {/* Explainable Domain Mastery Strip */}
      {mastery && (
        <div className={`pe-mastery-bar pe-mastery-${mastery.level}`}>
          <div className="pe-mastery-top">
            <span>
              📊 Уровень в «{mastery.domain}»: <strong>{mastery.levelLabel}</strong>
            </span>
            <span className="pe-mastery-counts">
              {mastery.masteredCount}/{mastery.totalTerms} освоено
            </span>
          </div>
          {mastery.knownTerms.length > 0 && (
            <div className="pe-mastery-sub">
              Знаю: {mastery.knownTerms.slice(0, 4).join(", ")}
            </div>
          )}
        </div>
      )}

      {/* Active Specialist Operational Rubric */}
      {p ? (
        <div className="pe-persona-current">
          <div className="pe-passport-role-row">
            <div className="pe-passport-role-title">
              <strong>{p.role}</strong>{" "}
              <span className="pe-domain-chip">{p.domain}</span>
            </div>
            <div className="pe-passport-role-meta">
              {isFreshLoading ? (
                <span className="pe-ig-loading" title={p.compiledBy || ""}>
                  ✨ {shortCompiledBy || "сборка"}…
                </span>
              ) : shortCompiledBy ? (
                <span className="pe-compiled-chip" title={p.compiledBy || ""}>
                  {shortCompiledBy}
                </span>
              ) : null}
              <button
                type="button"
                className="pe-link-btn"
                onClick={() => setEditingRubric((v) => !v)}
              >
                {editingRubric ? "Отмена" : "✎ Править"}
              </button>
            </div>
          </div>

          {p.vocabularyFocus && p.vocabularyFocus.toLowerCase() !== p.role.toLowerCase() && (
            <div className="pe-persona-focus">{p.vocabularyFocus}</div>
          )}

          {editingRubric ? (
            <div className="pe-rubric-editor">
              <label className="pe-rubric-edit-label">Критерии качества (по одному в строке)</label>
              <textarea
                className="pe-textarea"
                rows={3}
                value={editCriteriaText}
                onChange={(e) => setEditCriteriaText(e.target.value)}
              />
              <label className="pe-rubric-edit-label">Красные флаги и риски (по одному в строке)</label>
              <textarea
                className="pe-textarea"
                rows={3}
                value={editFlagsText}
                onChange={(e) => setEditFlagsText(e.target.value)}
              />
              <label className="pe-rubric-edit-label">Опорные термины (через запятую)</label>
              <input
                type="text"
                className="pe-input"
                value={editTermsText}
                onChange={(e) => setEditTermsText(e.target.value)}
              />
              <button
                type="button"
                className="pe-btn-primary"
                disabled={saving}
                onClick={() => void handleSaveEditedRubric()}
              >
                Сохранить паспорт роли
              </button>
            </div>
          ) : (
            <>
              {p.qualityCriteria && p.qualityCriteria.length > 0 && (
                <div className="pe-rubric-sec">
                  <div className="pe-rubric-h">✓ Критерии качества</div>
                  <ul className="pe-rubric-list">
                    {p.qualityCriteria.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}

              {p.redFlags && p.redFlags.length > 0 && (
                <div className="pe-rubric-sec">
                  <div className="pe-rubric-h pe-rubric-h-warn">⚠ Красные флаги</div>
                  <ul className="pe-rubric-list">
                    {p.redFlags.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                </div>
              )}

              {p.craftTerms && p.craftTerms.length > 0 && (
                <div className="pe-rubric-sec">
                  <div className="pe-rubric-h">🔑 Опорные термины</div>
                  <div className="pe-rubric-chips">
                    {p.craftTerms.map((t, i) => (
                      <span key={i} className="pe-term-chip">{t}</span>
                    ))}
                  </div>
                </div>
              )}

              {p.contextSnapshot && (
                <div className="pe-rubric-sec">
                  <div className="pe-rubric-h">🧭 Срез левого чата</div>
                  <div className="pe-persona-focus">{p.contextSnapshot}</div>
                </div>
              )}

              {!p.qualityCriteria?.length && !isFreshLoading && (
                <div className="pe-persona-hint">
                  Рубрика ещё не собрана — нажмите «↻ Пересобрать» выше, чтобы {shortFastModel || "быстрая модель"} подготовила критерии и красные флаги.
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="pe-persona-hint">
          {isLoadingRubric
            ? `✨ ${shortFastModel || "Быстрая модель"} изучает переписку слева и собирает рабочую рубрику…`
            : "Автоподбор включён — разведчик соберёт роль, критерии качества и красные флаги по теме чата."}
        </div>
      )}

      {/* Saved Roles quick switcher */}
      {savedRoles.length > 0 && (
        <div className="pe-saved-roles-box">
          <div className="pe-saved-roles-head">
            <span>🗂 Из каталога ролей ({savedRoles.length})</span>
            <button
              type="button"
              className="pe-link-btn"
              onClick={() => {
                props.onClose();
                props.onOpenRolesCatalog();
              }}
            >
              Все роли →
            </button>
          </div>
          <div className="pe-saved-roles-chips">
            {savedRoles.slice(0, 6).map((r) => {
              const active = p?.role?.trim().toLowerCase() === r.role.trim().toLowerCase();
              return (
                <button
                  key={r.id}
                  type="button"
                  disabled={saving}
                  className={`pe-saved-role-pill ${active ? "active" : ""}`}
                  title={`${r.role} (${r.domain})`}
                  onClick={() => void handleSelectSavedRole(r.id)}
                >
                  {r.role}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* User Profile preview */}
      <div className="pe-profile-preview-row">
        <div className="pe-profile-preview-text">
          <strong>Мой профиль:</strong>{" "}
          {props.userProfile ? props.userProfile : "не задан (настройте один раз для всех чатов)"}
        </div>
        <button
          type="button"
          className="pe-link-btn"
          onClick={() => {
            props.onClose();
            props.onOpenSettings();
          }}
        >
          ⚙ Изменить
        </button>
      </div>

      {/* Pin any custom profession */}
      <div className="pe-persona-form">
        <input
          type="text"
          className="pe-input"
          placeholder="Закрепить любую профессию (прораб, юрист, гаффер…)"
          value={customRoleInput}
          onChange={(e) => setCustomRoleInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleSaveCustomPersona();
            }
          }}
        />
        <input
          type="text"
          className="pe-input"
          placeholder="Полка словаря (необязательно, например: Ремонт)"
          value={customDomainInput}
          onChange={(e) => setCustomDomainInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleSaveCustomPersona();
            }
          }}
        />
        <div className="pe-persona-actions">
          <button
            type="button"
            className="pe-btn-primary"
            disabled={!customRoleInput.trim() || saving}
            onClick={() => void handleSaveCustomPersona()}
          >
            Закрепить роль
          </button>
          {p && (
            <button
              type="button"
              className="pe-btn-secondary"
              disabled={saving}
              onClick={() => void handleResetToAuto()}
            >
              Вернуть Авто
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
