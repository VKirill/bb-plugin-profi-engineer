import "./app.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ThreadChat,
  definePluginApp,
  experimental_useAppPanel,
  useBbContext,
  useComposer,
  useComposers,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalThreadTabProps,
  type PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import { ProfiCardDirective, findMainComposer } from "./src/cards";
import type { rpcContract } from "./src/contract";
import { COMPANION_CHANGED_EVENT, PREFS_CHANGED_EVENT } from "./src/events";
import { GeminiLiveCall, type LiveCallStatus, type LiveVisualNote } from "./src/live-call";
import { ProfiSettingsSection } from "./src/settings";

const TAB_ID = "profi-engineer";
const ICON_NAME = "profi-engineer";

function ProfiEngineerIcon({ className = "size-4" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4 14.5C4 9.8 7.5 6 12 6C16.5 6 20 9.8 20 14.5V16H4V14.5Z"
        fill="#F59E0B"
        stroke="#FDE68A"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path
        d="M10.2 6.2V3.8C10.2 3.35 10.55 3 11 3H13C13.45 3 13.8 3.35 13.8 3.8V6.2"
        fill="#FBBF24"
        stroke="#FEF3C7"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <rect
        x="2.2"
        y="15.4"
        width="19.6"
        height="2.6"
        rx="1.3"
        fill="#D97706"
        stroke="#FDE68A"
        strokeWidth="1"
      />
      <path
        d="M18.8 16.5L19.6 18.7L21.8 19.5L19.6 20.3L18.8 22.5L18 20.3L15.8 19.5L18 18.7L18.8 16.5Z"
        fill="#34D399"
      />
    </svg>
  );
}

