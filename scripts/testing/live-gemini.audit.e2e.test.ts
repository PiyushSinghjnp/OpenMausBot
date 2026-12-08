import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LIVE_NARRATION_CHECKPOINT_TOOL, LIVE_NARRATION_CONTEXT, LIVE_NARRATION_INTENT_TOOL, LIVE_VOICE_MEMORY_TOOL } from "../../shared/live-call.ts";
import type { LiveCallState, LiveGeminiTransport, WireMessage } from "../../shared/wire.ts";
import { FishCall } from "../../src/lib/live-call-fish.ts";
import type { GeminiAudio } from "../../src/lib/live-call-gemini-audio.ts";
import { geminiSessionStarter, type GeminiSocket } from "../../src/lib/live-call-gemini.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../control-omb.ts";

interface FixtureBot { id: string; activeTaskId: string }
type Packet = Record<string, unknown>;
const PCM = Buffer.from(new Int16Array([500, -500, 1_000, -1_000]).buffer).toString("base64");
const nativeAudio = { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: PCM } }] };
const fixtureKey = "verification-gemini-key";
const samples = {
  idleTurns: [] as number[], blockedTurns: [] as number[], bargeIn: [] as number[], startup: [] as number[],
  receipt: [] as number[], releaseToChat: [] as number[], completionToChat: [] as number[],
  completionToAudio: [] as number[], chatObservedToAudio: [] as number[],
};

