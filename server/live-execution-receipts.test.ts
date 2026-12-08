import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLiveExecutionReceipts, spokenExecutionOutcome } from "./live-execution-receipts.ts";
import { authorizeVoiceWrite, spokenPaths, voiceDestinationRefusal } from "./live-file-scope.ts";
import { allowsAcpVoiceEdit, answerClientFileRequest } from "./drivers/acp/client-file-request.ts";
import { createLiveNarrationCheckpoints, narrationCheckpointSchema } from "./live-narration-checkpoints.ts";

const scope = { user: "caller", botId: "bot", threadId: "thread", requestId: "request" };
let fixture: string;
beforeEach(() => { fixture = mkdtempSync(join(realpathSync.native(tmpdir()), "omb-live-action-")); });
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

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

describe("spoken file authorization", () => {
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
  const checkpoint = narrationCheckpointSchema.parse({ id: 1, request: "Explain the story for 73 seconds", topic: "story",
    goal: "duration", target: 73, played: 40, language: "Hindi", style: "slow", revision: "", continuity: "Scene one",
    lastPassage: "last heard only", lastPassageSeconds: 20, phase: "paused" });
  store.write(scope, checkpoint);
  const restarted = createLiveNarrationCheckpoints(fixture);
  expect(restarted.read(scope)).toEqual(checkpoint);
  expect(restarted.read({ ...scope, threadId: "other-thread" })).toBeUndefined();
  expect(restarted.read({ ...scope, user: "another-device-owner" })).toBeUndefined();
  restarted.write(scope, { ...checkpoint, phase: "cancelled" });
  expect(createLiveNarrationCheckpoints(fixture).read(scope)).toBeUndefined();
});
