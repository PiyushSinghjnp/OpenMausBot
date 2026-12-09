// A Fish Audio or Gemini Live call: the provider's session holds the microphone and the agent's audio; the harness hears
// the call only through what this relays to POST /api/live/relay, and the bot's replies come back the same way.
import type { AgentSessionCallbacks } from "@fishaudio/agent-client";
import type { LiveFishRelayCommand, LiveFishRelayEvent, LiveFishSessionToken, LiveNarrationCheckpoint } from "../../shared/wire";
import { LIVE_VOICE_CONTEXT_PREFIX, LIVE_VOICE_HISTORY_TOOL, LIVE_VOICE_STATUS_TOOL, LIVE_VOICE_MEMORY_TOOL, LIVE_VOICE_CANCEL_TOOL, LIVE_VOICE_REVISE_TOOL, LIVE_VOICE_PAUSE_TOOL, LIVE_VOICE_RESUME_TOOL } from "../../shared/live-call";

/** The client tool the Fish agent calls to delegate; set up on the agent as a client tool with `expects_response`. */
export const FISH_DELEGATE_TOOL = "delegate";
export const FISH_UPDATE_PREFIX = "[OpenMausBot]";
/** How long a delegate call waits for the harness's first word on it; later words arrive as updates. */
export const DELEGATE_ANSWER_MS = 8_000;
const CLIENT_TOOL_TIMEOUT_MS = 12_000;
const MAX_EVENTS_PER_POST = 20;
const MAX_TEXT = 2_000;
const RETRY_MS = 1_000;
const MAX_POLL_FAILURES = 5;
const MAX_NATIVE_OUTBOX = 120;
const NATIVE_SPEECH_REPORT_MS = 15_000;
/** Words for the agent wait while the person is mid-sentence, but no longer than this if no end of it is heard. */
export const HOLD_WHILE_HEARD_MS = 8_000;

/** The part of `@fishaudio/agent-client` 1.x `AgentSession` a call uses. */
export interface FishAgentSession {
  sendUserMessage(text: string, options?: { audio?: boolean }): void;
  sendWorkUpdate?(text: string, speak: boolean): void;
  setMicMuted(muted: boolean): Promise<void>;
  end(): Promise<void>;
}

/** What a relayed call's client gets from the harness: the provider's session and the relay's token. */
export type RelaySession = { session_id: string };

export interface FishSessionOptions<S extends RelaySession = LiveFishSessionToken> {
  sessionToken: S;
  /** The session only hears: what the agent says is neither played nor reported, and its tool calls are not run. */
  earsOnly?: boolean;
  native?: boolean;
  narrationCheckpoint?: LiveNarrationCheckpoint;
  narrationLastId?: number;
  signal?: AbortSignal;
  takeMicrophone?: () => MediaStream;
  renew?: () => Promise<S>;
  clientTools: Record<string, (params: Record<string, unknown>, context: { callId: string }) => Promise<unknown>>;
  clientToolTimeoutMs: number;
  callbacks: {
    onConnect(event: { sessionId: string }): void;
    onDisconnect(event: { reason: string }): void;
    onModeChange(mode: string): void;
    onUserTranscript(event: { segmentId: string; text: string; final: boolean }): void;
    onAgentResponseDelta(event: { segmentId: string; text: string }): void;
    onAgentAudioChunk?(): void;
    onAgentResponseFinal?(event: { segmentId: string; text: string }): void;
    onNarrationCheckpoint?(checkpoint: LiveNarrationCheckpoint): void;
    onNotice?(text: string | null): void;
    onError(error: { code?: string }): void;
  };
}

export type FishSessionStarter<S extends RelaySession = LiveFishSessionToken> = (options: FishSessionOptions<S>) => Promise<FishAgentSession>;

/** Loaded on the first Fish call only. */
export const startFishAgentSession: FishSessionStarter = async ({ callbacks, ...options }) => {
  const { AgentSession } = await import("@fishaudio/agent-client");
  return AgentSession.start({ ...options, callbacks: fishCallbacks(callbacks) });
};

