// The microphone and speaker of a Gemini or ElevenLabs Live call: both take 16 kHz 16-bit PCM; Gemini answers with 24 kHz
// 16-bit PCM, ElevenLabs at the rate its agent is set up for.
import { t } from "./i18n";
import { LiveUnsupportedError, requestLiveMicrophone } from "./live-call-microphone";

const MIC_RATE = 16_000;
const SPEAKER_RATE = 24_000;
/** About 100 ms of microphone audio per message. */
const MIC_CHUNK = MIC_RATE / 10;
const NATIVE_MIC_CHUNK = MIC_RATE / 25;

export interface GeminiAudio {
  /** Opens the microphone; rejects as getUserMedia does, e.g. with NotAllowedError. */
  startMic(onChunk: (pcm: ArrayBuffer) => void, microphone?: MediaStream): Promise<void>;
  /** Drops microphone audio not yet sent as a chunk, e.g. what was captured while muted. */
  dropMic(): void;
  setMicEnabled?(on: boolean): void;
  play(pcm: ArrayBuffer, leadSeconds?: number): void | false;
  /** Stops what is playing and queued, when the person talks over the agent. */
  flush(): void;
  idle(): boolean;
  playbackPosition?(): { played: number; speech: number; queued: number };
  /** Called when the last queued audio has played. */
  onIdle: (() => void) | null;
  close(): void;
}

// Batch native worklet messages across the device's render quanta.
const WORKLET = `registerProcessor("omb-mic", class extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const size = options.processorOptions?.frameSamples;
    this.frame = size ? new Float32Array(size) : null;
    this.pending = 0;
    this.epoch = 0;
    this.port.onmessage = ({ data }) => { this.pending = 0; this.epoch = data; };
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    if (!this.frame) {
      this.port.postMessage(channel.slice());
      return true;
    }
    for (let offset = 0; offset < channel.length;) {
      const count = Math.min(this.frame.length - this.pending, channel.length - offset);
      this.frame.set(channel.subarray(offset, offset + count), this.pending);
      this.pending += count;
      offset += count;
      if (this.pending === this.frame.length) {
        this.port.postMessage({ samples: this.frame, epoch: this.epoch, endFrame: currentFrame + offset }, [this.frame.buffer]);
        this.frame = new Float32Array(this.pending);
        this.pending = 0;
      }
    }
    return true;
  }
});`;

/** Linear resampling to 16 kHz 16-bit PCM; keeps the fractional position between calls. */
export class MicResampler {
  private readonly step: number;
  private readonly chunk: number;
  private position = 0;
  private last = 0;
  private pending: number[] = [];

  constructor(inputRate: number, chunk = MIC_CHUNK) {
    this.step = inputRate / MIC_RATE;
    this.chunk = chunk;
  }

  /** Returns whole chunks of MIC_CHUNK samples ready to send. */
  push(input: Float32Array): ArrayBuffer[] {
    const at = (i: number) => (i < 0 ? this.last : input[i]);
    while (this.position < input.length - 1) {
      const base = Math.floor(this.position);
      const frac = this.position - base;
      const value = at(base) + (at(base + 1) - at(base)) * frac;
      this.pending.push(Math.max(-1, Math.min(1, value)));
      this.position += this.step;
    }
    this.position -= input.length;
    if (input.length) this.last = input[input.length - 1];
    const chunks: ArrayBuffer[] = [];
    while (this.pending.length >= this.chunk) {
      const samples = this.pending.splice(0, this.chunk);
      const pcm = new Int16Array(samples.length);
      samples.forEach((s, i) => (pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff));
      chunks.push(pcm.buffer);
    }
    return chunks;
  }

  /** Forgets the samples not yet sent as a chunk. */
  drop(): void {
    this.pending = [];
    this.position = 0;
    this.last = 0;
  }
}

