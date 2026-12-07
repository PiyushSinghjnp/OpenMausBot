import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { LiveNarrationCheckpoint } from "../shared/wire.ts";
import { writeFileAtomic } from "./atomic.ts";
import { redactSecretsInText } from "./redact.ts";

export const narrationCheckpointSchema = z.object({
  id: z.number().int().positive(), request: z.string().min(1).max(4_000), topic: z.string().min(1).max(400),
  goal: z.enum(["duration", "content", "until_stopped"]), target: z.number().finite().positive().optional(),
  played: z.number().finite().nonnegative(), language: z.string().max(120), style: z.string().max(400),
  revision: z.string().max(2_000), continuity: z.string().max(3_200), lastPassage: z.string().max(1_800),
  lastPassageSeconds: z.number().finite().nonnegative(), phase: z.enum(["paused", "completed", "cancelled"]),
}).strict().refine((value) => value.goal !== "duration" || value.target !== undefined);

export type NarrationScope = { user: string; botId: string; threadId: string };

export function createLiveNarrationCheckpoints(dataDir: string) {
  const root = join(dataDir, "live-narration");
  const dir = ({ threadId }: NarrationScope) => join(root, createHash("sha256").update(threadId).digest("hex"));
  const pathFor = (scope: NarrationScope) => join(dir(scope), `${createHash("sha256").update(JSON.stringify([scope.user, scope.botId])).digest("hex")}.json`);
  return {
    read(scope: NarrationScope): LiveNarrationCheckpoint | undefined {
      try {
        const checkpoint = narrationCheckpointSchema.safeParse(JSON.parse(readFileSync(pathFor(scope), "utf8"))).data;
        return checkpoint?.phase === "paused" ? checkpoint : undefined;
      }
      catch { return undefined; }
    },
    write(scope: NarrationScope, state: LiveNarrationCheckpoint): void {
      const clean = (text: string, max: number) => redactSecretsInText(text, scope.botId).slice(0, max);
      mkdirSync(dir(scope), { recursive: true, mode: 0o700 });
      const path = pathFor(scope);
      if (state.phase === "cancelled" || state.phase === "completed") {
        writeFileAtomic(path, JSON.stringify({ id: state.id, phase: state.phase }), { mode: 0o600 });
        return;
      }
      const checkpoint = narrationCheckpointSchema.parse({ ...state, request: clean(state.request, 4_000), topic: clean(state.topic, 400),
        revision: clean(state.revision, 2_000), language: clean(state.language, 120), style: clean(state.style, 400),
        continuity: clean(state.continuity, 3_200), lastPassage: clean(state.lastPassage, 1_800) });
      writeFileAtomic(path, JSON.stringify(checkpoint), { mode: 0o600 });
    },
  };
}