/** `@fishaudio/agent-client` 1.0.0 rejects the whole session on a callback key that is not one of its events. */
export function fishCallbacks(callbacks: FishSessionOptions["callbacks"]): Partial<AgentSessionCallbacks> {
  return {
    onConnect: callbacks.onConnect,
    onDisconnect: callbacks.onDisconnect,
    onModeChange: callbacks.onModeChange,
    onUserTranscript: callbacks.onUserTranscript,
    onAgentResponseDelta: callbacks.onAgentResponseDelta,
    onError: callbacks.onError,
  };
}

export function isFishMicDenied(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "mic_permission_denied";
}

export interface FishCallHooks {
  request<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T>;
  connected(): void;
  /** What the person is saying, for the caption. */
  heard(text: string): void;
  /** What the agent is saying, for the caption. */
  said(text: string): void;
  /** Live call notice shown while the call is active, or null to clear it. */
  notice?(text: string | null): void;
  /** The provider ended the session. */
  ended(reason: string): void;
  /** On a verbatim call: says the harness's words exactly as written. */
  speak?(text: string): void;
  /** On a verbatim call: the person started or finished saying something. */
  hearing?(on: boolean): void;
  now(): number;
}

type RelayAnswer = { commands: LiveFishRelayCommand[]; closed: boolean; first?: number };

export class FishCall<S extends RelaySession = LiveFishSessionToken> {
  private readonly transport: { session: S; relayToken: string; verbatim?: true; native?: true; narrationLastId?: number; narrationCheckpoint?: LiveNarrationCheckpoint };
  private readonly hooks: FishCallHooks;
  private readonly starter: FishSessionStarter<S>;
  private readonly lifetime = new AbortController();
  private readonly startedAt: number;
  private session: FishAgentSession | null = null;
  private closed = false;
  private outbox: LiveFishRelayEvent[] = [];
  /** How many events the relay has taken; a retried batch carries its first one's number, so none is applied twice. */
  private delivered = 0;
  private received = 0;
  private latestSegment: string | undefined;
  private flushing: Promise<void> | null = null;
  private readonly segmentStarts = new Map<string, number>();
  private speakingSince: number | null = null;
  private readonly waiting = new Map<string, (content: string | null) => void>();
  private utterances = 0;
  private voiceToolSequence = 0;
  /** Spoken words for the agent held while the person is talking, so it does not answer over them. */
  private held: string[] = [];
  private holdTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(transport: FishCall<S>["transport"], hooks: FishCallHooks, starter: FishSessionStarter<S>) {
    this.transport = transport;
    this.hooks = hooks;
    this.starter = starter;
    this.startedAt = hooks.now();
  }

  private readonly onPageHide = () => {
    if (this.closed) return;
    this.close();
    this.hooks.ended("client_left");
  };

