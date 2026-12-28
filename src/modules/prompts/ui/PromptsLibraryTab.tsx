import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Markdown,
  experimental_useRpcQuery,
  useRpc,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "../../../client-contract";
import type { rpcContract } from "../../../contract";
import { useProfiLocale } from "../../i18n/ui/use-locale";
import {
  isLongPromptMarkdown,
  preparePromptMarkdownForDisplay,
} from "../models/markdown-display";
import {
  DEFAULT_PROMPT_CATEGORY,
  buildPromptSavePayload,
  canAutofillPrompt,
  filterPrompts,
  getPromptDisplayCategory,
  isDefaultPromptCategory,
} from "../models/normalize";
import type { PromptDraftFormState, StoredPromptItem } from "../models/types";

interface PromptsLibraryTabProps {
  mainComposer: PluginComposerApi | null;
  projectId?: string | null;
  hasActiveCompanion: boolean;
  onSendToProfi: (promptText: string, opts: { fresh: boolean }) => Promise<void>;
  onError?: (msg: string) => void;
}

type PromptDraftForm = PromptDraftFormState;

const EMPTY_FORM: PromptDraftForm = {
  title: "",
  category: "",
  prompt: "",
  note: "",
  pinned: false,
};

function supportsNativeFocusgroup(): boolean {
  return typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;
}

function supportsNativeInvoker(): boolean {
  return typeof HTMLButtonElement !== "undefined" && "commandForElement" in HTMLButtonElement.prototype;
}

function supportsAnchorPositionArea(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("position-area: block-end");
}

function positionPopoverFallback(trigger: HTMLElement, popoverEl: HTMLElement): void {
  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  popoverEl.style.position = "fixed";
  popoverEl.style.inset = "auto";
  popoverEl.style.margin = "0";
  // Measure after open
  const menuRect = popoverEl.getBoundingClientRect();
  const menuW = Math.max(menuRect.width, 180);
  const menuH = Math.max(menuRect.height, 44);
  let left = rect.right - menuW;
  if (left < margin) left = margin;
  if (left + menuW > window.innerWidth - margin) {
    left = Math.max(margin, window.innerWidth - menuW - margin);
  }
  let top = rect.bottom + 4;
  if (top + menuH > window.innerHeight - margin && rect.top - menuH - 4 >= margin) {
    top = rect.top - menuH - 4;
  }
  popoverEl.style.left = `${Math.round(left)}px`;
  popoverEl.style.top = `${Math.round(top)}px`;
}

