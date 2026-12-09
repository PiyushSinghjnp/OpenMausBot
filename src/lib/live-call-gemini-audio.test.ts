import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserGeminiAudio } from "./live-call-gemini-audio";

class Playback {
  buffer?: { duration: number };
  onended: (() => void) | null = null;
  until = 0;
  stopped = false;
  connect() {}
  disconnect() {}
  start(at: number) { this.until = at + this.buffer!.duration; }
  stop() { this.stopped = true; }
}

class MockContext {
  sampleRate = 48_000;
  currentTime = 0;
  state = "running";
  destination = {};
  sources = new Set<Playback>();
  audioWorklet = { addModule: vi.fn(async (_url: string) => {}) };
  processor = {
    onaudioprocess: null as ((event: { inputBuffer: AudioBuffer; outputBuffer: AudioBuffer }) => void) | null,
    connect: vi.fn(), disconnect: vi.fn(),
  };
  source = { connect: vi.fn(), disconnect: vi.fn() };
  constructor() { contexts.push(this); }
  async resume() { if (allowPlayback) this.state = "running"; }
  async close() { this.state = "closed"; }
  createMediaStreamSource() { return this.source; }
  createScriptProcessor() { return this.processor; }
  createBuffer(_channels: number, samples: number, rate: number) {
    return { duration: samples / rate, copyToChannel(_samples: Float32Array, _channel: number) {} };
  }
  createBufferSource() { const source = new Playback(); this.sources.add(source); return source; }
  advance(seconds: number) {
    this.currentTime += seconds;
    for (const source of this.sources) {
      if (source.stopped || source.until <= this.currentTime) {
        this.sources.delete(source);
        if (!source.stopped) source.onended?.();
      }
    }
  }
}

class MockWorklet {
  port = { onmessage: null as ((event: { data: Float32Array | { samples: Float32Array; epoch: number } }) => void) | null, close: vi.fn(), postMessage: vi.fn() };
  connect = vi.fn();
  disconnect = vi.fn();
  constructor() { worklets.push(this); }
  samples(samples: Float32Array, epoch = 0) { this.port.onmessage?.({ data: { samples, epoch } }); }
}

const contexts: MockContext[] = [];
const worklets: MockWorklet[] = [];
let allowPlayback = true;

function mediaFixture() {
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => stream);
  const listeners = new Map<string, () => void>();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("AudioContext", MockContext);
  vi.stubGlobal("AudioWorkletNode", MockWorklet);
  vi.stubGlobal("document", {
    addEventListener: (name: string, handler: () => void) => listeners.set(name, handler),
    removeEventListener: (name: string, handler: () => void) => { if (listeners.get(name) === handler) listeners.delete(name); },
  });
  return { getUserMedia, track, stream, listeners, context: () => contexts.at(-1)!, worklet: () => worklets.at(-1)! };
}

afterEach(() => {
  vi.unstubAllGlobals();
  contexts.length = 0;
  worklets.length = 0;
  allowPlayback = true;
});

