# Storytelling stress test

The incremental upgrade uses virtual playback. A 40-minute target remains active after 36 minutes and reaches completion inside a capped tolerance. A repeated early exhaustion is treated as a stall. Simulated speech verifies scoped storage, explicit resume, cancellation and replay after the old event ceiling. Historical real recordings below retain their original evidence and were not repeated for this upgrade. [Incremental timing](PERFORMANCE_REPORT.md)

Evidence paths outside this repository identify artifacts kept in the local audit workspace. The reports record the results and procedures.

The application tracks time actually played by the browser. A test tap branches real output into a silent Web Audio recorder. WAV file length includes pauses. The signal metric counts 1,024-sample blocks whose peak exceeded 0.012, so its value differs from played PCM and listener-perceived voiced duration. Test watchdogs bound lab runs only. The audit added no application duration presets or maximum. [Narration controller](src/lib/live-call-narration.ts) · Actual PCM capture runner (`../.dots-audit/desktop.mjs`)

| Scenario | Requested | Real recording | Qualification |
| --- | --- | --- | --- |
| S01 desert conservatory | 1200 seconds | 1117.87 s signal in 1482.84 s captured audio. 16 continuation packets. 2 additional setups after the prompt started. First-to-last signal 1436.76 s. Longest internal gap 9.81 s. | See case classification and ending evidence |
| S02 40-minute story | 2400 seconds | No completed real capture at report generation | Unqualified in real audio |
| S03 60-minute story | 3600 seconds | No completed real capture at report generation | Unqualified in real audio |
| S04 paper boat | 73 seconds | 61.01 s signal in 122.54 s captured audio. 2 continuation packets. 0 additional setups after the prompt started. First-to-last signal 73.56 s. Longest internal gap 0.98 s. | See case classification and ending evidence |

20-minute WAV (`../.dots-audit/evidence/story-S01.wav`) · Combined provider and audio transcript (`../.dots-audit/evidence/story-S01.json`) · 73-second target WAV (`../.dots-audit/evidence/duration-S04.wav`)

### Real ending and stop

Final captured words from the conservatory story.

> past to the survival of the future.  As the automation completed, Lumen floated closer. "The sanctuary is stabilized. Primary directive fulfilled, and the historical baseline secured."  Noor smiled, a rare expression of triumph lighting up the dim vault. "We aren't just surviving, Lumen. We're preparing for growth." The drone chimed its agreement, its optical sensor shifting to a warm, steady blue as they stood together, gazing out over the verdant sanctuary.In the quiet hum of the conservatory, the archive glowed softly, a testament to their journey from the ashes of the past. For the first time since the collapse, the future felt less like a countdown and more like a beginning They were no longer merely custodians of a memory, but architects of a new world, tending to the green embers of hope beneath the desert sands.In the quiet hum of the conservatory, the archive glowed softly, a testament to their journey from the ashes of the past. For the first time since the collapse, the future felt less like a countdown and more like a beginning. They were no longer merely custodians of a memory, but architects of a new world, tending to the green embers of hope beneath the desert sands.

The stop stimulus yielded 0.51 seconds of rendered signal within its observation window. Tool calls were set_narration_intent/stop. The case register distinguishes a spoken acknowledgement from verified mid-passage cancellation.

Virtual clocks reached 5, 20, 40, 60 and 120 minutes plus a fractional non-preset target. The harness also tested extension, language/style revision, pause/resume, two-hour PCM resource behavior, rejection of old audio, GoAway and one task update between passages. These validate the controller with deterministic media. Story coherence, repetition and long-run acoustic quality require separate human evaluation. Adapter and PCM fixtures (`../.dots-audit/baseline-fixtures.json`) · [Per-case evidence](VOICE_END_TO_END_TEST_RESULTS.md)
