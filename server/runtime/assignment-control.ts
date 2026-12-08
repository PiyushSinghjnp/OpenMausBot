import type { RuntimeStore } from "./store.ts";
import { clip, isTerminal } from "./tree.ts";
import type { Assignment, Assignee, Clock, Level, Origin, Reply, Requester } from "./types.ts";

export const BRIEF_MAX = 12_000;

export function sameDependencies(a: readonly string[] = [], b: readonly string[] = []): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

export function controlQueued(store: RuntimeStore, clock: Clock, id: string, change: { paused: boolean } | { revision: string }): boolean {
  const node = store.get(id);
  if (!node?.parentId || node.status !== "queued" || node.executions > 0) return false;
  let detail: string;
  if ("paused" in change) {
    if (Boolean(node.pausedByCaller) === change.paused) return false;
    node.pausedByCaller = change.paused;
    detail = change.paused ? "caller paused dispatch" : "caller resumed dispatch";
  } else {
    node.callerRevision = clip(change.revision, BRIEF_MAX);
    detail = "caller revised brief";
  }
  store.update(node, { kind: "caller_control", at: clock.now(), detail });
  return true;
}

export function recordRevision(store: RuntimeStore, clock: Clock, id: string, sourceId: string, state: NonNullable<Assignment["runningRevision"]>["state"]): boolean {
  const node = store.get(id);
  if (!node?.parentId) return false;
  const current = node.runningRevision;
  if (state === "submitted") {
    if (node.status !== "running" || current?.state === "submitted" || current?.sourceId === sourceId ||
        store.events(id).some(event => event.kind === "caller_control" && event.detail === `revision submitted: ${sourceId}`)) return false;
  } else if (current?.state !== "submitted" || current.sourceId !== sourceId) return false;
  const at = clock.now();
  node.runningRevision = { sourceId, state, at };
  store.update(node, { kind: "caller_control", at, detail: `revision ${state}: ${sourceId}` });
  return true;
}

export function dependencyState(store: RuntimeStore, node: Assignment): { waiting: boolean; failed?: string; readyAt: number } {
  let waiting = false;
  let readyAt = 0;
  for (const id of node.dependsOn ?? []) {
    const prerequisite = store.get(id);
    if (!prerequisite || (isTerminal(prerequisite) && prerequisite.status !== "completed")) return { waiting: false, failed: id, readyAt };
    if (!isTerminal(prerequisite)) waiting = true;
    readyAt = Math.max(readyAt, prerequisite.finishedAt ?? 0);
  }
  return { waiting, readyAt };
}

export function validPrerequisites(store: RuntimeStore, parentId: string, ids: readonly string[]): boolean {
  return ids.every(id => {
    const prerequisite = store.get(id);
    return prerequisite?.parentId === parentId && prerequisite.reply !== "none";
  });
}

export interface BeginRequest {
  /** The host's own id for the requesting turn (its generation); default a fresh uuid. */
  id?: string;
  origin: Origin;
  /** person | routine_run | external_runtime */
  requester: Requester;
  /** The requesting conversation's own bot and thread. */
  assignee: Assignee;
  /** The person's message or the routine's instructions (at most 12 000 characters). */
  brief: string;
  level: Level;
  /** Default "resume"; external runtimes use "poll". */
  reply?: Reply;
  goalRunId?: string;
  voiceRequestId?: string;
}

export function markRevisionUncertain(store: RuntimeStore, node: Assignment, at: number): void {
  if (node.runningRevision?.state !== "submitted") return;
  node.runningRevision = { ...node.runningRevision, state: "uncertain", at };
  store.update(node, { kind: "caller_control", at, detail: `revision uncertain: ${node.runningRevision.sourceId}` });
}
