import type { LiveGeminiSession } from "../../shared/wire";
import { LIVE_NARRATION_CHECKPOINT_TOOL, LIVE_TYPED_CONTEXT, LIVE_VOICE_CONTEXT_PREFIX } from "../../shared/live-call";
import { t } from "./i18n";
import type { GeminiAudio } from "./live-call-gemini-audio";
import { MAX_RECONNECTS, GEMINI_ACTIVITY_STUCK_MS, HEARD_QUIET_MS, HEARD_WAIT_MS, NATIVE_RECONNECTS, NATIVE_SETUP_MS, NATIVE_RENEW_RETRY_MS, STABLE_NATIVE_CONNECTION_MS, NARRATION_BOUNDARY_MS, NARRATION_PROGRESS_MS, MAX_NATIVE_OUTBOX, MAX_NATIVE_TRANSCRIPT, MAX_NATIVE_OUTPUT_TRANSCRIPT, EARS_QUIET_MS } from "./live-call-gemini-protocol";
import { audioParts, browserDeps, detachSocket, goAwayDelay, INCOMPLETE_SPEECH, microphoneInput, NARRATION_AUDIO_LEAD_SECONDS, parseMessage, type GeminiSessionDeps, type GeminiSocket, type Outgoing, type ServerMessage, type ToolCall } from "./live-call-gemini-protocol";

export { EARS_QUIET_MS, GEMINI_ACTIVITY_STUCK_MS, decodeBase64, encodeBase64, type GeminiSessionDeps, type GeminiSocket } from "./live-call-gemini-protocol";
import { LiveNarration } from "./live-call-narration";
import { PlaybackTranscript, confirmedNarrationPrefix, isListeningAcknowledgment, playback, splitPlayedTranscript, type SpokenResponse } from "./live-call-playback-transcript";
import type { FishAgentSession, FishSessionOptions, FishSessionStarter } from "./live-call-fish";
import { GeminiMicrophone } from "./live-call-gemini-mic";
import { GeminiLiveTools } from "./live-call-gemini-tools";

const WORK_PLAYBACK_QUIET_MS = 450;
export function geminiSessionStarter(deps: GeminiSessionDeps = browserDeps): FishSessionStarter<LiveGeminiSession> {
  return (options) => new GeminiLiveSession(options, deps).start();
}

