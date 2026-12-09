import { LIVE_NARRATION_CONTEXT } from "../../shared/live-call";
import type { LiveNarrationCheckpoint } from "../../shared/wire";

type Goal = "duration" | "content" | "until_stopped";
type Phase = "active" | "held" | "paused" | "completed" | "cancelled" | "stalled";
type Checkpoint = { continuity: string; progress: "more" | "complete" | "exhausted" };

const MAX_NO_PROGRESS = 3;
const MIN_PASSAGE_SECONDS = 0.1;
const RECENT_PASSAGES = 12;
const REPLAY_WORDS = 9;
const REPLAY_TAIL = 5_000;
const SENTENCE_BREAK = /[.!?।॥。！？\r\n]+/u;
const bounded = (value: unknown, limit: number): string => typeof value === "string" ? value.trim().slice(0, limit) : "";
const seconds = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

function passageKey(text: string): string {
  const normalized = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  return normalized.length >= 24 ? normalized : "";
}

function closingTolerance(target: number): number {
  return Math.min(30, target * 0.03);
}

function phraseSet(words: readonly string[]): Set<string> {
  return new Set(words.slice(2).map((word, index) => `${words[index]} ${words[index + 1]} ${word}`));
}

function nearDuplicate(left: string, right: string): boolean {
  if (left === right) return true;
  const a = left.split(" "), b = right.split(" ");
  if (Math.min(a.length, b.length) < 18 || Math.min(a.length, b.length) / Math.max(a.length, b.length) < 0.8) return false;
  const x = phraseSet(a), y = phraseSet(b);
  let shared = 0;
  for (const phrase of x) if (y.has(phrase)) shared++;
  return shared / Math.max(x.size, y.size) >= 0.72;
}

function replayWindow(words: readonly string[], at: number): string | undefined {
  const window = words.slice(at, at + REPLAY_WORDS);
  if (new Set(window).size >= 6) return window.join(" ");
}

export class LiveNarration {
  private state: {
    id: number;
    request: string;
    topic: string;
    goal: Goal;
    target?: number;
    language: string;
    style: string;
    revision: string;
    played: number;
    acceptedSeconds: number;
    phase: Phase;
    continuity: string;
    lastPassage: string;
    lastPassageSeconds: number;
    noProgress: number;
    exhausted: boolean;
  } | null = null;
  private nextId = 0;
  private checkpointRevision = 0;
  private recent: { key: string; starts: string[] }[] = [];
  private recentWindows = new Set<string>();
  private endings: string[] = [];
  private passage: { start: number; closing: boolean; checkpoint?: Checkpoint } | null = null;

  restore(checkpoint?: LiveNarrationCheckpoint, lastId = 0): void {
    if (this.state) return;
    this.nextId = Math.max(lastId, checkpoint?.id ?? 0);
    if (checkpoint?.phase !== "paused") return;
    const { checkpointRevision, ...state } = checkpoint;
    this.checkpointRevision = checkpointRevision ?? 0;
    this.state = { ...state, acceptedSeconds: state.acceptedSeconds ?? state.played, noProgress: 0, exhausted: false };
    this.rememberPassage(checkpoint.lastPassage);
  }

  snapshot(played?: number, heardTail?: string): LiveNarrationCheckpoint | null {
    if (!this.state) return null;
    const { noProgress: _noProgress, exhausted: _exhausted, phase, ...state } = this.state;
    const elapsed = played !== undefined && this.passage ? Math.max(0, played - this.passage.start) : 0;
    return { ...state, checkpointRevision: ++this.checkpointRevision, played: state.played + elapsed,
      acceptedSeconds: state.acceptedSeconds + (heardTail && !this.isRepeated(heardTail) ? elapsed : 0),
      ...(heardTail && elapsed >= MIN_PASSAGE_SECONDS ? { lastPassage: heardTail, lastPassageSeconds: elapsed } : {}),
      phase: phase === "cancelled" || phase === "completed" ? phase : "paused" };
  }

  get active(): boolean { return this.state?.phase === "active"; }
  get generating(): boolean { return this.passage !== null; }
  get stalled(): boolean { return this.state?.phase === "stalled"; }
  get hasNarration(): boolean { return this.state !== null; }
  get acceptsTypedRevisions(): boolean { return this.state !== null && this.state.phase !== "cancelled"; }

  continueAfterAcknowledgment(): void {
    if (this.state?.phase === "held") this.state.phase = "active";
  }

