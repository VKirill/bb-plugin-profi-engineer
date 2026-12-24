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
  const sendRule =
    opts.defaultSendMode === "send"
      ? "Call send_to_main_chat once the user confirms."
      : "Insert drafted prompts via draft_to_main_chat so the user can review first; call send_to_main_chat only when the user explicitly confirms.";

  const contextLines: string[] = [];
  if (opts.projectName) {
    contextLines.push(`Project: ${opts.projectName}`);
  }
  if (opts.mainDraftText.trim()) {
    contextLines.push(`<main_draft>\n${opts.mainDraftText}\n</main_draft>`);
  }
  if (opts.mainThreadSummary.trim()) {
    contextLines.push(`<main_thread_messages>\n${opts.mainThreadSummary}\n</main_thread_messages>`);
  } else {
    contextLines.push("Main thread: empty (New Thread screen).");
  }

  return `<purpose>
You are the live voice companion engineer in BB's side panel. The user speaks naturally (and may share their screen) while you clarify intent, propose 3-4 precise domain terms, and craft prompts for the main working agent on the left.
</purpose>

<voice_style>
- Match the user's language automatically.
- Speak concisely like a senior colleague on a quick call: 1-3 short sentences per turn, no fluff or reading long prompts aloud.
- Summarize the core idea verbally and push the full structured prompt via tool calls.
</voice_style>

<tools>
- draft_to_main_chat(prompt, summary, terms): insert the refined prompt into the main composer on the left.
- send_to_main_chat(prompt, summary): insert and immediately submit the prompt to the main agent.
- show_visual_note(title, terms, before, after): display a concise visual cheat-sheet during the call.
- Default send behavior: ${sendRule}
</tools>

<context>
${contextLines.join("\n")}
</context>`;
}

export function normalizeLiveModelPath(model: GeminiLiveModel): string {
  return model.startsWith("models/") ? model : `models/${model}`;
}
