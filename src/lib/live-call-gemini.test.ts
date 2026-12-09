import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import type { LiveGeminiSession, LiveGeminiTransport } from "../../shared/wire";
import { LIVE_NARRATION_CHECKPOINT_TOOL, LIVE_NARRATION_CONTEXT, LIVE_NARRATION_INTENT_TOOL, LIVE_TYPED_CONTEXT, LIVE_VOICE_CONTEXT_PREFIX } from "../../shared/live-call";
import { FISH_DELEGATE_TOOL, type FishSessionOptions } from "./live-call-fish";
import { MicResampler, pcm16ToFloat, type GeminiAudio } from "./live-call-gemini-audio";
import { EARS_QUIET_MS, geminiSessionStarter, type GeminiSocket } from "./live-call-gemini";
import { configureLiveMedia, liveMedia, resetLiveMedia, startLiveCall } from "./live-call-media";
import { callVoice } from "./live-call-voice";

const SESSION: LiveGeminiSession = {
  session_id: "gemini_1", token: "auth_tokens/a b", model: "models/gemini-3.8-live", expires_at: "",
  ws_url: "wss://gemini.example/ws/BidiGenerateContentConstrained",
};

class FakeSocket implements GeminiSocket {
  binaryType = "blob";
  readyState = 0;
  bufferedAmount = 0;
  sent: Array<Record<string, any>> = [];
  closed: number | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close(code = 1000) { this.readyState = 3; this.closed = code; }
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(message: Record<string, unknown>, binary = false) {
    const text = JSON.stringify(message);
    this.onmessage?.({ data: binary ? new TextEncoder().encode(text).buffer : text });
  }
  drop(code = 1011, reason?: string) { this.readyState = 3; this.onclose?.({ code, reason }); }
}

class FakeAudio implements GeminiAudio {
  onIdle: (() => void) | null = null;
  played: number[] = [];
  playing = 0;
  flushed = 0;
  closed = false;
  mic: ((pcm: ArrayBuffer) => void) | null = null;
  micDropped = 0;
  setMicEnabled = vi.fn();
  passageSeconds = 0;
  heard = 0;
  constructor(readonly denied = false, readonly micGate?: Promise<void>) {}
  dropMic() { this.micDropped += 1; }
  async startMic(onChunk: (pcm: ArrayBuffer) => void) {
    if (this.denied) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    if (this.micGate) await this.micGate;
    if (this.closed) return;
    this.mic = onChunk;
  }
  play(pcm: ArrayBuffer) { this.played.push(pcm.byteLength); this.playing += 1; }
  flush() { this.flushed += 1; this.playing = 0; }
  idle() { return this.playing === 0; }
  finish() { this.heard += this.playing * this.passageSeconds; this.playing = 0; this.onIdle?.(); }
  playbackPosition() { return { played: this.heard, speech: this.heard, queued: this.heard + this.playing * this.passageSeconds }; }
  close() { this.closed = true; }
}

function harness({ denied = false, activityStuckMs, earsOnly, native, renew, micGate, token = SESSION }: { denied?: boolean; activityStuckMs?: number; earsOnly?: boolean; native?: boolean; renew?: () => Promise<LiveGeminiSession>; micGate?: Promise<void>; token?: LiveGeminiSession } = {}) {
  const sockets: FakeSocket[] = [];
  const audios: FakeAudio[] = [];
  const start = geminiSessionStarter({
    openSocket: (url) => { const socket = new FakeSocket(url); sockets.push(socket); return socket; },
    audio: () => { const audio = new FakeAudio(denied, micGate); audios.push(audio); return audio; },
    ...(activityStuckMs !== undefined ? { activityStuckMs } : {}),
  });
  const callbacks = {
    onConnect: vi.fn(), onDisconnect: vi.fn(), onModeChange: vi.fn(), onUserTranscript: vi.fn(), onAgentResponseDelta: vi.fn(), onAgentAudioChunk: vi.fn(), onAgentResponseFinal: vi.fn(), onNotice: vi.fn(), onError: vi.fn(),
  };
  const delegate = vi.fn(async (_params: Record<string, unknown>, _context: { callId: string }) => "On it.");
  const options: FishSessionOptions<LiveGeminiSession> = { sessionToken: token, clientTools: { [FISH_DELEGATE_TOOL]: delegate }, clientToolTimeoutMs: 12_000, callbacks, earsOnly, native, renew };
  const starting = start(options);
  const socket = () => sockets.at(-1)!;
  const connect = async () => {
    socket().open();
    socket().receive({ setupComplete: {} });
    return await starting;
  };
  return { sockets, audios, callbacks, delegate, starting, socket, connect, audio: () => audios.at(-1)! };
}

const AUDIO = btoa(String.fromCharCode(1, 0, 2, 0));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Longer than a tool call waits for more of what the person said. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 450));

