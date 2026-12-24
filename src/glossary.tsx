import { useCallback, useMemo, useState } from "react";
import { experimental_useRpcQuery, useRpc, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "./client-contract";
import type { rpcContract } from "./contract";
import type { StoredGlossaryItem } from "./types";

export function ProfiGlossaryTab(props: {
  mainComposer: PluginComposerApi | null;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const glossaryQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "listGlossary",
    input: {},
  });

  const items = glossaryQuery.data?.items ?? [];
  const [selectedDomain, setSelectedDomain] = useState<string>("all");
  const [query, setQuery] = useState("");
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
        it.term.toLowerCase().includes(q) ||
        (it.en?.toLowerCase().includes(q) ?? false) ||
        it.meaning.toLowerCase().includes(q) ||
        (it.action?.toLowerCase().includes(q) ?? false) ||
        d.toLowerCase().includes(q)
      );
    });
  }, [items, query, selectedDomain]);

  const handleInsertTerm = useCallback(
    async (item: StoredGlossaryItem) => {
      const phrase = item.en ? `${item.term} (${item.en})` : item.term;
      if (!props.mainComposer) {
        try {
          await navigator.clipboard.writeText(phrase);
          setToast(`Скопировано: ${phrase}`);
        } catch {
          setToast(`Термин: ${phrase}`);
        }
        return;
      }
      const existing = props.mainComposer.text?.trim() ?? "";
      const nextText = existing ? `${existing}\nИспользуй: ${phrase}.` : `Используй: ${phrase}.`;
      if (typeof props.mainComposer.replace === "function") {
        props.mainComposer.replace({ text: nextText, mentions: [] });
      } else if (typeof props.mainComposer.insert === "function") {
        props.mainComposer.insert(phrase, { at: "end" });
      }
      void rpc.call("recordGlossaryUse", { terms: [item.term] }).catch(() => undefined);
      setToast(`✓ Добавлено слева: ${phrase}`);
      window.setTimeout(() => setToast(null), 2600);
    },
    [props.mainComposer, rpc],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      await rpc.call("deleteGlossaryTerm", { id });
    },
    [rpc],
  );

  const handleToggleMastered = useCallback(
    async (item: StoredGlossaryItem) => {
      await rpc.call("toggleGlossaryMastered", { id: item.id, mastered: !item.mastered });
    },
    [rpc],
  );

  return (
    <div className="pe-glossary-page">
      <div className="pe-glossary-controls">
        <input
          type="search"
          className="pe-input pe-glossary-search"
          placeholder="Поиск термина, смысла или области…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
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
          <div className="pe-glossary-empty-h">Словарь пока пуст</div>
          <p>
            Он наполняется автоматически: по мере общения с Профи Инженером новые профессиональные термины сами раскладываются здесь по областям с понятным смыслом и действием.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="pe-glossary-empty">
          <div className="pe-glossary-empty-h">Ничего не найдено</div>
          <p>Попробуйте другой запрос или выберите вкладку «Все».</p>
        </div>
      ) : (
        <div className="pe-glossary-list">
          {filtered.map((item) => (
            <div key={item.id} className="pe-glossary-card">
              <div className="pe-glossary-card-head">
                <div className="pe-glossary-names">
                  <span className="pe-glossary-term">{item.term}</span>
                  {item.en && <span className="pe-term-en">{item.en}</span>}
                </div>
                <div className="pe-glossary-meta">
                  <span className="pe-domain-chip">{item.domain}</span>
                  {item.usedCount > 0 && <span className="pe-used-chip">{item.usedCount}×</span>}
                </div>
              </div>
              <div className="pe-glossary-meaning">{item.meaning}</div>
              {item.action && <div className="pe-glossary-action">→ {item.action}</div>}
              <div className="pe-glossary-foot">
                <div className="pe-glossary-foot-left">
                  <button
                    type="button"
                    className="pe-glossary-use-btn"
                    onClick={() => void handleInsertTerm(item)}
                  >
                    → В промпт слева
                  </button>
                  <button
                    type="button"
                    className={`pe-glossary-know-btn ${item.mastered ? "known" : ""}`}
                    title={
                      item.mastered
                        ? "Вы знаете этот термин — помощник не будет его разжёвывать"
                        : "Отметить, что вы уже уверенно знаете этот термин"
                    }
                    onClick={() => void handleToggleMastered(item)}
                  >
                    {item.mastered ? "✓ Знаю" : "○ Изучаю"}
                  </button>
                </div>
                <button
                  type="button"
                  className="pe-glossary-del-btn"
                  title="Удалить из словаря"
                  aria-label={`Удалить ${item.term}`}
                  onClick={() => void handleDelete(item.id)}
                >
                  ✕
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