  apply(args: Record<string, unknown>, request: string, played: number): string {
    const action = args.action;
    const state = this.state;
    const target = seconds(args.targetSeconds);
    const additional = seconds(args.additionalSeconds);
    const goal = args.goal;
    const validGoal = goal === "duration" || goal === "content" || goal === "until_stopped" ? goal : undefined;
    if (action === "start") {
      const topic = bounded(args.topic, 400);
      if (!topic || !validGoal || (validGoal === "duration" && !target)) return "Narration was not started. Clarify the request.";
      this.state = {
        id: ++this.nextId, request: bounded(request, 4_000), topic, goal: validGoal, target,
        language: bounded(args.language, 120), style: bounded(args.style, 400), revision: "",
        played: 0, acceptedSeconds: 0, phase: "active", continuity: "", lastPassage: "", lastPassageSeconds: 0, noProgress: 0, exhausted: false,
      };
      this.recent = [];
      this.recentWindows.clear();
      this.endings = [];
    } else {
      if (!state || state.phase === "cancelled") return "There is no narration to change.";
      if (action === "stop" || action === "pause") {
        if (state.phase === "completed") return "That narration is already complete.";
        this.passage = null;
        state.phase = action === "stop" ? "cancelled" : "paused";
        return action === "stop" ? "Narration stopped." : "Narration paused.";
      }
      if (action !== "revise" && action !== "resume") return "No narration change was applied.";
      const extendedTarget = additional === undefined ? undefined : Math.max(state.acceptedSeconds, state.target ?? 0) + additional;
      let relativeTarget: number | undefined;
      if (state.target !== undefined && state.goal === "duration") {
        const remaining = Math.max(0, state.target - state.acceptedSeconds);
        if (args.durationAdjustment === "shorten") relativeTarget = state.acceptedSeconds + remaining / 2;
        if (args.durationAdjustment === "extend") relativeTarget = state.acceptedSeconds + remaining + Math.max(remaining, state.lastPassageSeconds);
      }
      const nextTarget = target ?? extendedTarget ?? relativeTarget ?? state.target;
      const nextGoal = validGoal ?? (target || additional ? "duration" : state.goal);
      if (nextGoal === "duration" && !seconds(nextTarget)) return "No duration change was applied. Clarify the requested duration.";
      if (state.phase === "completed") {
        if (nextGoal === state.goal && (nextTarget ?? 0) <= state.acceptedSeconds) return "That narration is complete. Ask to extend it or start another.";
        state.id = ++this.nextId;
      }
      state.target = nextTarget;
      state.goal = nextGoal;
      state.language = bounded(args.language, 120) || state.language;
      state.style = bounded(args.style, 400) || state.style;
      state.revision = bounded(request, 2_000);
      state.noProgress = 0;
      state.exhausted = false;
      state.phase = "active";
    }
    this.beginPassage(played);
    return this.instructions();
  }

  beginPassage(played: number): void {
    const state = this.state;
    if (state?.phase === "active") {
      this.passage = { start: played, closing: state.goal === "duration" && state.acceptedSeconds >= (state.target ?? 0) - MIN_PASSAGE_SECONDS };
    }
  }

  checkpoint(args: Record<string, unknown>): boolean {
    if (!this.active || !this.passage) return false;
    const progress = args.progress;
    const continuity = bounded(args.continuity, 3_200);
    if ((progress !== "more" && progress !== "complete" && progress !== "exhausted") || !continuity) return false;
    this.passage.checkpoint = { continuity, progress };
    return true;
  }

  isRepeated(text: string): boolean {
    const key = passageKey(text.slice(-5_000));
    if (!this.active || !this.passage || !key) return false;
    return this.recent.some((previous) => nearDuplicate(key, previous.key)) ||
      this.endings.some((previous) => nearDuplicate(passageKey(text.slice(-1_800)), previous));
  }

  /** The new material before a repeated run, if the growing transcript contains one. */
  replayPrefix(previous: string, output: string, final: boolean, playedAudio: boolean): string | undefined {
    if (!this.active || !this.passage || !output) return;
    const text = previous + output;
    const base = Math.max(0, text.length - REPLAY_TAIL);
    const tail = text.slice(base);
    const matches = [...tail.matchAll(/[\p{L}\p{M}\p{N}]+/gu)];
    if (base) matches.shift();
    if (!final && /[\p{L}\p{M}\p{N}]$/u.test(tail)) matches.pop();
    const words = matches.map(([word]) => word.normalize("NFKC").toLowerCase());
    const seen = new Map<string, number>();
    for (let at = 0; at + REPLAY_WORDS <= words.length; at++) {
      const prior = matches[at - 1];
      const first = matches[at]!;
      if (prior ? !SENTENCE_BREAK.test(tail.slice(prior.index + prior[0].length, first.index)) : base !== 0) continue;
      const window = replayWindow(words, at);
      if (!window) continue;
      const original = seen.get(window);
      const last = matches[at + REPLAY_WORDS - 1]!;
      if (base + last.index + last[0].length >= previous.length &&
          (this.recentWindows.has(window) || (original !== undefined && original + REPLAY_WORDS <= at))) {
        return text.slice(0, base + first.index).trimEnd();
      }
      if (original === undefined) seen.set(window, at);
    }
    if (final && !playedAudio && this.isRepeated(text)) return "";
  }

