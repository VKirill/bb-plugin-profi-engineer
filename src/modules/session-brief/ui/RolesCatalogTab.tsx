import { useCallback, useMemo, useState } from "react";
import { experimental_useRpcQuery, useRpc } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "../../../client-contract";
import type { rpcContract } from "../../../contract";
import type { StoredRoleProfile } from "../models/types";

function shortModel(raw?: string | null): string {
  if (!raw) return "";
  const last = raw.split("/").pop() || raw;
  return last.replace(/-\d{4,}$/, "");
}

export function RolesCatalogTab(props: {
  scopeKey: string;
  companionId: string | null;
  activeRoleName: string | null;
  onPickedRole: () => void;
  onError: (msg: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const rolesQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "listRoles",
    input: {},
  });

  const items = rolesQuery.data?.items ?? [];
  const [selectedDomain, setSelectedDomain] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [newRole, setNewRole] = useState("");
  const [newDomain, setNewDomain] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const domains = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of items) {
      const d = it.domain?.trim() || "Общее";
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      const d = it.domain?.trim() || "Общее";
      if (selectedDomain !== "all" && d !== selectedDomain) return false;
      if (!q) return true;
      return (
        it.role.toLowerCase().includes(q) ||
        d.toLowerCase().includes(q) ||
        it.vocabularyFocus.toLowerCase().includes(q) ||
        it.craftTerms.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [items, query, selectedDomain]);

  const handleSelectRole = useCallback(
    async (item: StoredRoleProfile) => {
      if (busyId) return;
      setBusyId(item.id);
      try {
        await rpc.call("selectSavedRole", {
          scopeKey: props.scopeKey,
          companionThreadId: props.companionId,
          roleId: item.id,
        });
        props.onPickedRole();
      } catch (err) {
        props.onError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [busyId, props, rpc],
  );

  const handleDeleteRole = useCallback(
    async (id: string) => {
      await rpc.call("deleteSavedRole", { id });
    },
    [rpc],
  );

  const handleAddRole = useCallback(async () => {
    const cleanRole = newRole.trim();
    if (!cleanRole || adding) return;
    setAdding(true);
    try {
      await rpc.call("setPersona", {
        scopeKey: props.scopeKey,
        companionThreadId: props.companionId,
        mode: "manual",
        role: cleanRole,
        domain: newDomain.trim() || cleanRole,
        compileRubric: true,
      });
      setNewRole("");
      setNewDomain("");
      setToast(`✨ Собираю паспорт для «${cleanRole}» и закрепляю в этом чате…`);
      window.setTimeout(() => setToast(null), 4000);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  }, [adding, newDomain, newRole, props, rpc]);

  return (
    <div className="pe-glossary-page">
      <div className="pe-glossary-controls">
        <input
          type="search"
          className="pe-input pe-glossary-search"
          placeholder="Поиск роли, области или термина…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />

        <div className="pe-role-add-bar">
          <input
            type="text"
            className="pe-input"
            placeholder="+ Новая профессия (например: Архитектор оркестраторов)"
            value={newRole}
            onChange={(e) => setNewRole(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAddRole();
              }
            }}
          />
          {newRole.trim() && (
            <div className="pe-role-add-extra">
              <input
                type="text"
                className="pe-input"
                placeholder="Область (необязательно, например: Разработка)"
                value={newDomain}
                onChange={(e) => setNewDomain(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddRole();
                  }
                }}
              />
              <button
                type="button"
                className="pe-btn-primary"
                disabled={adding}
                onClick={() => void handleAddRole()}
              >
                {adding ? "Создаю…" : "Собрать и выбрать"}
              </button>
            </div>
          )}
        </div>

        {domains.length > 0 && (
          <div className="pe-glossary-pills">
            <button
              type="button"
              className={`pe-filter-pill ${selectedDomain === "all" ? "active" : ""}`}
              onClick={() => setSelectedDomain("all")}
            >
              Все ({items.length})
            </button>
            {domains.map(([domain, count]) => (
              <button
                key={domain}
                type="button"
                className={`pe-filter-pill ${selectedDomain === domain ? "active" : ""}`}
                onClick={() => setSelectedDomain(domain)}
              >
                {domain} ({count})
              </button>
            ))}
          </div>
        )}
        {toast && <div className="pe-glossary-toast">{toast}</div>}
      </div>

      {items.length === 0 ? (
        <div className="pe-glossary-empty">
          <div className="pe-glossary-empty-h">Каталог ролей наполняется сам</div>
          <p>
            Каждый раз, когда «Профи Инженер» собирает паспорт новой профессии (или вы добавляете её выше), её критерии качества, красные флаги и термины сохраняются здесь — и вы можете выбрать любую роль для нового чата в один клик.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="pe-glossary-empty">
          <div className="pe-glossary-empty-h">Роль не найдена</div>
          <p>Введите название выше, чтобы собрать и сохранить её в каталог.</p>
        </div>
      ) : (
        <div className="pe-glossary-list">
          {filtered.map((item) => {
            const isActive =
              props.activeRoleName?.trim().toLowerCase() === item.role.trim().toLowerCase();
            const isExpanded = Boolean(expandedIds[item.id]);
            const modelBadge = shortModel(item.compiledBy);
            return (
              <div key={item.id} className={`pe-glossary-card ${isActive ? "pe-role-card-active" : ""}`}>
                <div className="pe-glossary-card-head">
                  <div className="pe-glossary-names">
                    <span className="pe-glossary-term">🎭 {item.role}</span>
                  </div>
                  <div className="pe-glossary-meta">
                    <span className="pe-domain-chip">{item.domain}</span>
                    {item.usedCount > 0 && <span className="pe-used-chip">{item.usedCount}×</span>}
                    {modelBadge && (
                      <span className="pe-compiled-chip" title={item.compiledBy || ""}>
                        {modelBadge}
                      </span>
                    )}
                  </div>
                </div>

                <div className="pe-glossary-meaning">{item.vocabularyFocus}</div>

                {item.craftTerms.length > 0 && (
                  <div className="pe-rubric-chips">
                    {item.craftTerms.slice(0, 6).map((t, i) => (
                      <span key={i} className="pe-term-chip">{t}</span>
                    ))}
                  </div>
                )}

                {isExpanded && (
                  <div className="pe-role-card-details">
                    {item.qualityCriteria.length > 0 && (
                      <div className="pe-rubric-sec">
                        <div className="pe-rubric-h">✓ Критерии качества</div>
                        <ul className="pe-rubric-list">
                          {item.qualityCriteria.map((c, i) => (
                            <li key={i}>{c}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {item.redFlags.length > 0 && (
                      <div className="pe-rubric-sec">
                        <div className="pe-rubric-h pe-rubric-h-warn">⚠ Красные флаги</div>
                        <ul className="pe-rubric-list">
                          {item.redFlags.map((r, i) => (
                            <li key={i}>{r}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                <div className="pe-glossary-foot">
                  <div className="pe-glossary-foot-left">
                    <button
                      type="button"
                      className={`pe-glossary-use-btn ${isActive ? "pe-role-picked" : ""}`}
                      disabled={busyId !== null}
                      onClick={() => void handleSelectRole(item)}
                    >
                      {busyId === item.id
                        ? "Подключаю…"
                        : isActive
                          ? "✓ Активна в этом чате"
                          : "▶ Выбрать для этого чата"}
                    </button>
                    {(item.qualityCriteria.length > 0 || item.redFlags.length > 0) && (
                      <button
                        type="button"
                        className="pe-glossary-know-btn"
                        onClick={() =>
                          setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                        }
                      >
                        {isExpanded ? "▴ Свернуть" : "▾ Критерии"}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="pe-glossary-del-btn"
                    title="Удалить роль из каталога"
                    aria-label={`Удалить роль ${item.role}`}
                    onClick={() => void handleDeleteRole(item.id)}
                  >
                    ✕
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
