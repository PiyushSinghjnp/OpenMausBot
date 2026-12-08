import { LIVE_NARRATION_CHECKPOINT_TOOL, LIVE_NARRATION_INTENT_TOOL, LIVE_VOICE_CANCEL_TOOL, LIVE_VOICE_CONTEXT_PREFIX, LIVE_VOICE_HISTORY_TOOL, LIVE_VOICE_MEMORY_TOOL, LIVE_VOICE_PAUSE_TOOL, LIVE_VOICE_RESUME_TOOL, LIVE_VOICE_REVISE_TOOL, LIVE_VOICE_STATUS_TOOL } from "../../shared/live-call";
import type { LiveGeminiSession } from "../../shared/wire";
import { FISH_UPDATE_PREFIX, type FishSessionOptions } from "./live-call-fish";
import { HEARD_QUIET_MS, HEARD_WAIT_MS, nativeToolResponse, RECENT_PROVIDER_TOOLS, type Outgoing, type ToolCall } from "./live-call-gemini-protocol";

interface ToolSession {
  options: Pick<FishSessionOptions<LiveGeminiSession>, "native" | "clientTools">;
  ended(): boolean;
  caller(): { heard: string; finalized: boolean; settling: boolean; active: boolean; sequence: number; micBurst: number };
  consumeUtterance(): void;
  narrationGenerating(): boolean;
  narrationTool(call: ToolCall): void;
  post(message: Outgoing): void;
  flush(): void;
}

export class GeminiLiveTools {
  private readonly session: ToolSession;
  private readonly seen = new Set<string>();
  private readonly cancelled = new Set<string>();
  private readonly pending = new Set<string>();
  private readonly afterHandle = new Set<string>();
  private readonly unknown = new Set<string>();
  private heldCalls: ToolCall[] = [];
  private heldQuiet: ReturnType<typeof setTimeout> | null = null;
  private heldLimit: ReturnType<typeof setTimeout> | null = null;

  constructor(session: ToolSession) { this.session = session; }

  get holding(): boolean { return this.heldCalls.length > 0; }
  get busy(): boolean { return this.holding || this.pending.size > 0; }

  receive(calls: ToolCall[]): void {
    const { options, caller } = this.session;
    if (options.native) {
      calls = calls.filter((call) => {
        if (call.name === LIVE_NARRATION_INTENT_TOOL || call.name === LIVE_NARRATION_CHECKPOINT_TOOL) {
          this.session.narrationTool(call);
          return false;
        }
        if (!call.id || this.seen.has(call.id)) return false;
        if (this.seen.size >= RECENT_PROVIDER_TOOLS) this.seen.delete(this.seen.values().next().value!);
        this.seen.add(call.id);
        if (call.name === LIVE_VOICE_STATUS_TOOL || call.name === LIVE_VOICE_HISTORY_TOOL) {
          this.afterHandle.add(call.id);
          this.run(call);
          return false;
        }
        if (call.name === "delegate" || call.name === LIVE_VOICE_MEMORY_TOOL || call.name === LIVE_VOICE_CANCEL_TOOL ||
            call.name === LIVE_VOICE_REVISE_TOOL || call.name === LIVE_VOICE_PAUSE_TOOL || call.name === LIVE_VOICE_RESUME_TOOL) {
          const { active, finalized } = caller();
          if (!this.session.narrationGenerating() || active || finalized) return true;
          this.reply(call, "Narration context cannot submit work. Wait for a new request from the caller.");
          return false;
        }
        this.reply(call, "This voice tool is unavailable.");
        return false;
      });
      if (!calls.length) return;
    }
    // Gemini may send a function call before the input transcription, including while the caller is still speaking.
    for (const call of calls) this.afterHandle.add(call.id ?? "");
    this.heldCalls.push(...calls);
    const { heard, finalized } = caller();
    if (heard || finalized) this.transcriptChanged();
    this.heldLimit ??= setTimeout(() => this.release(true), options.native ? 6_000 : HEARD_WAIT_MS);
  }

