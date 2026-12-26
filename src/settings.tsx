import { useCallback, useEffect, useMemo, useState } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useProviders,
  experimental_useRpcQuery,
  useComposers,
  useRpc,
  type ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import { PROFI_DRAFT_KEY_PREFIX } from "./cards";
import { clientReadContract } from "./client-contract";
import type { rpcContract } from "./contract";
import {
  readCachedLocalePref,
  resolveLocale,
  t,
  writeCachedLocalePref,
  type I18nKey,
} from "./modules/i18n/index";
import {
  DEFAULT_PREFS,
  type GeminiLiveModel,
  type GeminiVoiceName,
  type SendMode,
  type UiLocalePref,
} from "./types";

const LIVE_MODEL_OPTIONS: readonly { id: GeminiLiveModel; key: I18nKey }[] = [
  { id: "gemini-3.8-live", key: "liveModel38Rec" },
  { id: "gemini-4-live", key: "liveModel4" },
  { id: "gemini-3.8-live-extended-thinking", key: "liveModel38Think" },
  { id: "gemini-2.5-flash-native-audio-latest", key: "liveModel25" },
];

const VOICE_OPTIONS: readonly { id: GeminiVoiceName; key: I18nKey }[] = [
  { id: "Charon", key: "voiceCharon" },
  { id: "Fenrir", key: "voiceFenrir" },
  { id: "Puck", key: "voicePuck" },
  { id: "Kore", key: "voiceKore" },
  { id: "Aoede", key: "voiceAoede" },
];

