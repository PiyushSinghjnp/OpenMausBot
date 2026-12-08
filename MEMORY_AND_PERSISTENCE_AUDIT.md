# Memory and persistence audit

Current notes and historical excerpts have separate relay fields and provenance. Current note retrieval excludes archived and journal entries. Cross-thread transcript search needs a caller reference to past conversation, and its results are historical context. Existing tools still own saved memory. A forgotten entry can appear in retained historical messages, which are treated as past statements. Retrieval is lexical and scoped. [Native recall fixture](scripts/testing/live-gemini.audit.e2e.test.ts)

The native recall tool checks for a recent finalized caller request and uses a short phrase from it. It searches permitted memory indexes and other visible conversations for the selected bot only and redacts bounded excerpts before returning them. The existing index owns correction and supersession rules. Memory mutations remain on the selected agent's existing authorized paths. Chat history and saved narration checkpoints have separate retention. [Incremental verification](NEXT_IMPLEMENTATION_REPORT.md)

Evidence paths outside this repository identify artifacts kept in the local audit workspace. The reports record the results and procedures.

| Layer | Current behavior | Evidence and remaining qualification |
| --- | --- | --- |
| Same call | Gemini has the provider conversation and can request the current thread's recent messages. | Real replies resolved earlier utterances and the relative reference to Cedar Seven. |
| Later call, same thread | Setup includes bounded prior chat. The read-only history tool supplies an updated bounded excerpt. | The next real call answered Marigold Violet and invoked `recent_messages`. This proves shared chat history. |
| Durable memory | The existing agent can use its scoped workspace memory tools. The underlying memory store is separate from chat transcripts and has bounded reads and guarded writes. | The stored index marked the earlier Marigold Violet entry superseded and recorded Glacier Teal as active. The agent also claimed a team note change. That separate claim was not independently verified. |
| Retained routine state | Schedules, occurrences and certain work recovery records are persisted by the scheduler. | Fixtures cover owning-thread restart and deduplication. They do not establish that arbitrary interactive compute jobs can be resumed after process loss. |
| Cross-thread recall and deletion | These depend on eligible memory and existing chat/tool permissions. | A real clean-thread recall and supported forget test are needed. Deleting a memory entry does not erase historical chat messages. |

The Windows baseline failed to create three filesystem fixtures before reaching their security assertions. The directory escape test now uses junctions on Windows and exercised both `memory/` and `memory/log/`. The two file-symlink cases explicitly skip only on Windows when the OS returns `EPERM`. No production containment code changed. Other storage and memory lifecycle tests remained active. Baseline (`../.dots-audit/baseline-fixtures.json`) · Windows containment retest (`../.dots-audit/memory-regression.json`) · [Memory routes](server/routes/bot-memory.ts) · [Case results M01–M10](VOICE_END_TO_END_TEST_RESULTS.md)

A release gate for persistent voice memory should require a write or correction receipt, a new thread and process restart, a signed-in recall of the permitted value, retrieval of the corrected version, a deletion check and a second bot that cannot retrieve the value. Use only synthetic preferences. [OpenAI's description of eligible memory and notes](https://learn.chatgpt.com/docs/dots)