describe("native Gemini audio graph", () => {
  it("uses a microphone granted before provider startup without asking again", async () => {
    const f = mediaFixture();
    const audio = browserGeminiAudio();
    await audio.startMic(vi.fn(), f.stream as unknown as MediaStream);
    expect(f.getUserMedia).not.toHaveBeenCalled();
    audio.close();
    expect(f.track.stop).toHaveBeenCalledExactlyOnceWith();
  });

  it("reports an unavailable microphone without reading getUserMedia off undefined", async () => {
    mediaFixture();
    vi.stubGlobal("navigator", {});
    const audio = browserGeminiAudio();
    await expect(audio.startMic(vi.fn())).rejects.toThrow(/secure https address/);
    audio.close();
  });

  it.each(["unavailable", "module rejected"])("captures silent-output PCM when AudioWorklet is %s", async (failure) => {
    const f = mediaFixture();
    const audio = browserGeminiAudio(24_000, 60, vi.fn());
    if (failure === "unavailable") Reflect.deleteProperty(f.context(), "audioWorklet");
    else f.context().audioWorklet.addModule.mockRejectedValueOnce(new Error("Module load denied"));
    const capture = vi.fn((_pcm: ArrayBuffer) => {});
    await audio.startMic(capture);
    const { processor } = f.context();
    const output = new Float32Array(1920).fill(1);
    const event = {
      inputBuffer: { getChannelData: () => new Float32Array(1920).fill(0.5) },
      outputBuffer: { getChannelData: () => output },
    } as unknown as AudioProcessingEvent;
    processor.onaudioprocess?.(event);
    expect(output.every((sample) => sample === 0)).toBe(true);
    expect(capture.mock.calls[0]?.[0].byteLength).toBe(1280);
    audio.setMicEnabled?.(false);
    processor.onaudioprocess?.(event);
    expect(capture).toHaveBeenCalledTimes(1);
    audio.close();
    expect(processor.onaudioprocess).toBeNull();
    expect(processor.disconnect).toHaveBeenCalledExactlyOnceWith();
    expect(f.track.stop).toHaveBeenCalledExactlyOnceWith();
  });

  it("V02 requests processed microphone input, converts 48 kHz to 40 ms PCM and mutes capture independently of playback", async () => {
    const f = mediaFixture();
    const audio = browserGeminiAudio(24_000, 60, vi.fn());
    const capture = vi.fn((_pcm: ArrayBuffer) => {});
    await audio.startMic(capture);
    expect(f.getUserMedia).toHaveBeenCalledExactlyOnceWith({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const samples = new Float32Array(1_920).fill(-0.5);
    f.worklet().samples(samples);
    expect(capture).toHaveBeenCalledTimes(1);
    const pcm = capture.mock.calls[0]![0];
    expect(pcm.byteLength).toBe(640 * 2);
    expect(new DataView(pcm).getInt16(0, true)).toBe(-16_384);
    audio.setMicEnabled?.(false);
    expect(f.track.enabled).toBe(false);
    f.worklet().samples(samples);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(audio.play(new Int16Array([100, 200]).buffer)).toBeUndefined();
    expect(audio.idle()).toBe(false);
    audio.setMicEnabled?.(true);
    expect(f.track.enabled).toBe(true);
    const epoch = f.worklet().port.postMessage.mock.lastCall?.[0];
    f.worklet().samples(samples);
    expect(capture).toHaveBeenCalledTimes(1);
    f.worklet().samples(samples, epoch);
    expect(capture).toHaveBeenCalledTimes(2);
    audio.close();
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(f.worklet().port.onmessage).toBeNull();
    expect(f.worklet().port.close).toHaveBeenCalledTimes(1);
    expect(f.context().source.disconnect).toHaveBeenCalledTimes(1);
    expect(f.context().state).toBe("closed");
  });

  it("V03 schedules PCM in order, bounds the playback queue and flushes interrupted sources", async () => {
    const f = mediaFixture();
    const audio = browserGeminiAudio(24_000, 2, vi.fn());
    const idle = vi.fn();
    audio.onIdle = idle;
    const second = new Int16Array(24_000).buffer;
    expect(audio.play(second)).toBeUndefined();
    expect(audio.play(second)).toBeUndefined();
    expect(audio.play(second)).toBe(false);
    expect([...f.context().sources].map((source) => source.until)).toEqual([1, 2]);
    f.context().advance(1);
    expect(idle).not.toHaveBeenCalled();
    const stillPlaying = [...f.context().sources][0]!;
    audio.flush();
    expect(stillPlaying.stopped).toBe(true);
    expect(stillPlaying.onended).toBeNull();
    expect(audio.idle()).toBe(true);
    audio.close();
  });

  it("can discard narration during the playback lead without counting the queued audio as heard", () => {
    const f = mediaFixture();
    const audio = browserGeminiAudio(24_000, 60, vi.fn());
    audio.play(new Int16Array(24_000).fill(1000).buffer, 1.25);
    f.context().advance(1);
    expect(audio.playbackPosition?.()).toEqual({ played: 0, speech: 0, queued: 1 });
    audio.flush();
    expect(audio.playbackPosition?.()).toEqual({ played: 0, speech: 0, queued: 0 });
    audio.close();
  });

  it("R03 clears the playback-gesture listeners after resume or hang-up", async () => {
    const f = mediaFixture();
    allowPlayback = false;
    const blocked = vi.fn();
    const audio = browserGeminiAudio(24_000, 60, blocked);
    f.context().state = "suspended";
    await audio.startMic(() => {});
    expect(blocked).toHaveBeenLastCalledWith(true);
    expect(Array.from(f.listeners.keys())).toEqual(["pointerup", "keydown"]);
    allowPlayback = true;
    f.listeners.get("pointerup")!();
    await Promise.resolve();
    expect(blocked).toHaveBeenLastCalledWith(false);
    expect(f.listeners.size).toBe(0);
    allowPlayback = false;
    f.context().state = "suspended";
    audio.play(new Int16Array([100, 200]).buffer);
    expect(f.listeners.size).toBe(2);
    audio.close();
    expect(f.listeners.size).toBe(0);
  });

  it("R04 stops a microphone stream granted after the caller has already hung up", async () => {
    const f = mediaFixture();
    const permission = Promise.withResolvers<typeof f.stream>();
    f.getUserMedia.mockImplementation(() => permission.promise);
    const audio = browserGeminiAudio(24_000, 60, vi.fn());
    const starting = audio.startMic(() => {});
    audio.close();
    permission.resolve(f.stream);
    await starting;
    expect(f.track.stop).toHaveBeenCalledExactlyOnceWith();
    expect(f.context().audioWorklet.addModule).not.toHaveBeenCalled();
  });

  it("N08 counts rendered speech through a partial source, excluding silence, queued audio and connection time", () => {
    const f = mediaFixture();
    const audio = browserGeminiAudio(24_000, 60, vi.fn());
    const utterance = new Int16Array(24_000);
    utterance.fill(1_000, 5_760);
    f.context().advance(20);
    audio.play(utterance.buffer);
    audio.play(utterance.buffer);
    expect(audio.playbackPosition?.()).toEqual({ played: 0, speech: 0, queued: 2 });
    f.context().advance(0.5);
    expect(audio.playbackPosition?.()?.speech).toBeCloseTo(0.26);
    audio.flush();
    f.context().advance(90);
    expect(audio.playbackPosition?.()).toMatchObject({ played: 0.5, queued: 0.5, speech: expect.closeTo(0.26) });
    audio.play(utterance.buffer);
    f.context().advance(1);
    expect(audio.playbackPosition?.()).toMatchObject({ played: 1.5, queued: 1.5, speech: expect.closeTo(1.02) });
    audio.close();
  });

  it("P02 drains 30 minutes of PCM at a virtual audio clock with bounded queue depth", async () => {
    const f = mediaFixture();
    const audio = browserGeminiAudio(24_000, 60, vi.fn());
    await audio.startMic(() => {});
    const second = new Int16Array(24_000).fill(1_000).buffer;
    const start = performance.now();
    const cpu = process.cpuUsage();
    const before = process.memoryUsage();
    let peakHeap = before.heapUsed;
    let peakRss = before.rss;
    let maximumQueued = 0;
    let played = 0;
    audio.onIdle = () => { played++; };
    for (let elapsed = 0; elapsed < 1_800; elapsed++) {
      expect(audio.play(second)).toBeUndefined();
      maximumQueued = Math.max(maximumQueued, f.context().sources.size);
      f.context().advance(1);
      if (elapsed % 50 === 0) {
        const memory = process.memoryUsage();
        peakHeap = Math.max(peakHeap, memory.heapUsed);
        peakRss = Math.max(peakRss, memory.rss);
      }
    }
    expect(played).toBe(1_800);
    expect(maximumQueued).toBe(1);
    expect(f.context().sources.size).toBe(0);
    expect(audio.idle()).toBe(true);
    audio.close();
    const evidence = { virtualSeconds: played, bytes: second.byteLength * played, maximumQueued, wallMs: performance.now() - start,
      cpu: process.cpuUsage(cpu), before, after: process.memoryUsage(), peakHeap, peakRss };
    if (process.env.OMB_GEMINI_AUDIT_AUDIO_METRICS) writeFileSync(process.env.OMB_GEMINI_AUDIT_AUDIO_METRICS, JSON.stringify(evidence, null, 2));
  });

  it("N09 renders two virtual hours of PCM through the production graph and releases every source and track", async () => {
    const f = mediaFixture();
    const audio = browserGeminiAudio(24_000, 60, vi.fn());
    await audio.startMic(() => {});
    const context = f.context();
    const pcm = new Int16Array(24_000).fill(1_000).buffer;
    const before = process.memoryUsage();
    const cpu = process.cpuUsage();
    const start = performance.now();
    let peakRss = before.rss;
    let peakHeap = before.heapUsed;
    let maxQueued = 0;
    for (let i = 0; i < 7_200; i++) {
      if (audio.play(pcm) === false) throw new Error("The paced audio exceeded its queue budget");
      maxQueued = Math.max(maxQueued, context.sources.size);
      context.advance(1);
      if (i % 100 === 0) {
        const usage = process.memoryUsage();
        peakRss = Math.max(peakRss, usage.rss);
        peakHeap = Math.max(peakHeap, usage.heapUsed);
      }
    }
    expect(audio.playbackPosition?.()).toMatchObject({ played: 7_200, speech: expect.closeTo(7_200), queued: 7_200 });
    expect(maxQueued).toBe(1);
    expect(context.sources.size).toBe(0);
    audio.close();
    expect(context.state).toBe("closed");
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(f.listeners.size).toBe(0);
    if (process.env.OMB_NARRATION_PCM_METRICS) writeFileSync(process.env.OMB_NARRATION_PCM_METRICS, JSON.stringify({
      virtualSeconds: 7_200, bytes: pcm.byteLength * 7_200, maxQueued, wallMs: performance.now() - start,
      cpu: process.cpuUsage(cpu), before, after: process.memoryUsage(), peakHeap, peakRss,
    }, null, 2));
  });
});