export function pcm16ToFloat(pcm: ArrayBuffer): Float32Array<ArrayBuffer> {
  const view = new DataView(pcm);
  const out = new Float32Array(Math.floor(pcm.byteLength / 2));
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

type ScheduledAudio = { start: number; buffer: AudioBuffer; audible: Uint8Array | null };

function audibleBlocks(samples: Float32Array, rate: number): Uint8Array {
  const block = Math.max(1, Math.round(rate / 50));
  const audible = new Uint8Array(Math.ceil(samples.length / block));
  for (let i = 0; i < samples.length; i += block) {
    const end = Math.min(i + block, samples.length);
    let energy = 0;
    for (let j = i; j < end; j++) energy += samples[j] ** 2;
    if (energy / (end - i) >= 0.000001) audible[i / block] = 1;
  }
  return audible;
}

async function microphoneWorklet(context: AudioContext, frameSamples?: number): Promise<AudioWorkletNode | null> {
  if (!context.audioWorklet?.addModule || typeof AudioWorkletNode !== "function") return null;
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
  try {
    await context.audioWorklet.addModule(url);
    return context.state === "closed" ? null : new AudioWorkletNode(context, "omb-mic", frameSamples ? { processorOptions: { frameSamples } } : undefined);
  } catch (error) {
    if (typeof context.createScriptProcessor !== "function") throw error;
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function browserGeminiAudio(speakerRate = SPEAKER_RATE, maxBufferedSeconds = Infinity, playbackBlocked?: (blocked: boolean) => void): GeminiAudio {
  if (typeof AudioContext !== "function") throw new LiveUnsupportedError(t("call.live.unsupported"));
  let context: AudioContext | null = new AudioContext();
  let stream: MediaStream | null = null;
  let micEnabled = true;
  let source: MediaStreamAudioSourceNode | null = null;
  let node: AudioWorkletNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let resampler: MicResampler | null = null;
  let captureEpoch = 0;
  const playing = new Map<AudioBufferSourceNode, ScheduledAudio>();
  let played = 0;
  let speech = 0;
  let nextAt = 0;
  const elapsed = (scheduled: ScheduledAudio, now: number) =>
    Math.max(0, Math.min(scheduled.buffer.duration, now - scheduled.start));
  const voiced = (scheduled: ScheduledAudio, duration: number) => {
    if (!scheduled.audible) return duration;
    const blockSeconds = Math.max(1, Math.round(speakerRate / 50)) / speakerRate;
    let heard = 0;
    for (let i = 0; i < scheduled.audible.length && i * blockSeconds < duration; i++) {
      if (scheduled.audible[i]) heard += Math.min(blockSeconds, duration - i * blockSeconds);
    }
    return heard;
  };
  const account = (scheduled: ScheduledAudio, duration: number) => {
    played += duration;
    speech += voiced(scheduled, duration);
  };
  let retryPlayback: (() => void) | undefined;
  const clearPlaybackRetry = () => {
    if (!retryPlayback) return;
    document.removeEventListener("pointerup", retryPlayback, true);
    document.removeEventListener("keydown", retryPlayback, true);
    retryPlayback = undefined;
  };
  const resumePlayback = () => {
    if (!context || context.state === "running") return;
    void context.resume().then(() => {
      if (context?.state === "running" && retryPlayback) {
        clearPlaybackRetry();
        playbackBlocked?.(false);
      }
    }, () => undefined);
    if (!playbackBlocked || retryPlayback) return;
    retryPlayback = resumePlayback;
    document.addEventListener("pointerup", retryPlayback, true);
    document.addEventListener("keydown", retryPlayback, true);
    playbackBlocked(true);
  };
  const audio: GeminiAudio = {
    onIdle: null,
    async startMic(onChunk, microphone) {
      stream = microphone ?? await requestLiveMicrophone();
      if (!context) return void stream.getTracks().forEach((track) => track.stop());
      if (!micEnabled) for (const track of stream.getAudioTracks()) track.enabled = false;
      resumePlayback();
      node = await microphoneWorklet(context, playbackBlocked ? Math.floor(context.sampleRate / 50) : undefined);
      if (!context) return;
      const mic = new MicResampler(context.sampleRate, playbackBlocked ? NATIVE_MIC_CHUNK : MIC_CHUNK);
      resampler = mic;
      source = context.createMediaStreamSource(stream);
      if (node) {
        node.port.onmessage = (event: MessageEvent<Float32Array | { samples: Float32Array; epoch: number }>) => {
          if (!micEnabled) return;
          if (event.data instanceof Float32Array) mic.push(event.data).forEach(onChunk);
          else if (event.data.epoch === captureEpoch) mic.push(event.data.samples).forEach(onChunk);
        };
        if (captureEpoch) node.port.postMessage(captureEpoch);
        source.connect(node);
        // Pull the capture worklet on WebKit. Its output buffers stay silent.
        if (playbackBlocked) node.connect(context.destination);
        return;
      }
      if (typeof context.createScriptProcessor !== "function") throw new LiveUnsupportedError(t("call.live.unsupported"));
      processor = context.createScriptProcessor(1024, 1, 1);
      processor.onaudioprocess = ({ inputBuffer, outputBuffer }) => {
        outputBuffer.getChannelData(0).fill(0);
        if (micEnabled) mic.push(inputBuffer.getChannelData(0)).forEach(onChunk);
      };
      source.connect(processor);
      processor.connect(context.destination);
    },
    dropMic() {
      resampler?.drop();
      if (playbackBlocked) node?.port.postMessage(++captureEpoch);
    },
    setMicEnabled(on) {
      if (micEnabled === on) return;
      micEnabled = on;
      audio.dropMic();
      for (const track of stream?.getAudioTracks() ?? []) track.enabled = on;
    },
    play(pcm, leadSeconds = 0) {
      if (!context) return;
      if (playbackBlocked) resumePlayback();
      const start = Math.max(nextAt, context.currentTime + leadSeconds);
      if (start - context.currentTime + pcm.byteLength / (speakerRate * 2) > maxBufferedSeconds) return false;
      const samples = pcm16ToFloat(pcm);
      if (!samples.length) return;
      const buffer = context.createBuffer(1, samples.length, speakerRate);
      buffer.copyToChannel(samples, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const scheduled = { start, buffer, audible: playbackBlocked ? audibleBlocks(samples, speakerRate) : null };
      source.start(scheduled.start);
      nextAt = start + buffer.duration;
      playing.set(source, scheduled);
      source.onended = () => {
        if (!playing.delete(source)) return;
        account(scheduled, buffer.duration);
        source.disconnect();
        if (!playing.size) audio.onIdle?.();
      };
    },
    flush() {
      for (const [source, scheduled] of playing) {
        if (context) account(scheduled, elapsed(scheduled, context.currentTime));
        source.onended = null;
        try { source.stop(); } catch { /* not started yet */ }
        source.disconnect();
      }
      playing.clear();
      nextAt = 0;
    },
    idle: () => playing.size === 0,
    playbackPosition() {
      const now = context?.currentTime ?? 0;
      let rendered = played;
      let audible = speech;
      let queued = played;
      for (const scheduled of playing.values()) {
        const duration = elapsed(scheduled, now);
        rendered += duration;
        audible += voiced(scheduled, duration);
        queued += scheduled.buffer.duration;
      }
      return { played: rendered, speech: audible, queued };
    },
    close() {
      clearPlaybackRetry();
      audio.flush();
      if (node) {
        node.port.onmessage = null;
        node.port.close();
        node.disconnect();
      }
      node = null;
      if (processor) {
        processor.onaudioprocess = null;
        processor.disconnect();
        processor = null;
      }
      source?.disconnect();
      source = null;
      stream?.getTracks().forEach((track) => track.stop());
      stream = null;
      void context?.close().catch(() => undefined);
      context = null;
    },
  };
  return audio;
}