function PromptProfiSplitButton(props: {
  item: StoredPromptItem;
  busy: boolean;
  hasActiveCompanion: boolean;
  onSendCurrent: () => void;
  onSendFresh: () => void;
  onCopy: () => void;
}) {
  const { tr } = useProfiLocale();
  const reactId = useId().replace(/:/g, "");
  const triggerId = `pe-pm-trig-${reactId}`;
  const menuId = `pe-pm-menu-${reactId}`;

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const enterOnOpenRef = useRef(false);
  const pointerPressedRef = useRef(false);
  const [open, setOpen] = useState(false);

  const focusFirstItem = useCallback(() => {
    const group = groupRef.current;
    if (!group) return;
    const first = group.querySelector<HTMLButtonElement>("button:not([disabled])");
    first?.focus({ preventScroll: true });
  }, []);

  const hideMenu = useCallback((restoreFocus: boolean, fromPointer: boolean) => {
    const pop = popoverRef.current;
    const trig = triggerRef.current;
    if (restoreFocus && trig) {
      try {
        (trig as HTMLElement & { focus: (o?: { focusVisible?: boolean; preventScroll?: boolean }) => void }).focus({
          preventScroll: true,
          ...(fromPointer ? { focusVisible: false } : {}),
        });
      } catch {
        trig.focus();
      }
    }
    if (pop && typeof pop.hidePopover === "function") {
      try {
        if (pop.matches(":popover-open")) pop.hidePopover();
      } catch {
        // Fallback when popover API unavailable
      }
    }
    setOpen(false);
  }, []);

  useEffect(() => {
    const pop = popoverRef.current;
    if (!pop) return;
    const onToggle = (ev: Event) => {
      const toggleEv = ev as Event & { newState?: string };
      const isNowOpen = toggleEv.newState === "open" || pop.matches(":popover-open");
      setOpen(isNowOpen);
      if (isNowOpen) {
        if (!supportsAnchorPositionArea() && triggerRef.current) {
          positionPopoverFallback(triggerRef.current, pop);
        }
        if (enterOnOpenRef.current) {
          enterOnOpenRef.current = false;
          focusFirstItem();
        } else if (pointerPressedRef.current && triggerRef.current) {
          pointerPressedRef.current = false;
          try {
            (
              triggerRef.current as HTMLElement & {
                focus: (o?: { focusVisible?: boolean; preventScroll?: boolean }) => void;
              }
            ).focus({ preventScroll: true, focusVisible: false });
          } catch {
            // ignore
          }
        }
      } else {
        enterOnOpenRef.current = false;
        pointerPressedRef.current = false;
      }
    };
    pop.addEventListener("toggle", onToggle);
    return () => pop.removeEventListener("toggle", onToggle);
  }, [focusFirstItem]);

  // Fallback keyboard navigation & ARIA roles only when native focusgroup is unsupported.
  const nativeFocusgroup = supportsNativeFocusgroup();

  const handleTriggerPointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    pointerPressedRef.current = true;
  }, []);

  const handleTriggerClick = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      const isKeyboard = e.detail === 0;
      if (isKeyboard) {
        enterOnOpenRef.current = true;
      }
      if (!supportsNativeInvoker()) {
        e.preventDefault();
        const pop = popoverRef.current;
        if (!pop) return;
        const isCurrentlyOpen = typeof pop.matches === "function" && pop.matches(":popover-open");
        if (isCurrentlyOpen) {
          hideMenu(true, !isKeyboard);
        } else if (typeof pop.showPopover === "function") {
          try {
            (pop as HTMLElement & { showPopover: (o?: { source?: HTMLElement }) => void }).showPopover({
              source: triggerRef.current ?? undefined,
            });
          } catch {
            pop.showPopover();
          }
        } else {
          setOpen((v) => !v);
        }
      }
    },
    [hideMenu],
  );

  const handleTriggerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const pop = popoverRef.current;
        const isCurrentlyOpen = pop && typeof pop.matches === "function" && pop.matches(":popover-open");
        if (isCurrentlyOpen) {
          focusFirstItem();
        } else {
          enterOnOpenRef.current = true;
          triggerRef.current?.click();
        }
      } else if (e.key === "Escape" && open) {
        e.preventDefault();
        hideMenu(true, false);
      }
    },
    [focusFirstItem, hideMenu, open],
  );

  const handleGroupKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        hideMenu(true, false);
        return;
      }
      if (e.key === "Tab") {
        hideMenu(false, false);
        return;
      }
      if (nativeFocusgroup) return;
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      const group = groupRef.current;
      if (!group) return;
      const items = [...group.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
      if (items.length === 0) return;
      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
      const next =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? items.length - 1
            : ((idx < 0 ? 0 : idx) + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
      e.preventDefault();
      items[next]?.focus({ preventScroll: true });
    },
    [hideMenu, nativeFocusgroup],
  );

  const runCommand = useCallback(
    (fn: () => void, e: React.MouseEvent<HTMLButtonElement>) => {
      const fromPointer = e.detail !== 0;
      hideMenu(true, fromPointer);
      fn();
    },
    [hideMenu],
  );

  return (
    <div className="pe-split-btn">
      <button
        type="button"
        className="pe-split-main"
        disabled={props.busy}
        title={
          props.hasActiveCompanion
            ? tr("promptsSendProfiCurrentTitle")
            : tr("promptsSendProfiNewTitle")
        }
        onClick={props.onSendCurrent}
      >
        {props.busy ? tr("promptsSending") : tr("promptsBtnProfi")}
      </button>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className="pe-split-caret"
        disabled={props.busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={tr("promptsMoreOptionsAria", { title: props.item.title })}
        title={tr("promptsMoreOptionsTitle")}
        {...({ commandfor: menuId, command: "toggle-popover" } as Record<string, string>)}
        onPointerDown={handleTriggerPointerDown}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        <span aria-hidden="true">▾</span>
      </button>
      <div
        ref={popoverRef}
        id={menuId}
        {...({ popover: "auto" } as Record<string, string>)}
        className="pe-split-popover"
      >
        <div
          ref={groupRef}
          className="pe-split-menu"
          {...({
            focusgroup: "menu nomemory",
            ...(nativeFocusgroup ? {} : { role: "menu" }),
          } as Record<string, string>)}
          aria-labelledby={triggerId}
          onKeyDown={handleGroupKeyDown}
        >
          <button
            type="button"
            className="pe-split-menu-item pe-split-menu-item-fresh"
            {...(nativeFocusgroup ? {} : { role: "menuitem" })}
            onClick={(e) => runCommand(props.onSendFresh, e)}
          >
            <span className="pe-split-menu-ico" aria-hidden="true">
              ✨
            </span>
            <span className="pe-split-menu-copy">
              <strong>{tr("promptsMenuCleanChat")}</strong>
              <span className="pe-split-menu-hint">{tr("promptsMenuCleanChatHint")}</span>
            </span>
          </button>
          <hr className="pe-split-menu-sep" />
          <button
            type="button"
            className="pe-split-menu-item"
            {...(nativeFocusgroup ? {} : { role: "menuitem" })}
            onClick={(e) => runCommand(props.onCopy, e)}
          >
            <span className="pe-split-menu-ico" aria-hidden="true">
              📋
            </span>
            <span>{tr("promptsMenuCopy")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function PromptsLibraryTab(props: PromptsLibraryTabProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { tr } = useProfiLocale();
  const promptsQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "listPrompts",
    input: {},
  });

  const items = promptsQuery.data?.items ?? [];
  const defaultCategory = tr("rolesDefaultDomain") || DEFAULT_PROMPT_CATEGORY;

  const [query, setQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [formOpen, setFormOpen] = useState(false);
  const [formPreview, setFormPreview] = useState(false);
  const [form, setForm] = useState<PromptDraftForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [toast, setToast] = useState<{ text: string; undoDraft?: string | null } | null>(null);

  const showToast = useCallback((text: string, undoDraft?: string | null) => {
    setToast({ text, undoDraft });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 3600);
  }, []);

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of items) {
      const c = getPromptDisplayCategory(it, defaultCategory);
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [defaultCategory, items]);

  const filtered = useMemo(
    () => filterPrompts(items, { query, category: selectedCategory, defaultCategory }),
    [defaultCategory, items, query, selectedCategory],
  );

  const openCreateForm = useCallback(() => {
    setForm({
      ...EMPTY_FORM,
      category:
        selectedCategory !== "all" && selectedCategory !== defaultCategory
          ? selectedCategory
          : "",
    });
    setFormPreview(false);
    setFormOpen(true);
  }, [defaultCategory, selectedCategory]);

  const openEditForm = useCallback((item: StoredPromptItem) => {
    const initialCategory = item.categoryIsDefault ? "" : item.category;
    const initialNote = item.note ?? "";
    setForm({
      id: item.id,
      title: item.title,
      category: initialCategory,
      prompt: item.prompt,
      note: initialNote,
      pinned: item.pinned,
      titleIsTemporary: item.titleIsTemporary,
      categoryIsDefault: item.categoryIsDefault,
      initialTitle: item.title,
      initialCategory,
      initialNote,
      initialPinned: item.pinned,
    });
    setFormPreview(false);
    setFormOpen(true);
  }, []);

  const buildSavePayload = useCallback(
    (autoFillOverride?: boolean) =>
      buildPromptSavePayload(form, {
        projectId: props.projectId,
        autoFill: autoFillOverride,
      }),
    [form, props.projectId],
  );

  const handleSaveForm = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const prompt = form.prompt.trim();
      if (!prompt || saving) return;
      setSaving(true);
      try {
        const res = await rpc.call("savePrompt", buildSavePayload());
        setForm(EMPTY_FORM);
        setFormPreview(false);
        setFormOpen(false);
        const savedTitle = res.item.title;
        showToast(
          form.id
            ? tr("promptsUpdatedToast", { title: savedTitle })
            : tr("promptsSavedToast", { title: savedTitle }),
        );
      } catch (err) {
        props.onError?.(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [buildSavePayload, form.id, form.prompt, props, rpc, saving, showToast, tr],
  );

  const handleAutofillCard = useCallback(
    async (item: StoredPromptItem) => {
      if (item.autofillStatus === "pending") return;
      try {
        const res = await rpc.call("autofillPrompt", {
          id: item.id,
          ...(props.projectId ? { projectId: props.projectId } : {}),
        });
        if (!res.started) {
          if (res.reason === "no-fast-model") {
            showToast(tr("promptsAutofillNoModelToast"));
          } else if (res.reason === "nothing-to-fill") {
            showToast(tr("promptsAutofillNothingToast"));
          }
        }
      } catch (err) {
        props.onError?.(err instanceof Error ? err.message : String(err));
      }
    },
    [props, rpc, showToast, tr],
  );

  const handleAutofillInEditForm = useCallback(async () => {
    const prompt = form.prompt.trim();
    if (!form.id || !prompt || saving) return;
    setSaving(true);
    try {
      const saved = await rpc.call("savePrompt", buildSavePayload(false));
      const res = await rpc.call("autofillPrompt", {
        id: saved.item.id,
        ...(props.projectId ? { projectId: props.projectId } : {}),
      });
      setForm(EMPTY_FORM);
      setFormOpen(false);
      if (!res.started) {
        if (res.reason === "no-fast-model") {
          showToast(tr("promptsAutofillNoModelToast"));
        } else if (res.reason === "nothing-to-fill") {
          showToast(tr("promptsAutofillNothingToast"));
        }
      }
    } catch (err) {
      props.onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [buildSavePayload, form.id, form.prompt, props, rpc, saving, showToast, tr]);

  const canAutofillEditForm = useMemo(() => {
    if (!form.id || !form.prompt.trim()) return false;
    const titleBlankOrTemp =
      !form.title.trim() ||
      (Boolean(form.titleIsTemporary) && form.title.trim() === (form.initialTitle ?? ""));
    const catBlankOrDefault =
      !form.category.trim() ||
      Boolean(form.categoryIsDefault) ||
      isDefaultPromptCategory(form.category);
    const noteBlank = !form.note.trim();
    return titleBlankOrTemp || catBlankOrDefault || noteBlank;
  }, [form]);

  const handleInsertLeft = useCallback(
    async (item: StoredPromptItem) => {
      const composer = props.mainComposer;
      if (!composer) {
        try {
          await navigator.clipboard.writeText(item.prompt);
          showToast(tr("promptsCopiedNoLeftToast", { title: item.title }));
        } catch {
          showToast(tr("cardNoMainComposer"));
        }
        return;
      }
      const prev = composer.text ?? "";
      if (typeof composer.replace === "function") {
        composer.replace({ text: item.prompt, mentions: [] });
      } else if (typeof composer.insert === "function") {
        composer.insert(item.prompt, { at: "end" });
      }
      void rpc.call("recordPromptUse", { id: item.id }).catch(() => undefined);
      showToast(tr("promptsInsertedLeftToast", { title: item.title }), prev.trim() ? prev : null);
    },
    [props.mainComposer, rpc, showToast, tr],
  );

  const handleUndoLeftDraft = useCallback(() => {
    const prev = toast?.undoDraft;
    if (prev == null || !props.mainComposer) return;
    if (typeof props.mainComposer.replace === "function") {
      props.mainComposer.replace({ text: prev, mentions: [] });
    }
    setToast({ text: tr("cardRestoredDraft") });
  }, [props.mainComposer, toast?.undoDraft, tr]);

  const handleSendProfi = useCallback(
    async (item: StoredPromptItem, fresh: boolean) => {
      if (busyId) return;
      setBusyId(item.id);
      try {
        void rpc.call("recordPromptUse", { id: item.id }).catch(() => undefined);
        await props.onSendToProfi(item.prompt, { fresh });
      } catch (err) {
        props.onError?.(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [busyId, props, rpc],
  );

  const handleCopyPrompt = useCallback(
    async (item: StoredPromptItem) => {
      try {
        await navigator.clipboard.writeText(item.prompt);
        showToast(tr("promptsCopiedToast", { title: item.title }));
      } catch {
        showToast(tr("cardNoMainComposer"));
      }
    },
    [showToast, tr],
  );

  const handleTogglePin = useCallback(
    async (item: StoredPromptItem) => {
      await rpc.call("togglePromptPinned", { id: item.id, pinned: !item.pinned });
    },
    [rpc],
  );

  const handleDelete = useCallback(
    async (item: StoredPromptItem) => {
      await rpc.call("deletePrompt", { id: item.id });
      if (form.id === item.id) {
        setForm(EMPTY_FORM);
        setFormOpen(false);
      }
    },
    [form.id, rpc],
  );

  return (
    <div className="pe-glossary-page pe-prompts-page">
      <div className="pe-glossary-controls">
        <div className="pe-prompts-toprow">
          <input
            type="search"
            className="pe-input pe-glossary-search"
            placeholder={tr("promptsSearchPlaceholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            className="pe-btn-primary pe-prompts-add-toggle"
            onClick={() => (formOpen ? setFormOpen(false) : openCreateForm())}
          >
            {formOpen ? tr("passportCancel") : tr("promptsAddBtn")}
          </button>
        </div>

        {formOpen && (
          <form className="pe-prompts-form" onSubmit={(e) => void handleSaveForm(e)}>
            {form.prompt.trim().length > 0 && (
              <div className="pe-prompts-form-mode">
                <div className="pe-seg-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={!formPreview}
                    className={`pe-seg-tab ${!formPreview ? "active" : ""}`}
                    onClick={() => setFormPreview(false)}
                  >
                    {tr("promptsFormEditTab")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={formPreview}
                    className={`pe-seg-tab ${formPreview ? "active" : ""}`}
                    onClick={() => setFormPreview(true)}
                  >
                    {tr("promptsFormPreviewTab")}
                  </button>
                </div>
              </div>
            )}
            {formPreview && form.prompt.trim().length > 0 ? (
              <div className="pe-prompt-preview expanded pe-prompt-form-preview">
                <div className="pe-prompt-preview-body">
                  <Markdown
                    content={preparePromptMarkdownForDisplay(form.prompt)}
                    className="pe-md pe-prompt-md"
                  />
                </div>
              </div>
            ) : (
              <textarea
                className="pe-textarea pe-prompts-textarea"
                rows={4}
                placeholder={tr("promptsBodyPlaceholder")}
                value={form.prompt}
                onChange={(e) => setForm((f) => ({ ...f, prompt: e.target.value }))}
                required
              />
            )}
            <div className="pe-prompts-form-row">
              <input
                type="text"
                className="pe-input"
                placeholder={tr("promptsTitlePlaceholder")}
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              />
              <input
                type="text"
                className="pe-input pe-prompts-cat-input"
                placeholder={tr("promptsCategoryPlaceholder")}
                value={form.category}
                onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))}
              />
            </div>
            <input
              type="text"
              className="pe-input"
              placeholder={tr("promptsNotePlaceholder")}
              value={form.note}
              onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
            />
            <div className="pe-prompts-form-foot">
              <label className="pe-prompts-pin-check">
                <input
                  type="checkbox"
                  checked={form.pinned}
                  onChange={(e) => setForm((f) => ({ ...f, pinned: e.target.checked }))}
                />
                <span>{tr("promptsPinLabel")}</span>
              </label>
              <div className="pe-prompts-form-btns">
                {form.id && canAutofillEditForm && (
                  <button
                    type="button"
                    className="pe-btn-secondary pe-prompt-autofill-btn"
                    disabled={saving}
                    title={tr("promptsAutofillBtnTitle")}
                    onClick={() => void handleAutofillInEditForm()}
                  >
                    ✨ {tr("promptsAutofillBtn")}
                  </button>
                )}
                <button
                  type="button"
                  className="pe-btn-secondary"
                  onClick={() => {
                    setForm(EMPTY_FORM);
                    setFormPreview(false);
                    setFormOpen(false);
                  }}
                >
                  {tr("passportCancel")}
                </button>
                <button
                  type="submit"
                  className="pe-btn-primary"
                  disabled={saving || !form.prompt.trim()}
                >
                  {saving ? tr("rolesAddBusy") : form.id ? tr("promptsUpdateSubmit") : tr("promptsSaveSubmit")}
                </button>
              </div>
            </div>
          </form>
        )}

        {categories.length > 0 && (
          <div className="pe-glossary-pills">
            <button
              type="button"
              className={`pe-filter-pill ${selectedCategory === "all" ? "active" : ""}`}
              onClick={() => setSelectedCategory("all")}
            >
              {tr("rolesFilterAll", { count: items.length })}
            </button>
            {categories.map(([cat, count]) => (
              <button
                key={cat}
                type="button"
                className={`pe-filter-pill ${selectedCategory === cat ? "active" : ""}`}
                onClick={() => setSelectedCategory(cat)}
              >
                {cat} ({count})
              </button>
            ))}
          </div>
        )}

        {toast && (
          <div className="pe-glossary-toast pe-prompts-toast">
            <span>{toast.text}</span>
            {toast.undoDraft && (
              <button type="button" className="pe-link-btn" onClick={handleUndoLeftDraft}>
                {tr("cardUndoDraft")}
              </button>
            )}
          </div>
        )}
      </div>

      {items.length === 0 ? (
        <div className="pe-glossary-empty">
          <div className="pe-glossary-empty-h">{tr("promptsEmptyHeading")}</div>
          <p>{tr("promptsEmptyBody")}</p>
          <button type="button" className="pe-btn-primary" onClick={openCreateForm}>
            {tr("promptsAddFirstBtn")}
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="pe-glossary-empty">
          <div className="pe-glossary-empty-h">{tr("glossaryNotFoundHeading")}</div>
          <p>{tr("glossaryNotFoundBody")}</p>
        </div>
      ) : (
        <div className="pe-glossary-list">
          {filtered.map((item) => {
            const isExpanded = Boolean(expandedIds[item.id]);
            const isLong = isLongPromptMarkdown(item.prompt);
            const displayMarkdown = preparePromptMarkdownForDisplay(item.prompt);
            return (
              <article
                key={item.id}
                className={`pe-glossary-card pe-prompt-card ${item.pinned ? "pinned" : ""}`}
              >
                <div className="pe-glossary-card-head">
                  <div className="pe-glossary-names">
                    <button
                      type="button"
                      className={`pe-prompt-pin-btn ${item.pinned ? "active" : ""}`}
                      title={item.pinned ? tr("promptsUnpinTitle") : tr("promptsPinTitle")}
                      aria-label={item.pinned ? tr("promptsUnpinTitle") : tr("promptsPinTitle")}
                      onClick={() => void handleTogglePin(item)}
                    >
                      📌
                    </button>
                    <span className="pe-glossary-term">{item.title}</span>
                  </div>
                  <div className="pe-glossary-meta">
                    {item.autofillStatus === "pending" && (
                      <span className="pe-prompt-filling-chip">{tr("promptsFillingBadge")}</span>
                    )}
                    <span className="pe-domain-chip">
                      {getPromptDisplayCategory(item, defaultCategory)}
                    </span>
                    {item.source === "agent" && (
                      <span className="pe-prompt-agent-chip" title={tr("promptsAgentBadgeTitle")}>
                        🤖
                      </span>
                    )}
                    {item.usedCount > 0 && <span className="pe-used-chip">{item.usedCount}×</span>}
                    <button
                      type="button"
                      className="pe-glossary-del-btn"
                      title={tr("passportEdit")}
                      aria-label={tr("promptsEditAria", { title: item.title })}
                      onClick={() => openEditForm(item)}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="pe-glossary-del-btn"
                      title={tr("promptsDeleteTitle")}
                      aria-label={tr("promptsDeleteAria", { title: item.title })}
                      onClick={() => void handleDelete(item)}
                    >
                      ✕
                    </button>
                  </div>
                </div>

                {item.note && (
                  <div className="pe-glossary-action pe-prompt-note">
                    <span className="pe-prompt-note-arrow" aria-hidden="true">→</span>
                    <Markdown
                      content={preparePromptMarkdownForDisplay(item.note)}
                      className="pe-md pe-prompt-note-md"
                    />
                  </div>
                )}

                <div
                  className={`pe-prompt-preview ${isExpanded ? "expanded" : ""} ${
                    isLong && !isExpanded ? "is-clipped" : ""
                  }`}
                >
                  <div className="pe-prompt-preview-body">
                    <Markdown content={displayMarkdown} className="pe-md pe-prompt-md" />
                  </div>
                </div>
                {isLong && (
                  <button
                    type="button"
                    className="pe-prompt-expand-btn"
                    aria-expanded={isExpanded}
                    onClick={() =>
                      setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                    }
                  >
                    {isExpanded ? tr("cardCollapse") : tr("cardExpand")}
                  </button>
                )}

                <div className="pe-prompt-actions">
                  <button
                    type="button"
                    className="pe-glossary-use-btn pe-prompt-left-btn"
                    onClick={() => void handleInsertLeft(item)}
                  >
                    {tr("promptsBtnLeft")}
                  </button>
                  <PromptProfiSplitButton
                    item={item}
                    busy={busyId === item.id}
                    hasActiveCompanion={props.hasActiveCompanion}
                    onSendCurrent={() => void handleSendProfi(item, false)}
                    onSendFresh={() => void handleSendProfi(item, true)}
                    onCopy={() => void handleCopyPrompt(item)}
                  />
                  {item.autofillStatus !== "pending" &&
                    (item.autofillStatus === "failed" || canAutofillPrompt(item)) && (
                      <button
                        type="button"
                        className="pe-btn-secondary pe-prompt-autofill-btn"
                        title={tr("promptsAutofillBtnTitle")}
                        onClick={() => void handleAutofillCard(item)}
                      >
                        ✨ {tr("promptsAutofillBtn")}
                      </button>
                    )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
