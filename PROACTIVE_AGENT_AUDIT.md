# Proactive agent audit

The corrective branch checks one-shot timing against the actual spoken request and saves the caller's purpose in the scheduler record. Cancellation resolves the requested target against pending records for that conversation and asks for clarification on ambiguity. A scoped receipt fences recreation after the check-back closes. Existing routines and conditional waits keep their individual approval and recovery policies. Scheduled actions through arbitrary connected services still require provider-specific verification. [Scheduler tests](server/routes/check-backs.test.ts)

The development branch emits a check-back receipt only after the pending record is read back. The receipt carries the scheduler's ID, due time and timezone. An identical retry for a pending voice check-back reuses the record. Cancel checks the result, and a voice request to cancel all must explicitly authorize that scope. Existing schedule, app-event and webhook tool routes publish bounded receipts after supported read-back. The existing host and scheduler still determine when and where work runs. [Incremental verification](NEXT_IMPLEMENTATION_REPORT.md)

Evidence paths outside this repository identify artifacts kept in the local audit workspace. The reports record the results and procedures.

The installed desktop baseline refused the spoken Copper Lantern reminder without calling the delegate tool. The native Gemini instructions now route reminders, schedules and routine changes to the selected chat agent. In the patched desktop call the voice model delegated and spoke the agent's claim that a new reminder was active. A direct read-back found no matching check-back, no routine with its claimed ID, and no run. Voice routing is verified. Reliable scheduling confirmation remains a failed acceptance case. Baseline voice trace (`../.dots-audit/evidence/continuity-P01.json`) · Patched live trace (`../.dots-audit/evidence/patched-P01-r.json`) · Exact automation ID read-back (`../.dots-audit/evidence/reminder-verification.json`) · [Existing tool catalog](server/drivers/agents-catalog.ts)

| Capability | Direct evidence | Live qualification |
| --- | --- | --- |
| Scheduling and recurrence | Due-time, recovery and ledger fixtures cover stored schedules, repeated occurrences and duplicate suppression. | A live request must produce a read-back of the committed schedule, plus actual execution to count as a complete pass. |
| Event-driven work and waits | Scoping, trigger identity, retry, and conditional wake have direct fixture coverage. | A real spoken watch request, a controlled event and one read-only research outcome remain a separate gate. |
| Notifications and decisions | The app has owner notification and approval/question pathways. Real Gemini has spoken confirmed task completion during a call. | Real off-call, cross-device and external channel delivery had no test account in this audit. |
| Continuation after leaving | The full Gemini harness verified a running request surviving hang-up. Routine recovery fixtures cover selected restart paths. | The installed local worker still depends on its host remaining available. |
| Control and cancellation | Routine pause and restart tests remain active. | A recurring fixture must be cancelled and observed past its next due window to qualify the complete voice flow. |

Do not interpret a chat acknowledgement as a committed reminder. Check the routine or follow-up record, timestamp, owner, permitted destination and resulting execution. See the case register for the actual baseline and retest outcomes. [Cases P01–P12](VOICE_END_TO_END_TEST_RESULTS.md) · Baseline fixtures (`../.dots-audit/baseline-fixtures.json`) · Backend coverage (`../.dots-audit/backend-fixtures.json`)

Dots is documented to work between conversations, use an independent cloud computer, monitor selected events and ask the caller for decisions. An OpenMausBot self-hosted deployment may offer different availability from an installed desktop. This audit did not provision an independently hosted worker. [OpenAI Dots](https://openai.com/index/introducing-dots/) · [OpenMausBot self-hosting](docs/self-hosting.md)
