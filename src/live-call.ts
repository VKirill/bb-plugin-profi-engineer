// Browser-side Gemini Live API WebSocket controller:
// real-time bidirectional voice + optional screen share + mid-call tool calling.

import type { LiveActionResult } from "./live-draft";

export type LiveCallStatus = "idle" | "connecting" | "connected" | "error";

export interface LiveVisualNote {
  id: string;
  title: string;
  terms: string[];
  before?: string;
  after?: string;
  prompt?: string;
  sent?: boolean;
}

export interface LiveCallCallbacks {
  onStatus: (status: LiveCallStatus, message?: string) => void;
  onAudioLevel: (level: number) => void;
  onTranscript: (role: "user" | "agent", text: string) => void;
  onDraftToMain: (prompt: string, summary: string, terms: string[], noteId: string) => Promise<LiveActionResult>;
  onSendToMain: (prompt: string, summary: string, noteId: string) => Promise<LiveActionResult>;
  onVisualNote: (note: LiveVisualNote) => void;
}

export interface LiveStartConfig {
  token: string;
  model: string;
  voiceName: string;
  systemInstruction: string;
  defaultSendMode: "draft" | "send";
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function downsampleTo16kPcm16(input: Float32Array, inputRate: number): Uint8Array {
  const targetRate = 16000;
  const ratio = inputRate / targetRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(input.length - 1, Math.floor(i * ratio));
    const sample = Math.max(-1, Math.min(1, input[idx] ?? 0));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return new Uint8Array(out.buffer);
}

export class GeminiLiveCall {
  private ws: WebSocket | null = null;
  private micStream: MediaStream | null = null;
  private screenStream: MediaStream | null = null;
  private screenTimer: number | null = null;
  private screenVideo: HTMLVideoElement | null = null;
  private screenCanvas: HTMLCanvasElement | null = null;
  private inputCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private playbackCtx: AudioContext | null = null;
  private nextPlayTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private muted = false;
  private setupDone = false;
  private callbacks: LiveCallCallbacks;

  constructor(callbacks: LiveCallCallbacks) {
    this.callbacks = callbacks;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.callbacks.onAudioLevel(0);
  }

  public isScreenSharing(): boolean {
    return Boolean(this.screenStream);
  }

  public async start(config: LiveStartConfig): Promise<void> {
    this.stop();
    this.callbacks.onStatus("connecting", "Подключаю микрофон и Gemini Live…");

    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      this.callbacks.onStatus("error", `Нет доступа к микрофону: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl =
      `${wsProto}//${window.location.host}/api/v1/plugins/profi-engineer/http/live-ws` +
      `?session=${encodeURIComponent(config.token)}`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      const setupMsg = {
        setup: {
          model: config.model,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: config.voiceName,
                },
              },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: {
            parts: [{ text: config.systemInstruction }],
          },
          tools: [
            {
              functionDeclarations: [
                {
                  name: "draft_to_main_chat",
                  description:
                    "Insert a refined prompt into the main chat composer on the left without submitting it, so the user can review first.",
                  parameters: {
                    type: "OBJECT",
                    properties: {
                      prompt: { type: "STRING", description: "Clean, actionable prompt for the main agent on the left." },
                      summary: { type: "STRING", description: "Short task title (3-7 words) in the user's language." },
                      terms: {
                        type: "ARRAY",
                        items: { type: "STRING" },
                        description: "2-4 key domain terms applied (empty array if none needed).",
                      },
                    },
                    required: ["prompt", "summary"],
                  },
                },
                ...(config.defaultSendMode === "send"
                  ? [
                      {
                        name: "send_to_main_chat",
                        description:
                          "Insert and immediately submit the prompt to the main working agent on the left. Call ONLY after the user explicitly confirms sending this exact prompt during this call (agreement with an idea or style is NOT consent to send).",
                        parameters: {
                          type: "OBJECT",
                          properties: {
                            prompt: { type: "STRING", description: "Final prompt to submit to the main agent." },
                            summary: { type: "STRING", description: "Short summary of what is being sent." },
                          },
                          required: ["prompt", "summary"],
                        },
                      },
                    ]
                  : []),
                {
                  name: "show_visual_note",
                  description:
                    "Display a compact visual cheat-sheet card on the call screen with terms and an optional Before -> After contrast.",
                  parameters: {
                    type: "OBJECT",
                    properties: {
                      title: { type: "STRING", description: "Cheat-sheet title in the user's language." },
                      terms: { type: "ARRAY", items: { type: "STRING" }, description: "Key domain terms." },
                      before: { type: "STRING", description: "Original vague phrasing." },
                      after: { type: "STRING", description: "Refined precise phrasing." },
                    },
                    required: ["title", "terms"],
                  },
                },
              ],
            },
          ],
        },
      };
      ws.send(JSON.stringify(setupMsg));
    };

