// Nothing said on the call is logged; the summary line has counters only.
import { randomUUID } from "node:crypto";
import { spokenConsent } from "../shared/call-consent.ts";
import { LIVE_COPY, liveCardKind, liveStepLabel } from "../shared/live-approval.ts";
import { botCallVoice, clampAppend, commentaryChunks, geminiLiveVoice, LIVE_TYPED_CONTEXT, LiveTranscript, NATIVE_GEMINI_MODEL, SpokenLines } from "../shared/live-call.ts";
import { signInWaits } from "../shared/sign-in-request.ts";
import type { LiveCallRecord, LiveCallState, LiveClient, LiveEndReason, LiveGeminiSession } from "../shared/wire.ts";
import { FISH_AGENT_VOICE } from "./live-fish.ts";
import { cardPrompt, setupPrompt, VERBATIM_COPY } from "./live-call-copy.ts";
import { closeOrphanSession } from "./live-call-parts.ts";
import { LIVE_NEEDS_KEY, liveAuthHeaders, liveCallSummaryLine, liveProviderName, LiveSessionError, liveVoice, spokenHangUp, type LiveEndpoint } from "./live-call.ts";
import { LIVE_CODEX_REFUSAL, LIVE_CUSTOM_REFUSAL } from "./live-access.ts";
import { redactSecretsInText, scrubHeldSecrets } from "./redact.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { Message, StoreChange } from "./store.ts";
import { spokenExecutionOutcome } from "./live-execution-receipts.ts";
import { narrationCheckpointSchema } from "./live-narration-checkpoints.ts";

import { NativeLiveCall, rememberNativeId } from "./live-call-native.ts";
import { GOODBYE_MS, LiveCallBusyError, LiveCallSignedOutError, relayedProvider, LIVE_FISH_NEEDS_APP, LIVE_GEMINI_NEEDS_APP, LIVE_ELEVENLABS_NEEDS_APP, type AppendKind, type Call, type LiveCallDeps, type LiveCallStarted, type LiveRelayClient, type LiveRespondResult, type LiveSessionAnswer, type LiveSocket, type Started, type Timer } from "./live-call-state.ts";

export { GOODBYE_MS, LiveCallBusyError, LiveCallSignedOutError, relayedProvider, LIVE_FISH_NEEDS_APP, LIVE_GEMINI_NEEDS_APP, LIVE_ELEVENLABS_NEEDS_APP, type LiveActivity, type LiveCallDeps, type LiveCallStarted, type LiveRelayClient, type LiveRespondResult, type LiveSendResult, type LiveSessionAnswer, type LiveSocket } from "./live-call-state.ts";

export const DELEGATION_SETTLE_MS = 700;
export const CONSENT_SETTLE_MS = 1_200;
export const PROGRESS_INTERVAL_MS = 4_000;
export const ATTACH_TIMEOUT_MS = 10_000;
/** Fish's client asks for the microphone only after the session exists, so its first report can wait on a permission prompt. */
export const FISH_ATTACH_TIMEOUT_MS = 25_000;
export const CLOSE_TIMEOUT_MS = 5_000;
export const IDLE_CHECK_MS = 15_000;
export const STATUS_INTERVAL_MS = 30_000;
const SOCKET_OPEN = 1;
const MAX_ERRORS = 5;
const MAX_REVOKED_DEVICES = 200;
export const GEMINI_RENEW_INTERVAL_MS = 10_000;
/** GPT-Live's own delegation of a spoken yes/no may land this far past the decision on the session timeline. */
const DECISION_ECHO_MS = 3_000;

// Node's WebSocket (undici) accepts headers in its second argument.
export const openLiveSocket: LiveCallDeps["openSocket"] = (url, key, endpoint) =>
  new WebSocket(url, { headers: liveAuthHeaders(endpoint.provider, key) } as unknown as string[]) as unknown as LiveSocket;

/** A line that hands this conversation's own work back to it: a teammate's answer passed back from their inbox, or a wait's follow-up. */
const handsBack = (line: Message): boolean => Boolean((line.peerAsk && line.relay && line.relay.kind !== "told") || (line.automated && line.waitId));

const CLOSE_REASONS: Record<string, LiveEndReason> = {
  expired: "expired",
  content: "content",
  remote_hangup: "remote-hangup",
  connection_lost: "connection-lost",
};

export class LiveCallController {
  private readonly deps: LiveCallDeps;
  private readonly native: NativeLiveCall;
  private call: Call | null = null;
  private readonly revokedDevices = new Set<string>();

  constructor(deps: LiveCallDeps) {
    this.deps = deps;
    this.native = new NativeLiveCall(deps, {
      current: () => this.call,
      append: (call, kind, text, id) => this.append(call, kind, text, id),
      command: (call, event) => this.command(call, event),
      later: (call, fn, ms) => this.later(call, fn, ms),
      hangUp: (call, reason) => this.hangUp(call, reason),
      endSignedOut: (call) => this.endSignedOut(call, null),
      forgetUnqueued: (call) => this.forgetUnqueued(call),
      touch: (call) => this.touch(call),
      now: () => this.now(),
    });
  }

  current(): LiveCallState | null {
    return this.call && this.call.state.status !== "ended" ? { ...this.call.state } : null;
  }

  workerUpdate(threadId: string, botId: string, workerId: string, update: (auth: RequestAuth) => string | undefined): void {
    const call = this.call;
    if (!call?.native || call.state.status !== "live" || call.state.threadId !== threadId || call.state.botId !== botId ||
        call.goodbye || this.deps.signedIn?.(call.auth) === false) return;
    if (call.native.reportedWorkers.has(workerId)) return;
    const text = update(call.auth);
    if (!text) return;
    rememberNativeId(call.native.reportedWorkers, workerId);
    this.append(call, "commentary", text, null);
  }