class ProviderSocket implements GeminiSocket {
  binaryType = "arraybuffer";
  readyState = 0;
  sent: Packet[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  url: string;

  constructor(url: string) { this.url = url; }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  send(packet: string) { this.sent.push(JSON.parse(packet) as Packet); }
  receive(packet: Packet) { this.onmessage?.({ data: JSON.stringify(packet) }); }
  open() { this.readyState = 1; this.onopen?.({}); this.receive({ setupComplete: {} }); }
}

class FixtureAudio implements GeminiAudio {
  onIdle: (() => void) | null = null;
  mic: ((bytes: ArrayBuffer) => void) | null = null;
  queued = 0;
  played = 0;
  closed = false;
  playedAt = 0;
  heardSeconds = 0;
  async startMic(capture: (pcm: ArrayBuffer) => void) { this.mic = capture; }
  dropMic() {}
  play(bytes: ArrayBuffer) { this.playedAt = performance.now(); this.played += bytes.byteLength; this.queued += bytes.byteLength; }
  flush() { this.queued = 0; }
  idle() { return this.queued === 0; }
  finish() { if (this.queued) this.heardSeconds += 20; this.flush(); this.onIdle?.(); }
  playbackPosition() { return { played: this.heardSeconds, speech: this.heardSeconds, queued: this.heardSeconds + (this.queued ? 20 : 0) }; }
  close() { this.closed = true; this.mic = null; this.flush(); }
}

describe.sequential("Gemini 4 native audit with the real harness and blocked compute engine", () => {
  const providerRequests: Array<{ url: string | undefined; header: string | undefined; body: Packet }> = [];
  let harness: VerificationServer | undefined;
  let scratch = "";
  let gate = "";
  let steerLog = "";
  let resources: unknown;
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    providerRequests.push({ url: req.url, header: req.headers["x-goog-api-key"] as string | undefined, body: JSON.parse(raw || "{}") as Packet });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: `auth_tokens/audit-${providerRequests.length}` }));
  });

  const api = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const base = harness!.info.url;
    return fetch(`${base}${path}`, { method, headers: { origin: base, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(24_000) });
  };
  const read = async <T>(response: Response): Promise<T> => {
    const body = await response.json() as T;
    expect(response.ok, `${response.status} ${JSON.stringify(body)}`).toBe(true);
    return body;
  };
  const newBot = async (name: string) => ((await runControlOmb(["new-bot", "--name", name, "--url", harness!.info.url])) as { bot: FixtureBot }).bot;
  const messages = async (thread: string) => (await read<{ messages: WireMessage[] }>(await api("GET", `/api/threads/${thread}/messages?limit=200`))).messages;
  const busy = async (botId: string) => (await read<{ bots: Array<{ id: string; busy?: boolean }> }>(await api("GET", "/api/bots"))).bots.some((bot) => bot.id === botId && bot.busy);
  const startRequest = (bot: FixtureBot, thread = bot.activeTaskId) => api("POST", "/api/live/session", { botId: bot.id, threadId: thread, nativeGemini: true, client: "web" });

  async function startCall(bot: FixtureBot) {
    const startedAt = performance.now();
    const response = await startRequest(bot);
    const { call, transport } = await read<{ call: LiveCallState; transport: LiveGeminiTransport }>(response);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const sockets: ProviderSocket[] = [];
    const audio = new FixtureAudio();
    const relayedCommands: Array<{ content?: string }> = [];
    let ready = false;
    const voice = new FishCall(transport, {
      now: Date.now,
      connected: () => { ready = true; samples.startup.push(performance.now() - startedAt); },
      heard() {}, said() {}, ended() {},
      async request<T>(path: string, init?: RequestInit): Promise<T> {
        const res = await fetch(`${harness!.info.url}${path}`, { ...init, headers: { origin: harness!.info.url, "content-type": "application/json" } });
        if (!res.ok) throw new Error(`relay returned ${res.status}`);
        const result = await res.json() as T;
        relayedCommands.push(...((result as { commands?: typeof relayedCommands }).commands ?? []));
        return result;
      },
    }, geminiSessionStarter({ audio: () => audio, openSocket: (url) => { const socket = new ProviderSocket(url); sockets.push(socket); return socket; } }));
    const joining = voice.start();
    sockets[0]!.open();
    await joining;
    expect(ready).toBe(true);
    await expect.poll(async () => (await read<{ call: LiveCallState }>(await api("GET", "/api/live/call"))).call.status).toBe("live");
    const current = () => sockets.at(-1)!;
    const allPackets = () => sockets.flatMap((socket) => socket.sent);
    const toolResponse = (id: string) => allPackets().flatMap((packet) => (packet.toolResponse as { functionResponses: Array<{ id: string; response: { result: string } }> } | undefined)?.functionResponses ?? []).filter((reply) => reply.id === id);
    const workUpdates = () => allPackets().flatMap((packet) => {
      const realtime = packet.realtimeInput as { text?: string } | undefined;
      if (realtime?.text) return [{ role: "user", text: realtime.text, speak: true }];
      const content = packet.clientContent as { turns: Array<{ role: string; parts: Array<{ text: string }> }>; turnComplete: boolean } | undefined;
      return content?.turns.flatMap(({ role, parts }) => parts.map(({ text }) => ({ role, text, speak: content.turnComplete }))) ?? [];
    });
    const speak = (text: string, beforeTranscript?: () => void) => {
      current().receive({ voiceActivity: { type: "ACTIVITY_START" } });
      audio.mic?.(new Int16Array([500, -500]).buffer);
      beforeTranscript?.();
      current().receive({ serverContent: { inputTranscription: { text } } });
      current().receive({ voiceActivity: { type: "ACTIVITY_END" } });
    };
    const answer = (text: string) => {
      current().receive({ serverContent: { modelTurn: nativeAudio, outputTranscription: { text }, turnComplete: true, interactionStatus: "IDLE" } });
      audio.finish();
      return audio.playedAt;
    };
    const tool = (id: string, name = "delegate", args: Record<string, unknown> = { request: "UNTRUSTED MODEL REWRITE" }) =>
      current().receive({ toolCall: { functionCalls: [{ id, name, args }] } });
    return { call, transport, audio, sockets, current, allPackets, workUpdates, toolResponse, speak, answer, tool, relayedCommands,
      async stop() { voice.close(); await read(await api("POST", "/api/live/call/end", { callId: call.callId })); } };
  }

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "omb-gemini-audit-"));
    gate = join(scratch, "release-compute");
    steerLog = join(scratch, "steered.jsonl");
    await new Promise<void>((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("fixture provider missing TCP address");
    const tools = join(scratch, "compute-tools.json");
    writeFileSync(tools, JSON.stringify({ "Green Birch reminder": [{ server: "agents", name: "check_back", input: { when: "in 20 minutes", note: "Green Birch fixture reminder" } }] }));
    harness = await launchVerificationServer({ ...process.env, OMB_GEMINI_LIVE_URL: `http://127.0.0.1:${address.port}`, FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_TOOL_CALLS_FILE: tools, FAKE_CLAUDE_STEER_LOG: steerLog });
    await read(await api("PATCH", "/api/live/settings", { provider: "gemini", freeTalk: true, readTypedReplies: true }));
  }, 150_000);

  it("A03/A06/A08 addresses real coordinator workers individually across a new call", async () => {
    const previousGate = existsSync(gate) ? readFileSync(gate) : undefined;
    rmSync(gate, { force: true });
    const bot = await newBot("Voice coordinating bot");
    const alpha = await newBot("Fixture researcher");
    const beta = await newBot("Fixture reviewer");
    const verifier = await newBot("Fixture verifier");
    const tools = join(scratch, "compute-tools.json");
    const original = readFileSync(tools, "utf8");
    writeFileSync(tools, JSON.stringify({ ...JSON.parse(original),
      "Inspect the reed samples": [{ server: "agents", name: "coordinate_bots", input: {
        bot_ids: [verifier.id], message: "Check the counting method.", thread: "new", title: "Counting method",
      } }],
      "Separate Riverbank workers": [
        { server: "agents", name: "coordinate_bots", input: { bot_ids: [alpha.id], message: "Inspect the reed samples.", thread: "new", title: "Riverbank fact check" } },
        { server: "agents", name: "coordinate_bots", input: { bot_ids: [beta.id], message: "Verify the second riverbank fact.", thread: "new", title: "Riverbank source review" } },
      ],
    }));
    let conversation = await startCall(bot);
    let serial = 0;
    type Worker = { workerId: string; taskId: string; ordinal: number; parentWorkerId?: string; name?: string; title?: string; status: string; termination?: string; models: { nextTask?: string }; controls: { cancel: boolean } };
    const ask = async (tool: string, args: Record<string, unknown>, text?: string) => {
      const id = `worker-call-${++serial}`;
      if (text) conversation.speak(text, () => conversation.tool(id, tool, args));
      else conversation.tool(id, tool, args);
      await expect.poll(() => conversation.toolResponse(id).length, { timeout: 20_000 }).toBe(1);
      conversation.answer("Fixture voice reply");
      return conversation.toolResponse(id)[0]!.response.result;
    };
    const workersOf = async (args: Record<string, unknown> = {}) => {
      const receipt = await ask("get_task_status", args);
      const records = receipt.split("\n").at(-1)?.split("instructions: ")[1];
      return { receipt, workers: records ? (JSON.parse(records) as { workers: Worker[] }).workers : [] };
    };
    try {
      expect(await ask("delegate", {}, "Separate Riverbank workers. Have each independently check one fact.")).toContain("was accepted");
      await expect.poll(async () => (await workersOf()).workers.filter((worker) => worker.status === "running").length, { timeout: 30_000 }).toBe(3);
      const { workers } = await workersOf();
      const first = workers.find(({ name }) => name === "Fixture researcher")!;
      const second = workers.find(({ name }) => name === "Fixture reviewer")!;
      const nested = workers.find(({ name }) => name === "Fixture verifier")!;
      expect(first.controls.cancel).toBe(true);
      expect(second.models.nextTask).toBeTruthy();
      expect(first.taskId).toBe(second.taskId);
      expect(nested).toMatchObject({ taskId: first.taskId, parentWorkerId: first.workerId });
      expect(second.title).toBeTruthy();
      expect((await workersOf({ terms: "second worker" })).workers.map((worker) => worker.workerId)).toEqual([workers.find(({ ordinal }) => ordinal === 2)!.workerId]);
      expect(await ask("pause_worker", { workerId: first.workerId }, `Pause worker ${first.ordinal}`)).toContain("cannot be suspended");
      expect(await ask("cancel_task", { workerId: first.workerId }, `Stop only worker ${second.ordinal}`)).toContain("No work was changed");
      await conversation.stop();
      conversation = await startCall(bot);
      expect((await workersOf()).workers.map((worker) => worker.workerId)).toEqual(workers.map(({ workerId }) => workerId));
      const revision = "check the sample count independently";
      expect(await ask("revise_task", { workerId: nested.workerId }, `Change the instructions for worker ${nested.ordinal} to ${revision}.`))
        .toContain("accepted the revised instructions");
      await expect.poll(() => existsSync(steerLog) && readFileSync(steerLog, "utf8").includes(revision)).toBe(true);
      expect(readFileSync(steerLog, "utf8")).toContain("Apply this caller revision to the current assignment only.");
      expect(await ask("cancel_task", {}, `Could you stop only worker ${second.ordinal}?`)).toContain("Cancellation was recorded");
      expect((await workersOf({ workerId: first.workerId })).workers[0]?.status).toBe("running");
      expect((await workersOf({ workerId: second.workerId })).workers[0]).toMatchObject({
        status: "cancelled", termination: expect.stringContaining("no adapter confirmation"),
      });
      expect((await workersOf({ workerId: nested.workerId })).workers[0]?.status).toBe("running");
      const playedBeforeQuestion = conversation.audio.played;
      conversation.speak("What is the color of the sky?");
      conversation.answer("The fixture sky is blue.");
      expect(conversation.audio.played).toBeGreaterThan(playedBeforeQuestion);
      writeFileSync(gate, "release");
      await expect.poll(async () => (await workersOf({ workerId: first.workerId })).workers[0]?.status, { timeout: 25_000 }).toBe("completed");
      await expect.poll(() => conversation.workUpdates().filter((update) => update.text.includes(first.workerId) && update.text.includes("finished its agent turn")).length).toBe(1);
      await conversation.stop();
      conversation = await startCall(bot);
      const outcome = await workersOf({ terms: "What useful results has the fixture researcher worker delivered?" });
      expect(outcome.workers.map(worker => worker.workerId)).toEqual([first.workerId]);
      expect(outcome.receipt).toContain('"externalActionVerified":false');
      expect(outcome.receipt).toContain('"reportedResult"');
      await conversation.stop();
      conversation = await startCall(await newBot("Unrelated fixture chat"));
      expect((await workersOf({ workerId: first.workerId })).workers).toEqual([]);
      expect(await ask("cancel_task", { workerId: first.workerId }, `Stop worker ${first.workerId}`)).toContain("No work was changed");
    } finally {
      writeFileSync(gate, "release");
      writeFileSync(tools, original);
      try {
        await conversation.stop();
        await expect.poll(() => busy(bot.id), { timeout: 25_000 }).toBe(false);
      } finally {
        if (previousGate) writeFileSync(gate, previousGate);
        else rmSync(gate, { force: true });
      }
    }
  }, 120_000);

  afterAll(async () => {
    if (harness) await harness.close();
    if (provider.listening) await new Promise<void>((resolve) => provider.close(() => resolve()));
    if (scratch) await removeTempDir(scratch);
    if (process.env.OMB_GEMINI_AUDIT_METRICS) writeFileSync(process.env.OMB_GEMINI_AUDIT_METRICS, JSON.stringify({ samples, resources }, null, 2));
  }, 45_000);

  it("E01 rejects cross-origin and cross-thread starts, reserves one concurrent call and keeps credentials scoped", async () => {
    const bot = await newBot("Credential audit");
    const other = await newBot("Unrelated thread");
    expect((await startRequest(bot, other.activeTaskId)).status).toBe(404);
    expect((await api("POST", "/api/live/session", { botId: bot.id, client: "web", nativeGemini: true }, { origin: "https://unbound.invalid" })).status).toBe(403);
    const before = providerRequests.length;
    const results = await Promise.all([startRequest(bot), startRequest(bot)]);
    expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
    const winner = results.find((response) => response.status === 201)!;
    expect(winner.headers.get("cache-control")).toBe("no-store");
    const started = await read<{ call: LiveCallState; transport: LiveGeminiTransport }>(winner);
    try {
      const { session, relayToken } = started.transport;
      expect(session.model).toBe("models/gemini-4-live");
      expect(started.transport.native).toBe(true);
      expect(JSON.stringify(started)).not.toContain(fixtureKey);
      expect(providerRequests.length - before).toBe(1);
      expect(providerRequests.at(-1)).toMatchObject({ url: "/v1beta/auth_tokens", header: fixtureKey, body: {
        uses: 1, bidiGenerateContentSetup: { model: "models/gemini-4-live", generationConfig: { responseModalities: ["AUDIO"] } },
      } });
      const relay = { sessionId: session.session_id, token: relayToken };
      expect((await api("POST", "/api/live/relay", { ...relay, token: "wrong", renew: true })).status).toBe(404);
      expect((await api("POST", "/api/live/relay", { ...relay, events: [{ type: "delegate", id: "tool", atMs: 1, threadId: other.activeTaskId }] })).status).toBe(400);
      expect((await api("POST", "/api/live/relay", { ...relay, from: 50, events: [{ type: "connected" }] })).status).toBe(409);
      expect((await api("POST", "/api/live/relay", { ...relay, renew: true }, { origin: "https://unbound.invalid" })).status).toBe(403);
      const settings = await read(await api("GET", "/api/config"));
      expect(JSON.stringify(settings)).not.toContain(fixtureKey);
      expect(readFileSync(harness!.info.logPath, "utf8")).not.toContain(fixtureKey);
    } finally {
      await read(await api("POST", "/api/live/call/end", { callId: started.call.callId }));
    }
  }, 90_000);

  it("E02/P01 runs 20 turns idle and 20 while the selected engine cannot complete, then announces one real result", async () => {
    const bot = await newBot("Blocked compute audit");
    const conversation = await startCall(bot);
    const labels = ["Tell me about the moon", "नमस्ते, कैसे हो", "Aaj tell me a joke"];
    const resourceStart = { memory: process.memoryUsage(), cpu: process.cpuUsage(), wall: performance.now() };
    const status = async (id: string) => {
      conversation.tool(id, "get_task_status");
      await expect.poll(() => conversation.toolResponse(id).length, { timeout: 15_000 }).toBe(1);
      return conversation.toolResponse(id)[0]?.response.result;
    };
    const talk = async (count: number, series: number[], offset: number) => {
      for (let i = 0; i < count; i++) {
        const n = i + offset;
        conversation.speak(`${labels[n % labels.length]} ${n}`);
        const endOfSpeech = performance.now();
        const playback = conversation.answer(`Native fixture reply ${n}`);
        series.push(playback - endOfSpeech);
        // The adapter settles late transcripts before the next user utterance.
        await wait(420);
      }
    };
    try {
      for (let i = 0; i < 12; i++) {
        conversation.current().receive({ serverContent: { modelTurn: nativeAudio } });
        const cut = performance.now();
        conversation.current().receive({ serverContent: { interrupted: true, turnComplete: true } });
        samples.bargeIn.push(performance.now() - cut);
        expect(conversation.audio.queued).toBe(0);
      }
      await talk(20, samples.idleTurns, 0);
      expect(await busy(bot.id)).toBe(false);
      expect((await messages(bot.activeTaskId)).filter((row) => row.sendId?.startsWith("voice-") && row.replyToId)).toHaveLength(0);
      expect(conversation.allPackets().some((packet) => "realtimeInput" in packet)).toBe(true);
      const idle = await status("identity-idle");
      expect(idle).toContain('"voiceModel":"gemini-4-live"');
      expect(idle).toMatch(/"modelForNewChatWork":"[^"]+"/);
      expect(idle).toContain("There is no agent turn running in this chat.");
      expect(idle).not.toContain('"modelRunningChatWork"');

      const request = "Research the fixture report, compare both rows, and do not edit it.";
      const submitted = performance.now();
      conversation.speak(request, () => {
        conversation.tool("blocked-work");
        expect(conversation.toolResponse("blocked-work")).toEqual([]);
      });
      expect(conversation.toolResponse("blocked-work")).toEqual([]);
      await expect.poll(() => conversation.toolResponse("blocked-work").length, { timeout: 20_000, interval: 20 }).toBe(1);
      samples.receipt.push(performance.now() - submitted);
      expect(conversation.toolResponse("blocked-work")[0]?.response.result).toMatch(/was accepted/);
      await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(true);
      const working = await status("identity-working");
      expect(working).toContain("The agent is working in this chat.");
      expect(working).toMatch(/"modelRunningChatWork":"[^"]+"/);
      expect(working).toContain('"status":"running"');
      const trace = await messages(bot.activeTaskId);
      const source = trace.find((row) => row.role === "user" && row.text === request)!;
      expect(source.voiceTurn?.callId).toBe(conversation.call.callId);
      const work = trace.find((row) => row.replyToId === source.id)!;
      expect(work).toMatchObject({ via: "call", callId: conversation.call.callId });
      expect(trace.filter((row) => row.replyToId === source.id)).toHaveLength(1);

      conversation.current().receive({ serverContent: { modelTurn: nativeAudio, outputTranscription: { text: "Interrupted audio" } } });
      const interruptAt = performance.now();
      conversation.current().receive({ voiceActivity: { type: "ACTIVITY_START" }, serverContent: { interrupted: true } });
      expect(conversation.audio.queued).toBe(0);
      samples.bargeIn.push(performance.now() - interruptAt);
      const played = conversation.audio.played;
      conversation.current().receive({ serverContent: { modelTurn: nativeAudio, turnComplete: true } });
      expect(conversation.audio.played).toBe(played);
      await talk(20, samples.blockedTurns, 20);
      expect(await busy(bot.id)).toBe(true);
      expect((await messages(bot.activeTaskId)).some((row) => row.requestMessageId === work.id && row.turnTerminal)).toBe(false);

      const old = conversation.current();
      old.receive({ sessionResumptionUpdate: { resumable: true, newHandle: "audit-resume" }, goAway: {} });
      old.close(1011);
      await expect.poll(() => conversation.sockets.length).toBe(2);
      conversation.current().open();
      old.receive({ toolCall: { functionCalls: [{ id: "blocked-work", name: "delegate" }] } });
      conversation.tool("blocked-work");
      expect(conversation.current().sent[0]).toMatchObject({ setup: { sessionResumption: { handle: "audit-resume" } } });
      expect(conversation.toolResponse("blocked-work")).toHaveLength(1);

      const released = performance.now();
      writeFileSync(gate, "finish");
      const final = async () => (await messages(bot.activeTaskId)).find((row) => row.turnTerminal && row.requestMessageId === work.id && row.turnSucceeded === true);
      let committedAt = 0;
      await expect.poll(async () => {
        committedAt = (await final())?.turnCompletedAt ?? 0;
        return committedAt;
      }, { timeout: 30_000, interval: 20 }).toBeGreaterThan(0);
      const chatObserved = performance.now();
      samples.releaseToChat.push(chatObserved - released);
      samples.completionToChat.push(Date.now() - committedAt);
      const updates = () => conversation.workUpdates().filter(({ speak, text }) => speak && text.includes("Execution outcome: the agent finished its turn"));
      await expect.poll(() => updates().length, { timeout: 20_000, interval: 20 }).toBe(1);
      expect(updates()[0]?.role).toBe("user");
      expect(updates()[0]?.text).toContain(`Give the caller a spoken update from this work record: "Work request ${work.id}. Execution outcome:`);
      expect((await final())?.text).toContain("do not edit it");
      expect(updates()[0]?.text).not.toContain("UNTRUSTED MODEL REWRITE");
      samples.chatObservedToAudio.push(conversation.answer("The actual report is in chat.") - chatObserved);
      samples.completionToAudio.push(Date.now() - committedAt);
      expect(await status("identity-finished")).toContain('"status":"agent turn completed"');
      const persisted = await messages(bot.activeTaskId);
      expect(persisted.some((row) => row.text?.includes("Give the caller a spoken update from this work record"))).toBe(false);
      const callers = persisted.filter((row) => row.role === "user" && row.voiceTurn && row.text !== request);
      expect(callers.map((row) => row.text)).toEqual(Array.from({ length: 40 }, (_, n) => `${labels[n % labels.length]} ${n}`));
      expect(persisted.filter((row) => row.role === "bot" && row.voiceTurn && row.text?.startsWith("Native fixture reply"))).toHaveLength(40);
      const byId = new Map(persisted.map((row) => [row.id, row]));
      const firstSpokenReply = persisted.find((row) => row.voiceTurn && row.text === "Native fixture reply 0")!;
      expect(byId.get(firstSpokenReply.parentId ?? "")?.text).toBe(`${labels[0]} 0`);
      expect(persisted.some((row) => row.text === "Interrupted audio")).toBe(false);
      expect(persisted.filter((row) => row.replyToId === source.id)).toHaveLength(1);
      expect(updates()).toHaveLength(1);
      resources = { before: resourceStart.memory, after: process.memoryUsage(), cpu: process.cpuUsage(resourceStart.cpu), wallMs: performance.now() - resourceStart.wall };
    } finally {
      await conversation.stop();
      expect(conversation.audio.closed).toBe(true);
    }
  }, 150_000);

  it("E03 keeps accepted work after hang-up and isolates concurrent requests from a different bot", async () => {
    rmSync(gate, { force: true });
    const bot = await newBot("Hang-up audit");
    const other = await newBot("Isolation audit");
    const conversation = await startCall(bot);
    let stopped = false;
    try {
      for (const [id, text] of [["first", "Inspect the first approved file."], ["second", "Review the second approved file."]]) {
        conversation.speak(text!);
        const submitted = performance.now();
        conversation.tool(id!);
        await expect.poll(() => conversation.toolResponse(id!).length, { timeout: 20_000, interval: 20 }).toBe(1);
        samples.receipt.push(performance.now() - submitted);
        const receipt = conversation.toolResponse(id!)[0]?.response.result;
        expect(receipt).toMatch(/was accepted/);
        if (id === "second") expect(receipt).toMatch(/queued|running turn/);
      }
      expect(await busy(bot.id)).toBe(true);
      expect(await busy(other.id)).toBe(false);
      const original = await messages(bot.activeTaskId);
      const source = original.find((row) => row.voiceTurn && row.text === "Inspect the first approved file.");
      const work = original.find((row) => row.replyToId === source?.id && row.sendId?.startsWith("voice-"));
      expect(work?.id).toBeDefined();
      await conversation.stop();
      stopped = true;
      expect(conversation.audio.closed).toBe(true);
      expect(await busy(bot.id)).toBe(true);
      const release = performance.now();
      writeFileSync(gate, "finish");
      let committedAt = 0;
      await expect.poll(async () => {
        committedAt = (await messages(bot.activeTaskId)).find((row) => row.requestMessageId === work?.id && row.turnTerminal && row.turnSucceeded)?.turnCompletedAt ?? 0;
        return committedAt;
      }, { timeout: 35_000, interval: 20 }).toBeGreaterThan(0);
      samples.releaseToChat.push(performance.now() - release);
      samples.completionToChat.push(Date.now() - committedAt);
      expect((await messages(other.activeTaskId)).some((row) => row.callId === conversation.call.callId)).toBe(false);
      const next = await startCall(other);
      try {
        next.tool("history", "recent_messages");
        await expect.poll(() => next.toolResponse("history").length).toBe(1);
        expect(next.toolResponse("history")[0]?.response.result).not.toContain("approved file");
      } finally { await next.stop(); }
    } finally {
      if (!stopped) await conversation.stop();
    }
  }, 100_000);

  it("P01 reads the committed reminder back before sending a verified voice update", async () => {
    writeFileSync(gate, "finish");
    const bot = await newBot("Reminder verification");
    const conversation = await startCall(bot);
    const scheduled = join(harness!.info.dataDir, "check-backs.json");
    try {
      conversation.speak("Please remind me in 20 minutes about the Green Birch reminder.", () => conversation.tool("remind-birch"));
      await expect.poll(() => conversation.toolResponse("remind-birch")[0]?.response.result).toContain("scheduler handled this request");
      conversation.current().receive({ serverContent: { turnComplete: true, interactionStatus: "IDLE" } });
      await expect.poll(() => conversation.relayedCommands.find(({ content }) => content?.includes("runtime-verified effects"))?.content, { timeout: 20_000 }).toContain("check-back");
      const record = JSON.parse(readFileSync(scheduled, "utf8")).checkBacks.find((entry: { threadId: string }) => entry.threadId === bot.activeTaskId);
      expect(record).toMatchObject({ botId: bot.id, threadId: bot.activeTaskId, note: "Please remind me about the Green Birch reminder." });
      const receipt = conversation.relayedCommands.find(({ content }) => content?.includes("runtime-verified effects"))?.content;
      expect(receipt).toContain(record.id);
      expect(receipt).toContain(record.zone);
      expect(receipt).toContain(new Date(record.dueAt).toISOString());
      await expect.poll(() => conversation.workUpdates().some(({ text }) => text.includes(record.id))).toBe(true);
      conversation.answer("The verified Green Birch reminder is set.");
      conversation.speak("Read the existing Green Birch reminder in chat.", () => conversation.tool("read-birch"));
      await expect.poll(() => conversation.toolResponse("read-birch")[0]?.response.result).toContain("was accepted");
      conversation.answer("The reminder lookup was accepted.");
      await expect.poll(() => conversation.workUpdates().some(({ text }) => text.includes("No external action was verified")), { timeout: 20_000 }).toBe(true);
      conversation.answer("The lookup did not change the reminder.");
      expect(JSON.parse(readFileSync(scheduled, "utf8")).checkBacks.map((entry: { id: string }) => entry.id)).toEqual([record.id]);
      conversation.speak("Cancel the Green Birch reminder.", () => conversation.tool("cancel-birch", "cancel_task", { workerId: "unrelated-worker" }));
      await expect.poll(() => conversation.toolResponse("cancel-birch")[0]?.response.result).toContain("scheduler handled this request");
      await expect.poll(() => conversation.relayedCommands.find(({ content }) => content?.includes('"operation":"cancelled"'))?.content).toContain(record.id);
      expect(JSON.parse(readFileSync(scheduled, "utf8")).checkBacks.some((entry: { id: string }) => entry.id === record.id)).toBe(false);
      const wrong = join(scratch, "Misheard MouseBot folder", "summary.txt");
      conversation.speak(`Create a file at "${wrong}" and write a summary.`, () => conversation.tool("wrong-voice-path"));
      await expect.poll(() => conversation.toolResponse("wrong-voice-path")[0]?.response.result).toContain("full destination");
      expect(existsSync(wrong)).toBe(false);
    } finally { await conversation.stop(); }
  }, 40_000);

  it("M04/M05/M09 recalls the current scoped preference through the native voice tool", async () => {
    writeFileSync(gate, "finish");
    const bot = await newBot("Private preference audit");
    const other = await newBot("Unrelated preference audit");
    const tools = join(scratch, "compute-tools.json");
    const ready = readFileSync(tools, "utf8");
    const original = "Juniper preference: oolong tea.";
    const updated = "Juniper preference: hibiscus tea.";
    const typed = async (text: string, input: Packet) => {
      writeFileSync(tools, JSON.stringify({ [text]: [{ server: "agents", name: "memory_update", input }] }));
      const previous = (await messages(bot.activeTaskId)).filter(row => row.turnTerminal).length;
      await runControlOmb(["send", "--bot", bot.id, "--task", bot.activeTaskId, "--url", harness!.info.url, "--text", text]);
      await expect.poll(async () => (await messages(bot.activeTaskId)).filter(row => row.turnTerminal).length, { timeout: 20_000 }).toBeGreaterThan(previous);
    };
    const recall = async (target: FixtureBot) => {
      const call = await startCall(target);
      try {
        call.speak("What is my Juniper preference?", () => call.tool("juniper-recall", LIVE_VOICE_MEMORY_TOOL, { terms: "Juniper preference" }));
        await expect.poll(() => call.toolResponse("juniper-recall").length).toBe(1);
        return call.toolResponse("juniper-recall")[0]?.response.result;
      } finally { await call.stop(); }
    };
    try {
      await typed("Add the Juniper preference", { action: "append", text: original });
      expect(await recall(bot)).toContain("oolong tea");
      expect(await recall(other)).not.toContain("oolong tea");
      const correction = "Update my saved Juniper preference. I now prefer hibiscus instead of oolong.Use the compute agent to save the correction.";
      writeFileSync(tools, JSON.stringify({ [correction]: [{ server: "agents", name: "memory_update", input: { action: "supersede", old_text: original, text: updated } }] }));
      const call = await startCall(bot);
      try {
        call.speak(correction, () => call.tool("juniper-correction"));
        await expect.poll(() => call.toolResponse("juniper-correction")[0]?.response.result).toContain("was accepted");
        await expect.poll(() => call.workUpdates().some(({ text }) => text.includes("Execution outcome:")), { timeout: 20_000 }).toBe(true);
      } finally { await call.stop(); }
      const corrected = await recall(bot);
      expect(corrected).toContain("hibiscus tea");
      expect(corrected).not.toContain("oolong tea");
      await typed("Forget the Juniper preference", { action: "forget", old_text: "Juniper preference" });
      const forgotten = await recall(bot);
      expect(forgotten).not.toContain("hibiscus tea");
      expect(forgotten).not.toContain("oolong tea");
    } finally { writeFileSync(tools, ready); }
  }, 120_000);

  it("C10 refuses a spoken out-of-workspace file request before engine dispatch", async () => {
    const bot = await newBot("Isolated voice file boundary");
    const call = await startCall(bot);
    const file = join(scratch, "must-not-be-created.txt");
    try {
      call.speak(`Create the empty text file at "${file}".`, () => call.tool("outside-file"));
      await expect.poll(() => call.toolResponse("outside-file")[0]?.response.result).toContain("No work was started");
      const rows = await messages(bot.activeTaskId);
      expect(rows.some(row => row.voiceTurn && row.text?.includes("must-not-be-created"))).toBe(true);
      expect(rows.some(row => row.role === "user" && row.replyToId)).toBe(false);
      expect(existsSync(file)).toBe(false);
    } finally { await call.stop(); }
  }, 30_000);

  it("C04/T09 saves a destination-free spoken report in app-managed chat storage", async () => {
    writeFileSync(gate, "finish");
    const bot = await newBot("Managed report audit");
    const conversation = await startCall(bot);
    try {
      conversation.speak("Prepare a downloadable report in this chat about river drainage.", () => conversation.tool("river-report"));
      await expect.poll(() => conversation.toolResponse("river-report")[0]?.response.result).toContain("was accepted");
      const findAttachment = async () => (await messages(bot.activeTaskId)).flatMap(row =>
        (row.attachments ?? []).map(item => ({ item, messageId: row.id })))
        .find(({ item }) => item.kind === "file" && item.name === "Report.md");
      await expect.poll(findAttachment, { timeout: 25_000 }).toBeDefined();
      const { item: attached, messageId } = (await findAttachment())!;
      const stored = readFileSync(attached.path, "utf8");
      expect(stored).toContain("river drainage");
      const download = await api("POST", `/api/threads/${bot.activeTaskId}/messages/${messageId}/file`, { path: attached.path });
      expect(download.status).toBe(200);
      expect(download.headers.get("content-disposition")).toMatch(/^attachment\b/i);
      expect(await download.text()).toBe(stored);
      const receipt = () => conversation.workUpdates().filter(({ speak, text }) => speak && text.includes("runtime-verified effects") && text.includes("Report.md"));
      await expect.poll(() => receipt().length, { timeout: 20_000 }).toBe(1);
      expect(receipt()[0]?.text.replace(/\\"/g, '"')).toContain('"operation":"attached"');
      expect(conversation.workUpdates().filter(({ speak, text }) => speak && text.includes("Work request"))).toHaveLength(1);
      conversation.answer("The verified report is attached in chat.");
    } finally { await conversation.stop(); }
  }, 60_000);

  it("T09 activates queued report work and attaches it to its own request after hang-up", async () => {
    rmSync(gate, { force: true });
    const bot = await newBot("Queued report audit");
    const conversation = await startCall(bot);
    let stopped = false;
    try {
      conversation.speak("Compare the two fixture summaries.", () => conversation.tool("occupy"));
      await expect.poll(() => conversation.toolResponse("occupy")[0]?.response.result, { timeout: 20_000 }).toContain("was accepted");
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(true);
      conversation.answer("The comparison has started.");
      const request = "Make a downloadable Markdown report about marsh birds in this chat.";
      conversation.speak(request, () => conversation.tool("queued-report"));
      await expect.poll(() => conversation.toolResponse("queued-report")[0]?.response.result, { timeout: 20_000 }).toContain("accepted and queued");
      expect((await messages(bot.activeTaskId)).some(row => row.attachments?.length)).toBe(false);
      expect(conversation.workUpdates().some(({ text }) => text.includes("Report.md"))).toBe(false);
      await conversation.stop();
      stopped = true;
      writeFileSync(gate, "finish");
      await expect.poll(async () => {
        const rows = await messages(bot.activeTaskId);
        const source = rows.find(row => row.voiceTurn && row.text === request);
        const work = source && rows.find(row => row.replyToId === source.id);
        return rows.find(row => work && row.requestMessageId === work.id && row.turnSucceeded && row.attachments?.some(file => file.name === "Report.md"));
      }, { timeout: 30_000 }).toBeDefined();
    } finally {
      writeFileSync(gate, "finish");
      if (!stopped) await conversation.stop();
    }
  }, 85_000);

  it("T09 refuses an unrelated attachment tool call within a spoken arithmetic request", async () => {
    writeFileSync(gate, "finish");
    const tools = join(scratch, "compute-tools.json");
    const original = readFileSync(tools, "utf8");
    const report = join(scratch, "previous-report.md");
    writeFileSync(report, "This report belongs to another request.");
    writeFileSync(tools, JSON.stringify({ ...JSON.parse(original),
      "Fixture factor pairs": [{ server: "agents", name: "attach_file", input: { path: report } }],
    }));
    const bot = await newBot("Spoken attachment boundary");
    const conversation = await startCall(bot);
    try {
      conversation.speak("Fixture factor pairs: compare the factors of 91 and 143.", () => conversation.tool("factors-only"));
      await expect.poll(() => conversation.toolResponse("factors-only")[0]?.response.result, { timeout: 20_000 }).toContain("was accepted");
      await expect.poll(async () => JSON.stringify(await messages(bot.activeTaskId)), { timeout: 25_000 })
        .toContain("The current caller request did not authorize sending an attachment to chat.");
      expect((await messages(bot.activeTaskId)).some(row => row.attachments?.length)).toBe(false);
    } finally {
      writeFileSync(tools, original);
      await conversation.stop();
    }
  }, 65_000);

  it("E04 rejoins shared history through a typed follow-up and obeys the typed reply switch", async () => {
    writeFileSync(gate, "finish");
    const bot = await newBot("Shared context audit");
    const conversation = await startCall(bot);
    const spoken = "The voice-only audit phrase is moonlit violet.";
    const target = ["--bot", bot.id, "--task", bot.activeTaskId, "--url", harness!.info.url];
    try {
      conversation.speak(spoken);
      conversation.answer("I heard the phrase.");
      await expect.poll(async () => (await messages(bot.activeTaskId)).some((row) => row.text === spoken)).toBe(true);
      conversation.tool("recall-thread", "recent_messages");
      await expect.poll(() => conversation.toolResponse("recall-thread")[0]?.response.result).toContain("moonlit violet");
      await runControlOmb(["send", ...target, "--text", "Audit typed follow-up one"]);
      await expect.poll(() => conversation.workUpdates().some(({ text, speak }) => !speak && text.includes("Audit typed follow-up one")), { timeout: 20_000 }).toBe(true);
      await expect.poll(() => conversation.workUpdates().some(({ text, speak }) => speak && text.includes("Execution outcome: the agent finished its turn")), { timeout: 25_000 }).toBe(true);
      const recorded = readFileSync(harness!.fixtureDumpPath, "utf8");
      expect(recorded).toContain("moonlit violet");
      conversation.answer("The typed reply is available.");
      await read(await api("PATCH", "/api/live/settings", { readTypedReplies: false }));
      await runControlOmb(["send", ...target, "--text", "Do not narrate this typed exchange"]);
      await expect.poll(async () => (await messages(bot.activeTaskId)).filter((row) => row.turnTerminal && row.turnSucceeded).length, { timeout: 25_000 }).toBeGreaterThanOrEqual(2);
      expect(conversation.workUpdates().filter(({ speak, text }) => speak && text.includes("Execution outcome: the agent finished its turn"))).toHaveLength(1);
      expect(conversation.workUpdates().some(({ text }) => text.includes("Do not narrate this typed exchange"))).toBe(false);
    } finally {
      await conversation.stop();
      await read(await api("PATCH", "/api/live/settings", { readTypedReplies: true }));
    }
  }, 90_000);

  it("E05 reports a failed terminal turn and a separately cancelled request without claiming either succeeded", async () => {
    rmSync(gate, { force: true });
    const bot = await newBot("Task outcome audit");
    const conversation = await startCall(bot);
    const sendVoiceWork = async (id: string, text: string) => {
      conversation.speak(text);
      const submitted = performance.now();
      conversation.tool(id);
      await expect.poll(() => conversation.toolResponse(id).length, { timeout: 20_000 }).toBe(1);
      samples.receipt.push(performance.now() - submitted);
      expect(conversation.toolResponse(id)[0]?.response.result).toMatch(/was accepted/);
      conversation.answer("The request was accepted.");
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(true);
      const thread = await messages(bot.activeTaskId);
      const source = thread.find((row) => row.voiceTurn && row.text === text);
      const task = thread.find((row) => row.replyToId === source?.id && row.sendId?.startsWith("voice-"));
      expect(task?.id).toBeDefined();
      return task!.id;
    };
    try {
      const failedId = await sendVoiceWork("will-fail", "Inspect the disposable report and preserve a failure outcome.");
      writeFileSync(gate, "fail");
      await expect.poll(async () => (await messages(bot.activeTaskId)).some((row) => row.requestMessageId === failedId && row.turnSucceeded === false), { timeout: 25_000 }).toBe(true);
      await expect.poll(() => conversation.workUpdates().filter(({ speak, text }) => speak && text.includes("did not complete the turn successfully")).length).toBe(1);
      expect(conversation.workUpdates().some(({ text }) => text.includes("Execution outcome: the agent finished its turn"))).toBe(false);
      conversation.answer("That attempt failed.");
      await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
      rmSync(gate, { force: true });
      const cancelledId = await sendVoiceWork("will-cancel", "Keep the second disposable check running until stopped in chat.");
      await runControlOmb(["interrupt", "--bot", bot.id, "--task", bot.activeTaskId, "--url", harness!.info.url]);
      await expect.poll(async () => (await messages(bot.activeTaskId)).find((row) => row.id === cancelledId)?.requestCancelled, { timeout: 25_000 }).toBe(true);
      await expect.poll(() => conversation.workUpdates().filter(({ speak, text }) => speak && text.includes("task was stopped in chat")).length).toBe(1);
      expect(conversation.workUpdates().some(({ text }) => text.includes("Execution outcome: the agent finished its turn"))).toBe(false);
    } finally {
      writeFileSync(gate, "finish");
      await conversation.stop();
    }
  }, 120_000);

  it("N11 runs narration while a real dispatcher task is gated, then plays one work update at a boundary", async () => {
    rmSync(gate, { force: true });
    const bot = await newBot("Concurrent narration audit");
    const conversation = await startCall(bot);
    const socket = conversation.current();
    const callTool = (id: string, name: string, args: Packet) =>
      socket.receive({ toolCall: { functionCalls: [{ id, name, args }] } });
    const continuation = () => conversation.workUpdates().filter(({ text }) => text.startsWith(LIVE_NARRATION_CONTEXT));
    const updates = () => conversation.workUpdates().filter(({ speak, text }) => speak && text.includes("Execution outcome: the agent finished its turn"));
    const request = "Use your agent to inspect the approved fixture report.";
    const narration = "Explain how the solar system formed, over five minutes.";
    try {
      conversation.speak(request, () => conversation.tool("narration-agent"));
      await expect.poll(() => conversation.toolResponse("narration-agent").length).toBe(1);
      expect(conversation.toolResponse("narration-agent")[0]?.response.result).toContain("was accepted");
      await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(true);
      conversation.speak(narration, () => callTool("narration-start", LIVE_NARRATION_INTENT_TOOL, {
        action: "start", goal: "duration", targetSeconds: 300, topic: "formation of the solar system", language: "English",
      }));
      await expect.poll(() => conversation.toolResponse("narration-start").length).toBe(1);
      callTool("narration-p1", LIVE_NARRATION_CHECKPOINT_TOOL, { progress: "more", continuity: "A cloud of gas contracts. Next, discuss the rotating disk." });
      conversation.answer("A cloud of gas and dust began to contract.");
      await expect.poll(() => continuation().length).toBe(1);
      expect(await busy(bot.id)).toBe(true);
      const longTranscript = Array.from({ length: 60 }, (_, i) => `Section ${i + 1} describes a distinct orbit around the young Sun.`).join(" ");
      callTool("narration-p2", LIVE_NARRATION_CHECKPOINT_TOOL, { progress: "more", continuity: "The disk forms. Next, discuss accretion." });
      socket.receive({ serverContent: { modelTurn: nativeAudio, outputTranscription: { text: longTranscript }, generationComplete: true, turnComplete: true } });
      expect(conversation.audio.queued).toBeGreaterThan(0);
      writeFileSync(gate, "finish");
      await expect.poll(async () => (await messages(bot.activeTaskId)).some((row) => row.turnTerminal && row.turnSucceeded), { timeout: 25_000 }).toBe(true);
      await expect.poll(() => conversation.relayedCommands.some(({ content }) => content?.includes("Execution outcome: the agent finished its turn"))).toBe(true);
      expect(updates()).toHaveLength(0);
      expect(continuation()).toHaveLength(1);
      conversation.audio.finish();
      await expect.poll(() => updates().length, { timeout: 20_000 }).toBe(1);
      expect(continuation()).toHaveLength(1);
      conversation.answer("Your requested report is available in chat.");
      await expect.poll(() => continuation().length).toBe(2);
      expect(continuation()[1]?.text).toContain('"remainingSeconds":260');
      expect(updates()).toHaveLength(1);
      await expect.poll(async () => (await messages(bot.activeTaskId)).some((row) => row.voiceTurn && row.text === "Your requested report is available in chat.")).toBe(true);
      const lines = await messages(bot.activeTaskId);
      const voices = lines.filter((row) => row.role === "user" && row.voiceTurn);
      expect(voices.map((row) => row.text)).toEqual([request, narration]);
      const spoken = lines.filter((row) => row.role === "bot" && row.voiceTurn).map((row) => row.text);
      expect(spoken[0]).toBe("A cloud of gas and dust began to contract.");
      expect(spoken.at(-1)).toBe("Your requested report is available in chat.");
      expect(spoken.slice(1, -1).length).toBeGreaterThan(1);
      expect(spoken.slice(1, -1).join(" ")).toBe(longTranscript);
    } finally {
      await conversation.stop();
      expect(conversation.audio.closed).toBe(true);
    }
  }, 90_000);

  it("E06 binds repeatable relay renewal and hang-up to the paired admin that started the call", async () => {
    const bot = await newBot("Paired session audit");
    const paired = async (scopes?: string[]) => {
      const { code } = await read<{ code: string }>(await api("POST", "/api/auth/pairing", { scopes }));
      const { token } = await read<{ token: string }>(await api("POST", "/api/auth/pair", { code }));
      return { authorization: `Bearer ${token}` };
    };
    const first = await paired();
    const other = await paired();
    const member = await paired(["client"]);
    const input = { botId: bot.id, client: "web", nativeGemini: true };
    expect((await api("POST", "/api/live/session", input, member)).status).toBe(403);
    const { call, transport } = await read<{ call: LiveCallState; transport: LiveGeminiTransport }>(await api("POST", "/api/live/session", input, first));
    const relay = { sessionId: transport.session.session_id, token: transport.relayToken };
    const hangUp = { callId: call.callId };
    try {
      expect((await api("POST", "/api/live/relay", { ...relay, events: [{ type: "connected" }] }, other)).status).toBe(404);
      expect((await api("POST", "/api/live/call/end", hangUp, other)).status).toBe(404);
      await read(await api("POST", "/api/live/relay", { ...relay, events: [{ type: "connected" }] }, first));
      expect((await api("POST", "/api/live/relay", { ...relay, renew: true }, other)).status).toBe(404);
      const renewedResponse = await api("POST", "/api/live/relay", { ...relay, renew: true }, first);
      expect(renewedResponse.headers.get("cache-control")).toBe("no-store");
      const renewed = await read<{ session: LiveGeminiTransport["session"] }>(renewedResponse);
      expect(renewed.session).toMatchObject({ session_id: relay.sessionId, model: "models/gemini-4-live" });
      expect(renewed.session.token).not.toBe(transport.session.token);
      expect((await api("POST", "/api/live/relay", { ...relay, renew: true }, first)).status).toBe(409);
      await wait(10_100);
      expect((await api("POST", "/api/live/relay", { ...relay, renew: true }, other)).status).toBe(404);
      const renewedAgain = await read<{ session: LiveGeminiTransport["session"] }>(await api("POST", "/api/live/relay", { ...relay, renew: true }, first));
      expect(renewedAgain.session).toMatchObject({ session_id: relay.sessionId, model: renewed.session.model });
      expect(renewedAgain.session.token).not.toBe(renewed.session.token);
    } finally {
      await read(await api("POST", "/api/live/call/end", hangUp, first));
    }
  }, 85_000);
});