  /** Joins the session; rejects as the starter does, e.g. with code `mic_permission_denied` or a NotAllowedError. */
  async start(): Promise<void> {
    if (this.transport.native && typeof window !== "undefined") window.addEventListener("pagehide", this.onPageHide);
    const session = await this.starter({
      sessionToken: this.transport.session,
      ...(this.transport.verbatim ? { earsOnly: true } : {}),
      ...(this.transport.native ? { native: true, signal: this.lifetime.signal, renew: () => this.renew(),
        narrationCheckpoint: this.transport.narrationCheckpoint, narrationLastId: this.transport.narrationLastId } : {}),
      clientTools: {
        [FISH_DELEGATE_TOOL]: (_params, context) => this.delegate(context.callId),
        ...(this.transport.native ? {
          [LIVE_VOICE_STATUS_TOOL]: (params: Record<string, unknown>, context: { callId: string }) => this.voiceQuery(context.callId, "status", params),
          [LIVE_VOICE_CANCEL_TOOL]: (params: Record<string, unknown>, context: { callId: string }) => this.voiceQuery(context.callId, "cancel", params),
          [LIVE_VOICE_REVISE_TOOL]: (params: Record<string, unknown>, context: { callId: string }) => this.voiceQuery(context.callId, "revise", params),
          [LIVE_VOICE_PAUSE_TOOL]: (params: Record<string, unknown>, context: { callId: string }) => this.voiceQuery(context.callId, "pause", params),
          [LIVE_VOICE_RESUME_TOOL]: (params: Record<string, unknown>, context: { callId: string }) => this.voiceQuery(context.callId, "resume", params),
          [LIVE_VOICE_MEMORY_TOOL]: (params: Record<string, unknown>, context: { callId: string }) => this.voiceQuery(context.callId, "recall", params),
          [LIVE_VOICE_HISTORY_TOOL]: (_params: Record<string, unknown>, context: { callId: string }) => this.voiceQuery(context.callId, "recent"),
        } : {}),
      },
      clientToolTimeoutMs: CLIENT_TOOL_TIMEOUT_MS,
      callbacks: {
        onConnect: () => {
          this.relay({ type: "connected" });
          this.hooks.connected();
        },
        onDisconnect: ({ reason }) => {
          if (this.closed) return;
          this.relay({ type: "ended", reason: /^[a-z_]{0,40}$/.test(reason) ? reason : "" });
          this.hooks.ended(reason);
        },
        onModeChange: (mode) => this.onMode(mode),
        onUserTranscript: (event) => this.onTranscript(event),
        onAgentResponseDelta: (event) => this.hooks.said(event.text),
        ...(this.transport.native ? {
          onAgentAudioChunk: () => this.onAgentAudioChunk(),
          onNarrationCheckpoint: (checkpoint: LiveNarrationCheckpoint) => this.relay({ type: "narrationCheckpoint", checkpoint }),
          onAgentResponseFinal: ({ segmentId, text }: { segmentId: string; text: string }) =>
            this.relay({ type: "voiceOutput", segmentId, text: text.slice(0, MAX_TEXT) }),
        } : {}),
        onNotice: (text) => this.hooks.notice?.(text),
        onError: (error) => this.relay({ type: "error", code: /^[\w.-]{1,40}$/.test(error.code ?? "") ? error.code! : "error" }),
      },
    }).catch((error: unknown) => {
      if (this.transport.native) this.close();
      throw error;
    });
    if (this.closed) {
      void session.end().catch(() => undefined);
      return;
    }
    this.session = session;
    void this.pollLoop();
  }

  /** On a verbatim call, the read-aloud voice started or stopped: the harness keeps what it hears then apart, as on any call. */
  voiceSpeaking(on: boolean): void {
    this.onMode(on ? "speaking" : "listening");
  }

  setMuted(muted: boolean): void {
    void this.session?.setMicMuted(muted).catch(() => undefined);
  }