  runtimeChanged(threadId: string): void {
    const call = this.call;
    if (call?.native && call.state.threadId === threadId) this.soon(call, () => this.native.reconcileNativeWork(call));
  }

  relayAuthorized(sessionId: string, auth: RequestAuth, device?: string): boolean {
    const call = this.call;
    return Boolean(call && call.sessionId === sessionId && (!call.native || this.ownsCall(call, auth, device)));
  }

  endAuthorized(callId: string, auth: RequestAuth, device?: string): boolean {
    const call = this.call;
    return Boolean(call && call.state.callId === callId && (!call.native || this.ownsCall(call, auth, device)));
  }

  private ownsCall(call: Call, auth: RequestAuth, device?: string): boolean {
    if (call.state.status === "ended" || call.device !== (device ?? null)) return false;
    if (this.deps.signedIn?.(call.auth) === false) return false;
    return auth.kind === "session" ? call.auth.kind === "session" && auth.session.id === call.auth.session.id
      : call.auth.kind === "loopback" && auth.trust === call.auth.trust;
  }

  codexRefusal(auth: RequestAuth, client: LiveClient = "desktop"): string | null {
    return this.deps.codexRefusal ? this.deps.codexRefusal(auth, client) : LIVE_CODEX_REFUSAL;
  }

  async renewGemini(sessionId: string): Promise<LiveGeminiSession | null> {
    const call = this.call;
    const native = call?.native;
    if (!call || !native || native.renewing || call.sessionId !== sessionId || call.state.status !== "live" ||
        this.deps.signedIn?.(call.auth) === false || this.now() < native.nextRenewalAt || !this.deps.renewGemini) return null;
    native.renewing = true;
    native.nextRenewalAt = this.now() + GEMINI_RENEW_INTERVAL_MS;
    try {
      const session = await this.deps.renewGemini({ key: call.key, endpoint: call.endpoint, ...call.state });
      if (this.call !== call || call.state.status !== "live" || this.deps.signedIn?.(call.auth) === false) return null;
      return { ...session, session_id: sessionId };
    } finally {
      native.renewing = false;
    }
  }

  async start(input: { auth: RequestAuth; device?: string; botId: string; botName: string; threadId: string; client: LiveClient; sdp?: string; relays?: readonly LiveRelayClient[]; verbatim?: boolean; nativeGemini?: boolean }): Promise<LiveCallStarted> {
    const settings = this.deps.settings(input.botId);
    if (settings.provider === "codex" || settings.endpoint?.provider === "codex") {
      const refusal = this.codexRefusal(input.auth, input.client);
      if (refusal) throw new LiveSessionError(refusal, 403);
    }
    // First: someone refused here is not told about a running call, or sent to set Azure or a relayed service up.
    // The chosen relayed service comes before a key's endpoint, so its refusal and its mismatch check apply.
    const relayedChoice = relayedProvider(settings.provider);
    // A custom endpoint is held to Azure's limit (LIVE_DATA_CHANNEL), with its own words.
    const limited = settings.provider === "azure" || settings.endpoint?.provider === "azure" ? "azure"
      : settings.provider === "custom" || settings.endpoint?.provider === "custom" ? "custom"
      : relayedChoice ?? relayedProvider(settings.endpoint?.provider);
    if (limited) {
      const refusal = limited === "azure" ? this.deps.azureRefusal(input.auth) : limited === "custom" ? this.deps.azureRefusal(input.auth) && LIVE_CUSTOM_REFUSAL
        : limited === "fish" ? this.deps.fishRefusal(input.auth)
        : limited === "gemini" ? this.deps.geminiRefusal(input.auth) : this.deps.elevenlabsRefusal(input.auth);
      if (refusal) {
        this.deps.log(`[live] call refused bot=${input.botId} client=${input.client} provider=${limited}`);
        throw new LiveSessionError(refusal, 403);
      }
    }
    const relayed = limited === "azure" || limited === "custom" ? null : limited;
    // A phone app runs a relayed session only when it says it can (`relays`); older phones are sent to the desktop app.
    if (relayed && (input.client === "ios" || input.client === "android") && !(relayed === "gemini" && input.relays?.includes("gemini"))) throw new LiveSessionError(relayed === "fish" ? LIVE_FISH_NEEDS_APP : relayed === "gemini" ? LIVE_GEMINI_NEEDS_APP : LIVE_ELEVENLABS_NEEDS_APP, 400);
    if (!relayed && !input.sdp) throw new LiveSessionError("The call request was not valid.", 400);
    if (this.call && this.call.state.status !== "ended") throw new LiveCallBusyError({ ...this.call.state });
    if (input.device && this.revokedDevices.has(input.device)) throw new LiveCallSignedOutError();
    const key = settings.key.trim();
    const endpoint = settings.endpoint;
    if (settings.setupProblem || !endpoint || (!key && endpoint.provider !== "codex")) throw new LiveSessionError(settings.setupProblem || LIVE_NEEDS_KEY, 409);
    if (relayed !== relayedProvider(endpoint.provider)) throw new LiveSessionError(settings.setupProblem || LIVE_NEEDS_KEY, 409);
    const botVoice = this.deps.botVoice?.(input.botId);
    const voice = endpoint.provider === "codex" ? "juniper" : relayed === "gemini" ? geminiLiveVoice(botCallVoice(botVoice, settings.geminiVoice, true))
      : relayed ? FISH_AGENT_VOICE : liveVoice(botCallVoice(botVoice, settings.voice, false));
    const verbatim = Boolean(input.verbatim && settings.verbatim && endpoint.provider === "gemini" && (input.client === "desktop" || input.client === "web"));
    const call = this.newCall(input, key, endpoint, voice, verbatim);
    const nativeGemini = Boolean(input.nativeGemini && !verbatim && endpoint.provider === "gemini" && endpoint.model === NATIVE_GEMINI_MODEL &&
      (input.client === "desktop" || input.client === "web"));
    if (nativeGemini) call.native = {
      segments: new Map(), seenOutput: new Set(), lastInput: -1, lastOutput: -1,
      toolCalls: new Set(), lastTool: -1, work: new Map(), reportedWorkers: new Set(), renewing: false, nextRenewalAt: -Infinity,
    };
    // Taken before the first await: a second start in the same tick is refused.
    this.call = call;
    let session: LiveSessionAnswer;
    try {
      session = await this.deps.createSession({ key, endpoint, sdp: relayed ? "" : input.sdp ?? "", botId: input.botId, threadId: input.threadId, voice,
        ...(endpoint.provider === "openai" && settings.standby ? { standby: true, standbyIdleSeconds: settings.standbyIdleSeconds } : {}), ...(verbatim ? { verbatim } : {}),
        ...(nativeGemini ? { nativeGemini } : {}) });
    } catch (error) {
      if (this.call === call) this.call = null;
      this.deps.log(`[live] call failed bot=${input.botId} client=${input.client} status=${error instanceof LiveSessionError ? error.status : "error"}`);
      throw error;
    }
    const socket = "socket" in session ? session.socket : undefined;
    if (this.call !== call) {
      if (socket) socket.close();
      else closeOrphanSession(this.deps, session.sessionId, key, endpoint, ATTACH_TIMEOUT_MS);
      throw new LiveSessionError("The call was cancelled.", 503);
    }
    try {
      call.sessionId = session.sessionId;
      call.state.startedAt = this.now();
      call.lastActivityAt = this.now();
      call.lastActivity = this.deps.activity(input.botId, input.threadId);
      if (call.lastActivity === "working") this.beginWork(call);
      call.unsubscribe = this.deps.store.onChange((change) => this.onStoreChange(call, change));
      this.deps.log(`[live] call started bot=${input.botId} voice=${voice} client=${input.client}${verbatim ? " verbatim" : ""}`);
      this.emit(call);
      // Set before attach: a sideband that fails at once runs finish, which clears this interval.
      call.idleTimer = setInterval(() => this.guarded(call, () => this.checkIdle(call)), IDLE_CHECK_MS);
      call.idleTimer.unref?.();
      this.attach(call, socket);
    } catch (error) {
      const sidebandOpened = call.socket !== null;
      this.finish(call, "error", "The call could not start.");
      if (!sidebandOpened) {
        if (socket) socket.close();
        else closeOrphanSession(this.deps, session.sessionId, key, endpoint, ATTACH_TIMEOUT_MS);
      }
      throw error;
    }
    const state = { ...call.state };
    if ("fish" in session) return { call: state, fish: session.fish };
    if ("gemini" in session) {
      const checkpoint = call.native ? this.deps.narrationCheckpoints?.read(this.native.narrationScope(call)) : undefined;
      return { call: state, gemini: { ...session.gemini, ...(checkpoint ? { narrationCheckpoint: checkpoint } : {}) } };
    }
    if ("elevenlabs" in session) return { call: state, elevenlabs: session.elevenlabs };
    return { call: state, sdp: session.sdp };
  }

