import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLiveExecutionReceipts, spokenExecutionOutcome } from "./live-execution-receipts.ts";
import { authorizeVoiceWrite, spokenPaths, voiceDestinationRefusal } from "./live-file-scope.ts";
import { allowsAcpVoiceEdit, answerClientFileRequest } from "./drivers/acp/client-file-request.ts";
import { createLiveNarrationCheckpoints, narrationCheckpointSchema } from "./live-narration-checkpoints.ts";
import { createLiveWorkerReferences } from "./live-worker-references.ts";
import { nativeWorkUpdate } from "./live-work-result.ts";
import { liveReminderIntent } from "./live-check-back-intent.ts";
import { authorizesSpokenAttachment, wantsManagedMarkdown } from "./live-artifact.ts";
import { createLiveWorkerEffectVerifier } from "./host/live-host.ts";
import type { Message } from "./store.ts";

const scope = { user: "caller", botId: "bot", threadId: "thread", requestId: "request" };
let fixture: string;
beforeEach(() => { fixture = mkdtempSync(join(realpathSync.native(tmpdir()), "omb-live-action-")); });
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

it("requires attachment authorization from the current spoken request", () => {
  expect(authorizesSpokenAttachment("Compare the factor pairs of 91 and 143.")).toBe(false);
  expect(authorizesSpokenAttachment("Do not attach my previous report.")).toBe(false);
  expect(authorizesSpokenAttachment("Prepare a downloadable report in this chat.")).toBe(true);
  expect(authorizesSpokenAttachment("Please attach the PDF to this chat.")).toBe(true);
});

it("persists one verified effect through restart and rejects reads under different scope", () => {
  const effect = { kind: "check-back", operation: "created", effectId: "committed-1", toolCallId: "check-1", schedule: "2026-12-08T09:00:00Z", timezone: "Asia/Kolkata" } as const;
  const store = createLiveExecutionReceipts(fixture);
  store.record(scope, effect);
  store.record(scope, effect);
  const restarted = createLiveExecutionReceipts(fixture);
  const verified = restarted.read(scope);
  expect(verified).toEqual([effect]);
  for (const key of Object.keys(scope) as (keyof typeof scope)[]) expect(restarted.read({ ...scope, [key]: "other" })).toEqual([]);
  expect(spokenExecutionOutcome(false, verified)).toContain("partial completion");
  expect(spokenExecutionOutcome(true, verified)).toContain("Asia/Kolkata");
  expect(spokenExecutionOutcome(true, [])).toContain("No external action was verified");
});

it("keeps spoken worker references across restarts, removals and visibility changes", () => {
  const references = createLiveWorkerReferences(fixture);
  expect([...references(scope, ["a", "b"])]).toEqual([["a", 1], ["b", 2]]);
  const restarted = createLiveWorkerReferences(fixture);
  expect(restarted(scope, ["b", "c"]).get("b")).toBe(2);
  expect(restarted(scope, ["b", "c"]).get("c")).toBe(3);
  expect(restarted(scope, ["c", "a"]).get("a")).toBe(1);
  for (const key of ["user", "botId", "threadId"] as const) {
    expect(restarted({ ...scope, [key]: "other" }, ["c"]).get("c")).toBe(1);
  }
});

it("keeps the computed answer and excludes unverified reminder claims from spoken work data", () => {
  const result = nativeWorkUpdate({ status: "completed",
    reportedResult: "The answer is 1,008.\nReminder set for 8:10 PM. The previous alarm will still fire." }, [], scope.botId);
  expect(result).toContain("The answer is 1,008.");
  expect(result).toContain("No external action was verified.");
  expect(result).not.toContain("8:10 PM");
  expect(result).not.toContain("will still fire");
});