export const startGeminiLiveSession = geminiSessionStarter();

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
  private linked = false;
  /** Tool answers and the bot's words, in order, held while there is no connection or, for words, while the agent speaks:
   * client content interrupts what Gemini is saying. */
  private outbox: Outgoing[] = [];
  private segment = 0;
  private heard = "";
  /** What the agent has said this turn: the caption shows the whole turn, Gemini sends it in pieces. */
  private said = "";
  private speaking = false;
  private turnDone = false;
  /** What the person said has been captioned as final, and no tool call has gone with it yet. */
  private heardThisTurn = false;
  private activityTimer: ReturnType<typeof setTimeout> | null = null;
  private activityNoticeShown = false;
  private earsQuiet: ReturnType<typeof setTimeout> | null = null;
  private answering = false;
  private nativeCallerQuiet: ReturnType<typeof setTimeout> | null = null;
  private nativeReconnect: ReturnType<typeof setTimeout> | null = null;
  private nativeSetup: ReturnType<typeof setTimeout> | null = null;
  private micEndPending = false;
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
  private workSpeech: Extract<Outgoing, { workSpeech: string }> | null = null;
  private workPlaybackStart = 0;
  private workQueuedAudio = false;
  private readonly workTranscript = new PlaybackTranscript();
  private workBoundary: ReturnType<typeof setTimeout> | null = null;
  private workQuietUntil = 0;
  private callerReplyUntil = 0;
  private readonly narration = new LiveNarration();
  private readonly narrationToolIds = new Set<string>();
  private narrationBoundary: ReturnType<typeof setTimeout> | null = null;
  private narrationWatchdog: ReturnType<typeof setTimeout> | null = null;
  private narrationIntentTimer: ReturnType<typeof setTimeout> | null = null;
  private narrationIntent: ToolCall | null = null;
  private narrationRequest: { text: string; at: number } | null = null;
  private narrationDone: { text: string; repeated: boolean } | null = null;
  private readonly narrationTranscript = new PlaybackTranscript();
  private nativeGoAway: ReturnType<typeof setTimeout> | null = null;
  private nativeTurnOpen = false;
  private nativeRepeated = false;
  private nativeCallerActive = false;
  private nativeCallerEnded = false;
  private nativeCallerSequence = 0;
  private nativeBackchannelCandidate = false;
  private nativeRestoringNarration = false;
  private narrationWatchPosition = 0;
  private abortStart: (() => void) | null = null;
  private readonly microphone = new GeminiMicrophone({
    socket: () => this.linked && !this.muted ? this.socket : null,
    send: (input) => this.send(input),
    recoveredSpeech: () => { this.callerReplyUntil = Math.max(this.callerReplyUntil, Date.now() + HEARD_WAIT_MS); },
    drained: () => { this.flush(); this.scheduleNarration(); },
  });
  private readonly tools: GeminiLiveTools;

  constructor(options: FishSessionOptions<LiveGeminiSession>, deps: GeminiSessionDeps) {
    this.options = options;
    this.deps = deps;
    this.tools = new GeminiLiveTools({
      options,
      ended: () => this.ended,
      caller: () => ({ heard: this.heard, finalized: this.heardThisTurn, settling: Boolean(this.nativeCallerQuiet),
        active: this.nativeCallerActive, sequence: this.nativeCallerSequence, micBurst: this.microphone.burstAt }),
      consumeUtterance: () => { this.finishHeard(); this.heardThisTurn = false; },
      narrationGenerating: () => this.narration.generating,
      narrationTool: (call) => this.handleNarrationTool(call),
      post: (message) => this.post(message),
      flush: () => this.flush(),
    });
    this.sessionToken = options.sessionToken;
    if (options.native) this.narration.restore(options.narrationCheckpoint, options.narrationLastId);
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
          await this.audio.startMic((pcm) => this.sendAudio(pcm), this.options.takeMicrophone?.());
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
      this.callerReplyUntil = 0;
      this.narrationRequest = { text, at: Date.now() };
    }
    this.post({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: options?.audio !== false } });
  }

  sendWorkUpdate(text: string, speak: boolean): void {
    if (!this.options.native) this.heardThisTurn = false;
    const workPrefix = `${LIVE_VOICE_CONTEXT_PREFIX} `;
    const typedPrefix = `${workPrefix}${LIVE_TYPED_CONTEXT} `;
    const typedRequest = !speak && this.narration.acceptsTypedRevisions && text.startsWith(typedPrefix) ? text.slice(typedPrefix.length) : undefined;
    const workRecord = text.startsWith(workPrefix) ? text.slice(workPrefix.length) : text;
    if (this.options.native && speak) {
      return this.post({ workSpeech: `${workPrefix}Give the caller a spoken update from this work record: ${JSON.stringify(workRecord)}`, attempt: 0 });
    }
    this.post({
      clientContent: { turns: [{ role: "model", parts: [{ text: typedRequest ? `${LIVE_TYPED_CONTEXT} ${JSON.stringify(typedRequest)}` : text }] }], turnComplete: speak || Boolean(typedRequest) },
      ...(typedRequest ? { typedRequest } : {}),
      ...(this.options.native && !speak && !text.startsWith(typedPrefix) ? { quietWork: true as const } : {}),
    });
  }

  async setMicMuted(muted: boolean): Promise<void> {
    if (muted && !this.muted) {
      this.muted = true;
      this.microphone.mute();
      this.clearActivityNotice();
      if (this.options.native) {
        this.tools.rejectHeld("The microphone was muted before the request could be confirmed.");
        if (this.narrationIntent) this.replyToNarrationIntent(false);
      }
      this.finishNativeCallerSpeech();
      this.narrationRequest = null;
      if (this.options.native) this.heardThisTurn = false;
      if (this.options.native && !this.linked) this.micEndPending = true;
      else this.send({ realtimeInput: { audioStreamEnd: true } });
    }
    // Audio captured while muted that has not made a whole chunk yet is never sent.
    if (!muted && this.muted) this.audio?.dropMic();
    this.muted = muted;
    if (this.options.native) this.audio?.setMicEnabled?.(!muted);
  }

  async end(): Promise<void> {
    this.ended = true;
    this.shut();
  }

  private shut(): void {
    this.tools.clear();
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
      detachSocket(socket);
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
    this.narrationTranscript.clear();
    this.heard = this.said = "";
    this.outbox = [];
    this.microphone.clear();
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
        detachSocket(socket);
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
      const message = parseMessage(event.data, this.options.native);
      if (!message) return;
      if (message.setupComplete !== undefined && !setUp) {
        setUp = true;
        this.linked = true;
        if (this.options.native) this.nativeConnectedAt = Date.now();
        this.clearNativeSetup();
        if (this.options.native) this.audio?.setMicEnabled?.(!this.muted);
        if (this.ready) this.options.callbacks.onNotice?.(null);
        onSetup();
        if (this.micEndPending) {
          this.micEndPending = false;
          this.send({ realtimeInput: { audioStreamEnd: true } });
        }
        this.microphone.drain();
        this.flush();
        this.scheduleNarration();
      }
      if (setUp || !this.options.native) this.onMessage(message);
    };
    socket.onerror = () => undefined;
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      detachSocket(socket);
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
      if (this.nativeCallerActive && !this.nativeCallerEnded && this.heard) {
        this.heard = "";
        this.options.callbacks.onUserTranscript({ segmentId: `s${this.segment++}`, text: "", final: true });
      }
      this.nativeRestoringNarration = this.narration.hasNarration;
      this.clearNativeGoAway();
      this.clearNarrationTimers();
      this.finishWorkSpeech("interrupted");
      this.clearNativeUpdateTurn();
      this.nativeProviderBusy = false;
      this.callerReplyUntil = 0;
      this.microphone.resetQuiet();
      this.tools.clearPending();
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
      this.tools.clearHeld();
      this.finishNativeCallerSpeech();
      this.narrationRequest = null;
      this.heardThisTurn = false;
      this.nativeInterrupted = false;
      this.nativeRepeated = false;
      this.microphone.disconnected();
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
      if (!carryHandle) this.handle = null;
      this.forgetCallsAfterHandle(!carryHandle);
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
      this.tools.clearHandle();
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
      if (this.options.native) this.nativeCallerEnded = true;
    } else if (this.options.native && (content?.interimInputTranscription?.text || content?.inputTranscription?.text)) {
      if (!this.nativeCallerActive && !this.muted) this.beginNativeCaller(false);
      if (!this.nativeCallerEnded) this.holdNativeCallerSpeech(HEARD_WAIT_MS);
    }
    if (content) {
      if (this.options.native && content.interactionStatus) this.nativeProviderBusy = content.interactionStatus === "IN_PROGRESS";
      if (this.options.native && content.waitingForInput) this.callerReplyUntil = Date.now() + GEMINI_ACTIVITY_STUCK_MS;
      const heard = content.inputTranscription?.text;
      if (heard) {
        this.clearActivityNotice();
        this.heard = this.options.native ? (this.heard + heard).slice(0, MAX_NATIVE_TRANSCRIPT) : this.heard + heard;
        this.options.callbacks.onUserTranscript({ segmentId: `s${this.segment}`, text: this.heard, final: false });
        this.tools.transcriptChanged();
      } else if (this.options.native && content.interimInputTranscription?.text) {
        this.options.callbacks.onUserTranscript({ segmentId: `s${this.segment}`, text: (this.heard + content.interimInputTranscription.text).slice(0, MAX_NATIVE_TRANSCRIPT), final: false });
      }
    }
    if (this.options.native && this.nativeCallerEnded && (activity === "ACTIVITY_END" || content?.inputTranscription?.text || content?.interimInputTranscription?.text)) {
      const tail = this.heard + (content?.interimInputTranscription?.text ?? "");
      const delay = this.nativeCallerActive && !this.heard ? HEARD_WAIT_MS : INCOMPLETE_SPEECH.test(tail) ? 850 : HEARD_QUIET_MS;
      this.holdNativeCallerSpeech(delay);
    }
    const cancelled = message.toolCallCancellation?.ids ?? [];
    if (cancelled.length) this.cancelCalls(cancelled);
    const calls = message.toolCall?.functionCalls ?? [];
    if (calls.length) {
      this.clearActivityNotice();
      this.tools.receive(calls);
    }
    if (content) {
      const output = content.outputTranscription?.text;
      const prefix = output && !this.nativeRepeated && !this.nativeInterrupted && !content.interrupted
        ? this.narration.replayPrefix(this.said, output, !!(content.generationComplete || content.turnComplete), this.nativeTurnPlayedAudio) : undefined;
      if (prefix !== undefined) {
        this.nativeRepeated = true;
        this.said = prefix;
        this.audio?.flush();
      }
      const betweenPassages = this.narration.active && !this.narration.generating && !this.nativeUpdateTurn;
      const suppress = this.options.native &&
        (content.interrupted || this.nativeInterrupted || this.nativeRepeated || this.nativeRestoringNarration || betweenPassages);
      for (const pcm of suppress ? [] : audioParts(content, Boolean(this.options.native))) {
        this.clearActivityNotice();
        this.finishHeardUnlessHeld();
        this.turnDone = false;
        if (this.options.native) {
          this.nativeTurnOpen = true;
          this.narrationRequest = null;
          this.watchNarration();
        }
        if (this.audio?.play(pcm, this.narration.generating ? NARRATION_AUDIO_LEAD_SECONDS : undefined) === false && this.options.native) return this.failNativeAudio();
        if (this.audio) {
          this.nativeTurnPlayedAudio = true;
          if (this.workSpeech) this.workQueuedAudio = true;
        }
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
        if (this.workSpeech) this.workTranscript.observe(playback(this.audio), this.said);
        this.options.callbacks.onAgentResponseDelta({ segmentId: this.options.native ? `a${this.nativeOutput}` : `a${this.segment}`, text: this.said });
      }
      if (this.options.native && content.turnComplete && !content.interrupted && !this.nativeInterrupted) {
        if (this.nativeRepeated) {
          if (this.interruptNarration(false) < 0.1) this.narration.noteNoProgress();
          this.publishNativeSpeech();
          if (this.narration.stalled) this.noticeStalledNarration();
        } else {
          if (this.narration.generating && !this.narrationDone) this.narrationDone = { text: this.said, repeated: this.narration.isRepeated(this.said) };
          if (this.nativeTurnPlayedAudio && this.said.trim()) this.nativeCompletedSpeech.push(...this.transcriptSegments(this.said));
        }
      }
      if (content.interrupted || content.turnComplete) this.said = "";
      if (content.interrupted) {
        this.heardThisTurn = false;
        if (this.options.native) {
          this.finishWorkSpeech("interrupted");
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
        if (!this.nativeProviderBusy) {
          this.clearNativeUpdateTurn();
          if (!this.nativeInterrupted && !content.waitingForInput) this.callerReplyUntil = 0;
          if (!this.workQueuedAudio) this.finishWorkSpeech("silent");
          else if (this.audio?.idle() !== false) this.finishWorkSpeech("played");
        }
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
    if (this.options.native && content?.turnComplete && !this.tools.holding && !this.nativeCallerQuiet) this.heardThisTurn = false;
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
    if (!this.tools.holding && !this.nativeCallerQuiet) this.finishHeard();
  }

  private playbackIdle(): void {
    if (!this.turnDone) return;
    if (!this.nativeProviderBusy && !this.nativeTurnOpen) this.finishWorkSpeech("played");
    if (this.nativeCompletedSpeech.length) {
      if (this.nativePlayedSpeech.length + this.nativeCompletedSpeech.length > MAX_NATIVE_OUTBOX) return this.failNativeAudio();
      this.nativePlayedSpeech.push(...this.nativeCompletedSpeech.splice(0));
      this.publishNativeSpeech();
    }
    if (this.narrationDone) {
      const { text, repeated } = this.narrationDone;
      this.narrationDone = null;
      this.narrationTranscript.clear();
      this.clearNarrationTimers();
      if (this.narration.finishPassage(playback(this.audio).speech, text, repeated)) this.resetNativeRecovery();
      this.rememberNarration();
      if (this.narration.stalled) this.noticeStalledNarration();
    }
    if (this.speaking) {
      this.speaking = false;
      if (this.options.native && !this.nativeCallerActive) this.workQuietUntil = Date.now() + WORK_PLAYBACK_QUIET_MS;
      this.options.callbacks.onModeChange("listening");
    }
    this.flush();
    this.scheduleNarration();
  }

  private transcriptSegments(text: string): SpokenResponse[] {
    return splitPlayedTranscript(text, MAX_NATIVE_TRANSCRIPT).map((part) => ({ segmentId: `a${this.nativeOutput++}`, text: part }));
  }

  private cancelCalls(ids: string[]): void {
    if (this.narrationIntent?.id && ids.includes(this.narrationIntent.id)) {
      this.clearNarrationIntentTimer();
      this.narrationIntent = null;
    }
    this.tools.cancel(ids);
    if (this.options.native) this.outbox = this.outbox.filter(message => this.tools.canSend(message));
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

  private forgetCallsAfterHandle(fresh = false): void {
    this.tools.restoreHandle(fresh);
    this.outbox = this.outbox.map(message => this.tools.forKnownCall(message));
  }

  private sendAudio(pcm: ArrayBuffer): void {
    if (!this.ready || this.muted || this.ended) return;
    if (this.options.native) this.microphone.capture(pcm);
    else this.send(microphoneInput(pcm));
  }

  /** Sent now, or kept for the next connection and, for the bot's words, for when the agent stops speaking. */
  private post(message: Outgoing): void {
    if (this.ended) return;
    if (this.options.native && this.outbox.length >= MAX_NATIVE_OUTBOX) return this.failNativeAudio();
    this.outbox.push(this.tools.forKnownCall(message));
    this.flush();
  }

  private flush(): void {
    while (this.linked && this.socket?.readyState === 1 && this.outbox.length) {
      const first = this.outbox[0];
      const background = "workSpeech" in first || ("clientContent" in first && first.quietWork);
      const held = !("toolResponse" in first) &&
        (this.speaking || this.nativeCallerActive || this.nativeCallerQuiet || this.nativeProviderBusy || this.nativeUpdateTurn || this.nativeTurnOpen || this.narration.generating || this.wentAway && this.options.native ||
          background && (this.workSpeech || this.tools.busy || this.microphone.pending || this.waitForWorkBoundary()));
      const index = held ? (this.options.native ? this.outbox.findIndex((message) => "toolResponse" in message) : -1) : 0;
      if (index < 0) return;
      const message = this.outbox.splice(index, 1)[0]!;
      if ("toolResponse" in message) this.send({ toolResponse: message.toolResponse });
      else if ("workSpeech" in message) {
        this.workSpeech = message;
        this.workPlaybackStart = playback(this.audio).speech;
        this.workQueuedAudio = false;
        this.heardThisTurn = false;
        this.narrationRequest = null;
        this.nativeRestoringNarration = false;
        this.nativeTurnOpen = true;
        this.nativeUpdateTurn = setTimeout(() => {
          this.clearNativeUpdateTurn();
          if (!this.linked || this.nativeProviderBusy || this.speaking) return;
          this.nativeTurnOpen = false;
          this.finishWorkSpeech("silent");
          this.flush();
          this.scheduleNarration();
        }, GEMINI_ACTIVITY_STUCK_MS);
        const remaining = message.heard ? ` The caller interrupted after hearing: ${JSON.stringify(message.heard)}. Give only useful remaining information and do not repeat what was heard.` : "";
        this.send({ realtimeInput: { text: message.workSpeech + remaining } });
      }
      else {
        if (this.options.native && message.clientContent.turnComplete) {
          this.heardThisTurn = false;
          this.nativeRestoringNarration = false;
          this.nativeTurnOpen = true;
          this.narrationRequest = message.typedRequest ? { text: message.typedRequest, at: Date.now() } : null;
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
    this.nativeCallerEnded = false;
    const backchannel = this.nativeBackchannelCandidate && isListeningAcknowledgment(this.heard);
    this.nativeBackchannelCandidate = false;
    if (backchannel) {
      this.finishHeard();
      this.narrationRequest = null;
      this.heardThisTurn = false;
      this.narration.continueAfterAcknowledgment();
    }
    if (this.tools.holding) this.tools.release();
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

  private clearNativeSetup(): void {
    if (this.nativeSetup) clearTimeout(this.nativeSetup);
    this.nativeSetup = null;
  }

  private clearNativeTimers(): void {
    this.clearNativeSetup();
    this.clearNativeUpdateTurn();
    this.workSpeech = null;
    this.workTranscript.clear();
    if (this.workBoundary) clearTimeout(this.workBoundary);
    this.workBoundary = null;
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

  private waitForWorkBoundary(): boolean {
    const wait = Math.max(this.microphone.quietUntil, this.workQuietUntil, this.callerReplyUntil) - Date.now();
    if (this.workBoundary) clearTimeout(this.workBoundary);
    this.workBoundary = null;
    if (wait <= 0) return false;
    this.workBoundary = setTimeout(() => {
      this.workBoundary = null;
      this.flush();
      this.scheduleNarration();
    }, wait);
    return true;
  }

  private finishWorkSpeech(outcome: "played" | "silent" | "interrupted"): void {
    const update = this.workSpeech;
    if (!update) return;
    this.workSpeech = null;
    const position = playback(this.audio);
    const heard = this.workTranscript.take(position);
    if (outcome === "played") this.workQuietUntil = Date.now() + WORK_PLAYBACK_QUIET_MS;
    else if (this.outbox.length < MAX_NATIVE_OUTBOX) {
      if (outcome === "interrupted" && position.speech <= this.workPlaybackStart) this.outbox.unshift(update);
      else if (outcome === "interrupted" && heard && !update.heard) this.outbox.unshift({ ...update, heard: heard.slice(-950) });
      else if (outcome === "silent" && update.attempt === 0) this.outbox.unshift({ ...update, attempt: 1 });
    }
  }

  private failNativeAudio(reason = "connection_lost"): void {
    if (this.ended) return;
    this.ended = true;
    this.shut();
    this.options.callbacks.onDisconnect({ reason });
  }

  private send(message: unknown): boolean {
    if (this.ended || !this.linked || this.socket?.readyState !== 1) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      this.socket.close(4000);
      return false;
    }
  }

  private beginNativeCaller(fence = true): void {
    if (this.muted && fence) return;
    this.nativeRestoringNarration = false;
    if (!this.nativeCallerActive || this.nativeCallerEnded) this.nativeCallerSequence += 1;
    this.nativeCallerActive = true;
    this.nativeCallerEnded = false;
    this.callerReplyUntil = Date.now() + GEMINI_ACTIVITY_STUCK_MS;
    this.narrationRequest = null;
    if (!this.heard) this.heardThisTurn = false;
    this.nativeBackchannelCandidate ||= this.speaking || this.narration.active;
    const droppingNarration = this.narration.generating;
    const interruptingWork = Boolean(this.workSpeech);
    this.interruptNarration(true);
    if (this.speaking || (this.nativeTurnOpen && (droppingNarration || interruptingWork))) {
      this.finishWorkSpeech("interrupted");
      if ((fence || interruptingWork) && (this.nativeTurnOpen || !this.turnDone)) this.nativeInterrupted = true;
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
    const rendered = this.narrationTranscript.take(position);
    const heard = this.nativeRepeated ? confirmedNarrationPrefix(rendered, this.said) : rendered;
    const heardSeconds = this.narration.interrupt(position.speech, heard, awaitingCaller, this.nativeRepeated);
    if (heardSeconds > 0) {
      if (heard) this.nativePlayedSpeech.push(...this.transcriptSegments(heard));
      this.rememberNarration();
    }
    this.narrationDone = null;
    this.clearNarrationTimers();
    return heardSeconds;
  }

  private rememberNarration(): void {
    const checkpoint = this.narration.snapshot();
    if (checkpoint) this.options.callbacks.onNarrationCheckpoint?.(checkpoint);
  }

  private markNarrationTranscript(): void {
    const position = playback(this.audio);
    const heard = this.narrationTranscript.observe(position, this.said);
    const checkpoint = heard && this.narration.snapshot(position.speech, heard.slice(-1_800));
    if (checkpoint) this.options.callbacks.onNarrationCheckpoint?.(checkpoint);
  }

  private scheduleNarration(): void {
    if (!this.options.native || this.ended || !this.ready || !this.linked || this.nativeCallerActive || this.nativeCallerQuiet || this.nativeProviderBusy ||
        this.nativeUpdateTurn || this.nativeTurnOpen || this.speaking || this.audio?.idle() === false) return;
    if (this.wentAway) {
      this.rotateNativeSocket();
      return;
    }
    if (!this.narration.active || this.narration.generating || this.narrationBoundary || this.workBoundary) return;
    this.narrationBoundary = setTimeout(() => {
      this.narrationBoundary = null;
      if (!this.linked || this.ended || !this.narration.active || this.narration.generating || this.speaking ||
          this.nativeTurnOpen || this.nativeProviderBusy || this.nativeCallerActive || this.nativeCallerQuiet || this.nativeUpdateTurn || this.workBoundary || this.wentAway) return;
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
    const wait = goAwayDelay(goAway?.timeLeft);
    if (wait !== undefined) this.nativeGoAway = setTimeout(() => this.rotateNativeSocket(), wait);
  }

  private clearNativeGoAway(): void {
    if (this.nativeGoAway) clearTimeout(this.nativeGoAway);
    this.nativeGoAway = null;
  }

  private rotateNativeSocket(): void {
    const socket = this.socket;
    if (!socket || this.ended) return;
    detachSocket(socket);
    this.socket = null;
    this.linked = false;
    socket.close(1000);
    this.lost(true);
  }
}