  async end(callId: string): Promise<LiveCallState | null> {
    const call = this.call;
    if (!call || call.state.callId !== callId || call.state.status === "ended") return null;
    await this.hangUp(call, "hung-up");
    return { ...call.state };
  }

  async shutdown(): Promise<void> {
    const call = this.call;
    if (!call || call.state.status === "ended") return;
    this.command(call, { type: "session.close" });
    this.finish(call, "shutdown");
  }

  deviceRevoked(deviceId: string): LiveCallState | null {
    this.revokedDevices.add(deviceId);
    if (this.revokedDevices.size > MAX_REVOKED_DEVICES) this.revokedDevices.delete(this.revokedDevices.values().next().value!);
    const call = this.call;
    if (!call || call.device !== deviceId) return null;
    return this.endSignedOut(call, null, LIVE_COPY.unpaired) ? { ...call.state } : null;
  }

  sessionRevoked(sessionId: string): LiveCallState | null {
    const call = this.call;
    if (!call || call.auth.kind !== "session" || call.auth.session.id !== sessionId) return null;
    return this.endSignedOut(call, null) ? { ...call.state } : null;
  }


  private newCall(input: { auth: RequestAuth; device?: string; botId: string; botName: string; threadId: string; client: LiveClient }, key: string, endpoint: LiveEndpoint, voice: string, verbatim: boolean): Call {
    return {
      state: { callId: randomUUID(), botId: input.botId, threadId: input.threadId, client: input.client, voice, startedAt: this.now(), status: "connecting" },
      auth: input.auth,
      device: input.device ?? null,
      personKey: this.deps.personKey?.(input.auth),
      botName: input.botName,
      key,
      endpoint,
      sessionId: "",
      socket: null,
      attached: false,
      verbatim,
      native: null,
      transcript: new LiveTranscript(),
      spoken: new SpokenLines((text) => scrubHeldSecrets(text, input.botId)),
      heardThroughMs: 0,
      lastDecision: null,
      eventCounter: 0,
      activeDelegation: null,
      lastProgressAt: 0,
      lastActivityAt: this.now(),
      lastActivity: "idle",
      workStartedAt: null,
      workSteps: 0,
      lastStep: null,
      lastStepAt: 0,
      lastStatusAt: 0,
      approval: null,
      question: null,
      waitingCards: [],
      announced: new Set(),
      pendingCall: new Set(),
      claimNextTerminal: false,
      queuedIds: new Set(),
      typedTexts: new Map(),
      batches: new Map(),
      drainBatch: null,
      spokenAnswers: new Set(),
      started: new Map(),
      returned: false,
      pendingEnd: null,
      goodbye: false,
      timers: new Set(),
      consentTimer: null,
      idleTimer: null,
      unsubscribe: null,
      closeWaiters: [],
      stats: { delegations: 0, sentToBot: 0, answers: 0, approvals: 0, notHeard: 0, replies: 0, seconds: null, errors: [] },
    };
  }

