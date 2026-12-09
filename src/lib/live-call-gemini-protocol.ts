import { browserGeminiAudio, type GeminiAudio } from "./live-call-gemini-audio";

const MIC_MIME = "audio/pcm;rate=16000";

const MAX_NATIVE_PLAYBACK_SECONDS = 60;

export const NATIVE_PCM = /^audio\/pcm(?:;\s*rate=24000)?$/i;

export type ToolCall = { id?: string; name?: string; args?: Record<string, unknown> };

export type Outgoing = { toolResponse: unknown; callId: string; text: string } | {
  clientContent: { turns: { role: "user" | "model"; parts: { text: string }[] }[]; turnComplete: boolean };
  typedRequest?: string;
  quietWork?: true;
} | { workSpeech: string; attempt: number; heard?: string };

/** The part of the browser WebSocket a call uses. */
export interface GeminiSocket {
  binaryType: string;
  readyState: number;
  readonly bufferedAmount?: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

export interface GeminiSessionDeps {
  openSocket(url: string): GeminiSocket;
  audio(native?: boolean, playbackBlocked?: (blocked: boolean) => void): GeminiAudio;
  activityStuckMs?: number;
}

export const browserDeps: GeminiSessionDeps = {
  openSocket: (url) => new WebSocket(url) as unknown as GeminiSocket,
  audio: (native, playbackBlocked) => browserGeminiAudio(24_000, native ? MAX_NATIVE_PLAYBACK_SECONDS : Infinity, playbackBlocked),
};

export type ServerMessage = {
  setupComplete?: unknown;
  error?: { code?: number; status?: string };
  serverContent?: {
    modelTurn?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
    inputTranscription?: { text?: string };
    interimInputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    interactionStatus?: string;
    waitingForInput?: boolean;
    interrupted?: boolean;
    generationComplete?: boolean;
    turnComplete?: boolean;
  };
  toolCall?: { functionCalls?: ToolCall[] };
  toolCallCancellation?: { ids?: string[] };
  voiceActivity?: { type?: string; voiceActivityType?: string };
  goAway?: { timeLeft?: string };
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
};


export function decodeBase64(data: string): ArrayBuffer {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return bytes.buffer;
}

export function encodeBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}


export function parseMessage(data: unknown, native?: boolean): ServerMessage | null {
  try {
    if (native && (typeof data === "string" ? data.length : data instanceof ArrayBuffer ? data.byteLength : Infinity) > 2_000_000) return null;
    const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
    const message = JSON.parse(text) as unknown;
    return message && typeof message === "object" ? message as ServerMessage : null;
  } catch {
    return null;
  }
}


export function nativeToolResponse(call: ToolCall, text: string, scheduling: "WHEN_IDLE" | "SILENT" = "WHEN_IDLE"): Outgoing | undefined {
  if (!call.id || !call.name) return;
  return { toolResponse: { functionResponses: [{ id: call.id, name: call.name, scheduling, response: { result: text } }] }, callId: call.id, text };
}


export function microphoneInput(pcm: ArrayBuffer) {
  return { realtimeInput: { audio: { mimeType: MIC_MIME, data: encodeBase64(pcm) } } };
}

export function* audioParts(content: NonNullable<ServerMessage["serverContent"]>, native: boolean): Iterable<ArrayBuffer> {
  for (const { inlineData } of content.modelTurn?.parts ?? []) {
    if (!inlineData?.data || !inlineData.mimeType?.startsWith("audio/")) continue;
    if (native && (!NATIVE_PCM.test(inlineData.mimeType) || inlineData.data.length > 140_000)) continue;
    let pcm: ArrayBuffer;
    try { pcm = decodeBase64(inlineData.data); } catch { continue; }
    if (pcm.byteLength && pcm.byteLength % 2 === 0) yield pcm;
  }
}

// Gemini sends audio and transcription separately, with no exact ordering between them.
export const NARRATION_AUDIO_LEAD_SECONDS = 1.25;
export const INCOMPLETE_SPEECH = /(?:[,\-–—…]|\b(?:and|or|because|if|but|um+|uh+|matlab|lekin|aur)|(?:और|लेकिन|क्योंकि|मतलब))\s*$/iu;

/** Gemini ends each connection after about 10 minutes; the call goes on over a new one, this many times at most. */
export const MAX_RECONNECTS = 12;
/** How long Gemini may stay in ACTIVITY_START with no ACTIVITY_END or reply before we hint to switch Live models. */
export const GEMINI_ACTIVITY_STUCK_MS = 8_000;
/** Gemini can call a tool before it sends what it heard; the call waits this long after the last words heard... */
export const HEARD_QUIET_MS = 400;
/** ...and this long at most, since a call can come without words, e.g. on the bot's update. */
export const HEARD_WAIT_MS = 2_000;
export const NATIVE_RECONNECTS = 5;
export const NATIVE_SETUP_MS = 15_000;
export const NATIVE_RENEW_RETRY_MS = 10_000;
export const STABLE_NATIVE_CONNECTION_MS = 30_000;
export const NARRATION_BOUNDARY_MS = 120;
export const NARRATION_PROGRESS_MS = 20_000;
export const MAX_NATIVE_SOCKET_QUEUE = 64 * 1024;
export const MAX_NATIVE_OUTBOX = 80;
export const RECENT_PROVIDER_TOOLS = 512;
export const MAX_NATIVE_TRANSCRIPT = 2_000;
export const MAX_NATIVE_OUTPUT_TRANSCRIPT = MAX_NATIVE_TRANSCRIPT * 32;
/** A session that only hears ends what the person said when Gemini starts its own answer, or after this long without words. */
export const EARS_QUIET_MS = 2_000;


export function detachSocket(socket: GeminiSocket): void {
  socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
}

export function goAwayDelay(timeLeft: string | undefined): number | undefined {
  const duration = /^(\d+(?:\.\d+)?)s$/.exec(timeLeft ?? "");
  if (!duration) return;
  return Math.min(Math.max(0, Number(duration[1]) * 1_000 - 500), 2_147_483_647);
}
