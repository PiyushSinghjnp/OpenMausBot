import { describe, expect, it } from "vitest";
import { confirmsWorkerAction, namesWorker, resolveLiveWorker } from "./live-worker-target.ts";

const research = { workerId: "worker-abc123", ordinal: 1, name: "DeepSeek", title: "Market Research" };
const review = { workerId: "worker-def456", ordinal: 2, name: "DeepSeek", title: "Code Review" };
const workers = [research, review];

describe("native voice worker targeting", () => {
  it("matches canonical IDs, unique titles and caller-spoken ordinals", () => {
    expect(resolveLiveWorker("Stop only the second task", workers, undefined, "cancel")).toBe(review);
    expect(resolveLiveWorker("Worker 2 ko rok do", workers, undefined, "cancel")).toBe(review);
    expect(resolveLiveWorker("दूसरे वर्कर को रोको", workers, undefined, "cancel")).toBe(review);
    expect(resolveLiveWorker("Change the instructions for Market Research to compare Code Review's result", workers, undefined, "revise")).toBe(research);
    expect(resolveLiveWorker("Stop worker-abc123", workers, undefined, "cancel")).toBe(research);
    const later = { workerId: "worker-new", ordinal: 42, title: "Another worker" };
    expect(resolveLiveWorker("Stop the 42nd worker", [...workers, later], undefined, "cancel")).toBe(later);
  });

  it("rejects a model's substituted ID, an ambiguous engine name or compound selectors", () => {
    expect(resolveLiveWorker("Stop the first worker", workers, review.workerId, "cancel")).toBeUndefined();
    expect(resolveLiveWorker("Stop DeepSeek", workers, undefined, "cancel")).toBeUndefined();
    expect(resolveLiveWorker("Stop the first and second worker", workers, undefined, "cancel")).toBeUndefined();
    expect(resolveLiveWorker("Stop worker 1, worker 2", workers, undefined, "cancel")).toBeUndefined();
    expect(resolveLiveWorker("Stop the worker", workers, research.workerId, "cancel")).toBeUndefined();
    expect(resolveLiveWorker("Stop talking about Market Research", workers, research.workerId, "cancel")).toBeUndefined();
    expect(namesWorker("Stop the second task")).toBe(true);
  });

  it("requires an explicit action from the caller", () => {
    expect(confirmsWorkerAction("Could you stop only the second task?", "cancel")).toBe(true);
    expect(confirmsWorkerAction("Worker 2 ko rok do", "cancel")).toBe(true);
    expect(confirmsWorkerAction("Pause worker 2", "pause")).toBe(true);
    expect(confirmsWorkerAction("Resume worker 2", "resume")).toBe(true);
    expect(confirmsWorkerAction("Change worker 2 to not touch its inputs", "revise")).toBe(true);
    expect(confirmsWorkerAction("Please don't stop worker 2", "cancel")).toBe(false);
    expect(confirmsWorkerAction("Stop worker 2 after the other worker finishes", "cancel")).toBe(false);
    expect(confirmsWorkerAction("Tell me what worker 2 is doing", "revise")).toBe(false);
    expect(confirmsWorkerAction("Restart worker 2", "resume")).toBe(false);
  });
});