  private attach(call: Call, connected?: LiveSocket): void {
    let socket: LiveSocket;
    try {
      socket = connected ?? this.deps.openSocket(this.deps.attachUrl(call.sessionId, call.endpoint), call.key, call.endpoint);
    } catch {
      this.finish(call, "sideband-lost", `The call could not connect to ${liveProviderName(call.endpoint.provider)}.`);
      return;
    }
    call.socket = socket;
    const attachTimer = this.later(call, () => {
      if (!call.attached) this.finish(call, "sideband-lost", `The call could not connect to ${liveProviderName(call.endpoint.provider)}.`);
    }, relayedProvider(call.endpoint.provider) ? FISH_ATTACH_TIMEOUT_MS : ATTACH_TIMEOUT_MS);
    socket.onopen = () => {
      call.attached = true;
      this.clear(call, attachTimer);
      if (call.state.status === "connecting") {
        call.state.status = "live";
        this.emit(call);
      }
    };
    socket.onmessage = (event) => this.guarded(call, () => this.onSideband(call, event.data));
    // Node's WebSocket reports a refused handshake as an error without a close.
    socket.onerror = () => {
      if (!call.attached) this.finish(call, "sideband-lost", `The call could not connect to ${liveProviderName(call.endpoint.provider)}.`);
    };
    socket.onclose = () => {
      if (call.state.status === "ended") return;
      if (call.pendingEnd) this.finish(call, call.pendingEnd);
      else this.finish(call, "sideband-lost", `The call connection to ${liveProviderName(call.endpoint.provider)} dropped.`);
    };
    if (connected) {
      if (socket.readyState === SOCKET_OPEN) socket.onopen(undefined);
      else socket.onclose(undefined);
    }
  }

  private hangUp(call: Call, reason: LiveEndReason): Promise<void> {
    if (call.state.status === "ended") return Promise.resolve();
    call.pendingEnd ??= reason;
    const done = new Promise<void>((resolve) => call.closeWaiters.push(resolve));
    if (call.state.status === "ending") return done;
    call.state.status = "ending";
    this.emit(call);
    if (!this.command(call, { type: "session.close" })) this.finish(call, call.pendingEnd);
    else this.later(call, () => this.finish(call, call.pendingEnd ?? reason), CLOSE_TIMEOUT_MS);
    return done;
  }