export function ProfiSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const providersState = experimental_useProviders();
  const composers = useComposers();

  const prefsQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getPrefs",
    input: {},
  });
  const setupQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "listSetupOptions",
    input: {},
  });

  const [manualKey, setManualKey] = useState("");
  const [userProfileDraft, setUserProfileDraft] = useState("");
  const [profileDirty, setProfileDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const prefs = prefsQuery.data ?? DEFAULT_PREFS;
  const setup = setupQuery.data;
  useEffect(() => {
    if (prefsQuery.data?.uiLocale) writeCachedLocalePref(prefsQuery.data.uiLocale);
  }, [prefsQuery.data?.uiLocale]);
  const effectiveLocalePref = prefsQuery.data?.uiLocale ?? readCachedLocalePref() ?? "auto";
  const locale = useMemo(() => resolveLocale(effectiveLocalePref), [effectiveLocalePref]);
  const tr = useCallback(
    (key: I18nKey, vars?: Record<string, string | number>) => t(key, vars, locale),
    [locale],
  );

  useEffect(() => {
    if (!profileDirty && prefsQuery.data !== undefined) {
      setUserProfileDraft(prefsQuery.data.userProfile ?? "");
    }
  }, [prefsQuery.data, profileDirty]);

  // Live BB default model from the active composer (synced automatically with BB).
  const bbDefaultSelection = useMemo(() => {
    const main = composers.find((c) => !c.key.includes(PROFI_DRAFT_KEY_PREFIX) && c.selection?.providerId);
    return main?.selection ?? null;
  }, [composers]);

  const pickerValue: ExperimentalProviderModelPickerValue | null = useMemo(() => {
    const providerId =
      prefs.providerId || bbDefaultSelection?.providerId || providersState.providers[0]?.id || "";
    if (!providerId) return null;
    const model = prefs.model || (prefs.providerId ? "" : bbDefaultSelection?.model || "");
    const reasoningLevel = (prefs.reasoningLevel ||
      bbDefaultSelection?.reasoningLevel ||
      "medium") as ExperimentalProviderModelPickerValue["reasoningLevel"];
    return { providerId, model, reasoningLevel };
  }, [bbDefaultSelection, prefs.model, prefs.providerId, prefs.reasoningLevel, providersState.providers]);

  const savePatch = useCallback(
    async (patch: Parameters<typeof rpc.call<"setPrefs">>[1]) => {
      setSaving(true);
      setSavedNotice(null);
      try {
        await rpc.call("setPrefs", patch);
        setSavedNotice(tr("settingsSaved"));
        window.setTimeout(() => setSavedNotice(null), 1600);
      } finally {
        setSaving(false);
      }
    },
    [rpc, tr],
  );

  const isPinnedCustom = Boolean(prefs.providerId);
  const isGlossaryAsyncEnabled = Boolean(prefs.glossaryProviderId && prefs.glossaryModel);
  const glossaryPickerValue: ExperimentalProviderModelPickerValue | null = useMemo(() => {
    const providerId =
      prefs.glossaryProviderId || bbDefaultSelection?.providerId || providersState.providers[0]?.id || "";
    if (!providerId) return null;
    const model =
      prefs.glossaryModel || (prefs.glossaryProviderId ? "" : bbDefaultSelection?.model || "");
    const reasoningLevel = (prefs.glossaryReasoningLevel ||
      "low") as ExperimentalProviderModelPickerValue["reasoningLevel"];
    return { providerId, model, reasoningLevel };
  }, [
    bbDefaultSelection,
    prefs.glossaryModel,
    prefs.glossaryProviderId,
    prefs.glossaryReasoningLevel,
    providersState.providers,
  ]);

  const isCopilotCustom = Boolean(prefs.copilotProviderId && prefs.copilotModel);
  const copilotPickerValue: ExperimentalProviderModelPickerValue | null = useMemo(() => {
    const providerId =
      prefs.copilotProviderId ||
      prefs.glossaryProviderId ||
      bbDefaultSelection?.providerId ||
      providersState.providers[0]?.id ||
      "";
    if (!providerId) return null;
    const model =
      prefs.copilotModel ||
      (prefs.copilotProviderId
        ? ""
        : prefs.glossaryModel || (prefs.glossaryProviderId ? "" : bbDefaultSelection?.model || ""));
    const reasoningLevel = (prefs.copilotReasoningLevel ||
      prefs.glossaryReasoningLevel ||
      "low") as ExperimentalProviderModelPickerValue["reasoningLevel"];
    return { providerId, model, reasoningLevel };
  }, [
    bbDefaultSelection,
    prefs.copilotModel,
    prefs.copilotProviderId,
    prefs.copilotReasoningLevel,
    prefs.glossaryModel,
    prefs.glossaryProviderId,
    prefs.glossaryReasoningLevel,
    providersState.providers,
  ]);
  const useManualKeyInput = setup ? !setup.envCatalogAvailable || !prefs.geminiKeyCatalog : false;

  const langOptions: { id: UiLocalePref; label: string }[] = [
    { id: "auto", label: tr("settingsLangAuto") },
    { id: "ru", label: tr("settingsLangRu") },
    { id: "en", label: tr("settingsLangEn") },
  ];

  return (
    <div className="pe-settings">
      <div className="pe-settings-block">
        <div className="pe-settings-h">{tr("settingsLangHeading")}</div>
        <p className="pe-settings-hint">{tr("settingsLangHint")}</p>
        <div className="pe-seg-tabs" role="radiogroup" aria-label={tr("settingsLangHeading")}>
          {langOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={prefs.uiLocale === opt.id}
              disabled={saving}
              className={`pe-seg-tab ${prefs.uiLocale === opt.id ? "active" : ""}`}
              onClick={() => void savePatch({ uiLocale: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">{tr("settingsSec1Title")}</div>
        <p className="pe-settings-hint">{tr("settingsSec1Hint")}</p>

        <div className="pe-picker-row">
          {pickerValue ? (
            <ProviderModelPicker
              value={pickerValue}
              disabled={saving}
              onChange={(next) =>
                void savePatch({
                  providerId: next.providerId,
                  model: next.model,
                  reasoningLevel: next.reasoningLevel,
                })
              }
            />
          ) : (
            <span className="pe-settings-hint">{tr("settingsLoadingModels")}</span>
          )}

          {isPinnedCustom ? (
            <button
              type="button"
              className="pe-link-btn"
              disabled={saving}
              onClick={() => void savePatch({ providerId: "", model: "", reasoningLevel: "" })}
            >
              {tr("settingsSyncBtn")}
            </button>
          ) : (
            <span className="pe-sync-pill">{tr("settingsSyncedPill")}</span>
          )}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">{tr("settingsSec2Title")}</div>
        <p className="pe-settings-hint">{tr("settingsSec2Hint")}</p>

        <div className="pe-picker-row">
          {glossaryPickerValue ? (
            <ProviderModelPicker
              value={glossaryPickerValue}
              disabled={saving}
              onChange={(next) =>
                void savePatch({
                  glossaryProviderId: next.providerId,
                  glossaryModel: next.model,
                  glossaryReasoningLevel: next.reasoningLevel || "low",
                })
              }
            />
          ) : (
            <span className="pe-settings-hint">{tr("settingsLoadingModels")}</span>
          )}

          {isGlossaryAsyncEnabled ? (
            <button
              type="button"
              className="pe-link-btn"
              disabled={saving}
              onClick={() =>
                void savePatch({
                  glossaryProviderId: "",
                  glossaryModel: "",
                  glossaryReasoningLevel: "low",
                })
              }
            >
              {tr("settingsDisableFast")}
            </button>
          ) : (
            <span className="pe-sync-pill">{tr("settingsDisabledFastPill")}</span>
          )}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">{tr("settings.copilotModelTitle")}</div>
        <p className="pe-settings-hint">{tr("settings.copilotModelDesc")}</p>

        <div className="pe-picker-row">
          {copilotPickerValue ? (
            <ProviderModelPicker
              value={copilotPickerValue}
              disabled={saving}
              onChange={(next) =>
                void savePatch({
                  copilotProviderId: next.providerId,
                  copilotModel: next.model,
                  copilotReasoningLevel: next.reasoningLevel || "low",
                })
              }
            />
          ) : (
            <span className="pe-settings-hint">{tr("settingsLoadingModels")}</span>
          )}

          {isCopilotCustom ? (
            <button
              type="button"
              className="pe-link-btn"
              disabled={saving}
              onClick={() =>
                void savePatch({
                  copilotProviderId: "",
                  copilotModel: "",
                  copilotReasoningLevel: "low",
                })
              }
            >
              {tr("settings.copilotModelInherit")}
            </button>
          ) : (
            <span className="pe-sync-pill">{tr("settings.copilotModelInherit")}</span>
          )}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">{tr("settingsSec3Title")}</div>
        <p className="pe-settings-hint">{tr("settingsSec3Hint")}</p>
        <textarea
          className="pe-textarea"
          rows={3}
          maxLength={600}
          placeholder={tr("settingsProfilePlaceholder")}
          value={userProfileDraft}
          onChange={(e) => {
            setUserProfileDraft(e.target.value);
            setProfileDirty(true);
          }}
        />
        <div className="pe-profile-actions">
          <button
            type="button"
            className="pe-btn-primary"
            disabled={saving || !profileDirty}
            onClick={() => {
              const clean = userProfileDraft.trim();
              setProfileDirty(false);
              void savePatch({ userProfile: clean });
            }}
          >
            {tr("settingsSaveProfile")}
          </button>
          {!userProfileDraft.trim() && (
            <button
              type="button"
              className="pe-link-btn"
              onClick={() => {
                setUserProfileDraft(tr("settingsProfileTemplate"));
                setProfileDirty(true);
              }}
            >
              {tr("settingsInsertTemplate")}
            </button>
          )}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">{tr("settingsSec4Title")}</div>
        <p className="pe-settings-hint">{tr("settingsSec4Hint")}</p>

        {setup?.envCatalogAvailable && (
          <div className="pe-field-row">
            <label className="pe-label" htmlFor="pe-key-cat">{tr("settingsKeyCatalogLabel")}</label>
            <select
              id="pe-key-cat"
              className="pe-select"
              value={prefs.geminiKeyCatalog}
              disabled={saving}
              onChange={(e) => void savePatch({ geminiKeyCatalog: e.target.value })}
            >
              <option value="">{tr("settingsKeyManualOption")}</option>
              {setup.envCatalogKeys.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
          </div>
        )}

        {useManualKeyInput && (
          <div className="pe-field-row">
            <label className="pe-label" htmlFor="pe-key-manual">{tr("settingsKeyManualLabel")}</label>
            <div className="pe-key-inline">
              <input
                id="pe-key-manual"
                type="password"
                className="pe-input"
                placeholder={
                  prefs.hasManualGeminiKey
                    ? tr("settingsKeySavedPlaceholder")
                    : tr("settingsKeyInputPlaceholder")
                }
                value={manualKey}
                onChange={(e) => setManualKey(e.target.value)}
              />
              <button
                type="button"
                className="pe-btn-primary"
                disabled={saving || !manualKey.trim()}
                onClick={() => {
                  const val = manualKey.trim();
                  setManualKey("");
                  void savePatch({ manualGeminiKey: val });
                }}
              >
                {tr("settingsSaveBtn")}
              </button>
              {prefs.hasManualGeminiKey && (
                <button
                  type="button"
                  className="pe-btn-secondary"
                  disabled={saving}
                  onClick={() => void savePatch({ clearManualGeminiKey: true })}
                >
                  {tr("settingsClearBtn")}
                </button>
              )}
            </div>
          </div>
        )}

        {setup && (
          <div className={`pe-key-status ${setup.geminiKeyReady ? "ok" : "miss"}`}>
            {setup.geminiKeyReady
              ? tr("settingsKeyActive", { source: setup.geminiKeySource })
              : tr("settingsKeyMissing")}
          </div>
        )}

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-live-model">{tr("settingsLiveModelLabel")}</label>
          <select
            id="pe-live-model"
            className="pe-select"
            value={prefs.liveModel}
            disabled={saving}
            onChange={(e) => void savePatch({ liveModel: e.target.value as GeminiLiveModel })}
          >
            {LIVE_MODEL_OPTIONS.map((m) => (
              <option key={m.id} value={m.id}>{tr(m.key)}</option>
            ))}
          </select>
        </div>

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-voice">{tr("settingsVoiceLabel")}</label>
          <select
            id="pe-voice"
            className="pe-select"
            value={prefs.voiceName}
            disabled={saving}
            onChange={(e) => void savePatch({ voiceName: e.target.value as GeminiVoiceName })}
          >
            {VOICE_OPTIONS.map((v) => (
              <option key={v.id} value={v.id}>{tr(v.key)}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">{tr("settingsSec5Title")}</div>

        <label className="pe-check-row">
          <input
            type="checkbox"
            checked={prefs.autoOpenOnNewThread}
            disabled={saving}
            onChange={(e) => void savePatch({ autoOpenOnNewThread: e.target.checked })}
          />
          <span>{tr("settingsAutoOpenNewThread")}</span>
        </label>

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-send-mode">{tr("settingsSendModeLabel")}</label>
          <select
            id="pe-send-mode"
            className="pe-select"
            value={prefs.defaultSendMode}
            disabled={saving}
            onChange={(e) => void savePatch({ defaultSendMode: e.target.value as SendMode })}
          >
            <option value="draft">{tr("settingsSendModeDraft")}</option>
            <option value="send">{tr("settingsSendModeSend")}</option>
          </select>
        </div>

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-ctx-limit">{tr("settingsCtxLimitLabel")}</label>
          <select
            id="pe-ctx-limit"
            className="pe-select"
            value={prefs.contextMessagesLimit}
            disabled={saving}
            onChange={(e) => void savePatch({ contextMessagesLimit: Number(e.target.value) })}
          >
            <option value={5}>{tr("settingsCtx5")}</option>
            <option value={12}>{tr("settingsCtx12")}</option>
            <option value={25}>{tr("settingsCtx25")}</option>
            <option value={50}>{tr("settingsCtx50")}</option>
            <option value={100}>{tr("settingsCtx100")}</option>
          </select>
        </div>
      </div>

      {savedNotice && <div className="pe-saved-toast">✓ {savedNotice}</div>}
    </div>
  );
}

export default ProfiSettingsSection;
