import type { GeminiLiveModel, GeminiVoiceName } from "./types";

const BASE_V1ALPHA = "https://generativelanguage.googleapis.com/v1alpha";
const BASE_V1BETA = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Mints a single-use short-lived ephemeral token for Gemini Live WebSocket.
 * Keeps the long-lived API key strictly on the BB server.
 */
export async function createGeminiEphemeralToken(apiKey: string): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  try {
    const resp = await fetch(`${BASE_V1ALPHA}/auth_tokens?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uses: 1 }),
      signal: AbortSignal.timeout(12000),
    });
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false, error: `Gemini auth_tokens HTTP ${resp.status}: ${text.slice(0, 220)}` };
    }
    const parsed = JSON.parse(text) as { name?: string };
    if (!parsed.name) {
      return { ok: false, error: "Gemini auth_tokens returned empty token name." };
    }
    return { ok: true, token: parsed.name };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Generates clean Russian audio via Google Gemini 3.8 Flash TTS on demand.
 */
export async function synthesizeGeminiTts(
  apiKey: string,
  text: string,
  voiceName: GeminiVoiceName,
): Promise<{ ok: true; audioBase64: string; mimeType: string } | { ok: false; error: string }> {
  try {
    const resp = await fetch(
      `${BASE_V1BETA}/models/gemini-3.8-flash-tts:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        }),
        signal: AbortSignal.timeout(30000),
      },
    );
    const bodyText = await resp.text();
    if (!resp.ok) {
      return { ok: false, error: `Gemini TTS HTTP ${resp.status}: ${bodyText.slice(0, 220)}` };
    }
    const parsed = JSON.parse(bodyText) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }>;
        };
      }>;
    };
    const inline = parsed.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline?.data) {
      return { ok: false, error: "Gemini TTS returned no audio data." };
    }
    return {
      ok: true,
      audioBase64: inline.data,
      mimeType: inline.mimeType || "audio/wav",
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function buildLiveSystemInstruction(opts: {
  mainThreadSummary: string;
  mainDraftText: string;
  projectName?: string;
  defaultSendMode: "draft" | "send";
}): string {
  const parts = [
    "Ты — Профи Инженер, личный инженер-переводчик и собеседник пользователя в приложении BB.",
    "Ты разговариваешь с пользователем в живом голосовом звонке на русском языке: коротко, живо, по делу, как опытный друг-техлид, который сидит рядом.",
    "Твоя главная роль — двусторонний переводчик:",
    "1) Пользователь объясняет задачу простыми бытовыми словами, может показывать свой экран или сайт-референс. Ты помогаешь уточнить цель, предлагаешь 3–4 точных профессиональных термина (не перегружай лишними!) и формулируешь чёткий промпт для основного рабочего агента в левом окне.",
    "2) Когда пользователь спрашивает, что сделал агент слева, ты объясняешь сложные технические вещи простыми словами без канцелярита.",
    "У тебя есть инструменты во время звонка:",
    "- draft_to_main_chat(prompt, summary, terms): подставить готовый промпт в поле ввода основного чата слева.",
    "- send_to_main_chat(prompt, summary): сразу отправить готовый промпт рабочему агенту слева (используй, когда пользователь явно сказал 'отправляй', 'поехали', 'запускай' или включён режим немедленной отправки).",
    "- show_visual_note(title, terms, before, after): показать на экране звонка короткую шпаргалку с терминами и контрастом 'было -> стало'.",
    `Режим отправки по умолчанию сейчас: ${opts.defaultSendMode === "send" ? "сразу отправлять после подтверждения" : "сначала класть в поле ввода слева"}.`,
    "Не зачитывай длинные промпты целиком вслух — кратко скажи суть в 1–2 фразах и вызови инструмент, чтобы текст сразу появился в основном чате.",
  ];

  if (opts.projectName) {
    parts.push(`Текущий проект: ${opts.projectName}.`);
  }
  if (opts.mainDraftText.trim()) {
    parts.push(`Текущий черновик пользователя в левом поле ввода:\n"""\n${opts.mainDraftText.slice(0, 2000)}\n"""`);
  }
  if (opts.mainThreadSummary.trim()) {
    parts.push(`Последние сообщения из основного рабочего треда слева:\n${opts.mainThreadSummary.slice(0, 6000)}`);
  } else {
    parts.push("Сейчас открыт новый пустой тред — ты помогаешь сформировать самый первый стартовый промпт.");
  }

  return parts.join("\n\n");
}

export function normalizeLiveModelPath(model: GeminiLiveModel): string {
  return model.startsWith("models/") ? model : `models/${model}`;
}