it("uses only scheduler records for an explicit one-time reminder or specific reminder cancellation", () => {
  expect(liveReminderIntent("Remind me in 20 minutes about the Juniper desk test.")).toMatchObject({ oneTime: true, receiptRequired: true, when: "in 20 minutes" });
  expect(liveReminderIntent("Remind me every day at 8 pm.").oneTime).toBe(false);
  expect(liveReminderIntent("Remind me how to solve equations.").receiptRequired).toBe(false);
  expect(liveReminderIntent("Cancel the Juniper desk test reminder.").receiptRequired).toBe(true);
  expect(liveReminderIntent("Stop talking about the Juniper desk test reminder.").cancel).toBe(false);
  const result = { status: "completed", reportedResult: "It fires in this chat. Reminder id aut_forged.", requiresScheduleReceipt: true } as const;
  expect(nativeWorkUpdate(result, [], scope.botId)).toContain("The scheduler did not confirm");
  const effect = { kind: "check-back", operation: "created", effectId: "real-reminder", toolCallId: "schedule", schedule: "2026-12-08T09:00:00Z", timezone: "Asia/Kolkata" } as const;
  const verified = nativeWorkUpdate(result, [effect], scope.botId);
  expect(verified).toContain("real-reminder");
  expect(verified).toContain("Asia/Kolkata");
  expect(verified).not.toContain("aut_forged");
});

it("requires a real worker receipt under the canonical caller and request before releasing verified work", () => {
  const root = { id: "root", threadId: scope.threadId, botId: scope.botId, voiceRequestId: scope.requestId };
  const worker = { id: "worker-a", rootId: root.id, status: "completed" } as const;
  const sender = { id: scope.user, name: "Caller" };
  const source: Message = { id: "spoken", at: 1, kind: "text", role: "user", voiceTurn: { callId: "live", segmentId: "s0" }, sender };
  const request: Message = { id: scope.requestId, at: 2, kind: "text", role: "user", via: "call", callId: "live", replyToId: source.id,
    sendId: "voice-live-spoken", sender };
  const verifier = createLiveWorkerEffectVerifier({ activePath: id => id === scope.threadId ? [source, request] : [] }, fixture);
  const store = createLiveExecutionReceipts(fixture);
  const effect = { kind: "attachment", operation: "attached", effectId: "attachment-a", toolCallId: "tool-a" } as const;
  store.record(scope, effect);
  store.record({ ...scope, user: "another-user" }, { ...effect, workerId: worker.id });
  expect(verifier(worker, root)).toBe(false);
  store.record(scope, { ...effect, workerId: worker.id });
  expect(verifier(worker, root)).toBe(true);
  expect(verifier({ ...worker, id: "worker-b" }, root)).toBe(false);
  expect(verifier(worker, { ...root, botId: "another-bot" })).toBe(false);
  expect(verifier(worker, { ...root, threadId: "another-thread" })).toBe(false);
});

it("recognizes a managed document request without granting a guessed path or format", () => {
  expect(wantsManagedMarkdown("Prepare a report about river drainage.")).toBe(true);
  expect(wantsManagedMarkdown("Write these notes as an attachment.")).toBe(true);
  expect(wantsManagedMarkdown("Create a report in D:/scratch/results.")).toBe(false);
  expect(wantsManagedMarkdown("Create a Word document.")).toBe(false);
  expect(wantsManagedMarkdown("Do not create a report.")).toBe(false);
  expect(wantsManagedMarkdown("Tell me what a document is.")).toBe(false);
});