    ws.onmessage = async (event) => {
      try {
        const text = typeof event.data === "string" ? event.data : await (event.data as Blob).text();
        const msg = JSON.parse(text) as Record<string, unknown>;

        if (msg.setupComplete && !this.setupDone) {
          this.setupDone = true;
          this.startMicStreaming();
          this.callbacks.onStatus("connected", "На связи — говорите как с инженером");
          return;
        }

        const serverContent = msg.serverContent as Record<string, unknown> | undefined;
        if (serverContent) {
          if (serverContent.interrupted) {
            this.flushPlayback();
          }
          const inTr = serverContent.inputTranscription as { text?: string } | undefined;
          if (inTr?.text?.trim()) {
            this.callbacks.onTranscript("user", inTr.text.trim());
          }
          const outTr = serverContent.outputTranscription as { text?: string } | undefined;
          if (outTr?.text?.trim()) {
            this.callbacks.onTranscript("agent", outTr.text.trim());
          }
          const modelTurn = serverContent.modelTurn as { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> } | undefined;
          if (modelTurn?.parts) {
            for (const part of modelTurn.parts) {
              if (part.inlineData?.data && (part.inlineData.mimeType ?? "").includes("audio/pcm")) {
                this.enqueuePcm24k(part.inlineData.data);
              }
            }
          }
        }

        const toolCall = msg.toolCall as {
          functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>;
        } | undefined;
        if (toolCall?.functionCalls?.length) {
          const functionResponses: Array<{ id?: string; name?: string; response: Record<string, unknown> }> = [];
          for (const fc of toolCall.functionCalls) {
            const args = fc.args ?? {};
            let resultText = "ok";
            try {
              if (fc.name === "draft_to_main_chat") {
                const prompt = String(args.prompt ?? "").trim();
                const summary = String(args.summary ?? "Черновик промпта");
                const terms = Array.isArray(args.terms) ? args.terms.map(String) : [];
                const noteId = `n_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                const res = await this.callbacks.onDraftToMain(prompt, summary, terms, noteId);
                resultText = res.message;
                this.callbacks.onVisualNote({
                  id: noteId,
                  title: res.ok ? `Черновик: ${summary}` : `Ошибка черновика: ${summary}`,
                  terms,
                  prompt: res.ok ? prompt : undefined,
                  sent: false,
                });
              } else if (fc.name === "send_to_main_chat") {
                const prompt = String(args.prompt ?? "").trim();
                const summary = String(args.summary ?? "Отправлено агенту");
                const noteId = `n_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                const res = await this.callbacks.onSendToMain(prompt, summary, noteId);
                resultText = res.message;
                this.callbacks.onVisualNote({
                  id: noteId,
                  title: res.ok ? `Отправлено: ${summary}` : `Не отправлено: ${summary}`,
                  terms: [],
                  prompt: prompt || undefined,
                  sent: res.ok,
                });
              } else if (fc.name === "show_visual_note") {
                this.callbacks.onVisualNote({
                  id: `n_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                  title: String(args.title ?? "Термины"),
                  terms: Array.isArray(args.terms) ? args.terms.map(String) : [],
                  before: typeof args.before === "string" ? args.before : undefined,
                  after: typeof args.after === "string" ? args.after : undefined,
                });
                resultText = "Шпаргалка показана пользователю.";
              }
            } catch (err) {
              resultText = `Ошибка инструмента: ${err instanceof Error ? err.message : String(err)}`;
            }
            functionResponses.push({
              id: fc.id,
              name: fc.name,
              response: { result: resultText },
            });
          }
          if (this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ toolResponse: { functionResponses } }));
          }
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onerror = () => {
      this.callbacks.onStatus("error", "Ошибка соединения с Gemini Live API.");
    };

    ws.onclose = (ev) => {
      const wasSetup = this.setupDone;
      this.cleanupMedia();
      if (!wasSetup) {
        this.callbacks.onStatus("error", `Звонок не подключился (код ${ev.code}${ev.reason ? `: ${ev.reason}` : ""}).`);
      } else {
        this.callbacks.onStatus("idle");
      }
    };
  }

  private startMicStreaming(): void {
    if (!this.micStream) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.inputCtx = new AudioCtx();
    this.playbackCtx = new AudioCtx({ sampleRate: 24000 });
    this.nextPlayTime = this.playbackCtx.currentTime;

    const source = this.inputCtx.createMediaStreamSource(this.micStream);
    const proc = this.inputCtx.createScriptProcessor(4096, 1, 1);
    this.processor = proc;

    proc.onaudioprocess = (e) => {
      if (this.muted || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const input = e.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
      const rms = Math.sqrt(sum / input.length);
      this.callbacks.onAudioLevel(Math.min(1, rms * 6));

      const pcm16 = downsampleTo16kPcm16(input, this.inputCtx?.sampleRate ?? 48000);
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            mediaChunks: [
              {
                mimeType: "audio/pcm;rate=16000",
                data: bytesToBase64(pcm16),
              },
            ],
          },
        }),
      );
    };

    source.connect(proc);
    proc.connect(this.inputCtx.destination);
  }

  private enqueuePcm24k(b64: string): void {
    if (!this.playbackCtx) return;
    const bytes = base64ToBytes(b64);
    const samples = bytes.byteLength / 2;
    if (samples <= 0) return;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const floatBuf = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
      floatBuf[i] = view.getInt16(i * 2, true) / 32768;
    }

    const audioBuffer = this.playbackCtx.createBuffer(1, samples, 24000);
    audioBuffer.copyToChannel(floatBuf, 0);

    const src = this.playbackCtx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(this.playbackCtx.destination);

    const now = this.playbackCtx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextPlayTime);
    src.start(startAt);
    this.nextPlayTime = startAt + audioBuffer.duration;

    this.activeSources.add(src);
    src.onended = () => this.activeSources.delete(src);
  }

  private flushPlayback(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // ignore
      }
    }
    this.activeSources.clear();
    if (this.playbackCtx) {
      this.nextPlayTime = this.playbackCtx.currentTime;
    }
  }

  public async startScreenShare(): Promise<boolean> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 2, width: { ideal: 1280 } },
        audio: false,
      });
      this.screenStream = stream;
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      this.screenVideo = video;
      const canvas = document.createElement("canvas");
      this.screenCanvas = canvas;

      const sendFrame = () => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.screenVideo || !this.screenCanvas) return;
        const vw = this.screenVideo.videoWidth;
        const vh = this.screenVideo.videoHeight;
        if (!vw || !vh) return;
        const scale = Math.min(1, 1024 / Math.max(vw, vh));
        canvas.width = Math.round(vw * scale);
        canvas.height = Math.round(vh * scale);
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(this.screenVideo, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.68);
        const b64 = dataUrl.split(",")[1];
        if (!b64) return;
        this.ws.send(
          JSON.stringify({
            realtimeInput: {
              mediaChunks: [{ mimeType: "image/jpeg", data: b64 }],
            },
          }),
        );
      };

      sendFrame();
      this.screenTimer = window.setInterval(sendFrame, 1300);
      stream.getVideoTracks()[0]?.addEventListener("ended", () => this.stopScreenShare());
      return true;
    } catch {
      return false;
    }
  }

  public stopScreenShare(): void {
    if (this.screenTimer !== null) {
      window.clearInterval(this.screenTimer);
      this.screenTimer = null;
    }
    if (this.screenStream) {
      for (const track of this.screenStream.getTracks()) track.stop();
      this.screenStream = null;
    }
    this.screenVideo = null;
    this.screenCanvas = null;
  }

  private cleanupMedia(): void {
    this.stopScreenShare();
    this.flushPlayback();
    if (this.processor) {
      try {
        this.processor.disconnect();
      } catch {
        // ignore
      }
      this.processor = null;
    }
    if (this.inputCtx) {
      void this.inputCtx.close();
      this.inputCtx = null;
    }
    if (this.playbackCtx) {
      void this.playbackCtx.close();
      this.playbackCtx = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) track.stop();
      this.micStream = null;
    }
    this.setupDone = false;
    this.callbacks.onAudioLevel(0);
  }

  public stop(): void {
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close(1000, "Client ended call");
      } catch {
        // ignore
      }
    }
    this.cleanupMedia();
    this.callbacks.onStatus("idle");
  }
}
