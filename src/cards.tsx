import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Markdown,
  experimental_useRpcQuery,
  useComposers,
  useRpc,
  type PluginComposerApi,
  type PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "./client-contract";
import type { rpcContract } from "./contract";
import { PROFI_DRAFT_KEY_PREFIX, selectMainComposer, wrapMockupHtml } from "./live-draft";
import { BUILTIN_SVGS } from "./visuals";

export { PROFI_DRAFT_KEY_PREFIX };

/** Finds the left/main composer (never the companion's own ThreadChat or NewThreadComposer). */
export function findMainComposer(
  composers: readonly PluginComposerApi[],
  companionThreadId?: string | null,
  mainThreadId?: string | null,
): PluginComposerApi | null {
  return selectMainComposer(composers, companionThreadId, mainThreadId);
}

export function replaceComposerText(composer: PluginComposerApi, text: string): boolean {
  if (typeof composer.replace === "function") {
    composer.replace({ text, mentions: [] });
    return true;
  }
  if (typeof composer.insert === "function") {
    composer.insert(text, { at: "end" });
    return true;
  }
  return false;
}

export function ProfiCardDirective(props: PluginMessageDirectiveProps) {
  const rpc = useRpc<typeof rpcContract>();
  const composers = useComposers();
  const cardId =
    props.attributes.id ||
    props.source?.match(/\bid\s*=\s*"?([a-zA-Z0-9_-]+)"?/)?.[1] ||
    "";

  const cardQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getCard",
    input: { cardId },
    enabled: Boolean(cardId),
  });
  const card = cardQuery.data?.card ?? null;
  const loading = cardQuery.isLoading && !card;

  const [selectedTerms, setSelectedTerms] = useState<Record<number, boolean>>({});
  const [selectedVariantIdx, setSelectedVariantIdx] = useState<number>(0);
  const [promptExpanded, setPromptExpanded] = useState<boolean>(false);
  const [zoomImage, setZoomImage] = useState<{ url: string; title: string } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [prevDraft, setPrevDraft] = useState<string | null>(null);
  const [ttsState, setTtsState] = useState<"idle" | "loading" | "playing" | "error">("idle");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const initializedCardRef = useRef<string | null>(null);

  useEffect(() => {
    if (!card || initializedCardRef.current === card.id) return;
    initializedCardRef.current = card.id;
    setPromptExpanded(card.kind === "prompt-bridge");
    if (card.terms) {
      const hasExplicit = card.terms.some((t) => typeof t.recommended === "boolean");
      const init: Record<number, boolean> = {};
      card.terms.forEach((t, i) => {
        init[i] = hasExplicit ? Boolean(t.recommended) : i < 4;
      });
      setSelectedTerms(init);
    }
    if (card.variants && card.variants.length > 0) {
      const recIdx = card.variants.findIndex((v) => v.recommended);
      setSelectedVariantIdx(recIdx >= 0 ? recIdx : 0);
    }
  }, [card]);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  const companionThreadId = props.message.threadId;
  const mainComposer = useMemo(
    () => findMainComposer(composers, companionThreadId, card?.mainThreadId),
    [composers, companionThreadId, card?.mainThreadId],
  );

  const selectedCount = useMemo(() => {
    if (!card?.terms) return 0;
    return card.terms.filter((_, i) => selectedTerms[i]).length;
  }, [card, selectedTerms]);

  const finalPrompt = useMemo(() => {
    if (!card) return "";
    if (card.kind === "style-gallery" && card.variants && card.variants.length > 0) {
      const chosen = card.variants[selectedVariantIdx] ?? card.variants[0];
      return chosen?.prompt ?? card.prompt ?? "";
    }
    if (card.kind === "before-after") {
      return card.prompt?.trim() || card.after?.trim() || "";
    }
    const base = card.prompt ?? "";
    if (card.kind !== "term-picker" || !card.terms) return base;
    const chosen = card.terms
      .filter((_, i) => selectedTerms[i])
      .map((t) => (t.en ? `${t.name} (${t.en})` : t.name));
    const joined = chosen.join(", ");
    if (!base) return joined ? `Используй в решении: ${joined}.` : "";
    if (base.includes("{{TERMS}}")) return base.replaceAll("{{TERMS}}", joined);
    return chosen.length ? `${base}\n\nКлючевые термины: ${joined}.` : base;
  }, [card, selectedTerms, selectedVariantIdx]);

  const applyToMain = useCallback(
    async (submitNow: boolean) => {
      if (!finalPrompt.trim()) return;
      if (!mainComposer) {
        setStatusMsg("Не найдено поле ввода основного чата — скопируйте текст вручную.");
        return;
      }
      const prev = mainComposer.text ?? "";
      setPrevDraft(prev);
      replaceComposerText(mainComposer, finalPrompt);

      // Track term usage in the user's personal dictionary
      const usedTerms: string[] = [];
      if (card?.kind === "term-picker" && card.terms) {
        card.terms.forEach((t, i) => {
          if (selectedTerms[i]) usedTerms.push(t.name);
        });
      }
      if (card?.glossary) {
        for (const g of card.glossary) usedTerms.push(g.term);
      }
      if (usedTerms.length > 0) {
        void rpc.call("recordGlossaryUse", { terms: usedTerms }).catch(() => undefined);
      }

      if (submitNow) {
        try {
          await mainComposer.submit();
          setStatusMsg("✓ Отправлено в основной чат слева");
        } catch (err) {
          setStatusMsg(`Подставлено в поле ввода (отправка заблокирована: ${err instanceof Error ? err.message : String(err)})`);
        }
      } else {
        setStatusMsg("✓ Подставлено в поле ввода слева");
      }
    },
    [card, finalPrompt, mainComposer, rpc, selectedTerms],
  );

  const undoDraft = useCallback(() => {
    if (prevDraft === null || !mainComposer) return;
    replaceComposerText(mainComposer, prevDraft);
    setPrevDraft(null);
    setStatusMsg("↩ Вернули прежний черновик слева");
  }, [mainComposer, prevDraft]);

  const handlePlayTts = useCallback(async () => {
    if (!card?.speechText) return;
    if (ttsState === "playing" && audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
      setTtsState("idle");
      return;
    }
    setTtsState("loading");
    try {
      const res = await rpc.call("synthesizeTts", { text: card.speechText });
      if (!res.ok || !res.audioBase64) {
        setTtsState("error");
        setStatusMsg(res.error ?? "Не удалось озвучить через Gemini TTS.");
        return;
      }
      const audio = new Audio(`data:${res.mimeType ?? "audio/wav"};base64,${res.audioBase64}`);
      audioRef.current = audio;
      audio.onended = () => setTtsState("idle");
      audio.onerror = () => setTtsState("error");
      await audio.play();
      setTtsState("playing");
    } catch {
      setTtsState("error");
    }
  }, [card, rpc, ttsState]);

  if (loading) {
    return <div className="pe-card pe-card-loading">Загрузка карточки Профи Инженера…</div>;
  }
  if (!card) {
    return <div className="pe-card pe-card-loading">Карточка `{cardId}` не найдена.</div>;
  }

  const cardSvg = card.svgKey ? BUILTIN_SVGS[card.svgKey] : undefined;

  return (
    <div className="pe-card" data-kind={card.kind}>
      <div className="pe-card-head">
        <div>
          <div className="pe-card-title">{card.title}</div>
          {card.subtitle && <div className="pe-card-sub">{card.subtitle}</div>}
        </div>
        <div className="pe-card-head-badges">
          {card.role && <span className="pe-role-badge">🎭 {card.role}</span>}
          {card.kind === "term-picker" && (
            <span className={`pe-guard ${selectedCount > 4 ? "pe-guard-warn" : ""}`}>
              {selectedCount} / 4 {selectedCount > 4 ? "пережарка" : "оптимум"}
            </span>
          )}
          {card.kind === "critic" && typeof card.score === "number" && (
            <span className="pe-score-badge">{card.score} / 10</span>
          )}
        </div>
      </div>

      {/* STYLE GALLERY — Variant B accordion: selected option expands full preview & description,
          unselected options stay compact 1-line headers to eliminate scrolling bloat */}
      {card.kind === "style-gallery" && card.variants && card.variants.length > 0 && (() => {
        const hasVisuals = card.variants.some((v) => Boolean(v.mockupHtml || v.svgKey || v.imageUrl));
        return (
          <div className={`pe-style-grid ${hasVisuals ? "" : "pe-text-choices"}`}>
            {card.variants.map((v, idx) => {
              const active = idx === selectedVariantIdx;
              const svg = v.svgKey ? BUILTIN_SVGS[v.svgKey] : undefined;
              return (
                <div
                  key={`${v.title}-${idx}`}
                  role="button"
                  tabIndex={0}
                  aria-expanded={active}
                  className={`pe-style-card ${active ? "active" : "collapsed"}`}
                  onClick={() => setSelectedVariantIdx(idx)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedVariantIdx(idx);
                    }
                  }}
                >
                  {active && (
                    v.mockupHtml ? (
                      <div className="pe-style-preview">
                        <iframe
                          className="pe-style-frame"
                          sandbox=""
                          title={v.title}
                          srcDoc={wrapMockupHtml(v.mockupHtml)}
                        />
                      </div>
                    ) : svg ? (
                      <div className="pe-style-preview">
                        <div dangerouslySetInnerHTML={{ __html: svg.svg }} />
                      </div>
                    ) : v.imageUrl ? (
                      <div className="pe-style-preview">
                        <img className="pe-style-img" src={v.imageUrl} alt={v.title} loading="lazy" />
                      </div>
                    ) : null
                  )}
                  <div className="pe-style-body">
                    <div className="pe-style-head">
                      <span className="pe-radio">{active ? "●" : ""}</span>
                      <span className="pe-style-title">{v.title}</span>
                      {(v.tag || v.recommended) && (
                        <span className="pe-rec-tag">{v.tag ?? "Рекомендую"}</span>
                      )}
                      {!active && <span className="pe-chevron" aria-hidden="true">▸</span>}
                    </div>
                    {active && <div className="pe-style-desc">{v.desc}</div>}
                  </div>
                </div>
              );
            })}
          </div>
        );
      })()}

      {/* TERM PICKER (vertical column list with optional inline mockupHtml / verified diagram / relevant photo) */}
      {card.kind === "term-picker" && card.terms && (
        <div className="pe-term-list">
          {card.terms.map((t, idx) => {
            const checked = Boolean(selectedTerms[idx]);
            const svg = t.svgKey ? BUILTIN_SVGS[t.svgKey] : undefined;
            const img = t.imageUrl
              ? { url: t.imageUrl, caption: t.imageCaption ?? t.name }
              : undefined;
            return (
              <div
                key={`${t.name}-${idx}`}
                className={`pe-term-item ${checked ? "pe-term-selected" : ""}`}
                onClick={() => setSelectedTerms((prev) => ({ ...prev, [idx]: !prev[idx] }))}
              >
                <div className="pe-term-top">
                  <span className="pe-checkbox">{checked ? "✓" : ""}</span>
                  <div className="pe-term-names">
                    <span className="pe-term-name">{t.name}</span>
                    {t.en && <span className="pe-term-en">{t.en}</span>}
                  </div>
                  {t.recommended && <span className="pe-rec-tag">На старт</span>}
                </div>
                <div className="pe-term-desc">{t.desc}</div>
                {t.mockupHtml && (
                  <div className="pe-visual-wrap" onClick={(e) => e.stopPropagation()}>
                    <iframe
                      className="pe-term-mockup"
                      sandbox=""
                      title={t.name}
                      srcDoc={wrapMockupHtml(t.mockupHtml)}
                    />
                  </div>
                )}
                {!t.mockupHtml && svg && (
                  <div className="pe-visual-wrap" onClick={(e) => e.stopPropagation()}>
                    <div className="pe-visual-cap">{svg.caption}</div>
                    <div dangerouslySetInnerHTML={{ __html: svg.svg }} />
                  </div>
                )}
                {!t.mockupHtml && !svg && img && (
                  <div className="pe-visual-wrap" onClick={(e) => e.stopPropagation()}>
                    <div className="pe-visual-cap">
                      <span>{img.caption}</span>
                      <button
                        type="button"
                        className="pe-link-btn"
                        onClick={() => setZoomImage({ url: img.url, title: t.name })}
                      >
                        Увеличить
                      </button>
                    </div>
                    <img className="pe-visual-img" src={img.url} alt={t.name} loading="lazy" />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* BEFORE / AFTER */}
      {card.kind === "before-after" && (
        <div className="pe-ba-grid">
          {card.before && (
            <div className="pe-ba-box pe-ba-bad">
              <div className="pe-ba-label">Было</div>
              <Markdown content={card.before} className="pe-md" />
            </div>
          )}
          {card.after && (
            <div className="pe-ba-box pe-ba-good">
              <div className="pe-ba-label">Стало</div>
              <Markdown content={card.after} className="pe-md" />
            </div>
          )}
        </div>
      )}

      {/* VISUAL CARD */}
      {card.kind === "visual-card" && (
        <div className="pe-visual-wrap">
          {cardSvg && (
            <>
              <div className="pe-visual-cap">{cardSvg.caption}</div>
              <div dangerouslySetInnerHTML={{ __html: cardSvg.svg }} />
            </>
          )}
          {card.imageUrl && (
            <>
              <div className="pe-visual-cap">
                <span>{card.imageCaption ?? card.title}</span>
                <button
                  type="button"
                  className="pe-link-btn"
                  onClick={() => setZoomImage({ url: card.imageUrl!, title: card.title })}
                >
                  Увеличить
                </button>
              </div>
              <img className="pe-visual-img" src={card.imageUrl} alt={card.title} loading="lazy" />
            </>
          )}
          {card.mockupHtml && (
            <iframe
              className="pe-mockup-frame"
              sandbox=""
              title={card.title}
              srcDoc={wrapMockupHtml(card.mockupHtml)}
            />
          )}
        </div>
      )}

      {/* CRITIC */}
      {card.kind === "critic" && card.weaknesses && card.weaknesses.length > 0 && (
        <ul className="pe-critic-list">
          {card.weaknesses.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}

      {/* ON-DEMAND AUDIO EXPLAINER */}
      {card.speechText && (
        <div className="pe-tts-row">
          <button
            type="button"
            className="pe-tts-btn"
            disabled={ttsState === "loading"}
            onClick={() => void handlePlayTts()}
          >
            {ttsState === "loading"
              ? "Озвучиваю (Gemini 3.8 TTS)…"
              : ttsState === "playing"
                ? "❚❚ Пауза"
                : "▶ Послушать объяснение"}
          </button>
        </div>
      )}

      {/* PROMPT BRIDGE FOOTER (collapsible prompt preview keeps cards compact) */}
      {finalPrompt && (() => {
        const noTermsSelected = card.kind === "term-picker" && selectedCount === 0;
        const lineCount = Math.max(1, finalPrompt.split(/\r?\n/).filter(Boolean).length);
        return (
          <div className="pe-bridge">
            {noTermsSelected ? (
              <div className="pe-bridge-preview">
                Отметьте хотя бы один термин выше, чтобы собрать промпт.
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className="pe-prompt-toggle"
                  onClick={() => setPromptExpanded((v) => !v)}
                >
                  <span>
                    📄 Текст промпта ({lineCount} {lineCount === 1 ? "строка" : lineCount < 5 ? "строки" : "строк"})
                  </span>
                  <span>{promptExpanded ? "▴ свернуть" : "▾ показать"}</span>
                </button>
                {promptExpanded && (
                  <div className="pe-bridge-preview">
                    <Markdown content={finalPrompt} className="pe-md" />
                  </div>
                )}
              </>
            )}
            <div className="pe-bridge-actions">
              <button
                type="button"
                className="pe-btn-secondary"
                disabled={noTermsSelected}
                onClick={() => void applyToMain(false)}
              >
                → В поле ввода слева
              </button>
              <button
                type="button"
                className="pe-btn-primary"
                disabled={noTermsSelected}
                onClick={() => void applyToMain(true)}
              >
                ⚡ Отправить слева
              </button>
            </div>
          </div>
        );
      })()}

      {/* INLINE LEARNING GLOSSARY STRIP (Variant C: NEW terms first, REPEAT reminders below, live async enrichment) */}
      {(card.glossary && card.glossary.length > 0) ||
      (card.repeatGlossary && card.repeatGlossary.length > 0) ||
      card.glossaryStatus === "loading" ? (
        <div className="pe-inline-glossary">
          <div className="pe-ig-head">
            <span>📖 Словарь этого ответа</span>
            {card.glossaryStatus === "loading" ? (
              <span className="pe-ig-loading">
                ✨ Добирает {card.glossaryModelLabel || "быстрая модель"}…
              </span>
            ) : card.glossary && card.glossary.length > 0 ? (
              <span className="pe-ig-saved">✨ +{card.glossary.length} новых в базу</span>
            ) : (
              <span className="pe-ig-repeat-pill">
                🔁 Повторение · {card.repeatGlossary?.length ?? 0}
              </span>
            )}
          </div>

          {card.glossary && card.glossary.length > 0 && (
            <div className="pe-ig-list">
              {card.glossary.map((g, idx) => (
                <div key={`new-${g.term}-${idx}`} className="pe-ig-row">
                  <div className="pe-ig-term">
                    <strong>{g.term}</strong>
                    {g.en && <span className="pe-term-en">{g.en}</span>}
                    {g.domain && <span className="pe-domain-chip">{g.domain}</span>}
                  </div>
                  <div className="pe-ig-meaning">{g.meaning}</div>
                  {g.action && <div className="pe-ig-action">→ {g.action}</div>}
                </div>
              ))}
            </div>
          )}

          {card.repeatGlossary && card.repeatGlossary.length > 0 && (
            <div className="pe-ig-repeat-group">
              <div className="pe-ig-repeat-head">
                🔁 Уже в словаре — для повторения ({card.repeatGlossary.length})
              </div>
              <div className="pe-ig-list">
                {card.repeatGlossary.map((g, idx) => (
                  <div key={`rep-${g.term}-${idx}`} className="pe-ig-row pe-ig-row-repeat">
                    <div className="pe-ig-term">
                      <strong>{g.term}</strong>
                      {g.en && <span className="pe-term-en">{g.en}</span>}
                      {g.domain && <span className="pe-domain-chip">{g.domain}</span>}
                    </div>
                    <div className="pe-ig-meaning">{g.meaning}</div>
                    {g.action && <div className="pe-ig-action">→ {g.action}</div>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : card.kind === "term-picker" && card.terms && card.terms.length > 0 ? (
        <div className="pe-ig-saved-note">
          📖 Все термины ({card.terms.length}) автоматически сохранены во вкладку «📚 Словарь»
        </div>
      ) : null}

      {statusMsg && (
        <div className="pe-status-row">
          <span>{statusMsg}</span>
          {prevDraft !== null && (
            <button type="button" className="pe-link-btn" onClick={undoDraft}>
              ↩ Вернуть черновик
            </button>
          )}
        </div>
      )}

      {zoomImage && (
        <div className="pe-lightbox" onClick={() => setZoomImage(null)}>
          <div className="pe-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div className="pe-visual-cap">
              <strong>{zoomImage.title}</strong>
              <button type="button" className="pe-link-btn" onClick={() => setZoomImage(null)}>
                Закрыть ✕
              </button>
            </div>
            <img className="pe-lightbox-img" src={zoomImage.url} alt={zoomImage.title} />
          </div>
        </div>
      )}
    </div>
  );
}
