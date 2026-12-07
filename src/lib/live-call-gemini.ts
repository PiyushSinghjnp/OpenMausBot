// A Gemini Live call: this page holds Gemini's WebSocket, the microphone and the agent's audio, and FishCall relays what
// was said to the harness as on a Fish Audio call. The token's setup is locked by the harness (server/live-gemini.ts), so
// the setup sent here only names the model and the session to resume.
import type { LiveGeminiSession } from "../../shared/wire";
import { LIVE_NARRATION_CHECKPOINT_TOOL, LIVE_NARRATION_INTENT_TOOL, LIVE_TYPED_CONTEXT, LIVE_VOICE_CONTEXT_PREFIX, LIVE_VOICE_HISTORY_TOOL, LIVE_VOICE_STATUS_TOOL, LIVE_VOICE_MEMORY_TOOL, LIVE_VOICE_CANCEL_TOOL, LIVE_VOICE_REVISE_TOOL, LIVE_VOICE_PAUSE_TOOL, LIVE_VOICE_RESUME_TOOL } from "../../shared/live-call";
import { t } from "./i18n";
import { browserGeminiAudio, type GeminiAudio } from "./live-call-gemini-audio";
import { LiveNarration } from "./live-call-narration";
import { FISH_UPDATE_PREFIX, type FishAgentSession, type FishSessionOptions, type FishSessionStarter } from "./live-call-fish";

const MIC_MIME = "audio/pcm;rate=16000";
/** Gemini ends each connection after about 10 minutes; the call goes on over a new one, this many times at most. */
const MAX_RECONNECTS = 12;
/** How long Gemini may stay in ACTIVITY_START with no ACTIVITY_END or reply before we hint to switch Live models. */
export const GEMINI_ACTIVITY_STUCK_MS = 8_000;
/** Gemini can call a tool before it sends what it heard; the call waits this long after the last words heard... */
const HEARD_QUIET_MS = 400;
/** ...and this long at most, since a call can come without words, e.g. on the bot's update. */
const HEARD_WAIT_MS = 2_000;
const NATIVE_RECONNECTS = 5;
const NATIVE_SETUP_MS = 15_000;
const NATIVE_RENEW_RETRY_MS = 10_000;
const STABLE_NATIVE_CONNECTION_MS = 30_000;
const NARRATION_BOUNDARY_MS = 120;
const NARRATION_PROGRESS_MS = 20_000;
const MAX_NATIVE_SOCKET_QUEUE = 64 * 1024;
const MAX_NATIVE_PLAYBACK_SECONDS = 60;
const MAX_NATIVE_OUTBOX = 80;
const RECENT_PROVIDER_TOOLS = 512;
const MAX_NATIVE_TRANSCRIPT = 2_000;
const MAX_NATIVE_OUTPUT_TRANSCRIPT = MAX_NATIVE_TRANSCRIPT * 32;
const NATIVE_PCM = /^audio\/pcm(?:;\s*rate=24000)?$/i;
const INCOMPLETE_SPEECH = /(?:[,\-–—…]|\b(?:and|or|because|if|but|um+|uh+|matlab|lekin|aur)|(?:और|लेकिन|क्योंकि|मतलब))\s*$/iu;
/** A session that only hears ends what the person said when Gemini starts its own answer, or after this long without words. */
export const EARS_QUIET_MS = 2_000;

type ToolCall = { id?: string; name?: string; args?: Record<string, unknown> };
type SpokenResponse = { segmentId: string; text: string };
const playback = (audio: GeminiAudio | null) => audio?.playbackPosition?.() ?? { played: 0, speech: 0, queued: 0 };
type Outgoing = { toolResponse: unknown; callId: string; text: string } | {
  clientContent: { turns: { role: "user" | "model"; parts: { text: string }[] }[]; turnComplete: boolean };
  typedRequest?: string;
};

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

const browserDeps: GeminiSessionDeps = {
  openSocket: (url) => new WebSocket(url) as unknown as GeminiSocket,
  audio: (native, playbackBlocked) => browserGeminiAudio(24_000, native ? MAX_NATIVE_PLAYBACK_SECONDS : Infinity, playbackBlocked),
};

