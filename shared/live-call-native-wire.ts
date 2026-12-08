import type {
  LiveFishRelayCommand as UpstreamRelayCommand,
  LiveFishRelayEvent as UpstreamRelayEvent,
} from "../packages/phone-protocol/src/live-call-wire.ts";

declare module "../packages/phone-protocol/src/wire.ts" {
  interface WireMessage {
    /** A finalized Gemini conversation turn. The message role identifies the caller or voice model. */
    voiceTurn?: { callId: string; segmentId: string };
  }
}

declare module "../packages/phone-protocol/src/live-call-wire.ts" {
  interface LiveGeminiSession {
    /** ISO time by which the constrained credential may resume a session. */
    resume_expires_at?: string;
  }

  interface LiveGeminiTransport {
    /** Browser Gemini Live with correlated transcripts and work receipts. */
    native?: true;
    narrationCheckpoint?: LiveNarrationCheckpoint;
    narrationLastId?: number;
  }
}

export interface LiveNarrationCheckpoint {
  id: number;
  checkpointRevision?: number;
  request: string;
  topic: string;
  goal: "duration" | "content" | "until_stopped";
  target?: number;
  played: number;
  acceptedSeconds?: number;
  language: string;
  style: string;
  revision: string;
  continuity: string;
  lastPassage: string;
  lastPassageSeconds: number;
  phase: "paused" | "completed" | "cancelled";
}

type SegmentEvent = Extract<UpstreamRelayEvent, { type: "heard" | "delegate" }>;
export type LiveFishRelayEvent =
  | Exclude<UpstreamRelayEvent, SegmentEvent>
  | (SegmentEvent & { segmentId?: string })
  | { type: "voiceOutput"; segmentId: string; text: string }
  | { type: "voiceQuery"; id: string; query: "status" | "recent" | "recall" | "cancel" | "revise" | "pause" | "resume"; taskId?: string; workerId?: string; segmentId?: string; terms?: string }
  | { type: "narrationCheckpoint"; checkpoint: LiveNarrationCheckpoint };

type AppendCommand = Extract<UpstreamRelayCommand, { type: "append" }>;
export type LiveFishRelayCommand = UpstreamRelayCommand | (Omit<AppendCommand, "kind"> & { kind: "receipt" });
