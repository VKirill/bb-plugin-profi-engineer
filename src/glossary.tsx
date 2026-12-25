import { useCallback, useMemo, useState } from "react";
import { experimental_useRpcQuery, useRpc, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "./client-contract";
import type { rpcContract } from "./contract";
import { useProfiLocale } from "./modules/i18n/ui/use-locale";
import type { StoredGlossaryItem } from "./types";

export function ProfiGlossaryTab(props: {
  mainComposer: PluginComposerApi | null;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const { tr } = useProfiLocale();
  const glossaryQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "listGlossary",
    input: {},
  });

  const items = glossaryQuery.data?.items ?? [];
  const [selectedDomain, setSelectedDomain] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const defaultDomain = tr("rolesDefaultDomain");

  const domains = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of items) {
      const d = it.domain?.trim() || defaultDomain;
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [defaultDomain, items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      const d = it.domain?.trim() || defaultDomain;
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
  }, [defaultDomain, items, query, selectedDomain]);

  const handleInsertTerm = useCallback(
    async (item: StoredGlossaryItem) => {
      const phrase = item.en ? `${item.term} (${item.en})` : item.term;
      if (!props.mainComposer) {
        try {
          await navigator.clipboard.writeText(phrase);
          setToast(tr("glossaryCopiedToast", { phrase }));
        } catch {
          setToast(tr("glossaryTermToast", { phrase }));
        }
        return;
      }
      const existing = props.mainComposer.text?.trim() ?? "";
      const line = tr("glossaryInsertPrefix", { phrase });
      const nextText = existing ? `${existing}\n${line}` : line;
      if (typeof props.mainComposer.replace === "function") {
        props.mainComposer.replace({ text: nextText, mentions: [] });
      } else if (typeof props.mainComposer.insert === "function") {
        props.mainComposer.insert(phrase, { at: "end" });
      }
      void rpc.call("recordGlossaryUse", { terms: [item.term] }).catch(() => undefined);
      setToast(tr("glossaryInsertedToast", { phrase }));
      window.setTimeout(() => setToast(null), 2600);
    },
    [props.mainComposer, rpc, tr],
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
          placeholder={tr("glossarySearchPlaceholder")}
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
              {tr("rolesFilterAll", { count: items.length })}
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
          <div className="pe-glossary-empty-h">{tr("glossaryEmptyHeading")}</div>
          <p>{tr("glossaryEmptyBody")}</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="pe-glossary-empty">
          <div className="pe-glossary-empty-h">{tr("glossaryNotFoundHeading")}</div>
          <p>{tr("glossaryNotFoundBody")}</p>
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
                    {tr("glossaryUseBtn")}
                  </button>
                  <button
                    type="button"
                    className={`pe-glossary-know-btn ${item.mastered ? "known" : ""}`}
                    title={
                      item.mastered
                        ? tr("glossaryMasteredKnownTitle")
                        : tr("glossaryMasteredLearnTitle")
                    }
                    onClick={() => void handleToggleMastered(item)}
                  >
                    {item.mastered ? tr("glossaryKnown") : tr("glossaryLearning")}
                  </button>
                </div>
                <button
                  type="button"
                  className="pe-glossary-del-btn"
                  title={tr("glossaryDeleteTitle")}
                  aria-label={tr("glossaryDeleteAria", { term: item.term })}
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