type ServerMessage = {
  setupComplete?: unknown;
  error?: { code?: number; status?: string };
  serverContent?: {
    modelTurn?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
    inputTranscription?: { text?: string };
    interimInputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    interactionStatus?: string;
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

export function geminiSessionStarter(deps: GeminiSessionDeps = browserDeps): FishSessionStarter<LiveGeminiSession> {
  return (options) => new GeminiLiveSession(options, deps).start();
}

export const startGeminiLiveSession = geminiSessionStarter();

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

class GeminiLiveSession implements FishAgentSession {
  private readonly options: FishSessionOptions<LiveGeminiSession>;
  private readonly deps: GeminiSessionDeps;
  private socket: GeminiSocket | null = null;
  private audio: GeminiAudio | null = null;
  private ready = false;
  private ended = false;
  private muted = false;
  private handle: string | null = null;
  private reconnects = 0;
  private wentAway = false;
  /** The connection now being resumed was ended by Gemini, e.g. at the call's time limit. */
  private resumingAfterGoAway = false;
  /** A connection is set up and can take messages. */
  private linked = false;
  /** Tool answers and the bot's words, in order, held while there is no connection or, for words, while the agent speaks:
   * client content interrupts what Gemini is saying. */
  private outbox: Outgoing[] = [];
  /** Tool calls made since the last resumption handle: a session resumed with that handle has never seen them. */
  private callsAfterHandle = new Set<string>();
  /** Tool calls the session on the current connection does not know; their answers go to Gemini as the bot's words. */
  private unknownCalls = new Set<string>();
  private segment = 0;
  private heard = "";
  /** What the agent has said this turn: the caption shows the whole turn, Gemini sends it in pieces. */
  private said = "";
  private speaking = false;
  private turnDone = false;
  /** What the person said has been captioned as final, and no tool call has gone with it yet. */
  private heardThisTurn = false;
  /** Tool calls waiting for what the person said, so the harness gets the request before the delegation. */
  private heldCalls: ToolCall[] = [];
  private heldQuiet: ReturnType<typeof setTimeout> | null = null;
  private heldLimit: ReturnType<typeof setTimeout> | null = null;
  private activityTimer: ReturnType<typeof setTimeout> | null = null;
  private activityNoticeShown = false;
  /** Calls Gemini cancelled, e.g. when the person talked over the agent: they do not run, or their answer is not sent. */
  private cancelledCalls = new Set<string>();
  private earsQuiet: ReturnType<typeof setTimeout> | null = null;
  /** Gemini is giving an answer of its own, which an ears-only session drops. */
  private answering = false;
  private nativeCallerQuiet: ReturnType<typeof setTimeout> | null = null;
  private nativeReconnect: ReturnType<typeof setTimeout> | null = null;
  private nativeSetup: ReturnType<typeof setTimeout> | null = null;
  private nativeCongestionAt: number | null = null;
  private nativeRenewals = 0;
  private nativeConnectedAt: number | null = null;
  private sessionToken: LiveGeminiSession;
  private nativeInterrupted = false;
  private nativeOutput = 0;
  private nativeCompletedSpeech: SpokenResponse[] = [];
  private nativePlayedSpeech: SpokenResponse[] = [];
  private nativeTurnPlayedAudio = false;
  private nativeProviderBusy = false;
  private nativeUpdateTurn: ReturnType<typeof setTimeout> | null = null;
  private readonly nativeToolIds = new Set<string>();
  private readonly narration = new LiveNarration();
  private readonly narrationToolIds = new Set<string>();
  private narrationBoundary: ReturnType<typeof setTimeout> | null = null;
  private narrationWatchdog: ReturnType<typeof setTimeout> | null = null;
  private narrationIntentTimer: ReturnType<typeof setTimeout> | null = null;
  private narrationIntent: ToolCall | null = null;
  private narrationRequest: { text: string; at: number } | null = null;
  private narrationDone: { text: string; repeated: boolean } | null = null;
  private narrationMarks: { at: number; tail: string }[] = [];
  private narrationHeardTail = "";
  private narrationSavedAt = 0;
  private nativeGoAway: ReturnType<typeof setTimeout> | null = null;
  private nativeTurnOpen = false;
  private nativeRepeated = false;
  private nativeCallerActive = false;
  private nativeRestoringNarration = false;
  private narrationWatchPosition = 0;
  private abortStart: (() => void) | null = null;

  constructor(options: FishSessionOptions<LiveGeminiSession>, deps: GeminiSessionDeps) {
    this.options = options;
    this.deps = deps;
    this.sessionToken = options.sessionToken;
    if (options.native && options.narrationCheckpoint) this.narration.restore(options.narrationCheckpoint);
  }

  /** Resolves once Gemini has taken the setup and the microphone is open. */
  start(): Promise<FishAgentSession> {
    return new Promise((resolve, reject) => {
      if (this.options.signal?.aborted) return reject(new DOMException("Call was cancelled", "AbortError"));
      if (this.options.signal) {
        this.abortStart = () => {
          void this.end();
          reject(new DOMException("Call was cancelled", "AbortError"));
        };
        this.options.signal.addEventListener("abort", this.abortStart, { once: true });
      }
      this.connect(async () => {
        try {
          this.audio = this.deps.audio(this.options.native, this.options.native
            ? (blocked) => this.options.callbacks.onNotice?.(blocked ? t("call.live.clickToHear") : null) : undefined);
          this.audio.onIdle = () => this.playbackIdle();
          await this.audio.startMic((pcm) => this.sendAudio(pcm));
        } catch (error) {
          this.shut();
          return reject(error);
        }
        if (this.ended) return resolve(this);
        this.ready = true;
        this.options.callbacks.onConnect({ sessionId: this.sessionToken.session_id });
        resolve(this);
      }, (code) => {
        const message = this.options.native && code === 1008 ? "Gemini refused the session. Check your key's access to the selected Live model and try again."
          : this.options.native && code === 1013 ? "Gemini is temporarily limiting Live sessions. Try again in a moment."
            : "Gemini closed the call before it started.";
        reject(Object.assign(new Error(message), { code: `gemini_${code}` }));
      });
    });
  }

  sendUserMessage(text: string, options?: { audio?: boolean }): void {
    // Without turnComplete the words join the context and Gemini does not answer them.
    if (this.options.native && options?.audio !== false) {
      this.beginNativeCaller();
      this.nativeCallerActive = false;
      this.narrationRequest = { text, at: Date.now() };
    }
    this.post({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: options?.audio !== false } });
  }

  sendWorkUpdate(text: string, speak: boolean): void {
    this.heardThisTurn = false;
    const workPrefix = `${LIVE_VOICE_CONTEXT_PREFIX} `;
    const typedPrefix = `${workPrefix}${LIVE_TYPED_CONTEXT} `;
    const typedRequest = !speak && this.narration.acceptsTypedRevisions && text.startsWith(typedPrefix) ? text.slice(typedPrefix.length) : undefined;
    const workRecord = text.startsWith(workPrefix) ? text.slice(workPrefix.length) : text;
    const audibleUpdate = this.options.native && speak ? `${workPrefix}Give one brief spoken update from this work record: ${JSON.stringify(workRecord)}` : undefined;
    this.post({
      clientContent: { turns: [{ role: audibleUpdate ? "user" : "model", parts: [{ text: audibleUpdate ?? (typedRequest ? `${LIVE_TYPED_CONTEXT} ${JSON.stringify(typedRequest)}` : text) }] }], turnComplete: speak || Boolean(typedRequest) },
      ...(typedRequest ? { typedRequest } : {}),
    });
  }

  async setMicMuted(muted: boolean): Promise<void> {
    if (muted && !this.muted) {
      this.clearActivityNotice();
      if (this.options.native) {
        const held = this.heldCalls.splice(0);
        this.clearHeldTimers();
        for (const call of held) this.nativeToolResponse(call, "The microphone was muted before the request could be confirmed.");
        if (this.narrationIntent) this.replyToNarrationIntent(false);
      }
      this.finishNativeCallerSpeech();
      this.narrationRequest = null;
      if (this.options.native) this.heardThisTurn = false;
      this.send({ realtimeInput: { audioStreamEnd: true } });
    }
    // Audio captured while muted that has not made a whole chunk yet is never sent.
    if (!muted && this.muted) this.audio?.dropMic();
    this.muted = muted;
    if (this.options.native) this.audio?.setMicEnabled?.(!muted && this.linked);
  }

  async end(): Promise<void> {
    this.ended = true;
    this.shut();
  }

  private shut(): void {
    this.clearHeldTimers();
    if (this.earsQuiet) clearTimeout(this.earsQuiet);
    this.earsQuiet = null;
    this.clearActivityTimer();
    this.clearNativeTimers();
    this.clearNarrationIntentTimer();
    if (this.abortStart) this.options.signal?.removeEventListener("abort", this.abortStart);
    this.abortStart = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      this.detach(socket);
      socket.close(1000);
    }
    if (this.audio) this.audio.onIdle = null;
    this.audio?.close();
    this.audio = null;
    this.nativeCompletedSpeech = [];
    this.nativePlayedSpeech = [];
    this.narrationIntent = null;
    this.narrationRequest = null;
    this.narrationDone = null;
    this.narrationMarks = [];
    this.narrationHeardTail = "";
    this.heard = this.said = "";
    this.outbox = [];
  }

  private detach(socket: GeminiSocket): void {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
  }

  private connect(onSetup: () => void, onEarlyClose: (code: number) => void): void {
    const session = this.sessionToken;
    let socket: GeminiSocket;
    try {
      socket = this.deps.openSocket(`${session.ws_url}?access_token=${encodeURIComponent(session.token)}`);
    } catch {
      if (this.ready) this.lost(false);
      else { this.ended = true; this.shut(); onEarlyClose(1006); }
      return;
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    let setUp = false;
    if (this.options.native) {
      this.nativeSetup = setTimeout(() => {
        if (this.socket !== socket || setUp) return;
        this.detach(socket);
        socket.close(1000);
        this.socket = null;
        this.linked = false;
        if (this.ready) this.lost(false);
        else { this.ended = true; this.shut(); onEarlyClose(1008); }
      }, NATIVE_SETUP_MS);
    }
    socket.onopen = () => {
      if (this.socket !== socket || this.ended) return;
      socket.send(JSON.stringify({ setup: { model: session.model, sessionResumption: this.handle ? { handle: this.handle } : {} } }));
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket || this.ended) return;
      const message = this.parse(event.data);
      if (!message) return;
      if (message.setupComplete !== undefined && !setUp) {
        setUp = true;
        this.linked = true;
        if (this.options.native) this.nativeConnectedAt = Date.now();
        this.clearNativeSetup();
        if (this.options.native) this.audio?.setMicEnabled?.(!this.muted);
        if (this.ready) this.options.callbacks.onNotice?.(null);
        onSetup();
        this.flush();
        this.scheduleNarration();
      }
      if (setUp || !this.options.native) this.onMessage(message);
    };
    socket.onerror = () => undefined;
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.detach(socket);
      this.socket = null;
      this.linked = false;
      this.clearNativeSetup();
      if (this.ready) {
        if (this.options.native && (event.code === 1013 || /RESOURCE_EXHAUSTED|quota|rate.limit/i.test(event.reason ?? ""))) {
          return this.failNativeAudio("gemini_quota");
        }
        return this.lost(setUp || (event.code !== 1007 && event.code !== 1008));
      }
      this.ended = true;
      this.shut();
      onEarlyClose(event.code);
    };
  }

  /** A connection Gemini ended goes on over a new one while the session can be resumed. */
  private lost(resumable: boolean): void {
    if (this.ended) return;
    this.clearActivityTimer();
    if (this.options.native) {
      const midNarration = this.narration.generating && !this.narrationDone;
      this.nativeRestoringNarration = this.narration.hasNarration;
      this.clearNativeGoAway();
      this.clearNarrationTimers();
      this.clearNativeUpdateTurn();
      this.nativeProviderBusy = false;
      if (this.nativeConnectedAt !== null && Date.now() - this.nativeConnectedAt >= STABLE_NATIVE_CONNECTION_MS) this.resetNativeRecovery();
      this.nativeConnectedAt = null;
      this.clearNarrationIntentTimer();
      this.narrationIntent = null;
      this.narrationRequest = null;
      this.nativeCallerActive = false;
      this.nativeTurnOpen = false;
      if (this.narrationDone) {
        if (this.audio?.idle() !== false) this.playbackIdle();
      } else {
        this.interruptNarration(false);
        this.dropNativeOutput();
      }
      if (midNarration) this.handle = null;
      this.clearHeldTimers();
      this.heldCalls = [];
      this.finishNativeCallerSpeech();
      this.narrationRequest = null;
      this.audio?.dropMic();
      this.audio?.setMicEnabled?.(false);
      this.heardThisTurn = false;
      this.nativeInterrupted = false;
      this.nativeRepeated = false;
      this.nativeCongestionAt = null;
    }
    const tokenUsable = !this.sessionToken.resume_expires_at || Date.parse(this.sessionToken.resume_expires_at) > Date.now() + 5_000;
    if (resumable && tokenUsable && this.handle && this.reconnects < (this.options.native ? NATIVE_RECONNECTS : MAX_RECONNECTS)) {
      this.reconnects += 1;
      this.resumingAfterGoAway = this.wentAway;
      this.wentAway = false;
      this.forgetCallsAfterHandle();
      if (this.options.native) {
        this.options.callbacks.onNotice?.("Reconnecting to Gemini…");
        const delay = Math.min(4_000, 250 * 2 ** (this.reconnects - 1)) + Math.floor(Math.random() * 120);
        this.nativeReconnect = setTimeout(() => {
          this.nativeReconnect = null;
          if (!this.ended) this.connect(() => undefined, () => undefined);
        }, delay);
      } else this.connect(() => undefined, () => undefined);
      return;
    }
    if (this.options.native && this.nativeRenewals < 2 && this.options.renew) {
      const carryHandle = resumable && !tokenUsable;
      if (++this.nativeRenewals === 1) void this.reopenNative(carryHandle);
      else {
        this.nativeReconnect = setTimeout(() => {
          this.nativeReconnect = null;
          if (!this.ended) void this.reopenNative(false);
        }, NATIVE_RENEW_RETRY_MS);
      }
      return;
    }
    const reason = this.wentAway || (!resumable && this.resumingAfterGoAway) ? "conversation_timeout" : "connection_lost";
    this.ended = true;
    this.shut();
    this.options.callbacks.onDisconnect({ reason });
  }

  private async reopenNative(carryHandle: boolean): Promise<void> {
    this.options.callbacks.onNotice?.("Reconnecting to Gemini…");
    try {
      const next = await this.options.renew?.();
      if (this.ended) return;
      if (!next || next.model !== this.sessionToken.model || next.ws_url !== this.sessionToken.ws_url || next.session_id !== this.sessionToken.session_id) {
        return this.failNativeAudio();
      }
      this.sessionToken = next;
      if (!carryHandle) {
        this.handle = null;
        for (const id of this.nativeToolIds) this.unknownCalls.add(id);
      }
      this.forgetCallsAfterHandle();
      this.wentAway = false;
      this.connect(() => {
        if (!this.handle && !this.narration.active) this.options.callbacks.onNotice?.("Gemini reconnected using the recent chat.");
      },
        () => this.failNativeAudio());
    } catch (error) {
      if (this.ended) return;
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 429) this.failNativeAudio("gemini_quota");
      else if (typeof status === "number" && status >= 400 && status < 500) this.failNativeAudio();
      else this.lost(false);
    }
  }

  private resetNativeRecovery(): void {
    this.reconnects = 0;
    this.nativeRenewals = 0;
  }

  private parse(data: unknown): ServerMessage | null {
    try {
      if (this.options.native && (typeof data === "string" ? data.length : data instanceof ArrayBuffer ? data.byteLength : Infinity) > 2_000_000) return null;
      const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
      const message = JSON.parse(text) as unknown;
      return message && typeof message === "object" ? message as ServerMessage : null;
    } catch {
      return null;
    }
  }

  private onMessage(message: ServerMessage): void {
    if (this.options.earsOnly) return this.onHeardOnly(message);
    if (this.options.native && (message.error?.code === 429 || message.error?.status === "RESOURCE_EXHAUSTED")) {
      this.failNativeAudio("gemini_quota");
      return;
    }
    const content = message.serverContent;
    const update = message.sessionResumptionUpdate;
    if (update?.resumable && typeof update.newHandle === "string" && update.newHandle) {
      this.handle = update.newHandle;
      this.callsAfterHandle.clear();
    }
    const activity = message.voiceActivity?.type ?? message.voiceActivity?.voiceActivityType;
    if (this.options.native && message.goAway !== undefined) this.handleNativeGoAway(message.goAway);
    if (activity === "ACTIVITY_START") {
      this.startActivityTimer();
      if (this.options.native) {
        this.beginNativeCaller();
        this.holdNativeCallerSpeech(GEMINI_ACTIVITY_STUCK_MS);
      }
    } else if (activity === "ACTIVITY_END") {
      this.clearActivityNotice();
      if (this.options.native) this.holdNativeCallerSpeech(INCOMPLETE_SPEECH.test(this.heard) ? 850 : HEARD_QUIET_MS);
    } else if (this.options.native && (content?.interrupted || content?.interimInputTranscription?.text || content?.inputTranscription?.text)) {
      if (!this.nativeCallerActive && !this.muted) this.beginNativeCaller(false);
      this.holdNativeCallerSpeech(HEARD_WAIT_MS);
    }
    if (content) {
      if (this.options.native && content.interactionStatus) this.nativeProviderBusy = content.interactionStatus === "IN_PROGRESS";
      const heard = content.inputTranscription?.text;
      if (heard) {
        this.clearActivityNotice();
        this.heard = this.options.native ? (this.heard + heard).slice(0, MAX_NATIVE_TRANSCRIPT) : this.heard + heard;
        this.options.callbacks.onUserTranscript({ segmentId: `s${this.segment}`, text: this.heard, final: false });
        if (this.heldCalls.length) this.releaseWhenQuiet();
      } else if (this.options.native && content.interimInputTranscription?.text) {
        this.options.callbacks.onUserTranscript({ segmentId: `s${this.segment}`, text: (this.heard + content.interimInputTranscription.text).slice(0, MAX_NATIVE_TRANSCRIPT), final: false });
      }
    }
    const cancelled = message.toolCallCancellation?.ids ?? [];
    if (cancelled.length) this.cancelCalls(cancelled);
    const calls = message.toolCall?.functionCalls ?? [];
    if (calls.length) {
      this.clearActivityNotice();
      this.onToolCalls(calls);
    }
    if (content) {
      const output = content.outputTranscription?.text;
      if (this.options.native && !this.nativeTurnPlayedAudio && output &&
          (content.generationComplete || content.turnComplete) && this.narration.isRepeated(this.said + output)) {
        this.nativeRepeated = true;
      }
      const betweenPassages = this.narration.active && !this.narration.generating && !this.nativeUpdateTurn;
      const suppress = this.options.native &&
        (content.interrupted || this.nativeInterrupted || this.nativeRepeated || this.nativeRestoringNarration || betweenPassages);
      for (const part of suppress ? [] : content.modelTurn?.parts ?? []) {
        if (!part.inlineData?.data || !part.inlineData.mimeType?.startsWith("audio/")) continue;
        if (this.options.native && (!NATIVE_PCM.test(part.inlineData.mimeType) || part.inlineData.data.length > 140_000)) continue;
        this.clearActivityNotice();
        this.finishHeardUnlessHeld();
        this.turnDone = false;
        let pcm: ArrayBuffer;
        try { pcm = decodeBase64(part.inlineData.data); } catch { continue; }
        if (!pcm.byteLength || pcm.byteLength % 2) continue;
        if (this.options.native) {
          this.nativeTurnOpen = true;
          this.narrationRequest = null;
          this.watchNarration();
        }
        if (this.audio?.play(pcm) === false && this.options.native) return this.failNativeAudio();
        if (this.audio) this.nativeTurnPlayedAudio = true;
        if (!this.speaking) {
          this.speaking = true;
          this.options.callbacks.onModeChange("speaking");
        }
        if (this.options.native && this.audio) this.options.callbacks.onAgentAudioChunk?.();
      }
      const said = suppress ? undefined : output;
      if (said) {
        this.clearActivityNotice();
        this.finishHeardUnlessHeld();
        this.said = this.options.native ? (this.said + said).slice(-MAX_NATIVE_OUTPUT_TRANSCRIPT) : this.said + said;
        if (this.narration.generating) this.markNarrationTranscript();
        this.options.callbacks.onAgentResponseDelta({ segmentId: this.options.native ? `a${this.nativeOutput}` : `a${this.segment}`, text: this.said });
      }
      if (this.options.native && content.turnComplete && !content.interrupted && !this.nativeInterrupted) {
        const repeated = this.nativeRepeated || this.narration.isRepeated(this.said);
        if (this.narration.generating && !this.narrationDone) this.narrationDone = { text: this.said, repeated };
        if (this.nativeTurnPlayedAudio && this.said.trim() && !repeated) this.stageNativeSpeech(this.said);
      }
      if (content.interrupted || content.turnComplete) this.said = "";
      if (content.interrupted) {
        this.heardThisTurn = false;
        if (this.options.native) {
          this.interruptNarration(true);
          if (!this.nativeInterrupted || this.speaking) this.dropNativeOutput();
          this.nativeInterrupted = true;
        } else {
          this.audio?.flush();
          this.turnDone = true;
          this.playbackIdle();
        }
      }
      if (content.turnComplete) {
        if (!this.nativeProviderBusy) this.clearNativeUpdateTurn();
        if (!this.nativeInterrupted) this.finishHeardUnlessHeld();
        if (!this.options.native) this.heardThisTurn = false;
        else {
          this.nativeTurnOpen = false;
          this.nativeInterrupted = false;
          this.nativeTurnPlayedAudio = false;
          this.nativeRepeated = false;
          if (!this.nativeCompletedSpeech.length) this.nativeOutput += 1;
        }
        this.turnDone = true;
        if (this.audio?.idle() !== false) this.playbackIdle();
      }
    }
    if (this.options.native && content?.turnComplete && !this.heldCalls.length && !this.nativeCallerQuiet) this.heardThisTurn = false;
    if (message.goAway !== undefined) this.wentAway = true;
    if (this.options.native && (content?.turnComplete || content?.interactionStatus === "IDLE" || message.goAway !== undefined)) {
      this.flush();
      this.scheduleNarration();
    }
  }

  /** Only what the person said counts. Gemini starting its own answer ends it; the answer itself is dropped. Its words
   * can trail that start, so they then end after a short pause instead of the long one. */
  private onHeardOnly(message: ServerMessage): void {
    const content = message.serverContent;
    if (content?.interrupted || content?.turnComplete) this.answering = false;
    const heard = content?.inputTranscription?.text;
    if (heard) {
      this.heard += heard;
      this.options.callbacks.onUserTranscript({ segmentId: `s${this.segment}`, text: this.heard, final: false });
      if (this.earsQuiet) clearTimeout(this.earsQuiet);
      this.earsQuiet = setTimeout(() => this.finishHeard(), this.answering ? HEARD_QUIET_MS : EARS_QUIET_MS);
    }
    if ((content?.modelTurn?.parts?.length || content?.outputTranscription?.text) && !this.answering) {
      this.answering = true;
      this.finishHeard();
    }
    if (message.goAway !== undefined) this.wentAway = true;
    const update = message.sessionResumptionUpdate;
    if (update?.resumable && typeof update.newHandle === "string" && update.newHandle) this.handle = update.newHandle;
  }

  private finishHeard(): void {
    if (this.earsQuiet) clearTimeout(this.earsQuiet);
    this.earsQuiet = null;
    if (!this.heard) return;
    const text = this.heard;
    this.heard = "";
    this.options.callbacks.onUserTranscript({ segmentId: `s${this.segment}`, text, final: true });
    if (this.options.native) this.narrationRequest = { text, at: Date.now() };
    this.segment += 1;
    this.heardThisTurn = true;
  }

  /** The agent answering ends what the person said, but not while a tool call waits for it: the person's words can still
   * come after the agent's (Gemini sends the two in no fixed order), and the call goes with all of them. */
  private finishHeardUnlessHeld(): void {
    if (!this.heldCalls.length && !this.nativeCallerQuiet) this.finishHeard();
  }

  private playbackIdle(): void {
    if (!this.turnDone) return;
    if (this.nativeCompletedSpeech.length) {
      if (this.nativePlayedSpeech.length + this.nativeCompletedSpeech.length > MAX_NATIVE_OUTBOX) return this.failNativeAudio();
      this.nativePlayedSpeech.push(...this.nativeCompletedSpeech.splice(0));
      this.publishNativeSpeech();
    }
    if (this.narrationDone) {
      const { text, repeated } = this.narrationDone;
      this.narrationDone = null;
      this.narrationMarks = [];
      this.narrationHeardTail = "";
      this.clearNarrationTimers();
      if (this.narration.finishPassage(playback(this.audio).speech, text, repeated)) this.resetNativeRecovery();
      this.rememberNarration();
      if (this.narration.stalled) this.noticeStalledNarration();
    }
    if (this.speaking) {
      this.speaking = false;
      this.options.callbacks.onModeChange("listening");
    }
    this.flush();
    this.scheduleNarration();
  }

  private stageNativeSpeech(text: string): void {
    let rest = text.trim();
    while (rest) {
      const window = rest.slice(0, MAX_NATIVE_TRANSCRIPT);
      const boundary = rest.length > window.length ? window.lastIndexOf(" ") : -1;
      let end = boundary > MAX_NATIVE_TRANSCRIPT / 2 ? boundary : window.length;
      if (/[\uD800-\uDBFF]/.test(rest.charAt(end - 1))) end -= 1;
      this.nativeCompletedSpeech.push({ segmentId: `a${this.nativeOutput++}`, text: rest.slice(0, end) });
      rest = rest.slice(end).trimStart();
    }
  }

  private onToolCalls(calls: ToolCall[]): void {
    if (this.options.native) {
      calls = calls.filter((call) => {
        if (call.name === LIVE_NARRATION_INTENT_TOOL || call.name === LIVE_NARRATION_CHECKPOINT_TOOL) {
          this.handleNarrationTool(call);
          return false;
        }
        if (!call.id || this.nativeToolIds.has(call.id)) return false;
        if (this.nativeToolIds.size >= RECENT_PROVIDER_TOOLS) this.nativeToolIds.delete(this.nativeToolIds.values().next().value!);
        this.nativeToolIds.add(call.id);
        if (call.name === LIVE_VOICE_STATUS_TOOL || call.name === LIVE_VOICE_HISTORY_TOOL) {
          this.callsAfterHandle.add(call.id);
          this.runToolCall(call);
          return false;
        }
        if (call.name === "delegate" || call.name === LIVE_VOICE_MEMORY_TOOL || call.name === LIVE_VOICE_CANCEL_TOOL ||
            call.name === LIVE_VOICE_REVISE_TOOL || call.name === LIVE_VOICE_PAUSE_TOOL || call.name === LIVE_VOICE_RESUME_TOOL) {
          if (!this.narration.generating || this.nativeCallerActive || this.heardThisTurn) return true;
          this.nativeToolResponse(call, "Narration context cannot submit work. Wait for a new request from the caller.");
          return false;
        }
        this.nativeToolResponse(call, "This voice tool is unavailable.");
        return false;
      });
      if (!calls.length) return;
    }
    // The harness reads the request from what it heard, so that goes first: Gemini may send the call before the words, or
    // while they are still coming.
    for (const call of calls) this.callsAfterHandle.add(call.id ?? "");
    this.heldCalls.push(...calls);
    if (this.heard || this.heardThisTurn) this.releaseWhenQuiet();
    this.heldLimit ??= setTimeout(() => this.releaseCalls(true), this.options.native ? 6_000 : HEARD_WAIT_MS);
  }

  private cancelCalls(ids: string[]): void {
    if (this.narrationIntent?.id && ids.includes(this.narrationIntent.id)) {
      this.clearNarrationIntentTimer();
      this.narrationIntent = null;
    }
    for (const id of ids) {
      if (this.options.native && !this.nativeToolIds.has(id)) continue;
      if (this.cancelledCalls.size >= RECENT_PROVIDER_TOOLS) this.cancelledCalls.delete(this.cancelledCalls.values().next().value!);
      this.cancelledCalls.add(id);
      this.callsAfterHandle.delete(id);
    }
    if (this.options.native) this.outbox = this.outbox.filter((message) => !("toolResponse" in message) || !this.cancelledCalls.has(message.callId));
    this.heldCalls = this.heldCalls.filter((call) => !this.cancelledCalls.has(call.id ?? ""));
    if (!this.heldCalls.length) this.clearHeldTimers();
  }

  private releaseWhenQuiet(): void {
    if (this.heldQuiet) clearTimeout(this.heldQuiet);
    this.heldQuiet = setTimeout(() => this.releaseCalls(), HEARD_QUIET_MS);
  }

  private releaseCalls(atLimit = false): void {
    if (!this.heldCalls.length) return;
    if (this.nativeCallerQuiet && !atLimit) return;
    const calls = this.heldCalls;
    this.heldCalls = [];
    this.clearHeldTimers();
    if (this.options.native && (this.nativeCallerQuiet || (!this.heard.trim() && !this.heardThisTurn))) {
      for (const call of calls) this.nativeToolResponse(call, "No new spoken request was heard. Ask the caller to repeat it.");
      return;
    }
    this.finishHeard();
    // The words heard go with these calls; a later call waits for its own.
    this.heardThisTurn = false;
    calls.forEach((call) => this.runToolCall(call));
  }

  private clearHeldTimers(): void {
    if (this.heldQuiet) clearTimeout(this.heldQuiet);
    if (this.heldLimit) clearTimeout(this.heldLimit);
    this.heldQuiet = null;
    this.heldLimit = null;
  }

  private startActivityTimer(): void {
    if (this.ended || this.muted || this.activityTimer || this.activityNoticeShown) return;
    const waitMs = this.deps.activityStuckMs ?? GEMINI_ACTIVITY_STUCK_MS;
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null;
      if (this.ended || this.muted) return;
      this.activityNoticeShown = true;
      this.options.callbacks.onNotice?.(t("call.live.geminiNoSpeechEnd"));
    }, waitMs);
  }

  private clearActivityTimer(): void {
    if (this.activityTimer) clearTimeout(this.activityTimer);
    this.activityTimer = null;
  }

  private clearActivityNotice(): void {
    this.clearActivityTimer();
    if (!this.activityNoticeShown) return;
    this.activityNoticeShown = false;
    this.options.callbacks.onNotice?.(null);
  }

  private runToolCall(call: ToolCall): void {
    if (this.ended) return;
    const id = call.id ?? "";
    const name = call.name ?? "";
    const tool = this.options.clientTools[name];
    const answer = tool ? tool(call.args ?? {}, { callId: id }) : Promise.resolve(`There is no tool named ${name}.`);
    void answer.then((result) => {
      if (this.cancelledCalls.has(id)) return;
      const text = String(result);
      if (this.options.native) return this.nativeToolResponse(call, text);
      this.post({ toolResponse: { functionResponses: [{ id, name, response: { result: text, scheduling: "WHEN_IDLE" } }] }, callId: id, text });
    }, () => undefined);
  }

  /** On resuming with a handle older than some tool calls, their answers reach Gemini as the bot's words instead. */
  private forgetCallsAfterHandle(): void {
    for (const id of this.callsAfterHandle) this.unknownCalls.add(id);
    this.callsAfterHandle.clear();
    this.outbox = this.outbox.map((message) => this.forKnownCall(message));
  }

  private forKnownCall(message: Outgoing): Outgoing {
    if (!("toolResponse" in message) || !this.unknownCalls.has(message.callId)) return message;
    if (this.options.native) return { clientContent: { turns: [{ role: "model", parts: [{ text: `${LIVE_VOICE_CONTEXT_PREFIX} ${message.text}` }] }], turnComplete: false } };
    return { clientContent: { turns: [{ role: "user", parts: [{ text: `${FISH_UPDATE_PREFIX} ${message.text}` }] }], turnComplete: true } };
  }

  private sendAudio(pcm: ArrayBuffer): void {
    if (!this.ready || this.muted) return;
    if (this.options.native && (this.socket?.bufferedAmount ?? 0) > MAX_NATIVE_SOCKET_QUEUE) {
      const now = Date.now();
      this.nativeCongestionAt ??= now;
      if (now - this.nativeCongestionAt > 2_000) this.socket?.close(4000);
      return;
    }
    this.nativeCongestionAt = null;
    this.send({ realtimeInput: { audio: { mimeType: MIC_MIME, data: encodeBase64(pcm) } } });
  }

  /** Sent now, or kept for the next connection and, for the bot's words, for when the agent stops speaking. */
  private post(message: Outgoing): void {
    if (this.ended) return;
    if (this.options.native && this.outbox.length >= MAX_NATIVE_OUTBOX) return this.failNativeAudio();
    this.outbox.push(this.forKnownCall(message));
    this.flush();
  }

  private flush(): void {
    while (this.linked && this.socket?.readyState === 1 && this.outbox.length) {
      const held = "clientContent" in this.outbox[0] &&
        (this.speaking || this.nativeCallerQuiet || this.nativeProviderBusy || this.nativeUpdateTurn || this.narration.generating || this.wentAway && this.options.native);
      const index = held ? (this.options.native ? this.outbox.findIndex((message) => "toolResponse" in message) : -1) : 0;
      if (index < 0) return;
      const message = this.outbox.splice(index, 1)[0]!;
      if ("toolResponse" in message) this.send({ toolResponse: message.toolResponse });
      else {
        if (this.options.native && message.clientContent.turnComplete) {
          this.nativeRestoringNarration = false;
          this.nativeTurnOpen = true;
          if (message.typedRequest) this.narrationRequest = { text: message.typedRequest, at: Date.now() };
          this.nativeUpdateTurn = setTimeout(() => {
            this.nativeUpdateTurn = null;
            this.nativeTurnOpen = false;
            if (message.typedRequest) this.narrationRequest = null;
            this.flush();
            this.scheduleNarration();
          }, GEMINI_ACTIVITY_STUCK_MS);
        }
        this.send({ clientContent: message.clientContent });
      }
    }
  }

  private holdNativeCallerSpeech(delay: number): void {
    if (this.muted) return;
    if (this.nativeCallerQuiet) clearTimeout(this.nativeCallerQuiet);
    this.nativeCallerQuiet = setTimeout(() => this.finishNativeCallerSpeech(), delay);
  }

  private finishNativeCallerSpeech(): void {
    if (!this.options.native) return;
    if (this.nativeCallerQuiet) clearTimeout(this.nativeCallerQuiet);
    this.nativeCallerQuiet = null;
    this.nativeCallerActive = false;
    if (this.heldCalls.length) this.releaseCalls();
    else this.finishHeard();
    if (this.narrationIntent) this.replyToNarrationIntent(true);
    this.publishNativeSpeech();
    this.flush();
    this.scheduleNarration();
  }

  private publishNativeSpeech(): void {
    if (this.nativeCallerQuiet) return;
    for (const speech of this.nativePlayedSpeech.splice(0)) this.options.callbacks.onAgentResponseFinal?.(speech);
  }

  private dropNativeOutput(): void {
    this.nativeCompletedSpeech = [];
    this.nativeTurnPlayedAudio = false;
    this.said = "";
    this.audio?.flush();
    this.turnDone = true;
    this.playbackIdle();
  }

  private nativeToolResponse(call: ToolCall, text: string): void {
    if (!call.id || !call.name) return;
    this.post({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, scheduling: "WHEN_IDLE", response: { result: text } }] }, callId: call.id, text });
  }

  private clearNativeSetup(): void {
    if (this.nativeSetup) clearTimeout(this.nativeSetup);
    this.nativeSetup = null;
  }

  private clearNativeTimers(): void {
    this.clearNativeSetup();
    this.clearNativeUpdateTurn();
    this.clearNativeGoAway();
    this.clearNarrationTimers();
    if (this.nativeReconnect) clearTimeout(this.nativeReconnect);
    if (this.nativeCallerQuiet) clearTimeout(this.nativeCallerQuiet);
    this.nativeReconnect = null;
    this.nativeCallerQuiet = null;
  }

  private clearNativeUpdateTurn(): void {
    if (this.nativeUpdateTurn) clearTimeout(this.nativeUpdateTurn);
    this.nativeUpdateTurn = null;
  }

  private failNativeAudio(reason = "connection_lost"): void {
    if (this.ended) return;
    this.ended = true;
    this.shut();
    this.options.callbacks.onDisconnect({ reason });
  }

  private send(message: unknown): void {
    if (this.ended || !this.linked || this.socket?.readyState !== 1) return;
    try { this.socket.send(JSON.stringify(message)); } catch { this.socket?.close(4000); }
  }

  private beginNativeCaller(fence = true): void {
    if (this.muted && fence) return;
    this.nativeRestoringNarration = false;
    this.nativeCallerActive = true;
    this.narrationRequest = null;
    if (!this.heard) this.heardThisTurn = false;
    const droppingNarration = this.narration.generating;
    this.interruptNarration(true);
    if (this.speaking || (droppingNarration && this.nativeTurnOpen)) {
      if (fence && (this.nativeTurnOpen || !this.turnDone)) this.nativeInterrupted = true;
      this.dropNativeOutput();
    }
  }

  private handleNarrationTool(call: ToolCall): void {
    if (!call.id || !/^[\w.:-]{1,120}$/.test(call.id) || this.narrationToolIds.has(call.id)) return;
    if (this.narrationToolIds.size >= 256) this.narrationToolIds.delete(this.narrationToolIds.values().next().value!);
    this.narrationToolIds.add(call.id);
    if (call.name === LIVE_NARRATION_CHECKPOINT_TOOL) {
      const accepted = !this.nativeInterrupted && this.narration.checkpoint(call.args ?? {});
      this.send({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { result: accepted ? "Checkpoint recorded when the passage is heard." : "No current passage.", scheduling: "SILENT" } }] } });
      return;
    }
    if (this.narrationIntent || this.narration.active && !this.nativeCallerActive && !this.narrationRequest) {
      this.sendNarrationIntentResponse(call, "No unconsumed caller instruction is available.");
      return;
    }
    this.narrationIntent = call;
    if (this.narrationRequest && !this.nativeCallerQuiet) this.replyToNarrationIntent(true);
    else if (!this.nativeCallerQuiet) {
      if (this.muted) this.replyToNarrationIntent(false);
      else this.narrationIntentTimer = setTimeout(() => {
        this.narrationIntentTimer = null;
        if (!this.nativeCallerQuiet) this.replyToNarrationIntent(false);
      }, HEARD_WAIT_MS);
    }
  }

  private replyToNarrationIntent(allow: boolean): void {
    const call = this.narrationIntent;
    if (!call) return;
    this.clearNarrationIntentTimer();
    this.narrationIntent = null;
    const request = this.narrationRequest;
    this.narrationRequest = null;
    const result = allow && request && Date.now() - request.at <= HEARD_WAIT_MS * 3
      ? this.narration.apply(call.args ?? {}, request.text, playback(this.audio).speech)
      : "No new caller instruction was confirmed. Do not start or change a narration.";
    if (allow && request) this.rememberNarration();
    this.sendNarrationIntentResponse(call, result);
    this.watchNarration();
  }

  private sendNarrationIntentResponse(call: ToolCall, text: string): void {
    this.send({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { result: text } }] } });
  }

  private clearNarrationIntentTimer(): void {
    if (this.narrationIntentTimer) clearTimeout(this.narrationIntentTimer);
    this.narrationIntentTimer = null;
  }

  private interruptNarration(awaitingCaller: boolean): number {
    const position = playback(this.audio);
    const heard = this.narrationMarks.findLast(({ at }) => at + 0.25 <= position.played)?.tail ?? this.narrationHeardTail;
    const heardSeconds = this.narration.interrupt(position.speech, heard, awaitingCaller);
    if (heardSeconds > 0) this.rememberNarration();
    this.narrationMarks = [];
    this.narrationHeardTail = "";
    this.narrationDone = null;
    this.clearNarrationTimers();
    return heardSeconds;
  }

  private rememberNarration(): void {
    const checkpoint = this.narration.snapshot();
    if (checkpoint) this.options.callbacks.onNarrationCheckpoint?.(checkpoint);
  }

  private markNarrationTranscript(): void {
    const { played, queued, speech } = playback(this.audio);
    while (this.narrationMarks[0] && this.narrationMarks[0].at + 0.25 <= played) {
      this.narrationHeardTail = this.narrationMarks.shift()!.tail;
    }
    if (this.narrationHeardTail && played - this.narrationSavedAt >= 15) {
      const checkpoint = this.narration.snapshot(speech, this.narrationHeardTail);
      if (checkpoint) this.options.callbacks.onNarrationCheckpoint?.(checkpoint);
      this.narrationSavedAt = played;
    }
    const last = this.narrationMarks.at(-1);
    if ((!last || queued - last.at >= 0.4) && this.narrationMarks.length < 160) {
      this.narrationMarks.push({ at: queued, tail: this.said.slice(-1_800) });
    }
  }

  private scheduleNarration(): void {
    if (!this.options.native || this.ended || !this.ready || !this.linked || this.nativeCallerQuiet || this.nativeProviderBusy ||
        this.nativeUpdateTurn || this.nativeTurnOpen || this.speaking || this.audio?.idle() === false) return;
    if (this.wentAway) {
      this.rotateNativeSocket();
      return;
    }
    if (!this.narration.active || this.narration.generating || this.narrationBoundary) return;
    this.narrationBoundary = setTimeout(() => {
      this.narrationBoundary = null;
      if (!this.linked || this.ended || !this.narration.active || this.narration.generating || this.speaking ||
          this.nativeTurnOpen || this.nativeProviderBusy || this.nativeCallerQuiet || this.nativeUpdateTurn || this.wentAway) return;
      this.nativeTurnOpen = true;
      this.nativeRestoringNarration = false;
      this.heardThisTurn = false;
      this.narrationRequest = null;
      this.narration.beginPassage(playback(this.audio).speech);
      this.send({ clientContent: { turns: [{ role: "model", parts: [{ text: this.narration.instructions() }] }], turnComplete: true } });
      this.watchNarration();
    }, NARRATION_BOUNDARY_MS);
  }

  private watchNarration(): void {
    if (!this.narration.generating) return;
    if (this.narrationWatchdog) clearTimeout(this.narrationWatchdog);
    this.narrationWatchPosition = playback(this.audio).played;
    this.narrationWatchdog = setTimeout(() => {
      this.narrationWatchdog = null;
      if (!this.narration.generating || this.ended || !this.linked) return;
      if (this.audio?.idle() === false) {
        if (playback(this.audio).played > this.narrationWatchPosition) this.options.callbacks.onAgentAudioChunk?.();
        this.watchNarration();
        return;
      }
      if (this.interruptNarration(false) < 0.1) this.narration.noteNoProgress();
      if (this.narration.stalled) this.noticeStalledNarration();
      // Pending provider messages cannot safely be distinguished from the next generation on this socket.
      this.handle = null;
      this.rotateNativeSocket();
    }, NARRATION_PROGRESS_MS);
  }

  private noticeStalledNarration(): void {
    this.options.callbacks.onNotice?.("Gemini stopped making progress on the narration. You can ask it to resume.");
  }

  private clearNarrationTimers(): void {
    if (this.narrationBoundary) clearTimeout(this.narrationBoundary);
    if (this.narrationWatchdog) clearTimeout(this.narrationWatchdog);
    this.narrationBoundary = null;
    this.narrationWatchdog = null;
  }

  private handleNativeGoAway(goAway: NonNullable<ServerMessage["goAway"]>): void {
    this.wentAway = true;
    if (this.nativeGoAway) return;
    const duration = /^(\d+(?:\.\d+)?)s$/.exec(goAway?.timeLeft ?? "");
    if (!duration) return;
    const wait = Math.max(0, Number(duration[1]) * 1_000 - 500);
    this.nativeGoAway = setTimeout(() => this.rotateNativeSocket(), Math.min(wait, 2_147_483_647));
  }

  private clearNativeGoAway(): void {
    if (this.nativeGoAway) clearTimeout(this.nativeGoAway);
    this.nativeGoAway = null;
  }

  private rotateNativeSocket(): void {
    const socket = this.socket;
    if (!socket || this.ended) return;
    this.detach(socket);
    this.socket = null;
    this.linked = false;
    socket.close(1000);
    this.lost(true);
  }
}