  cancel(ids: string[]): void {
    for (const id of ids) {
      if (this.session.options.native && !this.seen.has(id)) continue;
      if (this.cancelled.size >= RECENT_PROVIDER_TOOLS) this.cancelled.delete(this.cancelled.values().next().value!);
      this.cancelled.add(id);
      this.afterHandle.delete(id);
    }
    this.heldCalls = this.heldCalls.filter((call) => !this.cancelled.has(call.id ?? ""));
    if (!this.holding) this.clearTimers();
  }

  canSend(message: Outgoing): boolean {
    return !("toolResponse" in message) || !this.cancelled.has(message.callId);
  }

  transcriptChanged(): void {
    if (!this.holding) return;
    if (this.heldQuiet) clearTimeout(this.heldQuiet);
    this.heldQuiet = setTimeout(() => this.release(), HEARD_QUIET_MS);
  }

  release(atLimit = false): void {
    if (!this.holding) return;
    const { settling, heard, finalized } = this.session.caller();
    if (settling && !atLimit) return;
    if (this.session.options.native && (settling || (!heard.trim() && !finalized))) {
      this.rejectHeld("No new spoken request was heard. Ask the caller to repeat it.");
      return;
    }
    const calls = this.takeHeld();
    this.session.consumeUtterance();
    calls.forEach((call) => this.run(call));
  }

  rejectHeld(reason: string): void {
    for (const call of this.takeHeld()) this.reply(call, reason);
  }

  clear(): void {
    this.clearPending();
    this.clearHeld();
  }

  clearPending(): void { this.pending.clear(); }
  clearHeld(): void { this.takeHeld(); }

  clearHandle(): void { this.afterHandle.clear(); }

  restoreHandle(fresh = false): void {
    if (fresh) for (const id of this.seen) this.unknown.add(id);
    for (const id of this.afterHandle) this.unknown.add(id);
    this.afterHandle.clear();
  }

  /** A resumed Gemini handle only knows the tool calls made up to that handle. */
  forKnownCall(message: Outgoing): Outgoing {
    if (!("toolResponse" in message) || !this.unknown.has(message.callId)) return message;
    if (this.session.options.native) return { clientContent: { turns: [{ role: "model", parts: [{ text: `${LIVE_VOICE_CONTEXT_PREFIX} ${message.text}` }] }], turnComplete: false }, quietWork: true };
    return { clientContent: { turns: [{ role: "user", parts: [{ text: `${FISH_UPDATE_PREFIX} ${message.text}` }] }], turnComplete: true } };
  }

  private takeHeld(): ToolCall[] {
    const calls = this.heldCalls;
    this.heldCalls = [];
    this.clearTimers();
    return calls;
  }

  private clearTimers(): void {
    if (this.heldQuiet) clearTimeout(this.heldQuiet);
    if (this.heldLimit) clearTimeout(this.heldLimit);
    this.heldQuiet = null;
    this.heldLimit = null;
  }

  private run(call: ToolCall): void {
    const { options, caller, post } = this.session;
    if (this.session.ended()) return;
    const id = call.id ?? "";
    const name = call.name ?? "";
    const tool = options.clientTools[name];
    const { sequence, micBurst } = caller();
    if (options.native) this.pending.add(id);
    const answer = tool ? tool(call.args ?? {}, { callId: id }) : Promise.resolve(`There is no tool named ${name}.`);
    void answer.then((result) => {
      if (this.cancelled.has(id)) return;
      const text = String(result);
      if (options.native) {
        const current = caller();
        const callerMovedOn = sequence !== current.sequence || current.micBurst > micBurst;
        const previousAcceptance = name === "delegate" && callerMovedOn && /^Task [\w.-]+ was accepted\b/u.test(text);
        return this.reply(call, text, previousAcceptance);
      }
      post({ toolResponse: { functionResponses: [{ id, name, response: { result: text, scheduling: "WHEN_IDLE" } }] }, callId: id, text });
    }, () => undefined).finally(() => {
      if (this.pending.delete(id)) this.session.flush();
    });
  }

  private reply(call: ToolCall, text: string, previousAcceptance = false): void {
    const response = previousAcceptance
      ? nativeToolResponse(call, `Receipt for a previous utterance. Keep it as context for that request and answer the caller's current speech independently. ${text.split(". ", 1)[0]}.`, "SILENT")
      : nativeToolResponse(call, text);
    if (response) this.session.post(response);
  }
}