describe("continuous Gemini narration over the native session", () => {
  const audio = { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] } };
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const prompts = (socket: FakeSocket) => socket.sent.flatMap((message) => {
    const text: string | undefined = message.clientContent?.turns[0]?.parts[0]?.text;
    return text?.startsWith(LIVE_NARRATION_CONTEXT) ? [text] : [];
  });
  const payload = (text: string) => JSON.parse(text.slice(text.indexOf("{")));
  const connect = (t: ReturnType<typeof harness>) => {
    t.socket().open();
    t.socket().receive({ setupComplete: {} });
  };
  const tool = (socket: FakeSocket, id: string, name: string, args: Record<string, unknown>) =>
    socket.receive({ toolCall: { functionCalls: [{ id, name, args }] } });
  const speak = async (socket: FakeSocket, text: string, id: string, args: Record<string, unknown>, interrupted = false) => {
    socket.receive({ voiceActivity: { type: "ACTIVITY_START" }, ...(interrupted ? { serverContent: { interrupted: true } } : {}) });
    if (interrupted) socket.receive({ serverContent: { turnComplete: true } });
    tool(socket, id, LIVE_NARRATION_INTENT_TOOL, args);
    socket.receive({ voiceActivity: { type: "ACTIVITY_END" }, serverContent: { inputTranscription: { text } } });
    await advance(450);
  };
  const passage = (socket: FakeSocket, index: number, progress = "more", text = `The account advances to distinct section ${index} at the northern observatory.`) => {
    socket.receive({ serverContent: { ...audio, outputTranscription: { text }, generationComplete: true } });
    tool(socket, `p${index}`, LIVE_NARRATION_CHECKPOINT_TOOL, { progress, continuity: `Mina watches the observatory. Next section ${index + 1}.` });
    socket.receive({ serverContent: { turnComplete: true } });
  };
  const startArgs = { action: "start", topic: "The observatory", language: "Hindi", style: "Slow and detailed" };

  beforeEach(() => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it.each([300, 1_200, 2_400, 3_600, 7_200, 413.5])("N01 renders an arbitrary %s-second spoken target across early provider turns", async (targetSeconds) => {
    const started = performance.now();
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const t = harness({ native: true });
    const session = await t.connect();
    const audio = t.audio();
    const socket = t.socket();
    try {
      await speak(socket, `Explain the account for ${targetSeconds} seconds.`, "start", { ...startArgs, goal: "duration", targetSeconds });
      let heard = 0;
      let turns = 0;
      while (heard < targetSeconds) {
        const before = prompts(socket).length;
        const seconds = Math.min(20, targetSeconds - heard);
        audio.passageSeconds = seconds;
        expect(audio.idle()).toBe(true);
        passage(socket, ++turns, heard + seconds >= targetSeconds ? "complete" : "more");
        await advance(seconds * 1_000 + 250);
        expect(prompts(socket)).toHaveLength(before);
        audio.finish();
        heard += seconds;
        await advance(120);
        expect(prompts(socket)).toHaveLength(before + (heard < targetSeconds ? 1 : 0));
        if (heard < targetSeconds) {
          expect(payload(prompts(socket).at(-1)!)).toMatchObject({
            remainingSeconds: Math.ceil(targetSeconds - heard), language: "Hindi", speakingStyle: "Slow and detailed",
            rollingContinuity: expect.stringContaining(`Next section ${turns + 1}.`),
          });
        }
        // The fake captures every outgoing frame. The browser does not retain previous frames.
        socket.sent.splice(0, Math.max(0, socket.sent.length - 1));
      }
      await advance(25_000);
      expect(audio.heard).toBe(targetSeconds);
      expect(t.callbacks.onAgentResponseFinal).toHaveBeenCalledTimes(turns);
      expect(t.callbacks.onUserTranscript.mock.calls.filter(([event]) => event.final)).toHaveLength(1);
      expect(t.delegate).not.toHaveBeenCalled();
      expect(t.callbacks.onDisconnect).not.toHaveBeenCalled();
      if (targetSeconds === 7_200 && process.env.OMB_NARRATION_METRICS) {
        writeFileSync(process.env.OMB_NARRATION_METRICS, JSON.stringify({
          spokenSeconds: heard, passages: turns, wallMs: performance.now() - started,
          before: memory, after: process.memoryUsage(), cpu: process.cpuUsage(cpu),
        }, null, 2));
      }
    } finally { await session.end(); }
    expect(audio.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("N02 adapts duration, language and detail and accepts an opted-in typed revision without forging speech", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    const socket = t.socket();
    try {
      t.audio().passageSeconds = 20;
      await speak(socket, "Give me a six minute explanation.", "start", { ...startArgs, goal: "duration", targetSeconds: 360 });
      passage(socket, 1);
      t.audio().finish();
      await speak(socket, "Add twenty minutes and speak slowly in Tamil.", "extend", { action: "revise", additionalSeconds: 1_200, language: "Tamil", style: "Slow, elaborate every event" });
      expect(prompts(socket)).toHaveLength(0);
      passage(socket, 2);
      t.audio().finish();
      await advance(120);
      expect(payload(prompts(socket)[0]!)).toMatchObject({ remainingSeconds: 1_520, language: "Tamil", speakingStyle: "Slow, elaborate every event" });
      session.sendWorkUpdate!(`${LIVE_VOICE_CONTEXT_PREFIX} ${LIVE_TYPED_CONTEXT} Finish at about one minute total.`, false);
      passage(socket, 3);
      t.audio().finish();
      expect(socket.sent.at(-1)?.clientContent).toMatchObject({ turnComplete: true, turns: [{ role: "model" }] });
      tool(socket, "reduce", LIVE_NARRATION_INTENT_TOOL, { action: "revise", targetSeconds: 60 });
      expect(payload(socket.sent.at(-1)?.toolResponse.functionResponses[0].response.result)).toMatchObject({ remainingSeconds: 0, language: "Tamil" });
      passage(socket, 4, "complete");
      t.audio().finish();
      await advance(250);
      expect(prompts(socket)).toHaveLength(1);
      expect(t.callbacks.onUserTranscript.mock.calls.filter(([event]) => event.final)).toHaveLength(2);
    } finally { await session.end(); }
  });

  it("N03 waits for provider turn completion, ignores an early conclusion, and stops a content-based response at its goal", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      const socket = t.socket();
      t.audio().passageSeconds = 5;
      await speak(socket, "Explain the full account, including every major event.", "start", { ...startArgs, goal: "content" });
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: "The observatory was built on granite." }, generationComplete: true } });
      t.audio().finish();
      await advance(300);
      expect(prompts(socket)).toHaveLength(0);
      socket.receive({ serverContent: { turnComplete: true } });
      await advance(120);
      expect(prompts(socket)).toHaveLength(1);
      passage(socket, 2, "complete");
      t.audio().finish();
      await advance(1_000);
      expect(prompts(socket)).toHaveLength(1);
    } finally { await session.end(); }
  });

  it("N15 revises the remaining target in response to qualitative duration changes", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      const socket = t.socket();
      t.audio().passageSeconds = 20;
      await speak(socket, "Explain this in five minutes.", "start", { ...startArgs, goal: "duration", targetSeconds: 300 });
      passage(socket, 1);
      t.audio().finish();
      await speak(socket, "Make it shorter.", "shorter", { action: "revise", durationAdjustment: "shorten" });
      expect(payload(socket.sent.at(-1)?.toolResponse.functionResponses[0].response.result)).toMatchObject({ remainingSeconds: 140 });
      passage(socket, 2);
      t.audio().finish();
      await speak(socket, "Actually, make it longer.", "longer", { action: "revise", durationAdjustment: "extend" });
      expect(payload(socket.sent.at(-1)?.toolResponse.functionResponses[0].response.result)).toMatchObject({ remainingSeconds: 240 });
    } finally { await session.end(); }
  });

  it("N04 continues until stopped, pauses and resumes with consent, fences barge-in and rejects stale recovery", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      const socket = t.socket();
      t.audio().passageSeconds = 10;
      await speak(socket, "Speak until I ask you to stop.", "start", { ...startArgs, goal: "until_stopped" });
      passage(socket, 1, "complete");
      t.audio().finish();
      await speak(socket, "Pause here, please.", "pause", { action: "pause" });
      await advance(120);
      expect(prompts(socket)).toHaveLength(0);
      await speak(socket, "Go on from there.", "resume", { action: "resume" });
      passage(socket, 2);
      t.audio().finish();
      await advance(120);
      expect(prompts(socket)).toHaveLength(1);
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: "This audio is queued and unheard." } } });
      expect(t.audio().playing).toBe(1);
      await speak(socket, "Stop completely.", "stop", { action: "stop" }, true);
      expect(t.audio().playing).toBe(0);
      expect(t.audio().heard).toBe(20);
      tool(socket, "unsolicited", LIVE_NARRATION_INTENT_TOOL, { ...startArgs, action: "start", goal: "until_stopped" });
      socket.receive({ goAway: { timeLeft: "5s" }, sessionResumptionUpdate: { resumable: true, newHandle: "cancelled" } });
      await advance(450);
      expect(t.socket()).not.toBe(socket);
      connect(t);
      await advance(15_000);
      expect(prompts(t.socket())).toHaveLength(0);
      expect(t.callbacks.onAgentResponseFinal.mock.calls.flat().map(({ text }) => text)).not.toContain("This audio is queued and unheard.");
    } finally { await session.end(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("continues after a listening acknowledgment and keeps only the rendered prefix of cut narration", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    const socket = t.socket();
    try {
      t.audio().passageSeconds = 5;
      await speak(socket, "Explain for five minutes", "start", { ...startArgs, goal: "duration", targetSeconds: 300 });
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: "The first sentence has played." } } });
      t.audio().finish();
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: " This second sentence is queued." } } });
      socket.receive({ voiceActivity: { type: "ACTIVITY_START" }, serverContent: { interrupted: true } });
      socket.receive({ serverContent: { turnComplete: true } });
      tool(socket, "unexpected-delegate", FISH_DELEGATE_TOOL, {});
      socket.receive({ voiceActivity: { type: "ACTIVITY_END" }, serverContent: { inputTranscription: { text: "Achha." } } });
      await advance(550);
      expect(t.delegate).not.toHaveBeenCalled();
      expect(prompts(socket)).toHaveLength(1);
      expect(payload(prompts(socket)[0]!)).toMatchObject({ remainingSeconds: 295, lastHeardPassage: "The first sentence has played." });
      expect(t.callbacks.onAgentResponseFinal.mock.calls.flat().map(({ text }) => text)).toEqual(["The first sentence has played."]);
    } finally { await session.end(); }
  });

  it("N05 renews several credentials, falls back when a handle is rejected, and sends one restored context per socket", async () => {
    const credential = (index: number) => ({ ...SESSION, token: `auth_tokens/fresh${index}`, resume_expires_at: new Date(Date.now() + 12_000).toISOString() });
    let issued = 0;
    const renew = vi.fn(async () => credential(++issued));
    const t = harness({ native: true, renew, token: credential(0) });
    const session = await t.connect();
    try {
      t.audio().passageSeconds = 15;
      await speak(t.socket(), "Explain the entire mission and do not summarize it.", "start", { ...startArgs, goal: "content" });
      for (let i = 0; i < 7; i++) {
        const old = t.socket();
        const stale = old.onmessage!;
        passage(old, i + 1);
        await advance(16_000);
        old.receive({ goAway: { timeLeft: "10s" }, sessionResumptionUpdate: { resumable: true, newHandle: `clean-${i}` } });
        t.audio().finish();
        await advance(1);
        expect(old.closed).toBe(1000);
        expect(t.socket()).not.toBe(old);
        if (i === 0) {
          t.socket().open();
          expect(t.socket().sent[0]?.setup.sessionResumption).toEqual({ handle: "clean-0" });
          t.socket().drop(1008);
          await advance(10_000);
          t.socket().open();
          expect(t.socket().sent[0]?.setup.sessionResumption).toEqual({});
          t.socket().receive({ setupComplete: {} });
        } else connect(t);
        stale({ data: JSON.stringify({ serverContent: { ...audio, outputTranscription: { text: "STALE" }, turnComplete: true } }) });
        await advance(120);
        expect(prompts(t.socket())).toHaveLength(1);
        expect(payload(prompts(t.socket())[0]!)).toMatchObject({
          rollingContinuity: expect.stringContaining(`Next section ${i + 2}.`), lastHeardPassage: expect.stringContaining(`section ${i + 1}`),
        });
      }
      expect(renew).toHaveBeenCalledTimes(8);
      expect(t.audios).toHaveLength(1);
      expect(t.callbacks.onAgentResponseFinal).toHaveBeenCalledTimes(7);
    } finally { await session.end(); }
    expect(t.sockets.every((socket) => !socket.onmessage && !socket.onclose)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("N06 bounds empty and repeated generations while ordinary short questions never start a loop", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      const socket = t.socket();
      socket.receive({ serverContent: { ...audio, inputTranscription: { text: "What is two plus two?" }, outputTranscription: { text: "Four." }, turnComplete: true } });
      t.audio().finish();
      await advance(3_000);
      expect(prompts(socket)).toHaveLength(0);
      t.audio().passageSeconds = 10;
      await speak(socket, "Keep going until I stop it.", "start", { ...startArgs, goal: "until_stopped" });
      const repeated = "A complete passage at the northern observatory.";
      passage(socket, 1, "more", repeated);
      t.audio().finish();
      await advance(120);
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: repeated }, generationComplete: true, turnComplete: true } });
      expect(t.audio().playing).toBe(0);
      await advance(120);
      for (let i = 0; i < 2; i++) {
        socket.receive({ serverContent: { generationComplete: true, turnComplete: true } });
        await advance(120);
      }
      expect(prompts(socket)).toHaveLength(3);
      expect(t.callbacks.onAgentResponseFinal.mock.calls.flat().filter(({ text }) => text === repeated)).toHaveLength(1);
      expect(t.callbacks.onNotice).toHaveBeenCalledWith(expect.stringContaining("stopped making progress"));
      expect(t.callbacks.onDisconnect).not.toHaveBeenCalled();
    } finally { await session.end(); }
  });

  it.each([false, true])("cuts a split replay while audio is still queued (same passage: %s)", async (samePassage) => {
    const t = harness({ native: true });
    const session = await t.connect();
    const socket = t.socket();
    const previous = "Mira stepped carefully through the ruined courtyard and noticed the gardener waving from the stone steps by the well.";
    const next = "Deep below the observatory, a spring was flooding a tunnel nobody had mapped before.";
    try {
      t.audio().passageSeconds = 8;
      await speak(socket, "Tell the story until I stop it.", "start", { ...startArgs, goal: "until_stopped" });
      if (samePassage) socket.receive({ serverContent: { ...audio, outputTranscription: { text: previous } } });
      else passage(socket, 1, "more", previous);
      t.audio().finish();
      if (!samePassage) await advance(120);

      socket.receive({ serverContent: { ...audio, outputTranscription: { text: " Mira stepped carefully through the " } } });
      expect(t.audio().playing).toBe(1);
      socket.receive({ serverContent: { outputTranscription: { text: "ruined courtyard and noticed the gardener " } } });
      expect(t.audio().playing).toBe(0);
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: "waving from the stone steps by the well." } } });
      expect(t.audio().playing).toBe(0);
      socket.receive({ serverContent: { generationComplete: true, turnComplete: true } });
      await advance(120);

      expect(payload(prompts(socket).at(-1)!)).toMatchObject({ lastHeardPassage: previous });
      passage(socket, 2, "more", next);
      t.audio().finish();
      expect(t.audio().heard).toBe(16);
      expect(t.callbacks.onAgentResponseFinal.mock.calls.flat().map(({ text }) => text)).toEqual([previous, next]);
    } finally { await session.end(); }
  });

  it("N07 stops an active narration on quota instead of minting more credentials", async () => {
    const renew = vi.fn(async () => SESSION);
    const t = harness({ native: true, renew });
    const session = await t.connect();
    await speak(t.socket(), "Give a long explanation.", "start", { ...startArgs, goal: "content" });
    t.socket().drop(1008, "RESOURCE_EXHAUSTED");
    await advance(120_000);
    expect(renew).not.toHaveBeenCalled();
    expect(t.callbacks.onDisconnect).toHaveBeenCalledExactlyOnceWith({ reason: "gemini_quota" });
    expect(t.audio().closed).toBe(true);
    await session.end();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("N12 recovers a silent provider socket and stops retrying a permanently unavailable network", async () => {
    const renew = vi.fn<() => Promise<LiveGeminiSession>>()
      .mockResolvedValueOnce({ ...SESSION, token: "auth_tokens/restored" })
      .mockRejectedValue(new Error("network unavailable"));
    const t = harness({ native: true, renew });
    const session = await t.connect();
    try {
      const old = t.socket();
      t.audio().passageSeconds = 20;
      await speak(old, "Give me a five minute explanation.", "start", { ...startArgs, goal: "duration", targetSeconds: 300 });
      passage(old, 1);
      t.audio().finish();
      await advance(120);
      expect(prompts(old)).toHaveLength(1);
      // This generation emits neither PCM nor turnComplete.
      await advance(20_001);
      expect(old.closed).toBe(1000);
      expect(t.socket()).not.toBe(old);
      connect(t);
      t.socket().receive({ serverContent: { ...audio, outputTranscription: { text: "Replay from before the restored boundary" }, turnComplete: true } });
      expect(t.audio().idle()).toBe(true);
      await advance(120);
      expect(payload(prompts(t.socket())[0]!)).toMatchObject({ remainingSeconds: 280, lastHeardPassage: expect.stringContaining("section 1") });
      t.socket().drop();
      await advance(10_001);
      expect(renew).toHaveBeenCalledTimes(2);
      expect(t.callbacks.onDisconnect).toHaveBeenCalledExactlyOnceWith({ reason: "connection_lost" });
      expect(t.audio().closed).toBe(true);
    } finally { await session.end(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("N13 checks premature exhaustion and wraps up a timed response even when a checkpoint is missing", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      const socket = t.socket();
      t.audio().passageSeconds = 20;
      await speak(socket, "Cover this information in about forty seconds.", "start", { ...startArgs, goal: "duration", targetSeconds: 40 });
      passage(socket, 1, "exhausted");
      t.audio().finish();
      await advance(120);
      expect(prompts(socket)[0]).toContain("confirm exhausted");
      const withoutCheckpoint = (text: string) => {
        socket.receive({ serverContent: { ...audio, outputTranscription: { text }, turnComplete: true } });
        t.audio().finish();
      };
      withoutCheckpoint("Mina takes a second set of measurements.");
      await advance(120);
      expect(payload(prompts(socket)[1]!)).toMatchObject({ remainingSeconds: 0 });
      withoutCheckpoint("The team files the observation and closes the dome.");
      await advance(500);
      expect(prompts(socket)).toHaveLength(2);
    } finally { await session.end(); }
  });
});

describe("native Gemini 4 speech", () => {
  const audio = { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] } };

  it("V04 ignores unsupported and corrupt audio chunks while a valid PCM chunk still plays", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      t.socket().receive({ serverContent: { modelTurn: { parts: [
        { inlineData: { mimeType: "audio/ogg", data: AUDIO } },
        { inlineData: { mimeType: "audio/pcm;rate=16000", data: AUDIO } },
        { inlineData: { mimeType: "audio/pcm;rate=24000", data: "!BAD!" } },
        { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQ==" } },
        ...audio.modelTurn.parts,
      ] }, turnComplete: true } });
      expect(t.audio().played).toEqual([4]);
      expect(t.callbacks.onAgentAudioChunk).toHaveBeenCalledTimes(1);
    } finally { await session.end(); }
  });

  it("V01 persists the finalized caller transcript before its already-played answer", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    const order: string[] = [];
    t.callbacks.onUserTranscript.mockImplementation(({ final }) => { if (final) order.push("caller"); });
    t.callbacks.onAgentResponseFinal.mockImplementation(() => order.push("voice"));
    try {
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_START" }, serverContent: { inputTranscription: { text: "तुम कैसे हो?" } } });
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_END" } });
      t.socket().receive({ serverContent: { ...audio, outputTranscription: { text: "मैं ठीक हूँ!" }, turnComplete: true } });
      t.audio().finish();
      await vi.advanceTimersByTimeAsync(450);
      expect(order).toEqual(["caller", "voice"]);
    } finally {
      await session.end();
      vi.useRealTimers();
    }
  });

  it("R01 rejects server loss while microphone permission is unresolved and releases the audio", async () => {
    const mic = Promise.withResolvers<void>();
    const t = harness({ native: true, micGate: mic.promise });
    const failed = t.starting.catch((error: unknown) => error);
    t.socket().open();
    t.socket().receive({ setupComplete: {} });
    try {
      t.socket().drop(1011);
      expect(await Promise.race([failed, settle().then(() => "pending")])).toMatchObject({ code: "gemini_1011" });
      expect(t.audio().closed).toBe(true);
    } finally {
      mic.resolve();
    }
    await settle();
    expect(t.callbacks.onConnect).not.toHaveBeenCalled();
    expect(t.callbacks.onDisconnect).not.toHaveBeenCalled();
  });

  it("R02 exhausts five resumptions and two renewal attempts without progress, then releases capture and timers", async () => {
    vi.useFakeTimers();
    const renew = vi.fn(async () => ({ ...SESSION, token: "auth_tokens/fresh" }));
    const t = harness({ native: true, renew });
    const session = await t.connect();
    try {
      for (let i = 0; i < 5; i++) {
        t.socket().receive({ sessionResumptionUpdate: { resumable: true, newHandle: `retry-${i}` } });
        t.socket().drop();
        await vi.advanceTimersByTimeAsync(4_500);
        t.socket().open();
        expect(t.socket().sent[0]).toMatchObject({ setup: { sessionResumption: { handle: `retry-${i}` } } });
        t.socket().receive({ setupComplete: {} });
      }
      t.socket().drop();
      await vi.advanceTimersByTimeAsync(0);
      expect(renew).toHaveBeenCalledTimes(1);
      t.socket().open();
      t.socket().receive({ setupComplete: {} });
      t.socket().drop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(renew).toHaveBeenCalledTimes(2);
      t.socket().open();
      t.socket().receive({ setupComplete: {} });
      t.socket().drop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.sockets).toHaveLength(8);
      expect(t.callbacks.onDisconnect).toHaveBeenCalledExactlyOnceWith({ reason: "connection_lost" });
      expect(t.audio().closed).toBe(true);
      expect(t.audios).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await session.end();
      vi.useRealTimers();
    }
  });

  it("keeps the mic live through a barge-in and persists only finished playback", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      t.socket().receive({ serverContent: { ...audio, outputTranscription: { text: "The first answer" } } });
      t.audio().mic!(new Int16Array([1, 2]).buffer);
      expect(t.socket().sent.at(-1)).toHaveProperty("realtimeInput.audio");
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_START" } });
      expect(t.audio().idle()).toBe(true);
      t.socket().receive({ serverContent: { interrupted: true, inputTranscription: { text: "Wait" } } });
      t.socket().receive({ serverContent: { ...audio, turnComplete: true, outputTranscription: { text: "stale answer" } } });
      expect(t.audio().played).toEqual([4]);
      expect(t.callbacks.onAgentAudioChunk).toHaveBeenCalledTimes(1);
      expect(t.audio().flushed).toBe(1);
      expect(t.callbacks.onAgentResponseFinal).not.toHaveBeenCalled();
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_END" } });
      await quiet();
      t.socket().receive({ serverContent: { ...audio, turnComplete: true, outputTranscription: { text: "New answer" } } });
      expect(t.callbacks.onAgentResponseFinal).not.toHaveBeenCalled();
      t.audio().finish();
      expect(t.callbacks.onAgentResponseFinal).toHaveBeenCalledExactlyOnceWith({ segmentId: "a1", text: "New answer" });
    } finally {
      await session.end();
    }
  });

  it("holds incomplete spoken work through a brief hesitation without delaying a complete request", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      const receive = (text: string, id: string) => {
        t.socket().receive({ voiceActivity: { type: "ACTIVITY_START" } });
        t.socket().receive({ toolCall: { functionCalls: [{ id, name: FISH_DELEGATE_TOOL }] } });
        t.socket().receive({ voiceActivity: { type: "ACTIVITY_END" }, serverContent: { inputTranscription: { text } } });
      };
      receive("Research the schedule and", "first");
      await vi.advanceTimersByTimeAsync(600);
      expect(t.delegate).not.toHaveBeenCalled();
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_START" }, serverContent: { inputTranscription: { text: " compare the next two dates." } } });
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_END" } });
      await vi.advanceTimersByTimeAsync(401);
      expect(t.delegate).toHaveBeenCalledTimes(1);
      expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", final: true, text: "Research the schedule and compare the next two dates." });
      receive("Look up the next flight.", "second");
      await vi.advanceTimersByTimeAsync(401);
      expect(t.delegate).toHaveBeenCalledTimes(2);
    } finally {
      await session.end();
      vi.useRealTimers();
    }
  });

  it("coalesces a late request, deduplicates provider tool calls and sends confirmed results when idle", async () => {
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      const call = { toolCall: { functionCalls: [{ id: "work-1", name: FISH_DELEGATE_TOOL }] } };
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_START" } });
      t.socket().receive(call);
      expect(t.delegate).not.toHaveBeenCalled();
      t.socket().receive({ serverContent: { inputTranscription: { text: "Use only the approved file." } } });
      session.sendWorkUpdate?.("A previous task finished.", true);
      expect(t.socket().sent.some((event) => "clientContent" in event)).toBe(false);
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_END" } });
      await quiet();
      t.socket().receive(call);
      expect(t.delegate).toHaveBeenCalledExactlyOnceWith({}, { callId: "work-1" });
      expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ final: true, text: "Use only the approved file.", segmentId: "s0" });
      expect(t.socket().sent).toContainEqual({ toolResponse: { functionResponses: [{ id: "work-1", name: FISH_DELEGATE_TOOL, scheduling: "WHEN_IDLE", response: { result: "On it." } }] } });
      expect(t.socket().sent.some(event => event.realtimeInput?.text)).toBe(false);
      t.socket().receive({ serverContent: { turnComplete: true, interactionStatus: "IDLE" } });
      expect(t.socket().sent).toContainEqual({ realtimeInput: {
        text: `${LIVE_VOICE_CONTEXT_PREFIX} Give the caller a spoken update from this work record: "A previous task finished."`,
      } });
    } finally {
      await session.end();
    }
  });

  it("resumes once on a new socket and renews after Google rejects the handle", async () => {
    const renew = vi.fn(async () => ({ ...SESSION, token: "auth_tokens/fresh" }));
    const t = harness({ native: true, renew });
    const session = await t.connect();
    try {
      const old = t.socket();
      old.receive({ sessionResumptionUpdate: { resumable: true, newHandle: "fixture-resume" }, goAway: {} });
      old.drop();
      await quiet();
      expect(t.sockets).toHaveLength(2);
      old.receive({ serverContent: { ...audio, outputTranscription: { text: "Stale" } } });
      expect(t.audio().played).toEqual([]);
      t.socket().open();
      expect(t.socket().sent.at(-1)).toMatchObject({ setup: { sessionResumption: { handle: "fixture-resume" } } });
      t.socket().drop(1008);
      await settle();
      expect(renew).toHaveBeenCalledTimes(1);
      expect(t.socket().url).toContain("auth_tokens%2Ffresh");
      t.socket().open();
      t.socket().receive({ setupComplete: {} });
      expect(t.socket().sent[0]).toMatchObject({ setup: { sessionResumption: {} } });
      expect(t.callbacks.onConnect).toHaveBeenCalledTimes(1);
      expect(t.audios).toHaveLength(1);
    } finally {
      await session.end();
    }
  });

  it("keeps capturing across socket recovery and never sends audio captured before mute or hang-up", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    const packets = (socket: FakeSocket) => socket.sent.flatMap(event => event.realtimeInput?.audio ? [event.realtimeInput.audio.data] : []);
    const frame = (sample: number) => t.audio().mic!(new Int16Array([sample]).buffer);
    const reconnect = async () => {
      await vi.advanceTimersByTimeAsync(1000);
      t.socket().open();
      t.socket().receive({ setupComplete: {}, sessionResumptionUpdate: { resumable: true, newHandle: "after-reconnect" } });
    };
    try {
      const original = t.socket();
      original.receive({ sessionResumptionUpdate: { resumable: true, newHandle: "before-reconnect" } });
      frame(1);
      original.drop();
      frame(2);
      frame(3);
      expect(t.audio().setMicEnabled).not.toHaveBeenCalledWith(false);
      expect(packets(original)).toEqual([btoa("\x01\x00")]);
      await reconnect();
      frame(4);
      expect(packets(t.socket())).toEqual([btoa("\x02\x00"), btoa("\x03\x00"), btoa("\x04\x00")]);
      t.socket().drop();
      frame(5);
      await session.setMicMuted(true);
      frame(6);
      await reconnect();
      expect(packets(t.socket())).toEqual([]);
      await session.setMicMuted(false);
      frame(7);
      expect(packets(t.socket())).toEqual([btoa("\x07\x00")]);
      t.socket().drop();
      await session.setMicMuted(true);
      await session.setMicMuted(false);
      expect(t.audio().setMicEnabled).toHaveBeenLastCalledWith(true);
      frame(8);
      await session.end();
      await vi.advanceTimersByTimeAsync(5000);
      expect(t.sockets).toHaveLength(3);
    } finally { await session.end(); vi.useRealTimers(); }
  });

  it("drains queued PCM without a new capture event and retries only the unsent head after a socket write failure", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    const frames = (socket: FakeSocket) => socket.sent.flatMap(packet => packet.realtimeInput?.audio?.data ?? []);
    const capture = (sample: number) => t.audio().mic!(new Int16Array([sample]).buffer);
    const a = t.socket();
    try {
      a.receive({ sessionResumptionUpdate: { resumable: true, newHandle: "pcm-resume" } });
      capture(1);
      a.bufferedAmount = 100_000;
      capture(2);
      a.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(41);
      expect(frames(a)).toEqual([btoa("\x01\x00"), btoa("\x02\x00")]);
      const send = vi.spyOn(a, "send").mockImplementationOnce(() => { throw new Error("socket write did not enqueue"); });
      capture(3);
      expect(a.closed).toBe(4000);
      expect(send).toHaveBeenCalledTimes(1);
      a.drop(4000);
      capture(4);
      await vi.advanceTimersByTimeAsync(1000);
      t.socket().open();
      t.socket().receive({ setupComplete: {} });
      expect(frames(a)).toHaveLength(2);
      expect(frames(t.socket())).toEqual([btoa("\x03\x00"), btoa("\x04\x00")]);
      t.socket().bufferedAmount = 100_000;
      capture(5);
      await session.end();
      await vi.advanceTimersByTimeAsync(3000);
      expect(frames(t.socket())).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await session.end(); vi.useRealTimers(); }
  });

  it("gives Gemini recovered speech before pending notifications even when the utterance ended during a long reconnect", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      t.socket().receive({ sessionResumptionUpdate: { resumable: true, newHandle: "queued-speech" } });
      t.socket().drop();
      t.audio().mic!(new Int16Array(640).fill(800).buffer);
      session.sendWorkUpdate?.("The earlier assignment is done.", true);
      await vi.advanceTimersByTimeAsync(3000);
      const socket = t.socket();
      socket.open();
      socket.receive({ setupComplete: {} });
      expect(socket.sent.filter(entry => entry.realtimeInput)).toEqual([expect.objectContaining({ realtimeInput: { audio: expect.anything() } })]);
      socket.receive({ voiceActivity: { type: "ACTIVITY_START" } });
      socket.receive({ voiceActivity: { type: "ACTIVITY_END" }, serverContent: { inputTranscription: { text: "Which word rhymes with night?" } } });
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: "Light." }, turnComplete: true, interactionStatus: "IDLE" } });
      t.audio().finish();
      await vi.advanceTimersByTimeAsync(900);
      expect(socket.sent.filter(entry => entry.realtimeInput?.text)).toHaveLength(1);
      expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", final: true, text: "Which word rhymes with night?" });
    } finally { await session.end(); vi.useRealTimers(); }
  });

  it("fences a pending announcement before its first audio when the caller cuts in", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    const socket = t.socket();
    const updates = () => socket.sent.flatMap(entry => entry.realtimeInput?.text ?? []);
    try {
      session.sendWorkUpdate?.("request alpha: The report is attached.", true);
      socket.receive({ voiceActivity: { type: "ACTIVITY_START" } });
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: "Late report announcement." } } });
      expect(t.audio().played).toEqual([]);
      socket.receive({ serverContent: { interrupted: true } });
      socket.receive({ serverContent: { turnComplete: true, interactionStatus: "IDLE" } });
      socket.receive({ voiceActivity: { type: "ACTIVITY_END" } });
      await vi.advanceTimersByTimeAsync(800);
      expect(updates()).toHaveLength(1);
      socket.receive({ serverContent: { ...audio, outputTranscription: { text: "Saturn." }, turnComplete: true, interactionStatus: "IDLE" } });
      t.audio().finish();
      expect(t.audio().played).toHaveLength(1);
      expect(t.callbacks.onUserTranscript).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(450);
      expect(updates()).toHaveLength(1);
      socket.receive({ serverContent: { inputTranscription: { text: "Which planet has rings?" } } });
      await vi.advanceTimersByTimeAsync(450);
      expect(updates()).toEqual([updates()[0], updates()[0]]);
      expect(updates()[0]).toContain("request alpha");
      expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", final: true, text: "Which planet has rings?" });
      expect(t.callbacks.onAgentResponseFinal.mock.calls.map(([event]) => event.text)).toEqual(["Saturn."]);
    } finally { await session.end(); vi.useRealTimers(); }
  });

  it("gives each spoken work update its own idle turn", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      session.sendWorkUpdate?.("First result", true);
      session.sendWorkUpdate?.("Second result", true);
      const updates = () => t.socket().sent.filter((entry) => "realtimeInput" in entry);
      expect(updates()).toHaveLength(1);
      t.socket().receive({ serverContent: { ...audio, turnComplete: true, outputTranscription: { text: "The first result is ready." } } });
      expect(updates()).toHaveLength(1);
      t.audio().finish();
      expect(updates()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(450);
      expect(updates()).toHaveLength(2);
    } finally {
      await session.end();
      vi.useRealTimers();
    }
  });

  it.each(["provider activity", "microphone signal"])("returns a delayed acceptance as quiet context after the caller moves on (%s)", async (signal) => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    const receipt = Promise.withResolvers<string>();
    t.delegate.mockImplementationOnce(() => receipt.promise);
    try {
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_START" } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "background", name: FISH_DELEGATE_TOOL }] } });
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_END" }, serverContent: { inputTranscription: { text: "Use the worker to compare the reports." } } });
      await vi.advanceTimersByTimeAsync(450);
      expect(t.delegate).toHaveBeenCalledTimes(1);
      if (signal === "provider activity") t.socket().receive({ voiceActivity: { type: "ACTIVITY_START" } });
      else t.audio().mic!(new Int16Array(640).fill(600).buffer);
      receipt.resolve("Task background-id was accepted. Acknowledge that it was accepted and wait for the result.");
      await vi.advanceTimersByTimeAsync(0);
      expect(t.socket().sent.at(-1)).toMatchObject({ toolResponse: { functionResponses: [{
        id: "background", scheduling: "SILENT", response: { result: expect.stringContaining("Task background-id was accepted.") },
      }] } });
      expect(t.socket().sent.at(-1)?.toolResponse.functionResponses[0].response.result).not.toContain("Acknowledge");
    } finally { await session.end(); vi.useRealTimers(); }
  });

  it("retries a text-only work reply once and gives the next result its own audible turn", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    try {
      const updates = () => t.socket().sent.filter(entry => "realtimeInput" in entry);
      session.sendWorkUpdate?.("The answer is 1,008.", true);
      session.sendWorkUpdate?.("The report is available.", true);
      t.socket().receive({ serverContent: { turnComplete: true, interactionStatus: "IDLE", outputTranscription: { text: "The answer is 1,008." } } });
      expect(updates()).toHaveLength(2);
      expect(updates()[1]).toEqual(updates()[0]);
      t.socket().receive({ serverContent: { ...audio, turnComplete: true, interactionStatus: "IDLE", outputTranscription: { text: "The answer is 1,008." } } });
      expect(updates()).toHaveLength(2);
      t.audio().finish();
      await vi.advanceTimersByTimeAsync(450);
      expect(updates()).toHaveLength(3);
      expect(JSON.stringify(updates()[2])).toContain("The report is available.");
      expect(t.callbacks.onAgentResponseFinal).toHaveBeenCalledTimes(1);
    } finally { await session.end(); vi.useRealTimers(); }
  });

  it("sends every caller frame and prioritizes consecutive turns over queued, interrupted work", async () => {
    vi.useFakeTimers();
    const t = harness({ native: true });
    const session = await t.connect();
    const sent = () => t.socket().sent.flatMap(event => event.realtimeInput?.text ? [event.realtimeInput.text as string] : []);
    const mic = new Int16Array(640).fill(600).buffer;
    const speak = (text: string) => {
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_START" } });
      for (let i = 0; i < 20; i++) t.audio().mic!(mic);
      t.socket().receive({ voiceActivity: { type: "ACTIVITY_END" }, serverContent: { inputTranscription: { text } } });
    };
    const answer = (text: string) => {
      t.socket().receive({ serverContent: { ...audio, outputTranscription: { text }, turnComplete: true, interactionStatus: "IDLE" } });
      t.audio().finish();
    };
    try {
      t.audio().passageSeconds = 1;
      t.audio().mic!(mic);
      session.sendWorkUpdate?.("First result: 143 is eleven times thirteen.", true);
      expect(sent()).toHaveLength(0);
      speak("What is the capital of Australia?");
      await vi.advanceTimersByTimeAsync(450);
      expect(sent()).toHaveLength(0);
      answer("Canberra.");
      await vi.advanceTimersByTimeAsync(450);
      expect(sent()).toHaveLength(1);
      t.socket().receive({ serverContent: { ...audio, outputTranscription: { text: "The first result is" } } });
      session.sendWorkUpdate?.("Second result: the report is attached.", true);
      speak("What colour is a ripe lime?");
      expect(t.audio().idle()).toBe(true);
      t.socket().receive({ serverContent: { interrupted: true } });
      t.socket().receive({ serverContent: { ...audio, outputTranscription: { text: "stale" }, turnComplete: true } });
      await vi.advanceTimersByTimeAsync(450);
      expect(sent()).toHaveLength(1);
      answer("Green.");
      await vi.advanceTimersByTimeAsync(450);
      expect(sent()[1]).toBe(sent()[0]);
      answer("143 is eleven times thirteen.");
      await vi.advanceTimersByTimeAsync(450);
      expect(sent()).toHaveLength(3);
      expect(sent()[2]).toContain("report is attached");
      answer("The report is attached in chat.");
      expect(t.socket().sent.filter(event => event.realtimeInput?.audio)).toHaveLength(41);
      expect(t.callbacks.onUserTranscript.mock.calls.flatMap(([event]) => event.final ? [event.text] : [])).toEqual([
        "What is the capital of Australia?", "What colour is a ripe lime?",
      ]);
      expect(t.callbacks.onAgentResponseFinal.mock.calls.map(([event]) => event.text)).toEqual([
        "Canberra.", "Green.", "143 is eleven times thirteen.", "The report is attached in chat.",
      ]);
    } finally {
      await session.end();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });
});

