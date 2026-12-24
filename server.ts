import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract } from "./src/contract";
import { COMPANION_CHANGED_EVENT, PREFS_CHANGED_EVENT } from "./src/events";
import {
  buildLiveSystemInstruction,
  createGeminiEphemeralToken,
  normalizeLiveModelPath,
  synthesizeGeminiTts,
} from "./src/gemini";
import { buildCompanionInstructions } from "./src/prompts";
import { normalizePrefs, type ProfiCardPayload, type ProfiPrefs, type StyleVariant, type TermItem } from "./src/types";
import { matchBuiltinSvgKey, searchWikimediaImage } from "./src/visuals";

const PREFS_KEY = "prefs";
const COMPANION_PREFIX = "companion:";
const HISTORY_PREFIX = "history:";
const CARD_PREFIX = "card:";
const MAX_CACHE_ENTRIES = 200;
const MAX_HISTORY_ENTRIES = 30;
const ENV_CATALOG_TTL_MS = 60_000;

interface StoredHistoryEntry {
  id: string;
  title: string;
  createdAt: number;
}

function makeCompanionTitle(rawText?: string | null): string {
  const clean = (rawText ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "🔥 Профи Инженер";
  const snippet = clean.length > 42 ? `${clean.slice(0, 41)}…` : clean;
  return `🔥 Профи · ${snippet}`;
}

function extractFirstTextFromInput(input?: unknown[]): string {
  if (!Array.isArray(input)) return "";
  for (const part of input) {
    if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
      const t = String((part as Record<string, unknown>).text).trim();
      if (t) return t;
    }
  }
  return "";
}

function isProfiThreadRow(row: Record<string, unknown>): boolean {
  if (row.originPluginId === "profi-engineer") return true;
  const title = typeof row.title === "string" ? row.title : "";
  return title.startsWith("Профи Инженер") || title.startsWith("🔥 Профи");
}

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function secretFilePath(bb: BbPluginApi): string {
  const dir = join(bb.server.experimental_dataDir, "secrets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, "gemini_api_key");
}

function readManualSecret(bb: BbPluginApi): string | null {
  try {
    const file = secretFilePath(bb);
    if (!existsSync(file)) return null;
    const val = readFileSync(file, "utf8").trim();
    return val || null;
  } catch {
    return null;
  }
}

function writeManualSecret(bb: BbPluginApi, value: string): void {
  const file = secretFilePath(bb);
  writeFileSync(file, value.trim(), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // ignore on platforms without chmod
  }
}

function clearManualSecret(bb: BbPluginApi): void {
  try {
    const file = secretFilePath(bb);
    if (existsSync(file)) unlinkSync(file);
  } catch {
    // ignore
  }
}

/** Extracts readable user/assistant turns from stored thread events. */
function extractMessagesFromEvents(events: readonly unknown[], limit: number): Array<{ role: "user" | "assistant"; text: string }> {
  const collected: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const ev = raw as Record<string, unknown>;
    const type = String(ev.type ?? ev.kind ?? "").toLowerCase();
    const payload = (ev.payload && typeof ev.payload === "object" ? ev.payload : ev) as Record<string, unknown>;

    let role: "user" | "assistant" | null = null;
    if (type.includes("user") || payload.role === "user") {
      role = "user";
    } else if (type.includes("assistant") || type.includes("agent") || payload.role === "assistant") {
      role = "assistant";
    }
    if (!role) continue;

    let text = "";
    if (typeof payload.text === "string") {
      text = payload.text;
    } else if (typeof payload.content === "string") {
      text = payload.content;
    } else if (typeof payload.prompt === "string") {
      text = payload.prompt;
    } else if (Array.isArray(payload.input)) {
      text = payload.input
        .map((part) => (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string"
          ? String((part as Record<string, unknown>).text)
          : ""))
        .filter(Boolean)
        .join("\n");
    } else if (Array.isArray(payload.content)) {
      text = payload.content
        .map((part) => (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string"
          ? String((part as Record<string, unknown>).text)
          : ""))
        .filter(Boolean)
        .join("\n");
    }

    const cleaned = text.trim();
    if (!cleaned) continue;
    collected.push({ role, text: cleaned.slice(0, 1400) });
    if (collected.length >= limit) break;
  }
  return collected.reverse();
}

