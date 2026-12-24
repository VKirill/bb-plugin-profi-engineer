import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./contract";
import { PREFS_CHANGED_EVENT } from "./events";
import { GEMINI_VOICES, LIVE_MODELS, type GeminiLiveModel, type GeminiVoiceName, type ProfiPrefs, type SendMode } from "./types";

interface SetupOptions {
  providers: Array<{ id: string; name: string; models: Array<{ id: string; label: string }> }>;
  envCatalogAvailable: boolean;
  envCatalogKeys: string[];
  geminiKeyReady: boolean;
  geminiKeySource: string;
}

export function ProfiSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();

  const [prefs, setPrefs] = useState<ProfiPrefs | null>(null);
  const [setup, setSetup] = useState<SetupOptions | null>(null);
  const [manualKey, setManualKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [p, s] = await Promise.all([rpc.call("getPrefs", {}), rpc.call("listSetupOptions", {})]);
      setPrefs(p);
      setSetup(s);
    } catch {
      // ignore transient reconnect errors
    }
  }, [rpc]);

  useEffect(() => {
    if (connection === "connected") void refresh();
  }, [connection, refresh]);

  useRealtime(PREFS_CHANGED_EVENT, () => void refresh());

  const savePatch = useCallback(
    async (patch: Parameters<typeof rpc.call<"setPrefs">>[1]) => {
      setSaving(true);
      setSavedNotice(null);
      try {
        const next = await rpc.call("setPrefs", patch);
        setPrefs(next);
        const s = await rpc.call("listSetupOptions", {});
        setSetup(s);
        setSavedNotice("Сохранено");
        window.setTimeout(() => setSavedNotice(null), 1800);
      } finally {
        setSaving(false);
      }
    },
    [rpc],
  );

  if (!prefs) {
    return <div className="pe-settings-loading">Загрузка настроек Профи Инженера…</div>;
  }

  const selectedProvider = setup?.providers.find((p) => p.id === prefs.providerId);
  const useManualKeyInput = !setup?.envCatalogAvailable || !prefs.geminiKeyCatalog;

  return (
    <div className="pe-settings">
      <div className="pe-settings-block">
        <div className="pe-settings-h">1. Текстовый помощник (правый чат)</div>
        <p className="pe-settings-hint">
          Выберите провайдера и модель, с которой будет стартовать новый диалог Профи Инженера.
        </p>

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-provider">Провайдер старта</label>
          <select
            id="pe-provider"
            className="pe-select"
            value={prefs.providerId}
            disabled={saving}
            onChange={(e) => void savePatch({ providerId: e.target.value, model: "" })}
          >
            <option value="">По умолчанию BB</option>
            {(setup?.providers ?? []).map((p) => (
              <option key={p.id} value={p.id}>{p.name} ({p.id})</option>
            ))}
          </select>
        </div>

        <div className="pe-field-row">
          <label className="pe-label" htmlFor="pe-model">Модель старта</label>
          {selectedProvider && selectedProvider.models.length > 0 ? (
            <select
              id="pe-model"
              className="pe-select"
              value={prefs.model}
              disabled={saving}
              onChange={(e) => void savePatch({ model: e.target.value })}
            >
              <option value="">По умолчанию провайдера</option>
              {selectedProvider.models.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </select>
          ) : (
            <input
              id="pe-model"
              className="pe-input"
              placeholder="Оставьте пустым или введите ID модели"
              defaultValue={prefs.model}
              disabled={saving}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== prefs.model) void savePatch({ model: v });
              }}
            />
          )}
        </div>
      </div>

      <div className="pe-settings-block">
        <div className="pe-settings-h">2. Живой звонок и озвучка (Google Gemini Live + 3.8 TTS)</div>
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

        <div className={`pe-key-status ${setup?.geminiKeyReady ? "ok" : "miss"}`}>
          {setup?.geminiKeyReady
            ? `✓ Ключ активен · источник: ${setup.geminiKeySource}`
            : "✕ Ключ не задан — звонок и озвучка карточек не смогут запуститься"}
        </div>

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
        <div className="pe-settings-h">3. Поведение и контекст</div>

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
            <option value={10}>10 последних сообщений</option>
            <option value={12}>12 последних сообщений (по умолчанию)</option>
            <option value={15}>15 последних сообщений</option>
            <option value={20}>20 последних сообщений</option>
          </select>
        </div>
      </div>

      {savedNotice && <div className="pe-saved-toast">✓ {savedNotice}</div>}
    </div>
  );
}
