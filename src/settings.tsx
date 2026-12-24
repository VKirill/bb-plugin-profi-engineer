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
  DEFAULT_PREFS,
  GEMINI_VOICES,
  LIVE_MODELS,
  type GeminiLiveModel,
  type GeminiVoiceName,
  type SendMode,
} from "./types";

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
        setSavedNotice("Сохранено");
        window.setTimeout(() => setSavedNotice(null), 1600);
      } finally {
        setSaving(false);
      }
    },
    [rpc],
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
  const useManualKeyInput = setup ? !setup.envCatalogAvailable || !prefs.geminiKeyCatalog : false;

  return (
    <div className="pe-settings">
      <div className="pe-settings-block">
        <div className="pe-settings-h">1. Текстовый помощник (правый чат)</div>
        <p className="pe-settings-hint">
          По умолчанию синхронизируется с моделью BB. Кликните по пикеру ниже, чтобы задать свою стартовую модель для Профи Инженера.
        </p>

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
            <span className="pe-settings-hint">Загрузка каталога моделей BB…</span>
          )}

          {isPinnedCustom ? (
            <button
              type="button"
              className="pe-link-btn"
              disabled={saving}
              onClick={() => void savePatch({ providerId: "", model: "", reasoningLevel: "" })}
            >
              Синхронизировать с BB
            </button>
          ) : (
            <span className="pe-sync-pill">Синхронизировано с BB</span>
          )}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">2. Быстрая фоновая модель (бриф роли + словарь)</div>
        <p className="pe-settings-hint">
          Отдельная быстрая модель (например, Gemini 4 Hydrogen на низком уровне) работает в двух контурах: заранее собирает паспорт роли (критерии качества, красные флаги, срез чата) при открытии панели и после ответа добирает словарь без дублей.
        </p>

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
            <span className="pe-settings-hint">Загрузка каталога моделей BB…</span>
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
              Отключить (писать основной моделью)
            </button>
          ) : (
            <span className="pe-sync-pill">Выключено · выберите модель выше, чтобы включить</span>
          )}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">3. Мой профиль (для всех чатов и областей)</div>
        <p className="pe-settings-hint">
          Кратко опишите, кто вы, как с вами говорить и что критично — этот блок подклеивается в каждую сессию вместе с картой вашего уровня из «📚 Словаря».
        </p>
        <textarea
          className="pe-textarea"
          rows={3}
          maxLength={600}
          placeholder="Например: Предприниматель, не программист. Сначала суть и риски, потом варианты. Только проверенные факты без воды и угадываний."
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
            Сохранить профиль
          </button>
          {!userProfileDraft.trim() && (
            <button
              type="button"
              className="pe-link-btn"
              onClick={() => {
                setUserProfileDraft(
                  "Предприниматель, не программист. Объясняй простыми словами: сначала суть и риски, затем 2–3 понятных варианта. Опирайся только на проверенные факты, без воды и лишнего жаргона.",
                );
                setProfileDirty(true);
              }}
            >
              Подставить шаблон
            </button>
          )}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">4. Живой звонок и озвучка (Google Gemini Live + 3.8 TTS)</div>
        <p className="pe-settings-hint">
          Для звонка сервер выдаёт одноразовый токен — сам API-ключ никогда не передаётся в браузер.
        </p>

        {setup?.envCatalogAvailable && (
          <div className="pe-field-row">
            <label className="pe-label" htmlFor="pe-key-cat">Ключ из Env Catalog</label>
            <select
              id="pe-key-cat"
              className="pe-select"
              value={prefs.geminiKeyCatalog}
              disabled={saving}
              onChange={(e) => void savePatch({ geminiKeyCatalog: e.target.value })}
            >
              <option value="">Ввести ключ вручную</option>
              {setup.envCatalogKeys.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
          </div>
        )}

        {useManualKeyInput && (
          <div className="pe-field-row">
            <label className="pe-label" htmlFor="pe-key-manual">Gemini API ключ вручную</label>
            <div className="pe-key-inline">
              <input
                id="pe-key-manual"
                type="password"
                className="pe-input"
                placeholder={prefs.hasManualGeminiKey ? "•••••••• (сохранён, введите для замены)" : "AIza... или AQ..."}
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
                Сохранить
              </button>
              {prefs.hasManualGeminiKey && (
                <button
                  type="button"
                  className="pe-btn-secondary"
                  disabled={saving}
                  onClick={() => void savePatch({ clearManualGeminiKey: true })}
                >
                  Очистить
                </button>
              )}
            </div>
          </div>
        )}

        {setup && (
          <div className={`pe-key-status ${setup.geminiKeyReady ? "ok" : "miss"}`}>
            {setup.geminiKeyReady
              ? `✓ Ключ активен · источник: ${setup.geminiKeySource}`
              : "✕ Ключ не задан — звонок и озвучка карточек не смогут запуститься"}
          </div>
        )}

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-live-model">Модель живого звонка</label>
          <select
            id="pe-live-model"
            className="pe-select"
            value={prefs.liveModel}
            disabled={saving}
            onChange={(e) => void savePatch({ liveModel: e.target.value as GeminiLiveModel })}
          >
            {LIVE_MODELS.map((m) => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
        </div>

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-voice">Голос Google</label>
          <select
            id="pe-voice"
            className="pe-select"
            value={prefs.voiceName}
            disabled={saving}
            onChange={(e) => void savePatch({ voiceName: e.target.value as GeminiVoiceName })}
          >
            {GEMINI_VOICES.map((v) => (
              <option key={v.id} value={v.id}>{v.label}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">5. Поведение и контекст</div>

        <label className="pe-check-row">
          <input
            type="checkbox"
            checked={prefs.autoOpenOnNewThread}
            disabled={saving}
            onChange={(e) => void savePatch({ autoOpenOnNewThread: e.target.checked })}
          />
          <span>Автоматически открывать Профи Инженера на экране «Новый тред»</span>
        </label>

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-send-mode">Отправка во время звонка</label>
          <select
            id="pe-send-mode"
            className="pe-select"
            value={prefs.defaultSendMode}
            disabled={saving}
            onChange={(e) => void savePatch({ defaultSendMode: e.target.value as SendMode })}
          >
            <option value="draft">Сначала класть в поле ввода слева (проверю руками)</option>
            <option value="send">Сразу отправлять агенту после моего «поехали»</option>
          </select>
        </div>

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-ctx-limit">Глубина чтения основного чата</label>
          <select
            id="pe-ctx-limit"
            className="pe-select"
            value={prefs.contextMessagesLimit}
            disabled={saving}
            onChange={(e) => void savePatch({ contextMessagesLimit: Number(e.target.value) })}
          >
            <option value={5}>5 последних сообщений</option>
            <option value={12}>12 последних сообщений (по умолчанию)</option>
            <option value={25}>25 последних сообщений</option>
            <option value={50}>50 последних сообщений</option>
            <option value={100}>Все сообщения со страницы (до 100)</option>
          </select>
        </div>
      </div>

      {savedNotice && <div className="pe-saved-toast">✓ {savedNotice}</div>}
    </div>
  );
}

export default ProfiSettingsSection;