  private finish(call: Call, reason: LiveEndReason, error?: string): void {
    if (call.state.status === "ended") return;
    call.state.status = "ended";
    call.state.endReason = reason;
    if (error) call.state.error = error;
    for (const timer of call.timers) clearTimeout(timer);
    call.timers.clear();
    if (call.idleTimer) clearInterval(call.idleTimer);
    call.idleTimer = null;
    call.unsubscribe?.();
    call.unsubscribe = null;
    const socket = call.socket;
    call.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(1000, "call ended"); } catch {}
    }
    this.emit(call);
    this.writeRecord(call, reason);
    const { seconds, ...counts } = call.stats;
    this.deps.log(liveCallSummaryLine({ botId: call.state.botId, voice: call.state.voice, client: call.state.client, ...counts,
      seconds: seconds ?? (this.now() - call.state.startedAt) / 1000, end: reason }));
    if (this.call === call) this.call = null;
    for (const resolve of call.closeWaiters.splice(0)) resolve();
  }

  private writeRecord(call: Call, reason: LiveEndReason): void {
    if (!call.attached || !this.deps.recordCall) return;
    const endedAt = this.now();
    const spoken = call.spoken.list();
    const record: LiveCallRecord = {
      callId: call.state.callId,
      botId: call.state.botId,
      client: call.state.client,
      startedAt: call.state.startedAt,
      endedAt,
      seconds: Math.max(0, Math.round(call.stats.seconds ?? (endedAt - call.state.startedAt) / 1000)),
      endReason: reason,
      ...(spoken.length ? { spoken } : {}),
    };
    try {
      this.deps.recordCall({ threadId: call.state.threadId, botName: call.botName, record });
    } catch {
      this.recordError(call, "record");
    }
  }

  private checkIdle(call: Call): void {
    if (call.state.status !== "live" && call.state.status !== "connecting") return;
    // Talking keeps a call from idling out; it must not keep a signed-out person's call up.
    if (this.deps.signedIn && !this.deps.signedIn(call.auth)) {
      this.endSignedOut(call, null);
      return;
    }
    if (this.deps.activity(call.state.botId, call.state.threadId) === "working") {
      this.touch(call);
      this.maybeStatus(call);
      return;
    }
    const idleMs = this.deps.settings().idleMinutes * 60_000;
    if (this.now() - call.lastActivityAt >= idleMs) void this.hangUp(call, "idle");
  }


  private onSideband(call: Call, raw: unknown): void {
    const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : raw instanceof ArrayBuffer ? Buffer.from(raw).toString("utf8") : "";
    // The sideband mirrors the audio; skip it without parsing megabytes of base64.
    if (!text || text.includes('"session.input_audio.append"') || text.includes('"session.output_audio.delta"')) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (call.state.status === "ended") return;
    switch (event.type) {
      case "session.started":
        if (call.state.status === "connecting") {
          call.state.status = "live";
          this.emit(call);
        }
        return;
      case "session.input_transcript.delta":
        if (call.native) return;
        call.transcript.addInput(String(event.delta ?? ""), Number(event.start_ms), Number(event.end_ms));
        call.heardThroughMs = Math.max(call.heardThroughMs, Number(event.end_ms) || 0);
        this.touch(call);
        if (call.endpoint.provider !== "codex" && call.approval && !call.approval.submitted) this.scheduleConsentCheck(call);
        return;
      case "session.output_transcript.delta":
        call.transcript.addOutput(Number(event.start_ms), Number(event.end_ms));
        call.spoken.add(String(event.delta ?? ""), this.now(), Number(event.start_ms), Number(event.end_ms));
        this.touch(call);
        return;
      case "session.delegation.created": {
        const delegation = event.delegation as { id?: unknown; target?: unknown } | undefined;
        if (delegation?.target !== "client" || typeof delegation.id !== "string") return;
        const id = delegation.id;
        const offset = Number(event.offset_ms) || 0;
        call.stats.delegations += 1;
        this.touch(call);
        if (call.native) {
          this.guarded(call, () => this.native.delegateNative(call, id, event.segment_id));
          return;
        }
        this.later(call, () => this.delegate(call, id, offset), DELEGATION_SETTLE_MS);
        return;
      }
      case "session.voice.final":
        this.native.recordNativeVoice(call, event);
        return;
      case "session.voice.query":
        this.guarded(call, () => this.native.queryNativeVoice(call, event));
        return;
      case "session.narration.checkpoint": {
        if (!call.native || call.state.status !== "live" || this.deps.signedIn?.(call.auth) === false) return;
        const parsed = narrationCheckpointSchema.safeParse(event.checkpoint);
        if (parsed.success) {
          try { this.deps.narrationCheckpoints?.write(this.native.narrationScope(call), parsed.data); }
          catch { this.deps.log("[live] could not save narration checkpoint"); }
        }
        return;
      }
      case "session.usage.updated":
      case "session.closed": {
        const seconds = Number((event.usage as { seconds?: unknown } | undefined)?.seconds);
        if (Number.isFinite(seconds)) call.stats.seconds = seconds;
        if (event.type === "session.closed") {
          const reason = CLOSE_REASONS[String(event.reason)] ?? call.pendingEnd ?? "hung-up";
          this.finish(call, reason);
        }
        return;
      }
      case "error": {
        this.recordError(call, String((event.error as { code?: unknown } | undefined)?.code ?? "error"));
        return;
      }
      default:
        return;
    }
  }

  private async delegate(call: Call, id: string, offsetMs: number): Promise<void> {
    if (call.state.status !== "live" || call.goodbye) return;
    const heard = call.transcript.takeRequestParts(offsetMs, call.endpoint.provider === "codex" ? 0 : undefined);
    const said = heard.text;
    // Only the person's own words, never what the voice said back, and all of them: "don't" may be lost in the echo.
    if (spokenHangUp(heard.withoutEcho) && spokenHangUp(said)) {
      call.goodbye = true;
      this.append(call, "instructions", call.verbatim ? VERBATIM_COPY.goodbye : LIVE_COPY.goodbye, id);
      this.later(call, () => this.hangUp(call, "hung-up"), GOODBYE_MS);
      return;
    }
    if (call.approval && !call.approval.submitted) {
      if (call.endpoint.provider === "codex") this.append(call, "commentary", "Answer the approval request in the chat.", id);
      else await this.decide(call, heard.withoutEcho, id, said);
      return;
    }
    const question = call.question;
    if (question && !question.submitted && said) {
      question.submitted = true;
      call.activeDelegation = id;
      call.stats.answers += 1;
      const answer = heard.withoutEcho || said;
      const result = await this.respond(call, { auth: call.auth, threadId: call.state.threadId, requestId: question.requestId, behavior: "answer", message: answer, callId: call.state.callId }, id);
      if (!result || call.goodbye) return;
      if (result.ok) {
        this.append(call, "thinking", LIVE_COPY.answerPassed, id);
      } else if (call.question === question) {
        question.submitted = false;
        this.append(call, "commentary", this.saveFailed(call, result.error), id);
      }
      return;
    }
    const decision = call.lastDecision;
    if (!said && decision && offsetMs <= decision.throughMs + DECISION_ECHO_MS) {
      this.append(call, "thinking", decision.copy, id);
      return;
    }
    if (!said) {
      call.stats.notHeard += 1;
      // A verbatim call sends every utterance, so an empty one is noise, not a request to ask again.
      if (!call.verbatim) this.append(call, "instructions", LIVE_COPY.notHeard, id);
      return;
    }
    call.activeDelegation = id;
    call.stats.sentToBot += 1;
    this.append(call, "thinking", LIVE_COPY.working, id);
    try {
      const result = await this.deps.send({ auth: call.auth, botId: call.state.botId, threadId: call.state.threadId, text: said, callId: call.state.callId });
      if (result.kind === "queued") call.queuedIds.add(result.queueId);
      else if (result.kind === "steered") {
        call.pendingCall.add(result.messageId);
        call.claimNextTerminal = true;
      } else call.pendingCall.add(result.messageId);
    } catch (error) {
      if (error instanceof LiveCallSignedOutError) {
        this.endSignedOut(call, id);
        return;
      }
      const detail = error instanceof Error ? error.message.trim().slice(0, 200) : "";
      this.recordError(call, "send-failed");
      if (call.goodbye) return;
      this.append(call, "commentary", `The request could not be sent to ${call.botName}${detail ? `: ${detail}` : "."}`, id);
    }
  }

  private async decide(call: Call, said: string, delegationId: string | null, heard: string = said): Promise<void> {
    if (call.state.status !== "live" || call.goodbye) return;
    const open = call.approval;
    if (!open || open.submitted) return;
    const decision = spokenConsent(said, "live");
    if (!decision) {
      if (heard.trim()) this.append(call, "instructions", call.verbatim ? VERBATIM_COPY.notClear : LIVE_COPY.notClear, delegationId);
      return;
    }
    call.transcript.consumeAll();
    open.submitted = true;
    call.stats.approvals += 1;
    const copy = decision === "allow" ? LIVE_COPY.granted : LIVE_COPY.denied;
    call.lastDecision = { throughMs: call.heardThroughMs, copy };
    this.append(call, "commentary", copy, delegationId);
    const result = await this.respond(call, {
      auth: call.auth,
      threadId: call.state.threadId,
      requestId: open.requestId,
      behavior: decision,
      message: decision === "deny" ? LIVE_COPY.deniedMessage : undefined,
    }, delegationId);
    if (!result || call.goodbye) return;
    if (!result.ok && call.approval === open) {
      open.submitted = false;
      this.append(call, "commentary", this.saveFailed(call, result.error), delegationId);
    }
  }

  private scheduleConsentCheck(call: Call): void {
    if (call.consentTimer) this.clear(call, call.consentTimer);
    call.consentTimer = this.later(call, () => {
      call.consentTimer = null;
      if (!call.approval || call.approval.submitted) return;
      const pending = call.transcript.pending({ skipEcho: true });
      return spokenConsent(pending, "live") ? this.decide(call, pending, call.activeDelegation) : undefined;
    }, CONSENT_SETTLE_MS);
  }


  private onStoreChange(call: Call, change: StoreChange): void {
    if (call.state.status === "ended") return;
    // Listeners run inside the store's write; do the work after it.
    if (change.type === "thread.deleted" && change.threadId === call.state.threadId) this.soon(call, () => this.hangUp(call, "deleted"));
    else if (change.type === "bot.deleted" && change.botId === call.state.botId) this.soon(call, () => this.hangUp(call, "deleted"));
    else if ((change.type === "message" || change.type === "message.patch") && change.threadId === call.state.threadId) {
      const { type, message } = change;
      this.soon(call, () => this.onMessage(call, type, message));
    } else if (change.type === "bot" && change.botId === call.state.botId) this.soon(call, () => this.onBotChange(call));
  }

  private onBotChange(call: Call): void {
    if (call.state.status === "ended") return;
    const activity = this.deps.activity(call.state.botId, call.state.threadId);
    const was = call.lastActivity;
    call.lastActivity = activity;
    if (activity === "working") this.touch(call);
    if (activity === "working" && (was === "idle" || call.workStartedAt === null)) this.beginWork(call);
    if (activity === "idle") call.workStartedAt = null;
    if (was === "idle" || activity !== "idle" || call.goodbye) return;
    this.forgetUnqueued(call);
    if (call.native && this.deps.runtimeOutcome) {
      this.native.reconcileNativeWork(call);
      return;
    }
    if (call.approval || call.question || call.queuedIds.size) return;
    if (!call.pendingCall.size && !call.claimNextTerminal) return;
    call.pendingCall.clear();
    call.claimNextTerminal = false;
    for (const task of call.native?.work.values() ?? []) {
      if (task.status === "running") task.status = "settled";
    }
    this.append(call, "commentary", LIVE_COPY.noAnswer);
  }

  private forgetUnqueued(call: Call): void {
    for (const queueId of call.queuedIds) {
      if (!this.deps.queued(call.state.botId, call.state.threadId, queueId)) {
        call.queuedIds.delete(queueId);
        const task = call.native?.work.get(queueId);
        if (task?.status === "queued") task.status = "cancelled";
      }
    }
  }

  private onMessage(call: Call, type: "message" | "message.patch", message: Message): void {
    if (call.state.status === "ended" || message.voiceTurn) return;
    this.touch(call);
    if (type === "message") this.trackDrain(call, message);
    if (message.role === "user") {
      if (call.native && message.requestCancelled === true) {
        const cancelled = [...call.native.work.values()].filter((task) => task.status === "running" && task.messageId === message.id);
        for (const task of cancelled) {
          task.status = "cancelled";
          call.pendingCall.delete(task.taskId);
        }
        call.pendingCall.delete(message.id);
        if (cancelled.length) this.append(call, "commentary", "The caller's task was stopped in chat.");
        return;
      }
      if (type !== "message" || message.kind !== "text") return;
      const fromCall = message.via === "call" && (!call.native || message.callId === call.state.callId);
      const started: Started = fromCall ? "call" : this.typedByCaller(call, message) ? "typed" : handsBack(message) ? "returned" : "other";
      if (started === "call") {
        if (message.queueId) {
          call.queuedIds.delete(message.queueId);
          const task = call.native?.work.get(message.queueId);
          if (task) {
            task.status = "running";
            task.messageId = message.id;
          }
        }
        call.pendingCall.add(message.id);
      } else if (started === "typed") {
        call.typedTexts.set(message.id, message.text ?? "");
        if (call.native && this.deps.settings().readTypedReplies) {
          this.append(call, "thinking", `${LIVE_TYPED_CONTEXT} ${message.text ?? ""}`, null);
        }
      }
      this.noteStarted(call, message.id, started);
      return;
    }
    if (message.kind === "burst") this.noteStarted(call, message.id, "returned");
    if (type === "message" ? message.roomRequest?.phase === "result" : message.checkBack?.status === "started") call.returned = true;
    if (call.goodbye) return;
    if (message.kind === "options") {
      this.onCard(call, message);
      return;
    }
    if (message.kind === "connector" || message.kind === "secret" || message.kind === "signin") {
      this.onSetupCard(call, message);
      return;
    }
    if (message.kind === "activity") {
      if (call.native && message.turnSucceeded === false && message.requestMessageId && !call.spokenAnswers.has(message.id)) {
        this.onAnswer(call, message);
        return;
      }
      if (type !== "message" || !message.tool) return;
      if (call.workStartedAt !== null) {
        call.workSteps += 1;
        call.lastStep = liveStepLabel(message.tool);
        call.lastStepAt = this.now();
      }
      if (!this.mayNarrate(call)) return;
      if (message.tool.spoken && this.now() - call.lastProgressAt > PROGRESS_INTERVAL_MS) {
        call.lastProgressAt = this.now();
        this.append(call, "thinking", LIVE_COPY.progress(call.native ? call.lastStep ?? "Working in the chat" : message.tool.spoken));
      }
      return;
    }
    if (message.kind === "text" && message.turnTerminal && !call.spokenAnswers.has(message.id) &&
        (!call.native || typeof message.turnSucceeded === "boolean")) this.onAnswer(call, message);
  }

  private typedByCaller(call: Call, message: Message): boolean {
    if (message.peerAsk || message.aside || message.relayed || message.via === "api" || !message.sendId) return false;
    return message.sender?.id === call.personKey;
  }

  private noteStarted(call: Call, id: string, started: Started): void {
    call.started.set(id, started);
    if (call.started.size > 200) call.started.delete(call.started.keys().next().value!);
  }

  /** The bot's own reply to work this conversation handed out or set up, which no one on this call is waiting on. */
  private isUpdate(call: Call, message: Message): boolean {
    const request = message.requestMessageId;
    if (message.from || message.automation || message.webhookPost || (request !== undefined && call.typedTexts.has(request))) return false;
    const started = request === undefined ? undefined : call.started.get(request);
    return started === "returned" || (call.returned && started !== "other");
  }

  private trackDrain(call: Call, message: Message): void {
    if (message.role !== "user" || message.kind !== "text" || !message.queueId) {
      call.drainBatch = null;
      return;
    }
    call.drainBatch ??= [];
    call.drainBatch.push(message.id);
    call.batches.set(message.id, call.drainBatch);
    if (call.batches.size > 200) call.batches.delete(call.batches.keys().next().value!);
  }

  private onAnswer(call: Call, message: Message): void {
    const request = message.requestMessageId;
    const batch = request === undefined ? [] : call.batches.get(request) ?? [request];
    const work = call.native && !message.from && !message.automation && !message.webhookPost
      ? [...call.native.work.values()].filter((task) => task.status === "running" && task.messageId !== undefined && batch.includes(task.messageId)) : [];
    const forCall = call.native ? work.length > 0 : batch.some((id) => call.pendingCall.has(id)) || call.claimNextTerminal || (request === undefined && call.pendingCall.size > 0);
    const update = !call.native && !forCall && this.isUpdate(call, message);
    const typed = !forCall && !update && request !== undefined ? call.typedTexts.get(request) : undefined;
    const startedBy = request === undefined ? undefined : call.started.get(request);
    const settle = () => {
      for (const id of batch) {
        call.pendingCall.delete(id);
        call.typedTexts.delete(id);
        call.batches.delete(id);
      }
    };
    if (update && startedBy !== "returned") call.returned = false;
    if (call.verbatim) {
      // The client reads every reply in the call's chat aloud as it streams.
      call.spokenAnswers.add(message.id);
      settle();
      if (forCall) {
        if (request === undefined || call.claimNextTerminal) call.pendingCall.clear();
        call.claimNextTerminal = false;
        call.stats.replies += 1;
      }
      return;
    }
    if (!forCall && !update && typed === undefined) return;
    if (!forCall && (typed !== undefined || startedBy === "typed") && !this.deps.settings().readTypedReplies) {
      // Off means nothing about a typed exchange reaches OpenAI, not even as context.
      settle();
      call.spokenAnswers.add(message.id);
      return;
    }
    if (call.native) {
      if (work.some(({ messageId }) => messageId && this.deps.runtimeOutcome?.({ auth: call.auth, ...call.state, requestId: messageId }))) {
        this.native.reconcileNativeWork(call);
        return;
      }
      for (const task of work) {
        task.status = message.turnSucceeded ? "completed" : "failed";
        call.pendingCall.delete(task.taskId);
      }
      settle();
      call.spokenAnswers.add(message.id);
      call.stats.replies += 1;
      const effects = work.flatMap(({ messageId }) => messageId ? this.native.effects(call, messageId) : []);
      const update = spokenExecutionOutcome(message.turnSucceeded === true, effects);
      this.append(call, "commentary", update, null);
      return;
    }
    const lead = !forCall && typed !== undefined ? [LIVE_COPY.typedAnswerLead(typed)] : [];
    const utterances = this.deps.speakable(message.text ?? "");
    if (!utterances.length) return;
    const chunks = commentaryChunks([...lead, ...utterances]);
    if (!chunks.length) return;
    call.spokenAnswers.add(message.id);
    settle();
    if (forCall) {
      if (request === undefined || call.claimNextTerminal) call.pendingCall.clear();
      call.claimNextTerminal = false;
    }
    call.stats.replies += 1;
    const delegationId = forCall ? call.activeDelegation : null;
    for (const chunk of chunks) this.append(call, "commentary", chunk, delegationId);
  }

  private saveFailed(call: Call, error: string): string {
    const detail = error.trim().slice(0, 200);
    return call.verbatim ? VERBATIM_COPY.saveFailed(detail) : LIVE_COPY.saveFailed(detail);
  }

  private onCard(call: Call, message: Message): void {
    const card = message.card;
    if (!card?.requestId) return;
    const kind = liveCardKind(card);
    if (!kind) {
      this.onCardSettled(call, card.requestId);
      return;
    }
    if (call.announced.has(card.requestId)) return;
    if ((kind === "approval" || kind === "question") && (call.approval || call.question)) {
      if (!call.waitingCards.some((waiting) => waiting.card?.requestId === card.requestId)) call.waitingCards.push(message);
      return;
    }
    call.announced.add(card.requestId);
    if (kind === "approval") call.approval = { requestId: card.requestId, messageId: message.id, submitted: false };
    if (kind === "question") call.question = { requestId: card.requestId, messageId: message.id, submitted: false };
    if (kind !== "review") call.transcript.consumeAll();
    this.append(call, "instructions", call.native ? "The agent needs a response on the card in chat. Ask the caller to use that card." :
      cardPrompt(card, kind, call.verbatim ? "verbatim" : call.endpoint.provider === "codex" ? "codex" : "voice"));
  }

  /** A credential must never be spoken into the call. */
  private onSetupCard(call: Call, message: Message): void {
    const { connector, secret, signIn } = message;
    const waiting = message.kind === "connector"
      ? Boolean(connector && connector.status !== "connected" && !connector.dismissed && !connector.resumed)
      : message.kind === "signin"
        ? Boolean(signIn && signInWaits(signIn))
        : Boolean(secret && !secret.provided && !secret.dismissed && !secret.superseded && !secret.resumed);
    const key = `${message.kind}:${message.id}`;
    if (!waiting || call.announced.has(key)) return;
    call.announced.add(key);
    this.append(call, "instructions", setupPrompt({ connector: connector?.label, signIn: signIn?.site, secret: secret?.label }, call.verbatim));
  }

  private onCardSettled(call: Call, requestId: string): void {
    call.waitingCards = call.waitingCards.filter((waiting) => waiting.card?.requestId !== requestId);
    const open = call.approval?.requestId === requestId ? call.approval : call.question?.requestId === requestId ? call.question : null;
    if (!open) return;
    if (call.approval === open) call.approval = null;
    else call.question = null;
    if (!open.submitted) this.append(call, "thinking", LIVE_COPY.answeredInChat, null);
    const next = call.waitingCards.shift();
    if (next) this.onCard(call, next);
  }


  private beginWork(call: Call): void {
    const now = this.now();
    call.workStartedAt = now;
    call.workSteps = 0;
    call.lastStep = null;
    call.lastStepAt = now;
    call.lastStatusAt = now;
  }

  private maybeStatus(call: Call): void {
    if (call.workStartedAt === null) {
      this.beginWork(call);
      return;
    }
    const now = this.now();
    if (now - call.lastStatusAt < STATUS_INTERVAL_MS) return;
    call.lastStatusAt = now;
    if (!this.mayNarrate(call)) return;
    this.append(call, "thinking", LIVE_COPY.status(now - call.workStartedAt, call.workSteps, call.lastStep, now - call.lastStepAt), null);
  }

  private mayNarrate(call: Call): boolean {
    return this.deps.settings().readTypedReplies || call.pendingCall.size > 0 || call.claimNextTerminal;
  }


  private append(call: Call, kind: AppendKind, content: string, delegationId: string | null = call.activeDelegation): void {
    if (call.native) content = redactSecretsInText(content, call.state.botId).replace(/https?:\/\/[^\s<>()]+/gi, "[link in chat]");
    if (call.verbatim) {
      // Nothing on a verbatim call reads context: a note for a voice model is never said.
      if (kind !== "thinking") this.command(call, { type: "session.speech.append", delegation_id: delegationId, content: clampAppend(content) });
      return;
    }
    if (kind === "thinking" && call.endpoint.provider === "codex") {
      if (call.state.status === "live") this.deps.codexProgress?.({
        kind: "live.codex.progress", callId: call.state.callId,
        text: clampAppend(`For progress questions only. ${scrubHeldSecrets(content, call.state.botId)}`),
      });
      return;
    }
    this.command(call, { type: `session.${kind}.append`, delegation_id: delegationId, content: clampAppend(content) });
  }

  private command(call: Call, event: Record<string, unknown>): boolean {
    const socket = call.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN || call.state.status === "ended") return false;
    try {
      socket.send(JSON.stringify({ ...event, event_id: `omb_${++call.eventCounter}` }));
      return true;
    } catch {
      return false;
    }
  }

  private emit(call: Call): void {
    try {
      this.deps.broadcast({ kind: "live.call", botId: call.state.botId, threadId: call.state.threadId, call: { ...call.state } });
    } catch {
      this.recordError(call, "broadcast");
    }
  }

  private touch(call: Call): void {
    call.lastActivityAt = this.now();
  }

  private later(call: Call, fn: () => unknown, ms: number): Timer {
    const timer = setTimeout(() => {
      call.timers.delete(timer);
      this.guarded(call, fn);
    }, ms);
    timer.unref?.();
    call.timers.add(timer);
    return timer;
  }

  private soon(call: Call, fn: () => unknown): void {
    queueMicrotask(() => this.guarded(call, fn));
  }

  /** The server has no unhandled-rejection handler: a relay bug must cost a counter, never the process. */
  private guarded(call: Call, fn: () => unknown): void {
    try {
      const result = fn();
      if (result instanceof Promise) result.catch(() => this.recordError(call, "internal"));
    } catch {
      this.recordError(call, "internal");
    }
  }

  private async respond(call: Call, input: Parameters<LiveCallDeps["respond"]>[0], delegationId: string | null): Promise<LiveRespondResult | null> {
    try {
      return await this.deps.respond(input);
    } catch (error) {
      if (error instanceof LiveCallSignedOutError) {
        this.endSignedOut(call, delegationId);
        return null;
      }
      this.recordError(call, "respond-failed");
      return { ok: false, error: "" };
    }
  }

  private endSignedOut(call: Call, delegationId: string | null, why: string = LIVE_COPY.signedOut): boolean {
    if (call.state.status === "ending" || call.state.status === "ended") return false;
    this.recordError(call, "signed-out");
    this.append(call, "commentary", why, delegationId);
    call.state.error = why;
    void this.hangUp(call, "signed-out");
    return true;
  }

  private recordError(call: Call, code: string): void {
    if (call.stats.errors.length < MAX_ERRORS) call.stats.errors.push(code);
  }

  private clear(call: Call, timer: Timer): void {
    clearTimeout(timer);
    call.timers.delete(timer);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