describe("spoken file authorization", () => {
  it("allows a saved preference correction with joined speech fragments and still refuses an external write", async () => {
    const correction = "Update my saved Juniper desk test preference. I now prefer peppermint tea instead of hibiscus.Use the compute agent to save the correction.";
    expect(await voiceDestinationRefusal(correction, fixture, true)).toBeNull();
    expect(await voiceDestinationRefusal(`${correction} Write the correction to an outside file.`, fixture, true)).toContain("No work was started");
    await expect(authorizeVoiceWrite("preference.txt", fixture, [])).rejects.toThrow("not authorized");
  });
  it("blocks the misheard path, traversal, other device and redirected directory before writing", async () => {
    const authorized = join(fixture, "OpenMausBot.fixture");
    const misheard = join(fixture, "MouseBot.fixture");
    mkdirSync(authorized);
    mkdirSync(misheard);
    const intended = join(authorized, "summary.txt");
    const mistaken = join(misheard, "summary.txt");
    expect(spokenPaths(`Write to "${intended}."`)).toEqual([`${intended}.`]);
    expect(await voiceDestinationRefusal(`Write the result to "${mistaken}"`, authorized, true)).toContain("type the request");
    expect(await voiceDestinationRefusal(`Write the result to "${intended}"`, authorized, false)).toContain("type the request");
    expect(await voiceDestinationRefusal(`Write the result to "${intended}"`, authorized, true)).toBeNull();
    await expect(authorizeVoiceWrite(`..${process.platform === "win32" ? "\\" : "/"}summary.txt`, authorized, [intended])).rejects.toThrow();
    const redirected = join(authorized, "shortcut");
    symlinkSync(misheard, redirected, process.platform === "win32" ? "junction" : "dir");
    const redirectedFile = join(redirected, "summary.txt");
    await expect(authorizeVoiceWrite(redirectedFile, authorized, [redirectedFile])).rejects.toThrow();
    await expect(allowsAcpVoiceEdit({ locations: [{ path: intended }] }, authorized, [intended])).resolves.toBe(true);
    await expect(allowsAcpVoiceEdit({ rawInput: { from: intended, to: mistaken } }, authorized, [intended])).resolves.toBe(false);
    await expect(allowsAcpVoiceEdit({ rawInput: { path: redirectedFile } }, authorized, [redirectedFile])).resolves.toBe(false);
    await expect(allowsAcpVoiceEdit({}, authorized, [intended])).resolves.toBe(false);
    const responses: unknown[] = [];
    const writes: string[] = [];
    const send = (response: unknown) => responses.push(response);
    const context = { send, cwd: authorized, enabled: true, readRoots: () => [], voiceWrite: { targets: [intended], verified: (path: string) => { writes.push(path); } } };
    const write = (path: string) => answerClientFileRequest({ id: "write-1", method: "fs/write_text_file", params: { path, content: "fixture only" } }, context);
    await write(mistaken);
    await write(join(authorized, "wrong-name.txt"));
    expect(writes).toEqual([]);
    expect(responses).toEqual([expect.objectContaining({ error: expect.anything() }), expect.objectContaining({ error: expect.anything() })]);
    expect(() => readFileSync(mistaken)).toThrow();
    await write(intended);
    expect(writes).toEqual([intended]);
    expect(readFileSync(intended, "utf8")).toBe("fixture only");
  });
});

it("loads only a paused, owner-scoped checkpoint and keeps cancellation through restart", () => {
  const store = createLiveNarrationCheckpoints(fixture);
  const checkpoint = narrationCheckpointSchema.parse({ id: 1, checkpointRevision: 1, request: "Explain the story for 73 seconds", topic: "story",
    goal: "duration", target: 73, played: 40, language: "Hindi", style: "slow", revision: "", continuity: "Scene one",
    lastPassage: "last heard only", lastPassageSeconds: 20, phase: "paused" });
  store.write(scope, checkpoint);
  const restarted = createLiveNarrationCheckpoints(fixture);
  expect(restarted.load(scope)).toEqual({ narrationCheckpoint: checkpoint, narrationLastId: 1 });
  expect(restarted.load({ ...scope, threadId: "other-thread" })).toEqual({});
  expect(restarted.load({ ...scope, user: "another-device-owner" })).toEqual({});
  const newer = { ...checkpoint, checkpointRevision: 2, played: 45 };
  restarted.write(scope, newer);
  restarted.write(scope, checkpoint);
  expect(restarted.load(scope).narrationCheckpoint).toEqual(newer);
  restarted.write(scope, { ...checkpoint, checkpointRevision: 3, phase: "cancelled" });
  const afterCancellation = createLiveNarrationCheckpoints(fixture);
  afterCancellation.write(scope, { ...checkpoint, checkpointRevision: 4 });
  expect(afterCancellation.load(scope)).toEqual({ narrationLastId: 1 });
  const next = { ...checkpoint, id: 2 };
  afterCancellation.write(scope, next);
  afterCancellation.write(scope, { ...checkpoint, checkpointRevision: 5 });
  expect(afterCancellation.load(scope)).toEqual({ narrationCheckpoint: next, narrationLastId: 2 });
});
