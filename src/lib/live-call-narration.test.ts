import { expect, it } from "vitest";
import { LiveNarration } from "./live-call-narration";

it("uses actual playback with at most a 30-second shortfall for long timed narration", () => {
  const narration = new LiveNarration();
  narration.apply({ action: "start", goal: "duration", targetSeconds: 2_400, topic: "an explanation" }, "Tell it over 40 minutes", 0);
  narration.checkpoint({ progress: "complete", continuity: "The first set of examples was covered." });
  narration.finishPassage(2_160, "The examples so far were about a river.", false);
  expect(narration.active).toBe(true);
  expect(narration.snapshot()).toMatchObject({ played: 2_160, target: 2_400, phase: "paused" });
  narration.beginPassage(2_170);
  narration.checkpoint({ progress: "complete", continuity: "The promised comparisons are covered now." });
  narration.finishPassage(2_391, "The final comparison showed how the approaches transfer to an orchard.", false);
  expect(narration.snapshot()).toMatchObject({ played: 2_381, phase: "completed" });
});

it("reports repeated early exhaustion as stalled and restores only on an explicit revision or resume", () => {
  const narration = new LiveNarration();
  narration.apply({ action: "start", goal: "duration", targetSeconds: 73, topic: "exercise", language: "Hindi" }, "Speak for 73 seconds", 10);
  narration.checkpoint({ progress: "exhausted", continuity: "The first exercise ended." });
  narration.finishPassage(20, "The group finished the first exercise.", false);
  narration.beginPassage(25);
  narration.checkpoint({ progress: "exhausted", continuity: "No second exercise was covered." });
  narration.finishPassage(25, "", false);
  expect(narration.stalled).toBe(true);
  const resumed = new LiveNarration();
  resumed.restore(narration.snapshot()!);
  expect(resumed.active).toBe(false);
  expect(resumed.apply({ action: "resume" }, "Resume the exercise", 0)).toContain('"remainingSeconds":63');
  expect(resumed.active).toBe(true);
  expect(resumed.snapshot()).toMatchObject({ played: 10, language: "Hindi" });
  resumed.apply({ action: "stop" }, "Stop", 0);
  const stopped = new LiveNarration();
  stopped.restore(resumed.snapshot()!);
  expect(stopped.apply({ action: "resume" }, "Resume", 0)).toContain("no narration");
});

it("flags near-verbatim repeated endings without suppressing distinct scenes using the same characters", () => {
  const narration = new LiveNarration();
  narration.apply({ action: "start", goal: "duration", targetSeconds: 600, topic: "Mira at the harbour" }, "Tell it for ten minutes", 0);
  const passage = "Mira stood on the old bridge at sunset and watched the fishing boats cross the quiet harbour. She folded the letter into her pocket and walked home beneath the first stars.";
  narration.checkpoint({ progress: "complete", continuity: "Mira has the letter." });
  narration.finishPassage(20, passage, false);
  narration.beginPassage(20);
  expect(narration.isRepeated(passage.replace("old bridge", "stone bridge").replace("folded", "tucked"))).toBe(true);
  expect(narration.isRepeated("Mira found an old boat hidden beneath the bridge. She opened the letter and discovered a route out of the harbour that avoided the storm.")).toBe(false);
  narration.finishPassage(40, passage, true);
  expect(narration.snapshot()).toMatchObject({ played: 40, acceptedSeconds: 20 });
  expect(narration.instructions()).toContain('"remainingSeconds":580');
});

it("allocates a new narration ID after a terminal checkpoint survives restart", () => {
  const narration = new LiveNarration();
  narration.restore(undefined, 41);
  expect(narration.apply({ action: "resume" }, "Resume", 0)).toContain("no narration");
  narration.apply({ action: "start", topic: "modern sculpture", goal: "content" }, "Explain the key techniques", 0);
  const initial = narration.snapshot();
  expect(initial).toMatchObject({ id: 42, checkpointRevision: 1 });
  narration.apply({ action: "stop" }, "Stop completely", 0);
  expect(narration.snapshot()).toMatchObject({ id: 42, checkpointRevision: 2, phase: "cancelled" });
});

it("allows distinct sections with similar wording while stopping repeated sentences", () => {
  const narration = new LiveNarration();
  narration.apply({ action: "start", goal: "until_stopped", topic: "orbits" }, "Explain the orbits", 0);
  const section = (number: number) => `Section ${number} describes a distinct orbit around the young Sun.`;
  expect(narration.replayPrefix(section(1), ` ${section(2)} ${section(3)}`, true, true)).toBeUndefined();
  expect(narration.replayPrefix(section(1), ` ${section(2)} ${section(1)}`, true, true)).toBe(`${section(1)} ${section(2)}`);
  narration.finishPassage(10, section(1), false);
  narration.beginPassage(10);
  expect(narration.replayPrefix("", section(2), true, false)).toBeUndefined();
  expect(narration.replayPrefix("", section(1), true, false)).toBe("");
});
