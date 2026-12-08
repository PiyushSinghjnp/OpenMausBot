import type { LiveTranscript, SpokenLines } from "../shared/live-call.ts";
import type { LiveCallRecord, LiveCallState, LiveClient, LiveCodexProgressFrame, LiveElevenLabsTransport, LiveEndReason, LiveFishTransport, LiveGeminiSession, LiveGeminiTransport, LiveProvider } from "../shared/wire.ts";
import type { LiveExecutionEffect, LiveReceiptScope } from "./live-execution-receipts.ts";
import { LiveSessionError, type LiveEndpoint, type LiveVoiceModels } from "./live-call.ts";
import type { LiveWorkerAction } from "./live-worker-target.ts";
import type { LiveWorkResult } from "./live-work-result.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { Message, StoreChange } from "./store.ts";

/** Time for the voice to say goodbye before a call the person asked to end is closed. */
export const GOODBYE_MS = 4_000;

export interface LiveSocket {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type LiveActivity = "idle" | "working" | "waiting";
export type LiveSessionAnswer = { sessionId: string; sdp: string; socket?: LiveSocket } | { sessionId: string; fish: LiveFishTransport } | { sessionId: string; gemini: LiveGeminiTransport }
  | { sessionId: string; elevenlabs: LiveElevenLabsTransport };
export type LiveCallStarted =
  | { call: LiveCallState; sdp: string; fish?: undefined; gemini?: undefined; elevenlabs?: undefined }
  | { call: LiveCallState; sdp?: undefined; fish: LiveFishTransport; gemini?: undefined; elevenlabs?: undefined }
  | { call: LiveCallState; sdp?: undefined; fish?: undefined; gemini: LiveGeminiTransport; elevenlabs?: undefined }
  | { call: LiveCallState; sdp?: undefined; fish?: undefined; gemini?: undefined; elevenlabs: LiveElevenLabsTransport };
export const LIVE_FISH_NEEDS_APP = "Live calls through Fish Audio work in the desktop app or a web browser, not in the phone app yet.";
/** The relayed sessions a phone app can run itself, as it names them when it starts a call. */
export type LiveRelayClient = "gemini";
export const LIVE_GEMINI_NEEDS_APP = "Live calls through Gemini work in the desktop app or a web browser, not in the phone app yet.";
export const LIVE_ELEVENLABS_NEEDS_APP = "Live calls through ElevenLabs work in the desktop app or a web browser, not in the phone app yet.";

/** Fish Audio, Gemini and ElevenLabs calls are relayed: the client holds the provider's session and reports what it heard. */
export function relayedProvider(provider: LiveProvider | undefined): "fish" | "gemini" | "elevenlabs" | null {
  return provider === "fish" || provider === "gemini" || provider === "elevenlabs" ? provider : null;
}
export type LiveSendResult = { kind: "started" | "steered"; messageId: string; requestMessageId?: string } | { kind: "queued"; queueId: string };
export type LiveRespondResult = { ok: true } | { ok: false; error: string };

export interface LiveCallDeps {
  store: { onChange(listener: (change: StoreChange) => void): () => void };
  send(input: { auth: RequestAuth; botId: string; threadId: string; text: string; callId: string; sourceMessageId?: string }): Promise<LiveSendResult>;
  recordVoice?(input: { auth: RequestAuth; botId: string; threadId: string; callId: string; segmentId: string; role: "user" | "bot"; text: string }): string | undefined;
  recentVoiceHistory?(threadId: string): readonly { role: "user" | "assistant"; text: string }[];
  verifiedEffects?(scope: LiveReceiptScope): readonly LiveExecutionEffect[];
  runtimeResult?(input: { auth: RequestAuth; botId: string; threadId: string; requestId: string }): LiveWorkResult | undefined;
  spokenCheckBack?(input: { auth: RequestAuth; botId: string; threadId: string; callId: string; sourceId: string }):
    { effects: LiveExecutionEffect[]; error?: string } | undefined;
  scopedTasks?(input: { auth: RequestAuth; botId: string; threadId: string; taskId?: string; workerId?: string; workerRef?: string }): unknown;
  cancelVoiceTask?(input: { auth: RequestAuth; botId: string; threadId: string; taskId: string; queued: boolean }): Promise<string>;
  reviseVoiceTask?(input: { auth: RequestAuth; botId: string; threadId: string; taskId: string; text: string }): Promise<string>;
  controlVoiceWorker?(input: { auth: RequestAuth; botId: string; threadId: string; taskId?: string; workerId?: string; action: LiveWorkerAction; text: string; sourceId: string }): Promise<string | undefined>;
  recallVoice?(input: { auth: RequestAuth; botId: string; threadId: string; terms: string; includeHistory: boolean }): unknown;
  narrationCheckpoints?: ReturnType<typeof import("./live-narration-checkpoints.ts").createLiveNarrationCheckpoints>;
  voiceScopeRefusal?(input: { auth: RequestAuth; botId: string; threadId: string; text: string }): Promise<string | null>;
  voiceModels?(botId: string, threadId: string): LiveVoiceModels;
  respond(input: { auth: RequestAuth; threadId: string; requestId: string; behavior: "allow" | "deny" | "answer"; message?: string; callId?: string }): Promise<LiveRespondResult>;
  queued(botId: string, threadId: string, queueId: string): boolean;
  signedIn?(auth: RequestAuth): boolean;
  personKey?(auth: RequestAuth): string | undefined;
  activity(botId: string, threadId: string): LiveActivity;
  broadcast(frame: { kind: "live.call"; botId: string; threadId: string; call: LiveCallState | null }): void;
  codexProgress?(frame: LiveCodexProgressFrame): void;
  /** `endpoint` null, or a `setupProblem`, refuses the call with that message (409). */
  /** `verbatim`: a call whose client asks for it only hears, and the bot's replies are spoken by the client. */
  settings(botId?: string): { key: string; endpoint: LiveEndpoint | null; setupProblem?: string | null; provider?: LiveProvider; voice: string; geminiVoice?: string; readTypedReplies: boolean; idleMinutes: number; standby?: boolean; standbyIdleSeconds?: number; verbatim?: boolean };
  /** The called bot's own Live call voice, used over the app's when it is the call provider's. */
  botVoice?(botId: string): string | undefined;
  /** Why this caller may not hold a call through Azure OpenAI; null when they may. Required, so no wiring can leave it out. */
  azureRefusal(auth: RequestAuth): string | null;
  codexRefusal?(auth: RequestAuth, client: LiveClient): string | null;
  /** The same for the relayed providers, where the harness hears the call only through its client's reports. Required too. */
  fishRefusal(auth: RequestAuth): string | null;
  geminiRefusal(auth: RequestAuth): string | null;
  elevenlabsRefusal(auth: RequestAuth): string | null;
  /** `sdp` is "" on relayed calls, which answer with `fish`, `gemini` or `elevenlabs` instead of an SDP answer. */
  createSession(input: { key: string; endpoint: LiveEndpoint; sdp: string; botId: string; threadId: string; voice: string; standby?: boolean; standbyIdleSeconds?: number; verbatim?: boolean; nativeGemini?: boolean }): Promise<LiveSessionAnswer>;
  renewGemini?(input: { key: string; endpoint: LiveEndpoint; botId: string; threadId: string; voice: string }): Promise<LiveGeminiSession>;
  openSocket(url: string, key: string, endpoint: LiveEndpoint): LiveSocket;
  attachUrl(sessionId: string, endpoint: LiveEndpoint): string;
  speakable(text: string): string[];
  recordCall?(input: { threadId: string; botName: string; record: LiveCallRecord }): void;
  log(line: string): void;
  now?(): number;
}

export class LiveCallBusyError extends Error {
  readonly call: LiveCallState;
  constructor(call: LiveCallState) {
    super("A Live call is already running.");
    this.call = call;
  }
}

export class LiveCallSignedOutError extends LiveSessionError {
  constructor() {
    super("The sign-in that started this call has ended.", 401);
  }
}

export type AppendKind = "instructions" | "thinking" | "commentary";
type NativeWork = { taskId: string; status: "running" | "queued" | "completed" | "failed" | "cancelled" | "settled"; messageId?: string };
export type NativeCall = {
  segments: Map<string, { messageId: string; text: string; used: boolean; at: number }>;
  seenOutput: Set<string>;
  lastInput: number;
  lastOutput: number;
  toolCalls: Set<string>;
  lastTool: number;
  work: Map<string, NativeWork>;
  reportedWorkers: Set<string>;
  renewing: boolean;
  nextRenewalAt: number;
};
export type Timer = ReturnType<typeof setTimeout>;
export type Started = "call" | "typed" | "returned" | "other";

interface OpenCard {
  requestId: string;
  messageId: string;
  submitted: boolean;
}

export interface Call {
  state: LiveCallState;
  auth: RequestAuth;
  /** A phone's requests arrive as loopback, so this is what its unpairing ends. */
  device: string | null;
  personKey: string | undefined;
  botName: string;
  key: string;
  endpoint: LiveEndpoint;
  sessionId: string;
  socket: LiveSocket | null;
  attached: boolean;
  /** The call only hears: every utterance goes to the bot, its replies are spoken by the client, and the harness's own
   * words go out as `speech`, exactly as written. */
  verbatim: boolean;
  native: NativeCall | null;
  transcript: LiveTranscript;
  spoken: SpokenLines;
  heardThroughMs: number;
  lastDecision: { throughMs: number; copy: string } | null;
  eventCounter: number;
  activeDelegation: string | null;
  lastProgressAt: number;
  lastActivityAt: number;
  lastActivity: LiveActivity;
  workStartedAt: number | null;
  workSteps: number;
  lastStep: string | null;
  lastStepAt: number;
  lastStatusAt: number;
  approval: OpenCard | null;
  question: OpenCard | null;
  waitingCards: Message[];
  announced: Set<string>;
  pendingCall: Set<string>;
  claimNextTerminal: boolean;
  queuedIds: Set<string>;
  typedTexts: Map<string, string>;
  batches: Map<string, string[]>;
  drainBatch: string[] | null;
  spokenAnswers: Set<string>;
  /** What each row a reply may answer was, among those seen on this call. */
  started: Map<string, Started>;
  /** A teammate's result came back, or a check-back's turn started: the bot's next reply nobody else asked for is its update. */
  returned: boolean;
  pendingEnd: LiveEndReason | null;
  /** The person asked to hang up; the voice is saying goodbye before the call closes. */
  goodbye: boolean;
  timers: Set<Timer>;
  consentTimer: Timer | null;
  idleTimer: ReturnType<typeof setInterval> | null;
  unsubscribe: (() => void) | null;
  closeWaiters: Array<() => void>;
  stats: { delegations: number; sentToBot: number; answers: number; approvals: number; notHeard: number; replies: number; seconds: number | null; errors: string[] };
}