  /** Ends the provider's session and stops relaying. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.transport.native && typeof window !== "undefined") window.removeEventListener("pagehide", this.onPageHide);
    this.lifetime.abort();
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.held = [];
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
    const session = this.session;
    this.session = null;
    void session?.end().catch(() => undefined);
  }

  private now(): number {
    return Math.max(0, this.hooks.now() - this.startedAt);
  }

  private onTranscript(event: { segmentId: string; text: string; final: boolean }): void {
    const verbatim = Boolean(this.transport.verbatim);
    // First, so the read-aloud voice this stops has its turn closed before these words start: they are not its echo.
    if (verbatim && !event.final && event.text.trim()) this.hooks.hearing?.(true);
    if (!this.segmentStarts.has(event.segmentId)) this.segmentStarts.set(event.segmentId, this.now());
    this.hooks.heard(event.text);
    if (!event.final) {
      if (!verbatim && event.text.trim()) this.holdTimer ??= setTimeout(() => this.releaseHeld(), HOLD_WHILE_HEARD_MS);
      return;
    }
    if (!verbatim) this.releaseHeld();
    const startMs = this.segmentStarts.get(event.segmentId)!;
    this.segmentStarts.delete(event.segmentId);
    const text = event.text.trim().slice(0, MAX_TEXT);
    if (text) {
      if (this.transport.native) this.latestSegment = event.segmentId;
      this.relay({ type: "heard", text, startMs, endMs: Math.max(startMs, this.now()), ...(this.transport.native ? { segmentId: event.segmentId } : {}) });
    }
    // Every finished utterance of a verbatim call is a request: nothing waits for the agent to choose to delegate it.
    if (verbatim && text) this.relay({ type: "delegate", id: `utterance-${++this.utterances}`, atMs: this.now() });
    if (verbatim) this.hooks.hearing?.(false);
  }

  private onMode(mode: string): void {
    if (mode === "speaking") {
      if (this.speakingSince === null) {
        this.speakingSince = this.now();
        if (this.transport.native) this.reportSpeech(this.speakingSince);
      }
      return;
    }
    this.reportSpeech(this.now());
    this.speakingSince = null;
  }

  private onAgentAudioChunk(): void {
    const now = this.now();
    if (this.speakingSince !== null && now - this.speakingSince >= NATIVE_SPEECH_REPORT_MS) this.reportSpeech(now);
  }

  private reportSpeech(endMs: number): void {
    if (this.speakingSince === null) return;
    this.relay({ type: "spoke", startMs: this.speakingSince, endMs });
    this.speakingSince = endMs;
  }

  /** The harness reads the request from what it heard, never from the agent's arguments. */
  private delegate(callId: string): Promise<unknown> {
    if (this.transport.native) {
      return this.requestVoiceReceipt({ type: "delegate", id: callId, atMs: this.now(), segmentId: this.latestSegment });
    }
    const id = callId.replace(/[^\w.:-]/g, "").slice(0, 120) || `d${this.hooks.now()}`;
    const receipt = this.waitForReceipt(id);
    this.relay({ type: "delegate", id, atMs: this.now() });
    return receipt.then((content) => content ?? "I am working on it; the result will follow as an update.");
  }

  private voiceQuery(id: string, query: Extract<LiveFishRelayEvent, { type: "voiceQuery" }>["query"], params?: Record<string, unknown>): Promise<unknown> {
    const identifier = (value: unknown) => typeof value === "string" && /^[\w.:-]{1,80}$/.test(value) ? value : undefined;
    const taskId = identifier(params?.taskId), workerId = identifier(params?.workerId);
    const terms = typeof params?.terms === "string" ? params.terms.trim().slice(0, 160) : undefined;
    return this.requestVoiceReceipt({ type: "voiceQuery", id, query, ...(taskId ? { taskId } : {}), ...(workerId ? { workerId } : {}),
      ...(terms && terms.length >= 3 ? { terms } : {}), ...(query !== "status" && query !== "recent" ? { segmentId: this.latestSegment } : {}) });
  }

  private async requestVoiceReceipt(event: Extract<LiveFishRelayEvent, { type: "delegate" | "voiceQuery" }>): Promise<string> {
    if (this.closed || !/^[\w.:-]{1,120}$/.test(event.id)) return "This call request could not be submitted.";
    const id = `voice-tool-${this.voiceToolSequence++}`;
    const receipt = this.waitForReceipt(id);
    this.relay({ ...event, id });
    return await receipt ?? "The harness did not confirm acceptance. Check chat or ask for task status before retrying.";
  }