function ProfiEngineerSidebar(props: {
  mainThreadId: string | null;
  projectId: string | null;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const composers = useComposers();

  const scopeKey = props.mainThreadId
    ? `thread:${props.mainThreadId}`
    : `new-thread:${props.projectId ?? "personal"}`;

  const [companionId, setCompanionId] = useState<string | null>(null);
  const [loadingCompanion, setLoadingCompanion] = useState(true);
  const [starterText, setStarterText] = useState("");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  // Live Call state
  const callRef = useRef<GeminiLiveCall | null>(null);
  const [callStatus, setCallStatus] = useState<LiveCallStatus>("idle");
  const [callMessage, setCallMessage] = useState<string>("");
  const [audioLevel, setAudioLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [screenOn, setScreenOn] = useState(false);
  const [transcript, setTranscript] = useState<Array<{ role: "user" | "agent"; text: string }>>([]);
  const [liveNotes, setLiveNotes] = useState<LiveVisualNote[]>([]);

  const mainComposer = useMemo(
    () => findMainComposer(composers, companionId),
    [composers, companionId],
  );
  const mainComposerRef = useRef(mainComposer);
  mainComposerRef.current = mainComposer;

  const loadCompanion = useCallback(async () => {
    setLoadingCompanion(true);
    try {
      const res = await rpc.call("getCompanion", { scopeKey });
      setCompanionId(res.companionThreadId);
    } catch {
      setCompanionId(null);
    } finally {
      setLoadingCompanion(false);
    }
  }, [rpc, scopeKey]);

  useEffect(() => {
    if (connection === "connected") void loadCompanion();
  }, [connection, loadCompanion]);

  useRealtime(COMPANION_CHANGED_EVENT, (payload) => {
    const p = payload as { scopeKey?: string; companionThreadId?: string | null } | undefined;
    if (p?.scopeKey === scopeKey) {
      setCompanionId(p.companionThreadId ?? null);
    }
  });

  useEffect(() => {
    return () => {
      callRef.current?.stop();
      callRef.current = null;
    };
  }, []);

  const launchCompanion = useCallback(
    async (text: string) => {
      const clean = text.trim();
      if (!clean || starting) return;
      setStarting(true);
      setStartError(null);
      try {
        const draftText = (mainComposerRef.current as unknown as { text?: string } | null)?.text ?? "";
        const res = await rpc.call("startCompanion", {
          scopeKey,
          mainThreadId: props.mainThreadId,
          projectId: props.projectId,
          prompt: clean,
          mainDraftText: draftText,
        });
        setCompanionId(res.companionThreadId);
        setStarterText("");
      } catch (err) {
        setStartError(err instanceof Error ? err.message : String(err));
      } finally {
        setStarting(false);
      }
    },
    [props.mainThreadId, props.projectId, rpc, scopeKey, starting],
  );

  const handleReset = useCallback(async () => {
    await rpc.call("resetCompanion", { scopeKey });
    setCompanionId(null);
    setLiveNotes([]);
    setTranscript([]);
  }, [rpc, scopeKey]);

  const applyPromptToMain = useCallback(async (prompt: string, submit: boolean): Promise<string> => {
    const c = mainComposerRef.current;
    if (!c) return "Поле ввода основного чата не найдено на экране.";
    const api = c as unknown as { replace?: (v: string) => void; setText?: (v: string) => void };
    if (typeof api.replace === "function") api.replace(prompt);
    else if (typeof api.setText === "function") api.setText(prompt);
    if (submit) {
      try {
        await c.submit();
        return "Промпт успешно отправлен основному агенту слева.";
      } catch (err) {
        return `Промпт подставлен в поле ввода слева, но авто-отправка заблокирована: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return "Промпт подставлен в поле ввода основного чата слева.";
  }, []);

  const toggleCall = useCallback(async () => {
    if (callStatus === "connected" || callStatus === "connecting") {
      callRef.current?.stop();
      callRef.current = null;
      setScreenOn(false);
      setMuted(false);
      return;
    }

    setCallStatus("connecting");
    setCallMessage("Получаю одноразовый токен Gemini Live…");
    setTranscript([]);

    const draftText = (mainComposerRef.current as unknown as { text?: string } | null)?.text ?? "";
    const session = await rpc.call("createLiveSession", {
      mainThreadId: props.mainThreadId,
      mainDraftText: draftText,
    });

    if (!session.ok || !session.token || !session.model || !session.voiceName || !session.systemInstruction) {
      setCallStatus("error");
      setCallMessage(session.error ?? "Не удалось запустить голосовой звонок.");
      return;
    }

    const controller = new GeminiLiveCall({
      onStatus: (st, msg) => {
        setCallStatus(st);
        if (msg !== undefined) setCallMessage(msg);
        if (st === "idle") {
          setScreenOn(false);
          setMuted(false);
        }
      },
      onAudioLevel: (lvl) => setAudioLevel(lvl),
      onTranscript: (role, text) => {
        setTranscript((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === role && last.text.length < 240) {
            return [...prev.slice(0, -1), { role, text: `${last.text} ${text}` }];
          }
          return [...prev.slice(-8), { role, text }];
        });
      },
      onDraftToMain: (prompt) => applyPromptToMain(prompt, false),
      onSendToMain: (prompt) => applyPromptToMain(prompt, true),
      onVisualNote: (note) => setLiveNotes((prev) => [note, ...prev.slice(0, 4)]),
    });

    callRef.current = controller;
    await controller.start({
      token: session.token,
      model: session.model,
      voiceName: session.voiceName,
      systemInstruction: session.systemInstruction,
    });
  }, [applyPromptToMain, callStatus, props.mainThreadId, rpc]);

  const toggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    callRef.current?.setMuted(next);
  }, [muted]);

  const toggleScreen = useCallback(async () => {
    if (!callRef.current) return;
    if (screenOn) {
      callRef.current.stopScreenShare();
      setScreenOn(false);
    } else {
      const ok = await callRef.current.startScreenShare();
      setScreenOn(ok);
    }
  }, [screenOn]);

  const isCallOpen = callStatus !== "idle";

  return (
    <div className="pe-shell">
      <div className="pe-topbar">
        <div className="pe-topbar-left">
          <ProfiEngineerIcon className="pe-topbar-icon" />
          <span className="pe-title">Профи Инженер</span>
          <span className="pe-scope-pill">{props.mainThreadId ? "Связан с чатом" : "Новый тред"}</span>
        </div>
        <div className="pe-topbar-actions">
          <button
            type="button"
            className={`pe-call-btn ${isCallOpen ? "active" : ""}`}
            onClick={() => void toggleCall()}
          >
            {isCallOpen ? "✕ Завершить" : "📞 Позвонить"}
          </button>
          {companionId && (
            <button
              type="button"
              className="pe-icon-btn"
              title="Начать новый диалог с Профи Инженером"
              onClick={() => void handleReset()}
            >
              ↻
            </button>
          )}
        </div>
      </div>

      {isCallOpen && (
        <div className="pe-live-panel">
          <div className="pe-live-head">
            <div className="pe-live-status">
              <span className={`pe-live-dot ${callStatus === "error" ? "err" : ""}`} />
              <span>{callMessage || (callStatus === "connected" ? "На связи" : "Подключение…")}</span>
            </div>
            {callStatus === "connected" && (
              <div className="pe-live-controls">
                <button type="button" className="pe-icon-btn" onClick={toggleMute}>
                  {muted ? "🔇 Без звука" : "🎙 Микр."}
                </button>
                <button type="button" className="pe-icon-btn" onClick={() => void toggleScreen()}>
                  {screenOn ? "🖥 Стоп экран" : "🖥 Экран"}
                </button>
              </div>
            )}
          </div>

          {callStatus === "connected" && (
            <div className="pe-level-rail">
              <div className="pe-level-fill" style={{ width: `${Math.round(audioLevel * 100)}%` }} />
            </div>
          )}

          {transcript.length > 0 && (
            <div className="pe-live-transcript">
              {transcript.map((line, i) => (
                <div key={i} className="pe-tr-line">
                  <span className="pe-tr-role">{line.role === "user" ? "Вы:" : "Инженер:"}</span>
                  <span>{line.text}</span>
                </div>
              ))}
            </div>
          )}

          {liveNotes.length > 0 && (
            <div className="pe-live-notes">
              {liveNotes.map((n) => (
                <div key={n.id} className="pe-live-note">
                  <strong>{n.title}</strong>
                  {n.terms.length > 0 && (
                    <div className="pe-live-terms">
                      {n.terms.map((t, i) => (
                        <span key={i} className="pe-term-chip">{t}</span>
                      ))}
                    </div>
                  )}
                  {n.before && <div style={{ opacity: 0.7, textDecoration: "line-through" }}>{n.before}</div>}
                  {n.after && <div style={{ color: "#34d399" }}>{n.after}</div>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="pe-chat-body">
        {loadingCompanion ? (
          <div className="pe-starter">
            <div className="pe-starter-p">Загружаю Профи Инженера…</div>
          </div>
        ) : companionId ? (
          <ThreadChat
            key={companionId}
            threadId={companionId}
            variant="compact"
            layout="contained"
            permissionPolicy="editable"
            className="pe-thread-chat"
          />
        ) : (
          <div className="pe-starter">
            <div className="pe-starter-hero">
              <div className="pe-starter-h">Обсудим задачу до отправки рабочему агенту</div>
              <p className="pe-starter-p">
                Пишите простыми словами, кидайте ссылки на сайты или нажмите «📞 Позвонить» — я переведу идею в точный промпт с терминами или объясню ответ агента слева.
              </p>
              <div className="pe-starter-chips">
                <button
                  type="button"
                  className="pe-starter-chip"
                  disabled={starting}
                  onClick={() => {
                    const draft = (mainComposerRef.current as unknown as { text?: string } | null)?.text?.trim();
                    void launchCompanion(
                      draft
                        ? `Вот мой черновик слева:\n«${draft}»\nПодбери к нему 3–4 точных профессиональных термина с пояснениями и картинками, и собери готовый промпт.`
                        : "Помоги сформулировать сильный стартовый промпт: сначала вытащи словарь терминов под мою задачу.",
                    );
                  }}
                >
                  ✨ Подобрать термины к моему черновику слева
                </button>
                {props.mainThreadId && (
                  <button
                    type="button"
                    className="pe-starter-chip"
                    disabled={starting}
                    onClick={() =>
                      void launchCompanion(
                        "Прочитай последние сообщения основного треда слева и объясни простыми человеческими словами, что агент только что сделал и что лучше ответить дальше.",
                      )
                    }
                  >
                    💡 Объяснить последний ответ слева простыми словами
                  </button>
                )}
                <button
                  type="button"
                  className="pe-starter-chip"
                  disabled={starting}
                  onClick={() =>
                    void launchCompanion(
                      "Посмотри текущую задачу слева глазами жёсткого критика: поставь честную оценку из 10, назови 3 слабых места и собери промпт с правками.",
                    )
                  }
                >
                  🧪 Проверить задачу как жёсткий критик
                </button>
              </div>
            </div>

            <div className="pe-starter-form">
              <textarea
                className="pe-starter-ta"
                placeholder="Опишите идею своими словами или вставьте ссылку на сайт-референс…"
                value={starterText}
                disabled={starting}
                onChange={(e) => setStarterText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void launchCompanion(starterText);
                  }
                }}
              />
              {startError && <div style={{ color: "#f87171", fontSize: 12 }}>{startError}</div>}
              <div className="pe-starter-foot">
                <span style={{ fontSize: 11, opacity: 0.65 }}>Enter — начать нативный чат BB</span>
                <button
                  type="button"
                  className="pe-btn-primary"
                  style={{ flex: "0 0 auto", padding: "6px 14px" }}
                  disabled={starting || !starterText.trim()}
                  onClick={() => void launchCompanion(starterText)}
                >
                  {starting ? "Запускаю…" : "Спросить →"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ThreadProfiPanel(props: ExperimentalThreadTabProps) {
  const page = useBbContext();
  const projectId = page.projectId ?? null;
  return <ProfiEngineerSidebar mainThreadId={props.threadId} projectId={projectId} />;
}

function NewThreadProfiPanel(props: PluginNewThreadPanelProps) {
  const page = useBbContext();
  const composers = useComposers();
  const newComp = composers.find((c) => c.scope.kind === "new-thread");
  const projectId = newComp?.selection?.projectId ?? props.projectId ?? page.projectId ?? null;
  return <ProfiEngineerSidebar mainThreadId={null} projectId={projectId} />;
}

function ProfiComposerButton() {
  const panel = experimental_useAppPanel();
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const autoOpenedRef = useRef(false);

  const openPanel = useCallback(() => {
    panel.toggleTab({
      tab: { id: TAB_ID, context: { kind: "thread" }, availability: "fixed" },
    });
  }, [panel]);

  // Respect "autoOpenOnNewThread" setting on the New Thread composer
  useEffect(() => {
    if (composer.scope.kind !== "new-thread" || connection !== "connected" || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    void rpc
      .call("getPrefs", {})
      .then((prefs) => {
        if (prefs.autoOpenOnNewThread) {
          panel.openTab({
            tab: { id: TAB_ID, context: { kind: "thread" }, availability: "fixed" },
          });
        }
      })
      .catch(() => {});
  }, [composer.scope.kind, connection, panel, rpc]);

  useRealtime(PREFS_CHANGED_EVENT, () => {});

  return (
    <button
      type="button"
      className="pe-composer-btn"
      title="Профи Инженер — открыть собеседника и голосовой звонок справа"
      aria-label="Профи Инженер"
      onClick={openPanel}
    >
      <ProfiEngineerIcon className="pe-composer-icon" />
      <span className="pe-composer-dot" />
    </button>
  );
}

export default definePluginApp((app) => {
  app.experimental_icons.register({
    name: ICON_NAME,
    component: ProfiEngineerIcon,
  });

  app.slots.experimental_tab({
    id: TAB_ID,
    context: { kind: "thread" },
    availability: "fixed",
    title: "Профи Инженер",
    icon: ICON_NAME,
    layout: "flush",
    component: ThreadProfiPanel,
  });

  app.slots.experimental_newThreadPanelAction({
    id: TAB_ID,
    title: "Профи Инженер",
    icon: ICON_NAME,
    layout: "flush",
    component: NewThreadProfiPanel,
  });

  app.slots.experimental_threadAction({
    id: "open-profi-engineer",
    title: "Профи Инженер",
    icon: ICON_NAME,
    group: "0_profi",
    placement: "header",
    item: ({ panel }) => ({
      label: "Профи Инженер",
      icon: ICON_NAME,
      detail: "Личный инженер-переводчик и голосовой звонок",
      run: () => {
        panel.toggleTab({ tab: { id: TAB_ID, context: { kind: "thread" }, availability: "fixed" } });
      },
    }),
  });

  app.composer.customize({
    id: "profi-engineer-composer",
    scopes: ["thread", "new-thread"],
    actions: [{ id: "open-profi-engineer", component: ProfiComposerButton }],
  });

  app.slots.messageDirective({
    id: "profi-card",
    component: ProfiCardDirective,
  });

  app.slots.settingsSection({
    id: "profi-engineer-settings",
    title: "Профи Инженер",
    description: "Модель старта правого помощника, живой голосовой звонок Gemini Live и контекст треда.",
    component: ProfiSettingsSection,
  });
});