export default async function plugin(bb: BbPluginApi) {
  let cachedPrefs: ProfiPrefs | null = null;
  let cachedEnvCatalog: { expiresAt: number; available: boolean; keys: string[] } | null = null;
  const companionCache = new Map<string, string | null>();
  const cardCache = new Map<string, ProfiCardPayload>();

  const readPrefs = async (): Promise<ProfiPrefs> => {
    if (cachedPrefs) return cachedPrefs;
    const raw = await bb.storage.kv.get<Record<string, unknown>>(PREFS_KEY);
    cachedPrefs = normalizePrefs(raw, Boolean(readManualSecret(bb)));
    return cachedPrefs;
  };

  const listEnvCatalogKeys = async (): Promise<{ available: boolean; keys: string[] }> => {
    const now = Date.now();
    if (cachedEnvCatalog && cachedEnvCatalog.expiresAt > now) {
      return { available: cachedEnvCatalog.available, keys: cachedEnvCatalog.keys };
    }
    try {
      const res = await bb.sdk.plugins.callRpc({
        pluginId: "env-catalog",
        method: "env_list",
        input: {},
        outputSchema: z.object({
          variables: z.array(z.object({ name: z.string() })),
        }),
      });
      const keys = res.variables.map((v) => v.name).sort();
      cachedEnvCatalog = { expiresAt: now + ENV_CATALOG_TTL_MS, available: true, keys };
      return { available: true, keys };
    } catch {
      cachedEnvCatalog = { expiresAt: now + 15_000, available: false, keys: [] };
      return { available: false, keys: [] };
    }
  };

  const resolveGeminiKey = async (prefs: ProfiPrefs): Promise<{ key: string | null; source: string }> => {
    if (prefs.geminiKeyCatalog) {
      try {
        const res = await bb.sdk.plugins.callRpc({
          pluginId: "env-catalog",
          method: "env_get_value",
          input: { name: prefs.geminiKeyCatalog },
          outputSchema: z.object({ value: z.string().nullable().optional() }).passthrough(),
        });
        const val = typeof res.value === "string" ? res.value.trim() : "";
        if (val) return { key: val, source: `env-catalog (${prefs.geminiKeyCatalog})` };
      } catch {
        // fall through to manual key or env
      }
    }
    const manual = readManualSecret(bb);
    if (manual) return { key: manual, source: "Настройки плагина (файл 0600)" };
    const envVal = (process.env.GEMINI_API_KEY_AISTUDIO ?? process.env.GEMINI_API_KEY ?? "").trim();
    if (envVal) return { key: envVal, source: "Переменная окружения сервера" };
    return { key: null, source: "Не настроен" };
  };

  const readMainThreadSummary = async (mainThreadId: string | null, limit: number): Promise<string> => {
    if (!mainThreadId) return "";
    try {
      const events = await bb.sdk.threads.events.list({
        threadId: mainThreadId,
        limit: Math.min(100, Math.max(25, limit * 5)),
        order: "desc",
      });
      const msgs = extractMessagesFromEvents(events as unknown[], limit);
      if (msgs.length === 0) return "";
      return msgs
        .map((m, i) => `[${i + 1}] ${m.role === "user" ? "Пользователь" : "Основной агент"}:\n${m.text}`)
        .join("\n\n---\n\n");
    } catch (err) {
      bb.log.warn(`Failed to read main thread events (${mainThreadId}): ${String(err)}`);
      return "";
    }
  };

  const readHistoryEntries = async (scopeKey: string): Promise<StoredHistoryEntry[]> => {
    const raw = await bb.storage.kv.get<StoredHistoryEntry[]>(`${HISTORY_PREFIX}${scopeKey}`);
    return Array.isArray(raw) ? raw.filter((e) => e && typeof e.id === "string") : [];
  };

  const recordHistoryEntry = async (scopeKey: string, entry: StoredHistoryEntry): Promise<void> => {
    const prev = await readHistoryEntries(scopeKey);
    const next = [entry, ...prev.filter((e) => e.id !== entry.id)].slice(0, MAX_HISTORY_ENTRIES);
    await bb.storage.kv.set(`${HISTORY_PREFIX}${scopeKey}`, next);
  };

  const listSubthreadCompanions = async (opts: {
    mainThreadId?: string | null;
    projectId?: string | null;
  }): Promise<StoredHistoryEntry[]> => {
    try {
      const merged = new Map<string, StoredHistoryEntry>();
      const ingest = (listRes: unknown, requireParentOrOwner?: string | null) => {
        if (!listRes) return;
        const rows = Array.isArray(listRes)
          ? listRes
          : ((listRes as unknown as { threads?: unknown[] }).threads ?? []);
        for (const raw of rows) {
          if (!raw || typeof raw !== "object") continue;
          const r = raw as Record<string, unknown>;
          if (!isProfiThreadRow(r) || typeof r.id !== "string") continue;
          if (
            requireParentOrOwner &&
            r.parentThreadId !== requireParentOrOwner &&
            r.lifecycleOwnerThreadId !== requireParentOrOwner
          ) {
            continue;
          }
          if (!merged.has(r.id)) {
            merged.set(r.id, {
              id: r.id,
              title: typeof r.title === "string" && r.title.trim() ? r.title : "🔥 Профи Инженер",
              createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
            });
          }
        }
      };

      if (opts.mainThreadId) {
        const [childrenRes, projectRes] = await Promise.all([
          bb.sdk.threads.list({
            parentThreadId: opts.mainThreadId,
            includeHidden: true,
            limit: 30,
          }),
          opts.projectId
            ? bb.sdk.threads.list({
                projectId: opts.projectId,
                includeHidden: true,
                limit: 50,
              })
            : Promise.resolve(null),
        ]);
        ingest(childrenRes, null);
        ingest(projectRes, opts.mainThreadId);
      } else if (opts.projectId) {
        const projectRes = await bb.sdk.threads.list({
          projectId: opts.projectId,
          includeHidden: true,
          limit: 40,
        });
        ingest(projectRes, null);
      }

      return [...merged.values()].sort((a, b) => b.createdAt - a.createdAt);
    } catch {
      return [];
    }
  };

  const resolveMainThreadContext = async (
    mainThreadId: string | null,
  ): Promise<{ projectId: string | null; sectionId: string | null; environmentId: string | null }> => {
    if (!mainThreadId) return { projectId: null, sectionId: null, environmentId: null };
    try {
      const t = (await bb.sdk.threads.get({ threadId: mainThreadId })) as unknown as Record<string, unknown>;
      return {
        projectId: typeof t.projectId === "string" ? t.projectId : null,
        sectionId: typeof t.sectionId === "string" ? t.sectionId : null,
        environmentId: typeof t.environmentId === "string" ? t.environmentId : null,
      };
    } catch {
      return { projectId: null, sectionId: null, environmentId: null };
    }
  };

  const resolveFallbackProjectId = async (requested: string | null): Promise<string> => {
    if (requested) return requested;
    const projects = await bb.sdk.projects.list();
    const list = Array.isArray(projects)
      ? projects
      : ((projects as unknown as { projects?: Array<{ id: string; kind?: string }> }).projects ?? []);
    const personal = list.find((p) => p.kind === "personal") ?? list[0];
    if (!personal?.id) {
      throw new Error("Не найден проект BB для запуска Профи Инженера.");
    }
    return personal.id;
  };

  // ==================== AGENT TOOLS ====================

  bb.agents.registerTool({
    name: "profi_read_main_thread",
    description:
      "Читает последние сообщения основного рабочего треда слева, к которому привязан Профи Инженер. Используй, чтобы понять контекст задачи, переформулировать запрос или объяснить ответ рабочего агента простыми словами.",
    parameters: z.object({
      limit: z.number().int().min(3).max(20).optional().describe("Сколько последних сообщений прочитать (по умолчанию из настроек, обычно 12)."),
    }),
    execute: async (params, ctx) => {
      const prefs = await readPrefs();
      const meta = await bb.sdk.threads.getPluginMetadata({
        pluginId: bb.pluginId,
        threadId: ctx.threadId,
      });
      const metaObj = (meta && typeof meta === "object" && "metadata" in meta
        ? (meta as { metadata?: Record<string, unknown> }).metadata
        : meta) as Record<string, unknown> | undefined;
      const mainThreadId = typeof metaObj?.mainThreadId === "string" ? metaObj.mainThreadId : null;
      const savedDraft = typeof metaObj?.lastMainDraft === "string" ? metaObj.lastMainDraft : "";
      const limit = params.limit ?? prefs.contextMessagesLimit;

      if (!mainThreadId) {
        return {
          content: [
            {
              type: "text",
              text: savedDraft
                ? `Основной тред ещё не создан (экран «Новый тред»). Текущий черновик пользователя слева:\n${savedDraft}`
                : "Основной тред ещё не создан (открыт экран «Новый тред»). Помоги пользователю сформулировать первый стартовый промпт.",
            },
          ],
        };
      }

      const summary = await readMainThreadSummary(mainThreadId, limit);
      return {
        content: [
          {
            type: "text",
            text: summary
              ? `Последние сообщения основного треда (${mainThreadId}):\n\n${summary}`
              : `В основном треде (${mainThreadId}) пока нет текстовых сообщений.`,
          },
        ],
      };
    },
  });

  bb.agents.registerTool({
    name: "profi_emit_card",
    description:
      "Создаёт интерактивную UI-карточку в правом чате Профи Инженера: галерею визуальных стилей с мини-макетами (style-gallery), выбор терминов с картинками (term-picker), визуальную схему/макет (visual-card), сравнение Было→Стало (before-after), разбор критика (critic) или карточку отправки промпта в левый чат (prompt-bridge). Возвращает строку directive — ОБЯЗАТЕЛЬНО вставь её в свой ответ отдельной строкой без кавычек и бэктиков.",
    parameters: z.object({
      kind: z.enum(["style-gallery", "term-picker", "before-after", "visual-card", "prompt-bridge", "critic"]),
      title: z.string().min(1).max(140),
      subtitle: z.string().max(220).optional(),
      variants: z
        .array(
          z.object({
            title: z.string().min(1),
            tag: z.string().max(40).optional(),
            desc: z.string().min(1),
            recommended: z.boolean().optional(),
            mockupHtml: z
              .string()
              .max(8000)
              .optional()
              .describe("Компактный самодостаточный HTML/CSS мини-макет стиля 16:9 (фон, типографика, композиция кадра — без внешних скриптов)."),
            visualQuery: z
              .string()
              .optional()
              .describe("Запрос на английском для автоподгрузки фото-примера с Wikipedia/Commons, если mockupHtml не задан."),
            prompt: z.string().min(1).describe("Готовый промпт для отправки в левый чат при выборе этого варианта."),
          }),
        )
        .min(2)
        .max(4)
        .optional()
        .describe("2–4 визуальных варианта для kind='style-gallery'."),
      terms: z
        .array(
          z.object({
            name: z.string().min(1),
            en: z.string().optional(),
            desc: z.string().min(1),
            recommended: z.boolean().optional(),
            visualQuery: z.string().optional().describe("Короткий запрос на английском для автоподгрузки фото с Wikimedia Commons, если термин визуальный."),
          }),
        )
        .max(10)
        .optional(),
      prompt: z.string().optional().describe("Готовый промпт для отправки в основной чат слева. В term-picker можно использовать плейсхолдер {{TERMS}}."),
      before: z.string().optional(),
      after: z.string().optional(),
      visualQuery: z.string().optional().describe("Запрос на английском для поиска фото-образца (для visual-card)."),
      mockupHtml: z.string().max(12000).optional().describe("Самодостаточный HTML/CSS набросок макета для безопасного превью (только для visual-card)."),
      score: z.number().min(1).max(10).optional().describe("Оценка критика от 1 до 10."),
      weaknesses: z.array(z.string()).max(5).optional().describe("До 5 конкретных слабых мест для карточки critic."),
      speechText: z.string().max(1200).optional().describe("Короткий разговорный текст (2–4 фразы) для кнопки 1-клик озвучки через Gemini 3.8 TTS."),
    }),
    execute: async (params) => {
      const id = `c_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      let enrichedVariants: StyleVariant[] | undefined = params.variants;

      if (enrichedVariants && enrichedVariants.length > 0) {
        enrichedVariants = await Promise.all(
          enrichedVariants.map(async (v) => {
            if (v.mockupHtml) return v;
            const svgKey = matchBuiltinSvgKey(`${v.title} ${v.visualQuery ?? ""}`);
            if (svgKey) return { ...v, svgKey };
            if (v.visualQuery) {
              const found = await searchWikimediaImage(v.visualQuery);
              if (found.imageUrl) {
                return { ...v, imageUrl: found.imageUrl, imageCaption: found.caption ?? v.title };
              }
            }
            return v;
          }),
        );
      }

      let enrichedTerms: TermItem[] | undefined = params.terms;

      if (enrichedTerms && enrichedTerms.length > 0) {
        enrichedTerms = await Promise.all(
          enrichedTerms.map(async (item) => {
            const svgKey = matchBuiltinSvgKey(`${item.name} ${item.en ?? ""} ${item.visualQuery ?? ""}`);
            if (svgKey) {
              return { ...item, svgKey };
            }
            if (item.visualQuery && item.recommended) {
              const found = await searchWikimediaImage(item.visualQuery);
              if (found.imageUrl) {
                return { ...item, imageUrl: found.imageUrl, imageCaption: found.caption ?? item.name };
              }
            }
            return item;
          }),
        );
      }

      let cardSvgKey: string | undefined;
      let cardImageUrl: string | undefined;
      let cardImageCaption: string | undefined;

      if (params.kind === "visual-card" && !params.mockupHtml) {
        cardSvgKey = matchBuiltinSvgKey(`${params.title} ${params.visualQuery ?? ""}`);
        if (!cardSvgKey && params.visualQuery) {
          const found = await searchWikimediaImage(params.visualQuery);
          if (found.imageUrl) {
            cardImageUrl = found.imageUrl;
            cardImageCaption = found.caption ?? params.title;
          }
        }
      }

      const card: ProfiCardPayload = {
        id,
        kind: params.kind,
        title: params.title,
        subtitle: params.subtitle,
        variants: enrichedVariants,
        terms: enrichedTerms,
        prompt: params.prompt,
        before: params.before,
        after: params.after,
        svgKey: cardSvgKey,
        imageUrl: cardImageUrl,
        imageCaption: cardImageCaption,
        mockupHtml: params.mockupHtml,
        score: params.score,
        weaknesses: params.weaknesses,
        speechText: params.speechText,
        createdAt: Date.now(),
      };

      await bb.storage.kv.set(`${CARD_PREFIX}${id}`, card);
      setBoundedCache(cardCache, id, card);
      const directive = `::profi-card[id="${id}"]`;
      return {
        content: [
          {
            type: "text",
            text: `Карточка создана. Вставь эту строку в свой ответ на отдельной строке (без кавычек и без бэктиков):\n\n${directive}`,
          },
        ],
      };
    },
  });

  // Scope skill + tools + strict no-execution role instructions STRICTLY to our companion threads.
  bb.agents.configure((ctx) => {
    const isCompanion =
      ctx.pluginMetadata?.role === "profi-companion" || ctx.origin?.pluginId === bb.pluginId;
    if (!isCompanion) {
      return { tools: [], skills: [] };
    }
    const mainId = typeof ctx.pluginMetadata?.mainThreadId === "string" ? ctx.pluginMetadata.mainThreadId : null;
    return {
      tools: ["profi_read_main_thread", "profi_emit_card"],
      skills: ["profi-engineer"],
      instructions: buildCompanionInstructions(mainId),
    };
  });

  // ==================== RPC HANDLERS ====================

  bb.rpc.register(rpcContract, {
    getPrefs: () => readPrefs(),

    setPrefs: async (patch) => {
      const keyChanged =
        patch.clearManualGeminiKey === true ||
        (typeof patch.manualGeminiKey === "string" && patch.manualGeminiKey.trim().length > 0) ||
        patch.geminiKeyCatalog !== undefined;

      if (patch.clearManualGeminiKey) {
        clearManualSecret(bb);
      } else if (typeof patch.manualGeminiKey === "string" && patch.manualGeminiKey.trim()) {
        writeManualSecret(bb, patch.manualGeminiKey.trim());
      }
      const prev = await readPrefs();
      const merged: Record<string, unknown> = {
        providerId: patch.providerId ?? prev.providerId,
        model: patch.model ?? prev.model,
        geminiKeyCatalog:
          patch.manualGeminiKey && patch.manualGeminiKey.trim()
            ? ""
            : (patch.geminiKeyCatalog ?? prev.geminiKeyCatalog),
        liveModel: patch.liveModel ?? prev.liveModel,
        voiceName: patch.voiceName ?? prev.voiceName,
        autoOpenOnNewThread: patch.autoOpenOnNewThread ?? prev.autoOpenOnNewThread,
        defaultSendMode: patch.defaultSendMode ?? prev.defaultSendMode,
        contextMessagesLimit: patch.contextMessagesLimit ?? prev.contextMessagesLimit,
      };
      await bb.storage.kv.set(PREFS_KEY, merged);
      cachedPrefs = normalizePrefs(merged, Boolean(readManualSecret(bb)));
      bb.rpc.experimental_invalidate(keyChanged ? ["prefs", "setup"] : ["prefs"]);
      bb.realtime.publish(PREFS_CHANGED_EVENT, { global: true });
      return cachedPrefs;
    },

    listSetupOptions: async () => {
      const prefs = await readPrefs();
      const [envInfo, keyInfo] = await Promise.all([listEnvCatalogKeys(), resolveGeminiKey(prefs)]);

      return {
        envCatalogAvailable: envInfo.available,
        envCatalogKeys: envInfo.keys,
        geminiKeyReady: Boolean(keyInfo.key),
        geminiKeySource: keyInfo.source,
      };
    },

    getCompanion: async ({ scopeKey, mainThreadId }) => {
      if (companionCache.has(scopeKey)) {
        return { companionThreadId: companionCache.get(scopeKey) ?? null };
      }
      const saved = await bb.storage.kv.get<string>(`${COMPANION_PREFIX}${scopeKey}`);
      if (saved) {
        try {
          await bb.sdk.threads.get({ threadId: saved });
          setBoundedCache(companionCache, scopeKey, saved);
          return { companionThreadId: saved };
        } catch {
          await bb.storage.kv.delete(`${COMPANION_PREFIX}${scopeKey}`);
        }
      }

      // Self-healing fallback: if a subthread already exists under mainThreadId, recover it automatically.
      if (mainThreadId) {
        const children = await listSubthreadCompanions({ mainThreadId });
        if (children.length > 0) {
          const latest = children[0].id;
          await bb.storage.kv.set(`${COMPANION_PREFIX}${scopeKey}`, latest);
          setBoundedCache(companionCache, scopeKey, latest);
          return { companionThreadId: latest };
        }
      }

      setBoundedCache(companionCache, scopeKey, null);
      return { companionThreadId: null };
    },

    listCompanions: async ({ scopeKey, mainThreadId, projectId }) => {
      const activeId = companionCache.has(scopeKey)
        ? companionCache.get(scopeKey)
        : await bb.storage.kv.get<string>(`${COMPANION_PREFIX}${scopeKey}`);

      const [stored, live] = await Promise.all([
        readHistoryEntries(scopeKey),
        listSubthreadCompanions({ mainThreadId: mainThreadId ?? null, projectId: projectId ?? null }),
      ]);

      const merged = new Map<string, StoredHistoryEntry>();
      for (const item of live) merged.set(item.id, item);
      for (const item of stored) {
        if (!merged.has(item.id)) merged.set(item.id, item);
      }

      const items = [...merged.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_HISTORY_ENTRIES)
        .map((e) => ({
          id: e.id,
          title: e.title,
          createdAt: e.createdAt,
          isActive: e.id === activeId,
        }));

      return { items };
    },

    selectCompanion: async ({ scopeKey, companionThreadId }) => {
      await bb.sdk.threads.get({ threadId: companionThreadId });
      await bb.storage.kv.set(`${COMPANION_PREFIX}${scopeKey}`, companionThreadId);
      setBoundedCache(companionCache, scopeKey, companionThreadId);
      bb.rpc.experimental_invalidate([`companion:${scopeKey}`, `history:${scopeKey}`]);
      bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId });
      return { companionThreadId };
    },

    startCompanion: async ({ scopeKey, mainThreadId, projectId, sectionId, prompt, composerRequest, mainDraftText }) => {
      const [prefs, parentCtx] = await Promise.all([readPrefs(), resolveMainThreadContext(mainThreadId)]);

      // Always bind companion to the parent thread's project & section when launched inside a thread.
      const resolvedProjectId =
        parentCtx.projectId ??
        composerRequest?.projectId ??
        (await resolveFallbackProjectId(projectId));
      const resolvedSectionId = parentCtx.sectionId ?? sectionId ?? null;

      // Reuse existing companion thread if still alive
      const existingId = companionCache.has(scopeKey)
        ? companionCache.get(scopeKey)
        : await bb.storage.kv.get<string>(`${COMPANION_PREFIX}${scopeKey}`);
      if (existingId) {
        try {
          await bb.sdk.threads.get({ threadId: existingId });
          const nextInput = composerRequest?.input
            ? (composerRequest.input as Parameters<typeof bb.sdk.threads.send>[0]["input"])
            : prompt
              ? [{ type: "text" as const, text: prompt, mentions: [] }]
              : null;
          if (nextInput) {
            await bb.sdk.threads.send({
              threadId: existingId,
              input: nextInput,
              mode: "auto",
            });
          }
          setBoundedCache(companionCache, scopeKey, existingId);
          return { companionThreadId: existingId };
        } catch {
          // recreate below
        }
      }

      const firstText = prompt ?? extractFirstTextFromInput(composerRequest?.input);
      const title = makeCompanionTitle(firstText);

      const pluginMetadata = {
        role: "profi-companion",
        mainThreadId: mainThreadId ?? null,
        lastMainDraft: (mainDraftText ?? "").slice(0, 2000),
        scopeKey,
      };

      const defaultEnv = parentCtx.environmentId
        ? ({ type: "reuse", environmentId: parentCtx.environmentId } as const)
        : ({ type: "project-default" } as const);

      const created = composerRequest
        ? await bb.sdk.threads.spawn({
            projectId: resolvedProjectId,
            ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
            ...(mainThreadId ? { parentThreadId: mainThreadId } : {}),
            providerId: composerRequest.providerId,
            model: composerRequest.model,
            reasoningLevel: composerRequest.reasoningLevel as never,
            permissionMode: composerRequest.permissionMode as never,
            ...(composerRequest.serviceTier ? { serviceTier: composerRequest.serviceTier as never } : {}),
            ...(composerRequest.sessionOptions ? { sessionOptions: composerRequest.sessionOptions as never } : {}),
            ...(composerRequest.executionInputSources
              ? { executionInputSources: composerRequest.executionInputSources as never }
              : {}),
            environment: composerRequest.environment as never,
            input: composerRequest.input as never,
            ...(typeof composerRequest.sendAt === "number" ? { sendAt: composerRequest.sendAt } : {}),
            ...(composerRequest.pluginSubmission ? { pluginSubmission: composerRequest.pluginSubmission as never } : {}),
            title,
            visibility: "visible",
            pluginMetadata,
          })
        : await bb.sdk.threads.spawn({
            projectId: resolvedProjectId,
            ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
            ...(mainThreadId ? { parentThreadId: mainThreadId } : {}),
            environment: defaultEnv,
            title,
            visibility: "visible",
            ...(prefs.providerId ? { providerId: prefs.providerId } : {}),
            ...(prefs.model ? { model: prefs.model } : {}),
            pluginMetadata,
            prompt: prompt?.trim() || "Помоги сформулировать задачу точными терминами.",
          });

      const newId = created.id;
      await Promise.all([
        bb.storage.kv.set(`${COMPANION_PREFIX}${scopeKey}`, newId),
        recordHistoryEntry(scopeKey, { id: newId, title, createdAt: Date.now() }),
      ]);
      setBoundedCache(companionCache, scopeKey, newId);
      bb.rpc.experimental_invalidate([`companion:${scopeKey}`, `history:${scopeKey}`]);
      bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId: newId });
      return { companionThreadId: newId };
    },

    resetCompanion: async ({ scopeKey }) => {
      // Clears only the active view so the user can start a fresh dialogue — history is preserved!
      await bb.storage.kv.delete(`${COMPANION_PREFIX}${scopeKey}`);
      setBoundedCache(companionCache, scopeKey, null);
      bb.rpc.experimental_invalidate([`companion:${scopeKey}`, `history:${scopeKey}`]);
      bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId: null });
      return { ok: true };
    },

    getCard: async ({ cardId }) => {
      const cached = cardCache.get(cardId);
      if (cached) return { card: cached };
      const card = await bb.storage.kv.get<ProfiCardPayload>(`${CARD_PREFIX}${cardId}`);
      if (card) setBoundedCache(cardCache, cardId, card);
      return { card: card ?? null };
    },

    createLiveSession: async ({ mainThreadId, mainDraftText, projectName }) => {
      const prefs = await readPrefs();
      const { key } = await resolveGeminiKey(prefs);
      if (!key) {
        return {
          ok: false,
          error: "Не задан ключ Gemini API. Выберите ключ из Env Catalog или введите вручную в настройках «Профи Инженер».",
        };
      }

      const [tokenRes, mainSummary] = await Promise.all([
        createGeminiEphemeralToken(key),
        readMainThreadSummary(mainThreadId, prefs.contextMessagesLimit),
      ]);

      if (!tokenRes.ok) {
        return { ok: false, error: tokenRes.error };
      }

      const systemInstruction = buildLiveSystemInstruction({
        mainThreadSummary: mainSummary,
        mainDraftText: mainDraftText ?? "",
        projectName,
        defaultSendMode: prefs.defaultSendMode,
      });

      return {
        ok: true,
        token: tokenRes.token,
        model: normalizeLiveModelPath(prefs.liveModel),
        voiceName: prefs.voiceName,
        systemInstruction,
        defaultSendMode: prefs.defaultSendMode,
      };
    },

    synthesizeTts: async ({ text }) => {
      const prefs = await readPrefs();
      const { key } = await resolveGeminiKey(prefs);
      if (!key) {
        return { ok: false, error: "Не задан ключ Gemini API в настройках «Профи Инженер»." };
      }
      return synthesizeGeminiTts(key, text, prefs.voiceName);
    },

    searchTermImage: async ({ query }) => {
      return searchWikimediaImage(query);
    },
  });
}
