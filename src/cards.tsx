import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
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
import {
  PROFI_DRAFT_KEY_PREFIX,
  selectMainComposer,
  submitComposerAfterReplace,
  wrapMockupHtml,
} from "./live-draft";
import { formatLineUnit } from "./modules/i18n/index";
import { useProfiLocale } from "./modules/i18n/ui/use-locale";
import { RouteProposalCard } from "./modules/copilot/ui/RouteProposalCard";
import {
  clearPendingCardOffer,
  markPendingCardOfferSubmitted,
  recordPendingCardOffer,
  useCompanionTarget,
} from "./modules/companion/ui/companion-target-store";
import { BUILTIN_SVGS } from "./visuals";

interface LightboxItem {
  title: string;
  desc?: string;
  mockupHtml?: string;
  svgHtml?: string;
  imageUrl?: string;
  variantIdx?: number;
}

interface LightboxState {
  items: LightboxItem[];
  index: number;
}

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
  const { locale, tr } = useProfiLocale();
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
  const [footerTab, setFooterTab] = useState<"prompt" | "new-terms" | "repeat-terms" | null>("prompt");
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [prevDraft, setPrevDraft] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [ttsState, setTtsState] = useState<"idle" | "loading" | "playing" | "error">("idle");

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLightbox(null);
      } else if (e.key === "ArrowRight" && lightbox.items.length > 1) {
        setLightbox((prev) =>
          prev ? { ...prev, index: (prev.index + 1) % prev.items.length } : null,
        );
      } else if (e.key === "ArrowLeft" && lightbox.items.length > 1) {
        setLightbox((prev) =>
          prev ? { ...prev, index: (prev.index - 1 + prev.items.length) % prev.items.length } : null,
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const initializedCardRef = useRef<string | null>(null);
  const insertSubCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!card || initializedCardRef.current === card.id) return;
    initializedCardRef.current = card.id;
    const hasPrompt = Boolean(
      card.prompt?.trim() ||
        (card.kind === "before-after" && card.after?.trim()) ||
        (card.kind === "style-gallery" && card.variants?.some((v) => v.prompt?.trim())) ||
        (card.kind === "term-picker" && card.terms && card.terms.length > 0),
    );
    setPromptExpanded(card.kind === "prompt-bridge");
    setFooterTab(hasPrompt ? "prompt" : null);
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
      insertSubCleanupRef.current?.();
      insertSubCleanupRef.current = null;
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  const companionThreadId = props.message.threadId;
  const activeTarget = useCompanionTarget(companionThreadId);
  const effectiveMainThreadId =
    activeTarget !== null ? activeTarget.mainThreadId : card?.mainThreadId;
  const isRetargeted = Boolean(
    activeTarget &&
      card &&
      card.mainThreadId !== undefined &&
      activeTarget.mainThreadId !== card.mainThreadId,
  );
  const mainComposer = useMemo(
    () => findMainComposer(composers, companionThreadId, effectiveMainThreadId),
    [composers, companionThreadId, effectiveMainThreadId],
  );
  const mainComposerRef = useRef<PluginComposerApi | null>(mainComposer);
  mainComposerRef.current = mainComposer;

  const selectedCount = useMemo(() => {
    if (!card?.terms) return 0;
    return card.terms.filter((_, i) => selectedTerms[i]).length;
  }, [card, selectedTerms]);

  const finalPrompt = useMemo(() => {
    if (!card || card.kind === "route-proposal") return "";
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
    if (!base) return joined ? tr("cardUseSolutionPrefix", { terms: joined }) : "";
    if (base.includes("{{TERMS}}")) return base.replaceAll("{{TERMS}}", joined);
    return chosen.length ? `${base}\n\n${tr("cardKeyTermsSuffix", { terms: joined })}` : base;
  }, [card, selectedTerms, selectedVariantIdx, tr]);

  const applyToMain = useCallback(
    async (submitNow: boolean) => {
      if (!finalPrompt.trim() || submitting) return;
      const composer = mainComposerRef.current;
      if (!composer) {
        setStatusMsg(tr("cardNoMainComposer"));
        return;
      }
      const prev = composer.text ?? "";
      setPrevDraft(prev);
      replaceComposerText(composer, finalPrompt);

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

      const isNewThreadComposer =
        composer.scope?.kind === "new-thread" ||
        (composer as { kind?: string }).kind === "new-thread" ||
        effectiveMainThreadId === null;
      const companionTitle =
        activeTarget?.companionTitle || card?.title || "🔥 Профи Инженер";

      if (submitNow) {
        setSubmitting(true);
        try {
          if (isNewThreadComposer && companionThreadId) {
            recordPendingCardOffer({
              companionThreadId,
              companionTitle,
              projectId: activeTarget?.projectId ?? null,
              sourceScopeKey: activeTarget?.scopeKey ?? null,
              cardId: card?.id ?? null,
              promptText: finalPrompt,
              submitted: true,
            });
            await submitComposerAfterReplace(() => mainComposerRef.current, finalPrompt, {
              experimentalData: {
                kind: "profi-card-send",
                companionThreadId,
                companionTitle,
                cardId: card?.id ?? null,
                sourceScopeKey: activeTarget?.scopeKey ?? null,
              },
            });
          } else {
            await submitComposerAfterReplace(() => mainComposerRef.current, finalPrompt);
          }
          setStatusMsg(tr("cardSentLeft"));
        } catch (err) {
          if (isNewThreadComposer && companionThreadId) {
            clearPendingCardOffer();
          }
          setStatusMsg(
            tr("cardDraftBlocked", { error: err instanceof Error ? err.message : String(err) }),
          );
        } finally {
          setSubmitting(false);
        }
      } else {
        if (isNewThreadComposer && companionThreadId) {
          recordPendingCardOffer({
            companionThreadId,
            companionTitle,
            projectId: activeTarget?.projectId ?? null,
            sourceScopeKey: activeTarget?.scopeKey ?? null,
            cardId: card?.id ?? null,
            promptText: finalPrompt,
            submitted: false,
          });
          insertSubCleanupRef.current?.();
          insertSubCleanupRef.current = null;
          if (typeof composer.onSubmitted === "function") {
            insertSubCleanupRef.current = composer.onSubmitted(() => {
              markPendingCardOfferSubmitted(companionThreadId, card?.id ?? null);
              insertSubCleanupRef.current?.();
              insertSubCleanupRef.current = null;
            });
          }
        }
        setStatusMsg(tr("cardInsertedLeft"));
      }
    },
    [
      activeTarget,
      card,
      companionThreadId,
      effectiveMainThreadId,
      finalPrompt,
      rpc,
      selectedTerms,
      submitting,
      tr,
    ],
  );

  const undoDraft = useCallback(() => {
    if (prevDraft === null || !mainComposer) return;
    replaceComposerText(mainComposer, prevDraft);
    setPrevDraft(null);
    setStatusMsg(tr("cardRestoredDraft"));
  }, [mainComposer, prevDraft, tr]);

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
        setStatusMsg(res.error ?? tr("cardTtsFailed"));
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
  }, [card, rpc, tr, ttsState]);

  if (loading) {
    return <div className="pe-card pe-card-loading">{tr("cardLoading")}</div>;
  }
  if (!card) {
    return <div className="pe-card pe-card-loading">{tr("cardNotFound", { id: cardId })}</div>;
  }

  const cardSvg = card.svgKey ? BUILTIN_SVGS[card.svgKey] : undefined;

  return (
    <div className="pe-card" data-kind={card.kind}>
      <div className="pe-card-head">
        <div>
          <div className="pe-card-title">{card.title}</div>
          {card.subtitle && !(card.kind === "route-proposal" && card.proposal) && (
            <div className="pe-card-sub">{card.subtitle}</div>
          )}
        </div>
        <div className="pe-card-head-badges">
          {card.role && <span className="pe-role-badge">🎭 {card.role}</span>}
          {card.kind === "term-picker" && (
            <span className={`pe-guard ${selectedCount > 4 ? "pe-guard-warn" : ""}`}>
              {selectedCount} / 4 {selectedCount > 4 ? tr("cardTermsOverload") : tr("cardTermsOptimal")}
            </span>
          )}
          {card.kind === "critic" && typeof card.score === "number" && (
            <span className="pe-score-badge">{card.score} / 10</span>
          )}
        </div>
      </div>

      {/* STYLE GALLERY — When options have visuals, render compact rows with 16:9 scaled
          thumbnails on the right (click thumbnail -> full-screen lightbox with gallery navigation).
          For text-only choices, keep the compact accordion list. */}
      {card.kind === "style-gallery" && card.variants && card.variants.length > 0 && (() => {
        const hasVisuals = card.variants.some((v) => Boolean(v.mockupHtml || v.svgKey || v.imageUrl));
        const visualGalleryItems: LightboxItem[] = card.variants
          .map((v, idx) => {
            const svg = v.svgKey ? BUILTIN_SVGS[v.svgKey] : undefined;
            if (!v.mockupHtml && !svg && !v.imageUrl) return null;
            return {
              title: v.title,
              desc: v.desc,
              mockupHtml: v.mockupHtml,
              svgHtml: svg?.svg,
              imageUrl: v.imageUrl,
              variantIdx: idx,
            } as LightboxItem;
          })
          .filter((item): item is LightboxItem => item !== null);

        const openVariantLightbox = (variantIdx: number) => {
          const foundIdx = visualGalleryItems.findIndex((it) => it.variantIdx === variantIdx);
          if (foundIdx >= 0) {
            setLightbox({ items: visualGalleryItems, index: foundIdx });
          }
        };

        return (
          <div className={`pe-style-grid ${hasVisuals ? "pe-visual-rows" : "pe-text-choices"}`}>
            {card.variants.map((v, idx) => {
              const active = idx === selectedVariantIdx;
              const svg = v.svgKey ? BUILTIN_SVGS[v.svgKey] : undefined;
              const itemHasVisual = Boolean(v.mockupHtml || svg || v.imageUrl);

              if (hasVisuals) {
                return (
                  <div
                    key={`${v.title}-${idx}`}
                    role="button"
                    tabIndex={0}
                    aria-pressed={active}
                    className={`pe-style-card pe-style-row-card ${active ? "active" : ""}`}
                    onClick={() => setSelectedVariantIdx(idx)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedVariantIdx(idx);
                      }
                    }}
                  >
                    <div className="pe-style-row-info">
                      <div className="pe-style-head">
                        <span className="pe-radio">{active ? "●" : ""}</span>
                        <span className="pe-style-title">{v.title}</span>
                        {(v.tag || v.recommended) && (
                          <span className="pe-rec-tag">{v.tag ?? tr("cardRecommended")}</span>
                        )}
                      </div>
                      <div className={`pe-style-desc ${active ? "" : "pe-style-desc-clamp"}`}>
                        {v.desc}
                      </div>
                    </div>

                    {itemHasVisual && (
                      <button
                        type="button"
                        className="pe-thumb-btn"
                        title={tr("cardOpenFullTitle", { title: v.title })}
                        aria-label={tr("cardZoomAria", { title: v.title })}
                        onClick={(e) => {
                          e.stopPropagation();
                          openVariantLightbox(idx);
                        }}
                      >
                        {v.mockupHtml ? (
                          <iframe
                            className="pe-thumb-iframe"
                            sandbox=""
                            tabIndex={-1}
                            title={v.title}
                            srcDoc={wrapMockupHtml(v.mockupHtml)}
                          />
                        ) : svg ? (
                          <div
                            className="pe-thumb-svg"
                            dangerouslySetInnerHTML={{ __html: svg.svg }}
                          />
                        ) : v.imageUrl ? (
                          <img
                            className="pe-thumb-img"
                            src={v.imageUrl}
                            alt={v.title}
                            loading="lazy"
                          />
                        ) : null}
                        <span className="pe-thumb-zoom-badge" aria-hidden="true">🔍</span>
                      </button>
                    )}
                  </div>
                );
              }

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
                  <div className="pe-style-body">
                    <div className="pe-style-head">
                      <span className="pe-radio">{active ? "●" : ""}</span>
                      <span className="pe-style-title">{v.title}</span>
                      {(v.tag || v.recommended) && (
                        <span className="pe-rec-tag">{v.tag ?? tr("cardRecommended")}</span>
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
                  {t.recommended && <span className="pe-rec-tag">{tr("cardStarterTag")}</span>}
                </div>
                <div className="pe-term-desc">{t.desc}</div>
                {t.mockupHtml && (
                  <div className="pe-visual-wrap" onClick={(e) => e.stopPropagation()}>
                    <div className="pe-visual-cap">
                      <span>{t.name}</span>
                      <button
                        type="button"
                        className="pe-link-btn"
                        onClick={() =>
                          setLightbox({
                            items: [{ title: t.name, desc: t.desc, mockupHtml: t.mockupHtml }],
                            index: 0,
                          })
                        }
                      >
                        {tr("cardZoomBtn")}
                      </button>
                    </div>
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
                    <div className="pe-visual-cap">
                      <span>{svg.caption}</span>
                      <button
                        type="button"
                        className="pe-link-btn"
                        onClick={() =>
                          setLightbox({
                            items: [{ title: t.name, desc: t.desc, svgHtml: svg.svg }],
                            index: 0,
                          })
                        }
                      >
                        {tr("cardZoomBtn")}
                      </button>
                    </div>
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
                        onClick={() =>
                          setLightbox({
                            items: [{ title: t.name, desc: t.desc, imageUrl: img.url }],
                            index: 0,
                          })
                        }
                      >
                        {tr("cardZoomBtn")}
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
              <div className="pe-ba-label">{tr("cardBefore")}</div>
              <Markdown content={card.before} className="pe-md" />
            </div>
          )}
          {card.after && (
            <div className="pe-ba-box pe-ba-good">
              <div className="pe-ba-label">{tr("cardAfter")}</div>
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
              <div className="pe-visual-cap">
                <span>{cardSvg.caption}</span>
                <button
                  type="button"
                  className="pe-link-btn"
                  onClick={() =>
                    setLightbox({
                      items: [{ title: card.title, desc: card.subtitle, svgHtml: cardSvg.svg }],
                      index: 0,
                    })
                  }
                >
                  🔍 Увеличить
                </button>
              </div>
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
                  onClick={() =>
                    setLightbox({
                      items: [{ title: card.title, desc: card.subtitle, imageUrl: card.imageUrl }],
                      index: 0,
                    })
                  }
                >
                  🔍 Увеличить
                </button>
              </div>
              <img className="pe-visual-img" src={card.imageUrl} alt={card.title} loading="lazy" />
            </>
          )}
          {card.mockupHtml && (
            <>
              <div className="pe-visual-cap">
                <span>{card.title}</span>
                <button
                  type="button"
                  className="pe-link-btn"
                  onClick={() =>
                    setLightbox({
                      items: [{ title: card.title, desc: card.subtitle, mockupHtml: card.mockupHtml }],
                      index: 0,
                    })
                  }
                >
                  {tr("cardFullScreenBtn")}
                </button>
              </div>
              <iframe
                className="pe-mockup-frame"
                sandbox=""
                title={card.title}
                srcDoc={wrapMockupHtml(card.mockupHtml)}
              />
            </>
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

      {/* LEAD ROUTE PROPOSAL */}
      {card.kind === "route-proposal" && card.proposal && (
        <RouteProposalCard
          proposal={card.proposal}
          activeScopeKey={activeTarget?.scopeKey ?? null}
        />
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
              ? tr("cardTtsLoading")
              : ttsState === "playing"
                ? tr("cardTtsPause")
                : tr("cardTtsPlay")}
          </button>
        </div>
      )}

      {/* UNIFIED COMPACT CARD FOOTER TABS: Prompt | New words (3-row scroll) | Repeat words (hidden until clicked) */}
      {(() => {
        const newGlossary = card.glossary ?? [];
        const repeatGlossary = card.repeatGlossary ?? [];
        const isEnriching = card.glossaryStatus === "loading";
        const hasPrompt = Boolean(finalPrompt);
        const hasNewTab = newGlossary.length > 0 || isEnriching;
        const hasRepeatTab = repeatGlossary.length > 0;
        const hasAnyTab = hasPrompt || hasNewTab || hasRepeatTab;
        if (!hasAnyTab) {
          return card.kind === "term-picker" && card.terms && card.terms.length > 0 ? (
            <div className="pe-ig-saved-note">
              {tr("cardGlossaryAllSaved", { count: card.terms.length })}
            </div>
          ) : null;
        }

        const noTermsSelected = card.kind === "term-picker" && selectedCount === 0;
        const lineCount = hasPrompt ? Math.max(1, finalPrompt.split(/\r?\n/).filter(Boolean).length) : 0;
        const availableTabs: Array<"prompt" | "new-terms" | "repeat-terms"> = [
          ...(hasPrompt ? (["prompt"] as const) : []),
          ...(hasNewTab ? (["new-terms"] as const) : []),
          ...(hasRepeatTab ? (["repeat-terms"] as const) : []),
        ];
        const activeTab =
          footerTab && availableTabs.includes(footerTab)
            ? footerTab
            : hasPrompt
              ? "prompt"
              : null;

        const handleTabClick = (tab: "prompt" | "new-terms" | "repeat-terms") => {
          if (tab === "prompt") {
            if (activeTab === "prompt") {
              setPromptExpanded((v) => !v);
            } else {
              setFooterTab("prompt");
              setPromptExpanded(true);
            }
            return;
          }
          if (activeTab === tab) {
            setFooterTab(hasPrompt ? "prompt" : null);
          } else {
            setFooterTab(tab);
          }
        };

        const handleTabKeyDown = (
          e: React.KeyboardEvent<HTMLButtonElement>,
          tab: "prompt" | "new-terms" | "repeat-terms",
        ) => {
          if (availableTabs.length <= 1) return;
          const idx = availableTabs.indexOf(tab);
          if (idx < 0) return;
          if (e.key === "ArrowRight") {
            e.preventDefault();
            const next = availableTabs[(idx + 1) % availableTabs.length];
            setFooterTab(next);
            if (next === "prompt") setPromptExpanded(true);
          } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            const prev = availableTabs[(idx - 1 + availableTabs.length) % availableTabs.length];
            setFooterTab(prev);
            if (prev === "prompt") setPromptExpanded(true);
          }
        };

        return (
          <div className="pe-bridge">
            <div className="pe-card-tabs" role="tablist" aria-label={tr("cardTabsAria")}>
              {hasPrompt && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "prompt"}
                  aria-expanded={activeTab === "prompt" ? promptExpanded : undefined}
                  className={`pe-card-tab ${activeTab === "prompt" ? "active" : ""}`}
                  onClick={() => handleTabClick("prompt")}
                  onKeyDown={(e) => handleTabKeyDown(e, "prompt")}
                >
                  <span>
                    {tr("cardTabPrompt", {
                      count: `${lineCount} ${formatLineUnit(lineCount, locale)}`,
                    })}
                  </span>
                  {activeTab === "prompt" && (
                    <span className="pe-card-tab-caret" aria-hidden="true">
                      {promptExpanded ? "▴" : "▾"}
                    </span>
                  )}
                </button>
              )}

              {hasNewTab && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "new-terms"}
                  className={`pe-card-tab pe-card-tab-new ${activeTab === "new-terms" ? "active" : ""}`}
                  onClick={() => handleTabClick("new-terms")}
                  onKeyDown={(e) => handleTabKeyDown(e, "new-terms")}
                >
                  {isEnriching && newGlossary.length === 0
                    ? tr("cardTabLoadingTerms")
                    : tr("cardTabNewTerms", { count: newGlossary.length })}
                </button>
              )}

              {hasRepeatTab && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "repeat-terms"}
                  className={`pe-card-tab pe-card-tab-repeat ${activeTab === "repeat-terms" ? "active" : ""}`}
                  onClick={() => handleTabClick("repeat-terms")}
                  onKeyDown={(e) => handleTabKeyDown(e, "repeat-terms")}
                >
                  {tr("cardTabRepeatTerms", { count: repeatGlossary.length })}
                </button>
              )}
            </div>

            {activeTab === "prompt" && hasPrompt && (
              noTermsSelected ? (
                <div className="pe-bridge-preview" role="tabpanel">
                  {tr("cardPickOneTermHint")}
                </div>
              ) : promptExpanded ? (
                <div className="pe-bridge-preview" role="tabpanel">
                  <Markdown content={finalPrompt} className="pe-md" />
                </div>
              ) : null
            )}

            {activeTab === "new-terms" && (
              <div className="pe-ig-scroll" role="tabpanel">
                {isEnriching && newGlossary.length === 0 ? (
                  <div className="pe-ig-loading">
                    {tr("cardTermsEmptyLoading", {
                      model: card.glossaryModelLabel || tr("rubricFastModelFallback"),
                    })}
                  </div>
                ) : (
                  <div className="pe-ig-list">
                    {newGlossary.map((g, idx) => (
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
              </div>
            )}

            {activeTab === "repeat-terms" && repeatGlossary.length > 0 && (
              <div className="pe-ig-scroll" role="tabpanel">
                <div className="pe-ig-list">
                  {repeatGlossary.map((g, idx) => (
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

            {hasPrompt && (
              <>
                {isRetargeted && (
                  <div className="pe-card-target-hint">{tr("cardTargetsCurrentChatHint")}</div>
                )}
                <div className="pe-bridge-actions">
                <button
                  type="button"
                  className="pe-btn-secondary"
                  disabled={noTermsSelected}
                  onClick={() => void applyToMain(false)}
                >
                  {tr("cardBtnInsertLeft")}
                </button>
                <button
                  type="button"
                  className="pe-btn-primary"
                  disabled={noTermsSelected || submitting}
                  onClick={() => void applyToMain(true)}
                >
                  {tr("cardBtnSendLeft")}
                </button>
                <button
                  type="button"
                  className="pe-btn-secondary pe-card-save-prompt-btn"
                  disabled={noTermsSelected || !finalPrompt.trim()}
                  title={tr("cardBtnSavePrompt")}
                  aria-label={tr("cardBtnSavePrompt")}
                  onClick={() => {
                    if (!card || !finalPrompt.trim()) return;
                    void rpc
                      .call("savePrompt", {
                        title: card.title,
                        prompt: finalPrompt,
                        category: card.domain || card.role || undefined,
                        note: card.subtitle || undefined,
                        source: "user",
                      })
                      .then(() => setStatusMsg(tr("cardSavedPromptToast")))
                      .catch(() => undefined);
                  }}
                >
                  ⭐
                </button>
                </div>
              </>
            )}
          </div>
        );
      })()}

      {statusMsg && (
        <div className="pe-status-row">
          <span>{statusMsg}</span>
          {prevDraft !== null && (
            <button type="button" className="pe-link-btn" onClick={undoDraft}>
              {tr("cardUndoDraft")}
            </button>
          )}
        </div>
      )}

      {lightbox &&
        typeof document !== "undefined" &&
        createPortal(
          (() => {
            const cur = lightbox.items[lightbox.index] ?? lightbox.items[0];
            if (!cur) return null;
            const total = lightbox.items.length;
            const isSelected = cur.variantIdx !== undefined && cur.variantIdx === selectedVariantIdx;
            return (
              <div className="pe-lightbox" onClick={() => setLightbox(null)}>
                <div className="pe-lightbox-inner" onClick={(e) => e.stopPropagation()}>
                  <div className="pe-lightbox-head">
                    <div className="pe-lightbox-title-wrap">
                      <strong>{cur.title}</strong>
                      {total > 1 && (
                        <span className="pe-lightbox-counter">
                          {lightbox.index + 1} / {total}
                        </span>
                      )}
                    </div>
                    <div className="pe-lightbox-head-actions">
                      {total > 1 && (
                        <>
                          <button
                            type="button"
                            className="pe-lightbox-nav-btn"
                            title={tr("cardLightboxPrev")}
                            onClick={() =>
                              setLightbox((prev) =>
                                prev
                                  ? { ...prev, index: (prev.index - 1 + total) % total }
                                  : null,
                              )
                            }
                          >
                            ←
                          </button>
                          <button
                            type="button"
                            className="pe-lightbox-nav-btn"
                            title={tr("cardLightboxNext")}
                            onClick={() =>
                              setLightbox((prev) =>
                                prev ? { ...prev, index: (prev.index + 1) % total } : null,
                              )
                            }
                          >
                            →
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="pe-lightbox-close-btn"
                        onClick={() => setLightbox(null)}
                      >
                        {tr("cardLightboxClose")}
                      </button>
                    </div>
                  </div>

                  <div className="pe-lightbox-stage">
                    {cur.mockupHtml ? (
                      <iframe
                        className="pe-lightbox-iframe"
                        sandbox=""
                        title={cur.title}
                        srcDoc={wrapMockupHtml(cur.mockupHtml)}
                      />
                    ) : cur.svgHtml ? (
                      <div
                        className="pe-lightbox-svg"
                        dangerouslySetInnerHTML={{ __html: cur.svgHtml }}
                      />
                    ) : cur.imageUrl ? (
                      <img className="pe-lightbox-img" src={cur.imageUrl} alt={cur.title} />
                    ) : null}
                  </div>

                  {(cur.desc || cur.variantIdx !== undefined) && (
                    <div className="pe-lightbox-foot">
                      {cur.desc && <div className="pe-lightbox-desc">{cur.desc}</div>}
                      {cur.variantIdx !== undefined && (
                        <button
                          type="button"
                          className={`pe-lightbox-pick-btn ${isSelected ? "selected" : ""}`}
                          onClick={() => {
                            setSelectedVariantIdx(cur.variantIdx!);
                            setLightbox(null);
                          }}
                        >
                          {isSelected ? tr("cardLightboxSelected") : tr("cardLightboxPick")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })(),
          document.body,
        )}
    </div>
  );
}