describe("a Gemini Live session", () => {
  it("connects with the token, sends only the model and resumption, and joins once Gemini and the microphone are ready", async () => {
    const t = harness();
    expect(t.socket().url).toBe(`${SESSION.ws_url}?access_token=auth_tokens%2Fa%20b`);
    expect(t.socket().binaryType).toBe("arraybuffer");
    t.socket().open();
    expect(t.socket().sent).toEqual([{ setup: { model: SESSION.model, sessionResumption: {} } }]);
    expect(t.callbacks.onConnect).not.toHaveBeenCalled();
    t.socket().receive({ setupComplete: {} }, true);
    await t.starting;
    expect(t.callbacks.onConnect).toHaveBeenCalledWith({ sessionId: "gemini_1" });
    t.audio().mic!(new Int16Array([1, 2]).buffer);
    expect(t.socket().sent.at(-1)).toEqual({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: btoa(String.fromCharCode(1, 0, 2, 0)) } } });
  });

  it("rejects as the browser does when the microphone is refused, and closes the connection", async () => {
    const t = harness({ denied: true });
    t.socket().open();
    t.socket().receive({ setupComplete: {} });
    await expect(t.starting).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(t.socket().closed).toBe(1000);
    expect(t.audio().closed).toBe(true);
    expect(t.callbacks.onConnect).not.toHaveBeenCalled();
  });

  it("rejects when Gemini closes before the setup is taken", async () => {
    const t = harness();
    t.socket().open();
    t.socket().drop(1008);
    await expect(t.starting).rejects.toMatchObject({ code: "gemini_1008" });
  });

  it("plays the agent, speaking until its turn is done and played, then listening", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] } } });
    expect(t.audio().played).toEqual([4]);
    expect(t.callbacks.onModeChange).toHaveBeenLastCalledWith("speaking");
    t.socket().receive({ serverContent: { turnComplete: true } });
    expect(t.callbacks.onModeChange).toHaveBeenCalledTimes(1);
    t.audio().finish();
    expect(t.callbacks.onModeChange).toHaveBeenLastCalledWith("listening");
  });

  it("stops the agent's audio when the person talks over it", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: AUDIO } }] } } });
    t.socket().receive({ serverContent: { interrupted: true } });
    expect(t.audio().flushed).toBe(1);
    expect(t.callbacks.onModeChange).toHaveBeenLastCalledWith("listening");
  });

  it("captions the person as they speak, final once the agent answers, and the agent's whole turn", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ serverContent: { inputTranscription: { text: "check " } } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "my mail" } } });
    expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", text: "check my mail", final: false });
    t.socket().receive({ serverContent: { outputTranscription: { text: "Sure, " } } });
    expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", text: "check my mail", final: true });
    t.socket().receive({ serverContent: { outputTranscription: { text: "checking." } } });
    expect(t.callbacks.onAgentResponseDelta).toHaveBeenLastCalledWith({ segmentId: "a1", text: "Sure, checking." });
    t.socket().receive({ serverContent: { turnComplete: true } });
    t.socket().receive({ serverContent: { outputTranscription: { text: "Done." } } });
    expect(t.callbacks.onAgentResponseDelta).toHaveBeenLastCalledWith({ segmentId: "a1", text: "Done." });
  });

  it("hands a delegate call over once what was heard is final, and answers Gemini when the agent is idle", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ serverContent: { inputTranscription: { text: "book a table" } } });
    t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: { request: "book a table" } }] } });
    expect(t.delegate).not.toHaveBeenCalled();
    await quiet();
    expect(t.callbacks.onUserTranscript).toHaveBeenLastCalledWith({ segmentId: "s0", text: "book a table", final: true });
    expect(t.delegate).toHaveBeenCalledWith({ request: "book a table" }, { callId: "fc_1" });
    await settle();
    expect(t.socket().sent.at(-1)).toEqual({ toolResponse: { functionResponses: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, response: { result: "On it.", scheduling: "WHEN_IDLE" } }] } });
  });

  it("passes the bot's updates on, answering only those meant to be heard", async () => {
    const t = harness();
    const session = await t.connect();
    session.sendUserMessage("[OpenMausBot] two emails", { audio: true });
    session.sendUserMessage("[OpenMausBot] still looking", { audio: false });
    expect(t.socket().sent.slice(-2)).toEqual([
      { clientContent: { turns: [{ role: "user", parts: [{ text: "[OpenMausBot] two emails" }] }], turnComplete: true } },
      { clientContent: { turns: [{ role: "user", parts: [{ text: "[OpenMausBot] still looking" }] }], turnComplete: false } },
    ]);
  });

  it("holds the bot's updates while the agent speaks, so they do not cut it off", async () => {
    const t = harness();
    const session = await t.connect();
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: AUDIO } }] } } });
    session.sendUserMessage("[OpenMausBot] two emails", { audio: true });
    expect(t.socket().sent.at(-1)).not.toHaveProperty("clientContent");
    t.socket().receive({ serverContent: { turnComplete: true } });
    expect(t.socket().sent.at(-1)).not.toHaveProperty("clientContent");
    t.audio().finish();
    expect(t.socket().sent.at(-1)).toEqual({ clientContent: { turns: [{ role: "user", parts: [{ text: "[OpenMausBot] two emails" }] }], turnComplete: true } });
  });

  it("sends no microphone audio while muted", async () => {
    const t = harness();
    const session = await t.connect();
    await session.setMicMuted(true);
    expect(t.socket().sent.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
    const sent = t.socket().sent.length;
    t.audio().mic!(new Int16Array([1]).buffer);
    expect(t.socket().sent).toHaveLength(sent);
    expect(t.audio().micDropped).toBe(0);
    await session.setMicMuted(false);
    expect(t.audio().micDropped, "audio buffered while muted is dropped on unmute").toBe(1);
    expect(t.audio().setMicEnabled).not.toHaveBeenCalled();
    t.audio().mic!(new Int16Array([1]).buffer);
    expect(t.socket().sent).toHaveLength(sent + 1);
  });

  it("hands a delegate call over only after what was heard, when Gemini sends the call first", async () => {
    vi.useFakeTimers();
    try {
      const t = harness();
      await t.connect();
      const order: string[] = [];
      t.callbacks.onUserTranscript.mockImplementation(({ final }: { final: boolean }) => { if (final) order.push("heard"); });
      t.delegate.mockImplementation(async () => { order.push("delegate"); return "On it."; });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
      expect(t.delegate).not.toHaveBeenCalled();
      t.socket().receive({ serverContent: { inputTranscription: { text: "book " } } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "a table" } } });
      expect(t.delegate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["heard", "delegate"]);
      expect(t.callbacks.onUserTranscript).toHaveBeenCalledWith({ segmentId: "s0", text: "book a table", final: true });
      // A call with no words heard at all still goes through.
      t.socket().receive({ serverContent: { turnComplete: true } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_2", name: FISH_DELEGATE_TOOL, args: {} }] } });
      vi.advanceTimersByTime(1_999);
      expect(t.delegate).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(t.delegate).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the rest of the words when Gemini calls while they are still coming, and a later call for its own", async () => {
    vi.useFakeTimers();
    try {
      const t = harness();
      await t.connect();
      const order: string[] = [];
      t.callbacks.onUserTranscript.mockImplementation(({ final, text }: { final: boolean; text: string }) => { if (final) order.push(text); });
      t.delegate.mockImplementation(async () => { order.push("delegate"); return "On it."; });
      t.socket().receive({ serverContent: { inputTranscription: { text: "book " } } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "a table" } } });
      expect(t.delegate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["book a table", "delegate"]);
      // Gemini waits for the answer without ending its turn; the next call is for words not yet heard.
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_2", name: FISH_DELEGATE_TOOL, args: {} }] } });
      expect(t.delegate).toHaveBeenCalledTimes(1);
      t.socket().receive({ serverContent: { inputTranscription: { text: "and a taxi" } } });
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["book a table", "delegate", "and a taxi", "delegate"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a held call waiting for the rest of the words when the agent's audio comes between them", async () => {
    vi.useFakeTimers();
    try {
      const t = harness();
      await t.connect();
      const order: string[] = [];
      t.callbacks.onUserTranscript.mockImplementation(({ final, text }: { final: boolean; text: string }) => { if (final) order.push(text); });
      t.delegate.mockImplementation(async () => { order.push("delegate"); return "On it."; });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "book " } } });
      t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: AUDIO } }] } } });
      t.socket().receive({ serverContent: { outputTranscription: { text: "Sure." } } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "a table" } } });
      expect(t.delegate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["book a table", "delegate"]);
      // Words made final by the agent's audio before a call came still wait a moment for more.
      t.socket().receive({ serverContent: { turnComplete: true } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "and a " } } });
      t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: AUDIO } }] } } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_2", name: FISH_DELEGATE_TOOL, args: {} }] } });
      t.socket().receive({ serverContent: { inputTranscription: { text: "taxi" } } });
      expect(t.delegate).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(400);
      expect(order).toEqual(["book a table", "delegate", "and a ", "taxi", "delegate"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a call Gemini cancels: a held one never runs, a running one's answer is not sent", async () => {
    vi.useFakeTimers();
    try {
      const t = harness();
      await t.connect();
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
      t.socket().receive({ toolCallCancellation: { ids: ["fc_1"] } });
      vi.advanceTimersByTime(2_000);
      expect(t.delegate).not.toHaveBeenCalled();
      let finish: (value: string) => void = () => undefined;
      t.delegate.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
      t.socket().receive({ serverContent: { inputTranscription: { text: "book a table" } } });
      t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_2", name: FISH_DELEGATE_TOOL, args: {} }] } });
      vi.advanceTimersByTime(400);
      expect(t.delegate).toHaveBeenCalledTimes(1);
      t.socket().receive({ toolCallCancellation: { ids: ["fc_2"] } });
      finish("On it.");
      await vi.advanceTimersByTimeAsync(0);
      expect(t.socket().sent.some((message) => "toolResponse" in message)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on over a new connection with the resumption handle when Gemini ends one", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    t.socket().receive({ goAway: { timeLeft: "5s" } });
    t.socket().drop(1000);
    expect(t.sockets).toHaveLength(2);
    t.socket().open();
    expect(t.socket().sent).toEqual([{ setup: { model: SESSION.model, sessionResumption: { handle: "h-2" } } }]);
    t.audio().mic!(new Int16Array([1]).buffer);
    expect(t.socket().sent, "nothing but the setup before Gemini takes it").toHaveLength(1);
    t.socket().receive({ setupComplete: {} });
    expect(t.callbacks.onDisconnect).not.toHaveBeenCalled();
    expect(t.callbacks.onConnect).toHaveBeenCalledTimes(1);
    expect(t.audios).toHaveLength(1);
    t.audio().mic!(new Int16Array([1]).buffer);
    expect(t.socket().sent.at(-1)).toHaveProperty("realtimeInput");
  });

  it("keeps tool answers and updates made between connections for the resumed one, in order", async () => {
    const t = harness();
    const session = await t.connect();
    let answer!: (result: string) => void;
    t.delegate.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    t.socket().receive({ serverContent: { inputTranscription: { text: "x" } } });
    t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: { request: "x" } }] } });
    await quiet();
    t.socket().receive({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    t.socket().drop(1000);
    answer("On it.");
    await settle();
    session.sendUserMessage("[OpenMausBot] done", { audio: true });
    t.socket().open();
    expect(t.socket().sent).toHaveLength(1);
    t.socket().receive({ setupComplete: {} });
    expect(t.socket().sent.slice(1).map((m) => Object.keys(m)[0])).toEqual(["toolResponse", "clientContent"]);
  });

  it("answers a tool call the resumed session never saw as the bot's words, not as a tool response", async () => {
    const t = harness();
    await t.connect();
    let answer!: (result: string) => void;
    t.delegate.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    t.socket().receive({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "x" } } });
    t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: {} }] } });
    await quiet();
    t.socket().receive({ sessionResumptionUpdate: { resumable: false } });
    t.socket().drop(1000);
    t.socket().open();
    expect(t.socket().sent).toEqual([{ setup: { model: SESSION.model, sessionResumption: { handle: "h-2" } } }]);
    t.socket().receive({ setupComplete: {} });
    answer("On it.");
    await settle();
    expect(t.socket().sent.slice(1)).toEqual([
      { clientContent: { turns: [{ role: "user", parts: [{ text: "[OpenMausBot] On it." }] }], turnComplete: true } },
    ]);
  });

  it("ends the call when a resumed connection is refused instead of trying again", async () => {
    const t = harness();
    await t.connect();
    t.socket().receive({ sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    t.socket().receive({ goAway: { timeLeft: "1s" } });
    t.socket().drop(1000);
    t.socket().open();
    t.socket().drop(1008);
    expect(t.sockets).toHaveLength(2);
    expect(t.callbacks.onDisconnect).toHaveBeenCalledWith({ reason: "conversation_timeout" });
    expect(t.audio().closed).toBe(true);
  });

  it("ends the call when a connection drops with nothing to resume, saying whether Gemini's time ran out", async () => {
    const lost = harness();
    await lost.connect();
    lost.socket().drop();
    expect(lost.callbacks.onDisconnect).toHaveBeenCalledWith({ reason: "connection_lost" });
    expect(lost.audio().closed).toBe(true);
    const timedOut = harness();
    await timedOut.connect();
    timedOut.socket().receive({ goAway: { timeLeft: "1s" } });
    timedOut.socket().drop();
    expect(timedOut.callbacks.onDisconnect).toHaveBeenCalledWith({ reason: "conversation_timeout" });
  });

  it("on end closes the connection and the audio without reporting a disconnect", async () => {
    const t = harness();
    const session = await t.connect();
    await session.end();
    expect(t.socket().closed).toBe(1000);
    expect(t.audio().closed).toBe(true);
    session.sendUserMessage("late");
    expect(t.socket().sent.at(-1)).not.toHaveProperty("clientContent");
    expect(t.callbacks.onDisconnect).not.toHaveBeenCalled();
  });

  it("shows a notice when ACTIVITY_START is not followed by ACTIVITY_END, and clears it once heard", async () => {
    vi.useFakeTimers();
    try {
      const t = harness({ activityStuckMs: 5_000 });
      await t.connect();
      t.socket().receive({ voiceActivity: { voiceActivityType: "ACTIVITY_START" } });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(t.callbacks.onNotice).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(t.callbacks.onNotice).toHaveBeenCalledWith(expect.stringContaining("mute"));
      t.socket().receive({ voiceActivity: { voiceActivityType: "ACTIVITY_END" } });
      expect(t.callbacks.onNotice).toHaveBeenLastCalledWith(null);

      t.callbacks.onNotice.mockClear();
      t.socket().receive({ voiceActivity: { voiceActivityType: "ACTIVITY_START" } });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.callbacks.onNotice).toHaveBeenCalledTimes(1);
      t.socket().receive({ serverContent: { inputTranscription: { text: "hello" } } });
      expect(t.callbacks.onNotice).toHaveBeenLastCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a Gemini Live session that only hears", () => {
  afterEach(() => vi.useRealTimers());
  const said = (t: ReturnType<typeof harness>) => t.callbacks.onUserTranscript.mock.calls.map(([event]) => event).filter((event) => event.final).map((event) => event.text);

  it("never plays, shows or acts on what Gemini says, and ends each utterance when Gemini starts answering", async () => {
    const t = harness({ earsOnly: true });
    await t.connect();
    t.socket().receive({ serverContent: { inputTranscription: { text: "what's on " } } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "my calendar" } } });
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] }, outputTranscription: { text: "You have" } } });
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] } } });
    t.socket().receive({ toolCall: { functionCalls: [{ id: "fc_1", name: FISH_DELEGATE_TOOL, args: { request: "calendar" } }] } });
    t.socket().receive({ serverContent: { turnComplete: true } });
    await settle();
    expect(said(t)).toEqual(["what's on my calendar"]);
    expect(t.audio().played).toEqual([]);
    expect(t.callbacks.onModeChange).not.toHaveBeenCalled();
    expect(t.callbacks.onAgentResponseDelta).not.toHaveBeenCalled();
    expect(t.delegate).not.toHaveBeenCalled();
    expect(t.socket().sent.some((message) => "toolResponse" in message || "clientContent" in message)).toBe(false);
  });

  it("keeps words that trail Gemini's answer, and a person who talks over that answer, as utterances of their own", async () => {
    vi.useFakeTimers();
    const t = harness({ earsOnly: true });
    t.socket().open();
    t.socket().receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    t.socket().receive({ serverContent: { outputTranscription: { text: "Okay" } } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "book a table" } } });
    await vi.advanceTimersByTimeAsync(450);
    expect(said(t)).toEqual(["book a table"]);
    t.socket().receive({ serverContent: { interrupted: true } });
    t.socket().receive({ serverContent: { inputTranscription: { text: "for two" } } });
    t.socket().receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: AUDIO } }] } } });
    expect(said(t)).toEqual(["book a table", "for two"]);
  });

  it("ends an utterance Gemini does not answer after a pause", async () => {
    vi.useFakeTimers();
    const t = harness({ earsOnly: true });
    t.socket().open();
    t.socket().receive({ setupComplete: {} });
    await vi.advanceTimersByTimeAsync(0);
    t.socket().receive({ serverContent: { inputTranscription: { text: "hello" } } });
    await vi.advanceTimersByTimeAsync(EARS_QUIET_MS - 1);
    expect(said(t)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(said(t)).toEqual(["hello"]);
  });
});

