# Implementation roadmap

The incremental branch covers scheduling receipts, scoped voice operations, selected-engine parent steering, app-managed work visibility and cancellation, bounded native memory recall and durable narration recovery. Use the [incremental report](NEXT_IMPLEMENTATION_REPORT.md) for the verification status. The historical roadmap below describes the original audit acceptance targets. This upgrade uses virtual clocks for long narration and short provider checks for live audio.

| Priority | Deliverable | Acceptance criteria |
| --- | --- | --- |
| 1 | Qualify the current Gemini transport | Capture 30 paraphrased short turns with end-of-speech, first audible PCM and valid stop timestamps. Reproduce missed endpoints with full VAD events before changing detector thresholds. Verify the same workload with and without a deliberately blocked worker. |
| 1 | Make real workflow results verifiable | Emit scoped task, artifact, routine and schedule receipts. Speak an auditable state and retain written result/source links. Compare claims with actual test fake provider effects and read-back. |
| 1 | Establish secure workflow fixtures | Provide mock email, calendar, research and file tools with revocable credentials and an independent read-only witness. Verify approvals, refusals, retries, cancellation and prompt-injection canaries. |
| 2 | Add a durable voice task control plane | Resolve names to canonical work IDs and safely query, steer, pause or cancel only the intended work. Keep cross-bot and cross-thread permissions and existing UI. |
| 2 | Add explicit supervised parallel work and dependency graphs | Allocate three permitted test workers, continue voice turns while all are blocked, then release them independently. Verify joins, conflicting outcomes, and safe replay after a restart. |
| 2 | Qualify memory across clean threads and restart | Save, correct, retrieve and delete a synthetic preference from voice. Keep actor, owner, consent, scope and recency in the receipt. Prove no unrelated or forgotten item enters the real provider context. |
| 3 | Qualify voice-managed background responsibility | Test scheduled and event-driven execution, decisions, periodic cancellation and resume without duplicate test effects across backend restarts. |
| 3 | Qualify authenticated remote deployment | Exercise iPhone Safari and a second authorized device over Tailscale HTTPS. Verify network handover, lost host and an independently hosted comparator. |
| 3 | Run long real-provider quality and cost tests | Capture distinct 20-, 40- and 60-minute WAVs, annotate boundaries and plot continuity, separately measure true acoustic interruption. Use authorized provider spending telemetry and run quotas. |

The implementation should continue to use the configured Gemini Live endpoint for speech and the existing selected compute engine for work. Keep presentation changes out of this roadmap. Existing constraints (`OpenMausBot_Gemini_4_Live_Backend_Only.md`, local) · [Audit findings](FINAL_PARITY_REPORT.md)
