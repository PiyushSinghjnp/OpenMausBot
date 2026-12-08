import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";

const identity = z.object({
  user: z.string().min(1).max(200), botId: z.string().min(1).max(200), threadId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(200),
}).strict();
const effect = z.object({
  kind: z.enum(["check-back", "routine", "app-event", "webhook", "file", "email", "attachment"]),
  operation: z.enum(["created", "changed", "paused", "resumed", "cancelled", "written", "accepted-by-mail-server", "draft-saved", "attached"]),
  effectId: z.string().min(1).max(1_024), toolCallId: z.string().min(1).max(200),
  workerId: z.string().min(1).max(200).optional(),
  schedule: z.string().max(500).optional(), timezone: z.string().max(120).optional(), purpose: z.string().max(500).optional(),
  accepted: z.number().int().nonnegative().optional(), rejected: z.number().int().nonnegative().optional(),
}).strict();

export type LiveReceiptScope = z.infer<typeof identity>;
export type LiveExecutionEffect = z.infer<typeof effect>;

const ledger = z.array(z.object({ scope: identity, effects: z.array(effect).max(16) })).max(100);

export function createLiveExecutionReceipts(dataDir: string) {
  const root = join(dataDir, "live-execution");
  const pathFor = (scope: LiveReceiptScope) => join(root, `${createHash("sha256").update(JSON.stringify([scope.user, scope.botId, scope.threadId])).digest("hex")}.json`);
  const read = (path: string) => {
    try {
      const parsed = ledger.safeParse(JSON.parse(readFileSync(path, "utf8")));
      return parsed.success ? parsed.data : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return [];
      throw error;
    }
  };
  const matches = (left: LiveReceiptScope, right: LiveReceiptScope) =>
    left.user === right.user && left.botId === right.botId && left.threadId === right.threadId && left.requestId === right.requestId;
  return {
    read(scope: LiveReceiptScope): LiveExecutionEffect[] {
      return read(pathFor(scope)).find((row) => matches(row.scope, scope))?.effects ?? [];
    },
    record(scope: LiveReceiptScope, verified: LiveExecutionEffect): void {
      const path = pathFor(identity.parse(scope));
      const value = effect.parse(verified);
      const history = read(path);
      const effects = history.find((row) => matches(row.scope, scope))?.effects ?? [];
      if (effects.some((one) => one.toolCallId === value.toolCallId && one.effectId === value.effectId && one.workerId === value.workerId)) return;
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileAtomic(path, JSON.stringify([...history.filter((row) => !matches(row.scope, scope)).slice(-99),
        { scope, effects: [...effects.slice(-15), value] }]), { mode: 0o600 });
    },
  };
}

export function spokenExecutionOutcome(succeeded: boolean, effects: readonly LiveExecutionEffect[]): string {
  if (!effects.length) return succeeded
    ? "Execution outcome: the agent finished its turn and posted in chat. No external action was verified. Do not confirm that anything was created, changed, sent, or scheduled."
    : "Execution outcome: the agent did not complete the turn successfully. No external action was verified. Check the chat for details.";
  const status = !succeeded ? "partial completion; the agent turn failed" : effects.some((effect) => effect.rejected) ? "partial completion" : "agent turn finished";
  return `Execution outcome: ${status}. Report only these runtime-verified effects, without claiming that other actions succeeded: ${JSON.stringify(effects)}`;
}