describe("Gemini call audio", () => {
  it("resamples the microphone to 16 kHz in 100 ms chunks, across calls", () => {
    const resampler = new MicResampler(48_000);
    const input = new Float32Array(2_400).fill(0.5);
    expect(resampler.push(input)).toEqual([]);
    const chunks = resampler.push(input);
    expect(chunks).toHaveLength(1);
    const pcm = new Int16Array(chunks[0]!);
    expect(pcm).toHaveLength(1_600);
    expect(pcm.every((s) => s === Math.round(0.5 * 0x7fff) || s === Math.floor(0.5 * 0x7fff))).toBe(true);
  });

  it("reads Gemini's 16-bit little-endian PCM", () => {
    expect(Array.from(pcm16ToFloat(new Int16Array([0, 16384, -32768]).buffer))).toEqual([0, 0.5, -1]);
  });
});

describe("a Gemini Live call on screen", () => {
  const live = { callId: "c1", botId: "b1", threadId: "t1", client: "web", voice: "agent", startedAt: 5, status: "connecting" } as const;
  const transport: LiveGeminiTransport = { type: "gemini", session: SESSION, relayToken: "relay-token" };
  const browserMic = () => {
    const track = { enabled: true, stop: vi.fn() };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
    return vi.fn(async () => stream);
  };

  beforeEach(() => {
    vi.stubGlobal("window", { ogb: { speechStop: vi.fn(async () => {}) } });
    resetLiveMedia();
  });
  afterEach(() => { resetLiveMedia(); vi.unstubAllGlobals(); });

  it("asks the harness for a session without an offer and starts Gemini's, not Fish's", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === "/api/live/session") return { call: live, transport };
      return { commands: [], closed: false };
    });
    const startFish = vi.fn();
    const startGemini = vi.fn(async () => ({ sendUserMessage: vi.fn(), setMicMuted: vi.fn(async () => {}), end: vi.fn(async () => {}) }));
    const getUserMedia = browserMic();
    configureLiveMedia({ request: request as never, startFish: startFish as never, startGemini: startGemini as never, getUserMedia: getUserMedia as never, createPeer: vi.fn() as never });
    await startLiveCall({ botId: "b1", threadId: "t1", provider: "gemini" });
    const [, init] = request.mock.calls.find(([path]) => path === "/api/live/session")! as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ botId: "b1", threadId: "t1", client: "web", nativeGemini: true });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia.mock.invocationCallOrder[0]!).toBeLessThan(request.mock.invocationCallOrder[0]!);
    expect(startFish).not.toHaveBeenCalled();
    expect(startGemini).toHaveBeenCalledWith(expect.objectContaining({ sessionToken: SESSION }));
    expect(liveMedia()).toMatchObject({ phase: "starting", callId: "c1", provider: "gemini" });
  });

  it("requests microphone permission before opening a server call and preserves permission errors", async () => {
    const request = vi.fn();
    const startGemini = vi.fn();
    configureLiveMedia({ request, startGemini, getUserMedia: vi.fn(async () => { throw new DOMException("Denied", "NotAllowedError"); }) });
    await startLiveCall({ botId: "b1", threadId: "t1", provider: "gemini" });
    expect(request).not.toHaveBeenCalled();
    expect(startGemini).not.toHaveBeenCalled();
    expect(liveMedia()).toMatchObject({ phase: "failed", notice: expect.stringContaining("microphone is blocked") });
  });

  it("asks for a verbatim call when wanted, hears only, and says the harness's words in the bot's read-aloud voice", async () => {
    const commands: Array<{ commands: unknown[]; closed: boolean }> = [{ commands: [{ type: "append", kind: "speech", content: "Goodbye.", delegationId: null }], closed: false }];
    let release: (() => void) | null = null;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/live/session") return { call: live, transport: { ...transport, verbatim: true } };
      if (!JSON.parse(String(init?.body)).wait) return { commands: [], closed: false };
      while (!commands.length) await new Promise<void>((resolve) => { release = resolve; });
      return commands.shift();
    });
    const startGemini = vi.fn(async () => ({ sendUserMessage: vi.fn(), setMicMuted: vi.fn(async () => {}), end: vi.fn(async () => {}) }));
    const say = vi.spyOn(callVoice, "say").mockImplementation(() => {});
    configureLiveMedia({ request: request as never, startGemini: startGemini as never, getUserMedia: browserMic(), createPeer: vi.fn() as never });
    await startLiveCall({ botId: "b1", threadId: "t1", provider: "gemini", verbatim: { voiceId: "Samantha", playbackRate: 1.25 } });
    const [, init] = request.mock.calls.find(([path]) => path === "/api/live/session")! as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ botId: "b1", threadId: "t1", client: "web", verbatim: true });
    expect(startGemini).toHaveBeenCalledWith(expect.objectContaining({ earsOnly: true }));
    expect(liveMedia().verbatim).toBe(true);
    expect(callVoice.speaksFor("t1")).toEqual({ botId: "b1", threadId: "t1", voiceId: "Samantha", playbackRate: 1.25 });
    await vi.waitFor(() => expect(say).toHaveBeenCalledWith("Goodbye."));
    resetLiveMedia();
    (release as (() => void) | null)?.();
    expect(callVoice.speaksFor("t1")).toBeNull();
    say.mockRestore();
  });

  it("tells the person when Gemini will answer by itself because the bot has no read-aloud voice", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === "/api/live/session") return { call: live, transport };
      return { commands: [], closed: false };
    });
    const startGemini = vi.fn(async () => ({ sendUserMessage: vi.fn(), setMicMuted: vi.fn(async () => {}), end: vi.fn(async () => {}) }));
    configureLiveMedia({ request: request as never, startGemini: startGemini as never, getUserMedia: browserMic(), createPeer: vi.fn() as never });
    await startLiveCall({ botId: "b1", threadId: "t1", provider: "gemini", verbatim: {} });
    expect(startGemini).toHaveBeenCalledWith(expect.not.objectContaining({ earsOnly: true }));
    expect(callVoice.speaksFor("t1")).toBeNull();
    expect(liveMedia().notice).toBe("Gemini answers by itself on this call. Set up a read-aloud voice for this bot to hear its own replies word for word.");
  });
});
