import { HEARD_QUIET_MS, HEARD_WAIT_MS, MAX_NATIVE_SOCKET_QUEUE, microphoneInput, type GeminiSocket } from "./live-call-gemini-protocol";

const WORK_MIC_QUIET_MS = 300;
const MAX_MIC_RECOVERY_BYTES = 16_000 * 2 * 8;
const MIC_DRAIN_POLL_MS = 40;

interface MicrophoneTransport {
  socket(): GeminiSocket | null;
  send(input: ReturnType<typeof microphoneInput>): boolean;
  recoveredSpeech(): void;
  drained(): void;
}

export class GeminiMicrophone {
  private readonly transport: MicrophoneTransport;
  private congestionAt: number | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private unsent: Array<{ pcm: ArrayBuffer; hasSignal: boolean }> = [];
  private unsentBytes = 0;
  private overflow = false;
  private lastSignal = 0;
  private signalBurst = 0;
  private quietDeadline = 0;

  constructor(transport: MicrophoneTransport) { this.transport = transport; }

  get pending(): boolean { return this.unsent.length > 0; }
  get burstAt(): number { return this.signalBurst; }
  get quietUntil(): number { return this.quietDeadline; }

  capture(pcm: ArrayBuffer): void {
    const hasSignal = this.observeSignal(pcm);
    if (!this.unsent.length && !this.overflow && this.transport.socket() &&
        !this.congested() && this.transport.send(microphoneInput(pcm))) return;
    if (this.unsentBytes + pcm.byteLength > MAX_MIC_RECOVERY_BYTES) {
      this.clear();
      this.overflow = true;
    }
    if (!this.overflow) {
      this.unsent.push({ pcm, hasSignal });
      this.unsentBytes += pcm.byteLength;
    }
    this.drain();
  }

  drain(): void {
    if (this.transport.socket()?.readyState !== 1) return;
    if (this.overflow) {
      if (Date.now() - this.lastSignal < HEARD_QUIET_MS) {
        this.scheduleDrain();
        return;
      }
      this.clear();
      return;
    }
    while (this.unsent.length && this.transport.socket() && !this.congested()) {
      const { pcm, hasSignal } = this.unsent[0]!;
      if (!this.transport.send(microphoneInput(pcm))) break;
      this.unsent.shift();
      this.unsentBytes -= pcm.byteLength;
      if (hasSignal) this.transport.recoveredSpeech();
    }
    if (this.unsent.length && this.transport.socket()?.readyState === 1) this.scheduleDrain();
    else this.clearDrain();
  }

  resetQuiet(): void { this.quietDeadline = 0; }

  disconnected(): void {
    this.congestionAt = null;
    this.clearDrain();
  }

  mute(): void {
    this.clear();
    this.resetQuiet();
    this.lastSignal = 0;
  }

  clear(): void {
    this.clearDrain();
    this.unsent = [];
    this.unsentBytes = 0;
    this.overflow = false;
  }

  private observeSignal(pcm: ArrayBuffer): boolean {
    if (pcm.byteLength < 640) return false;
    const samples = new Int16Array(pcm);
    let squareSum = 0;
    for (let i = 0; i < samples.length; i += 4) squareSum += samples[i] * samples[i];
    if (!(squareSum / Math.ceil(samples.length / 4) > 150 ** 2)) return false;
    const now = Date.now();
    if (now - this.lastSignal > WORK_MIC_QUIET_MS) this.signalBurst = now;
    this.lastSignal = now;
    this.quietDeadline = Math.min(now + WORK_MIC_QUIET_MS, this.signalBurst + HEARD_WAIT_MS);
    return true;
  }

  private congested(): boolean {
    const socket = this.transport.socket();
    if ((socket?.bufferedAmount ?? 0) > MAX_NATIVE_SOCKET_QUEUE) {
      this.congestionAt ??= Date.now();
      if (Date.now() - this.congestionAt > 2_000) socket?.close(4000);
      return true;
    }
    this.congestionAt = null;
    return false;
  }

  private scheduleDrain(): void {
    this.drainTimer ??= setTimeout(() => {
      this.drainTimer = null;
      this.drain();
      this.transport.drained();
    }, MIC_DRAIN_POLL_MS);
  }

  private clearDrain(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
  }
}