  private waitForReceipt(id: string): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiting.get(id) === done) this.waiting.delete(id);
        resolve(null);
      }, DELEGATE_ANSWER_MS);
      const done = (content: string | null) => {
        clearTimeout(timer);
        resolve(content);
      };
      this.waiting.set(id, done);
    });
  }

  private relay(event: LiveFishRelayEvent): void {
    if (this.closed) return;
    if (this.transport.native && this.outbox.length >= MAX_NATIVE_OUTBOX) {
      this.close();
      this.hooks.ended("relay_unavailable");
      return;
    }
    this.outbox.push(event);
    this.flushing ??= this.flush().finally(() => {
      this.flushing = null;
    });
  }

  private async flush(): Promise<void> {
    await Promise.resolve();
    while (this.outbox.length && !this.closed) {
      const events = this.outbox.slice(0, MAX_EVENTS_PER_POST);
      try {
        const answer = await this.post({ events, from: this.delivered });
        this.delivered += events.length;
        this.outbox.splice(0, events.length);
        this.apply(answer);
      } catch {
        if (this.closed) return;
        await this.waitToRetry(RETRY_MS);
      }
    }
  }

  private async pollLoop(): Promise<void> {
    let failures = 0;
    while (!this.closed) {
      try {
        const answer = await this.post({ wait: true });
        failures = 0;
        this.apply(answer);
        if (answer.closed) return;
      } catch {
        if (this.closed) return;
        // Unreachable, the harness can neither answer nor end the call, so it is not left running on Fish.
        if (++failures >= MAX_POLL_FAILURES) {
          this.close();
          this.hooks.ended("relay_unavailable");
          return;
        }
        await this.waitToRetry(RETRY_MS * failures);
      }
    }
  }

  private waitToRetry(delay: number): Promise<void> {
    const { signal } = this.lifetime;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, delay);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private post(body: { events?: LiveFishRelayEvent[]; from?: number; wait?: boolean }): Promise<RelayAnswer> {
    return this.hooks.request<RelayAnswer>("/api/live/relay", {
      method: "POST",
      ...(this.transport.native ? { signal: this.lifetime.signal } : {}),
      body: JSON.stringify({ sessionId: this.transport.session.session_id, token: this.transport.relayToken, ...body,
        ...(this.transport.native ? { ack: this.received } : {}) }),
      timeoutMs: 25_000,
    });
  }

  private apply(answer: RelayAnswer): void {
    const commands = answer.commands ?? [];
    const first = answer.first;
    const start = first === undefined ? 0 : Math.max(0, this.received - first);
    if (first !== undefined && first > this.received) return;
    for (const command of commands.slice(start)) {
      if (this.closed) return;
      if (first !== undefined) this.received += 1;
      if (command.type === "close") {
        this.close();
        return;
      }
      if (this.transport.verbatim) {
        if (command.kind === "speech") this.hooks.speak?.(command.content);
        continue;
      }
      const waiter = command.delegationId ? this.waiting.get(command.delegationId) : undefined;
      if (waiter && (!this.transport.native || command.kind === "receipt")) {
        this.waiting.delete(command.delegationId!);
        waiter(command.content);
        continue;
      }
      if (this.transport.native) {
        if (command.kind !== "receipt") this.session?.sendWorkUpdate?.(`${LIVE_VOICE_CONTEXT_PREFIX} ${command.content}`, command.kind !== "thinking");
        continue;
      }
      // A status note is for the agent to know, not to read out.
      if (command.kind === "thinking") this.session?.sendUserMessage(`${FISH_UPDATE_PREFIX} ${command.content}`, { audio: false });
      else if (this.holdTimer) this.held.push(command.content);
      else this.session?.sendUserMessage(`${FISH_UPDATE_PREFIX} ${command.content}`, { audio: true });
    }
  }

  private async renew(): Promise<S> {
    const result = await this.hooks.request<{ session: S }>("/api/live/relay", {
      method: "POST", signal: this.lifetime.signal, timeoutMs: 25_000,
      body: JSON.stringify({ sessionId: this.transport.session.session_id, token: this.transport.relayToken, renew: true }),
    });
    return result.session;
  }

  private releaseHeld(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    for (const content of this.held.splice(0)) this.session?.sendUserMessage(`${FISH_UPDATE_PREFIX} ${content}`, { audio: true });
  }
}