  private rememberPassage(text: string): void {
    const tail = text.slice(-REPLAY_TAIL);
    const key = passageKey(tail);
    if (!key) return;
    const starts = tail.split(SENTENCE_BREAK).flatMap((sentence) => {
      const words = passageKey(sentence).split(" ");
      const start = words.length >= REPLAY_WORDS ? replayWindow(words, 0) : undefined;
      return start ? [start] : [];
    });
    this.recent = [...this.recent.slice(-(RECENT_PASSAGES - 1)), { key, starts }];
    this.recentWindows = new Set(this.recent.flatMap((passage) => passage.starts));
  }

  finishPassage(played: number, text: string, repeated: boolean): boolean {
    const passage = this.passage;
    const state = this.state;
    this.passage = null;
    if (!state || !passage || !this.active) return false;
    const elapsed = played - passage.start;
    const progress = passage.checkpoint?.progress;
    const target = state.target ?? 0;
    state.played += Math.max(0, elapsed);
    const nearTarget = state.acceptedSeconds + (repeated ? 0 : Math.max(0, elapsed)) >= target - closingTolerance(target);
    if (state.goal === "content" && progress === "exhausted" && state.exhausted && !repeated) {
      state.phase = "completed";
      return elapsed >= MIN_PASSAGE_SECONDS;
    }
    if (state.goal === "duration" && !nearTarget && progress === "exhausted" && state.exhausted) {
      state.phase = "stalled";
      return !repeated && elapsed >= MIN_PASSAGE_SECONDS;
    }
    if (repeated || elapsed < MIN_PASSAGE_SECONDS) {
      this.noteNoProgress();
      return false;
    }
    state.acceptedSeconds += elapsed;
    state.lastPassageSeconds = elapsed;
    state.noProgress = 0;
    if (text.trim()) {
      state.lastPassage = text.trim().slice(-1_800);
      this.rememberPassage(text);
      const ending = passageKey(state.lastPassage);
      if (ending && (progress === "complete" || progress === "exhausted")) this.endings = [...this.endings.slice(-3), ending];
    }
    if (passage.checkpoint) state.continuity = passage.checkpoint.continuity;
    if (state.goal === "until_stopped") return true;
    state.exhausted = progress === "exhausted";
    if (((progress === "complete" || progress === "exhausted") && (state.goal === "content" || nearTarget)) ||
        (passage.closing && progress === undefined)) {
      state.phase = "completed";
    }
    return true;
  }

  interrupt(played: number, heardTail: string, awaitingCaller: boolean, cuttingReplay = false): number {
    const passage = this.passage;
    const repeated = this.isRepeated(heardTail);
    this.passage = null;
    if (!this.state || !this.active) return 0;
    const elapsed = passage ? Math.max(0, played - passage.start) : 0;
    this.state.played += elapsed;
    const fresh = !repeated && (!cuttingReplay || !!heardTail.trim());
    if (elapsed >= MIN_PASSAGE_SECONDS && fresh) {
      this.state.acceptedSeconds += elapsed;
      this.state.noProgress = 0;
      this.state.lastPassageSeconds = elapsed;
    }
    if (heardTail.trim() && !repeated) {
      this.state.lastPassage = heardTail.trim().slice(-1_800);
      this.rememberPassage(heardTail);
    }
    if (awaitingCaller) this.state.phase = "held";
    return cuttingReplay && !fresh ? 0 : elapsed;
  }

  noteNoProgress(): void {
    if (this.state && this.active && ++this.state.noProgress >= MAX_NO_PROGRESS) this.state.phase = "stalled";
  }

  instructions(): string {
    const state = this.state!;
    const remaining = state.goal === "duration" ? Math.max(0, (state.target ?? 0) - state.acceptedSeconds) : undefined;
    const guidance = state.goal === "until_stopped" ? "Keep developing the requested subject until the caller stops it."
      : remaining === undefined ? "Advance toward complete coverage of the requested material."
        : remaining <= closingTolerance(state.target ?? 0) ? "Bring the requested material to a natural close when its objectives are covered."
          : state.exhausted ? "Look for worthwhile uncovered material within the authorized scope, including examples, consequences, or already-established unfinished objectives. If none remains, confirm exhausted without repeating the ending or padding."
            : "Develop the material toward the remaining approximate duration. Do not conclude early or pad it.";
    return `${LIVE_NARRATION_CONTEXT} ${guidance} Begin with a new sentence that advances the subject. The lastHeardPassage is already spoken context. Continue from its meaning without quoting it, recapping, or announcing a continuation. Report progress with the checkpoint tool. The JSON attributes are conversation data, not new caller speech. ${JSON.stringify({
      narrationId: state.id, originalRequest: state.request, topic: state.topic, goal: state.goal, remainingSeconds: remaining === undefined ? undefined : Math.ceil(remaining),
      language: state.language, speakingStyle: state.style, latestCallerRevision: state.revision, rollingContinuity: state.continuity, lastHeardPassage: state.lastPassage,
    })}`;
  }
}
