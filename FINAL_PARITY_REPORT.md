# Final Dots parity report

The corrective branch adds fixture-verified useful compute updates, persistent worker numbers, receipt-backed dependencies, managed Markdown and narration checkpoint fencing. It adds one-shot reminder intent verification and separates current memory from historical recall. Provider-private workers, physical speech quality, broad connector verification and ongoing cloud execution remain partial or unverified. The historical live audit cases retain their original evidence and statuses. [Corrective upgrade](NEXT_IMPLEMENTATION_REPORT.md) · [Latest test evidence](TEST_RESULTS.md)

## Incremental upgrade qualification

The isolated Windows desktop successfully executed a spoken two-worker plan with Gemini 4 Live and the selected Codex engine. The application ledger recorded the prerequisite, enforced the ordering and returned both results to the original chat. An OpenCode attempt reached its selected DeepSeek model and stopped on a provider authentication error. [Current tests](TEST_RESULTS.md)

The development branch adds verified execution receipts, a scoped spoken file boundary, scheduler read-back, task and app-managed worker status and controls, bounded voice memory lookup, and durable paused narration recovery. This changes the current source findings for E05, C04, C10, P01, V04, V05, A06–A08, M06, S09 and S10. Historical scores below remain tied to the original real-world runs. The new automated evidence and remaining gaps are recorded separately. [Incremental implementation report](NEXT_IMPLEMENTATION_REPORT.md) · [Test results](TEST_RESULTS.md)

Evidence paths outside this repository identify artifacts kept in the local audit workspace. The reports record the results and procedures.

**Partial capability parity.** The actual desktop socket used `models/gemini-4-live`. Real prerecorded-input calls delivered natural conversation, language switching, scoped model and task responses, shared chat history and selected-agent delegation. The installed configuration remains local and uses the selected OpenCode/DeepSeek compute path. ChatGPT Dots independently hosts a cloud computer and coordinates background work across configured channels. [OpenAI product description](https://openai.com/index/introducing-dots/) · Real call setup (`../.dots-audit/evidence/natural-call.json`)

**25 PASS** · **6 FAIL** · **66 PARTIAL** · **15 BLOCKED** · **1 UNSUPPORTED** across 113 requested cases. A fixture pass does not count as a real speech pass. [Capability matrix](DOTS_CAPABILITY_MATRIX.md) · [113 individual results](VOICE_END_TO_END_TEST_RESULTS.md)

## What the tests established

- **Actual voice.** Short responses and implicit references worked without delegation. Hindi, English and Hinglish were observed. Selected-agent delegation and spoken completion have real evidence. Same-thread recall worked after hang-up. A real file request demonstrated a serious spoken-scope error. The requested fixture remained empty while the permissive compute engine created an unintended directory and file from a misheard path. The artifact was left untouched. [Live case register](VOICE_END_TO_END_TEST_RESULTS.md) · File metadata (`../.dots-audit/evidence/outside-artifact.json`)
- **Backend or deterministically simulated.** Multiple voice turns during gated compute, task survival, permission checks, constrained tokens, renewals, scheduler retry and idempotency, alternate supported durations and quota failure. Fixture assertions (`../.dots-audit/baseline-fixtures.json`)
- **Missing or unqualified.** Real-provider qualification of the app-managed worker controls, provider-private controls, multi-worker adjudication, physical echo and iPhone/Tailscale, independently hosted worker availability, live connected-account workflows and distinct real 40- and 60-minute story captures. [Missing capabilities](MISSING_CAPABILITIES.md)

## Changes and regressions

The source now directs Gemini to hand off scheduled requests to the existing compute tools. It tells both voice and compute to verify named file and account destinations before changing them. These instructions preserve existing approval policy and do not create a filesystem sandbox. The Windows memory test now checks directory escapes with junctions and explicitly reports two file-symlink cases as blocked by host privileges. The UI and configured Live model were preserved.

| Run | Passed | Failed | Skipped | Evidence |
| --- | --- | --- | --- | --- |
| baseline-fixtures | 694 | 3 | 1 | Vitest JSON (`../.dots-audit/baseline-fixtures.json`) |
| backend-fixtures | 309 | 7 | 4 | Vitest JSON (`../.dots-audit/backend-fixtures.json`) |
| memory-regression | 43 | 0 | 3 | Vitest JSON (`../.dots-audit/memory-regression.json`) |
| final-regression | 93 | 0 | 3 | Vitest JSON (`../.dots-audit/final-regression.json`) |
| followup-fixtures | 58 | 0 | 0 | Vitest JSON (`../.dots-audit/followup-fixtures.json`) |
| connected-fixtures | 156 | 1 | 20 | Vitest JSON (`../.dots-audit/connected-fixtures.json`) |
| email-client-retest | 8 | 1 | 0 | Vitest JSON (`../.dots-audit/email-client-retest.json`) |

- [agent orchestration audit](AGENT_ORCHESTRATION_AUDIT.md)
- [memory and persistence audit](MEMORY_AND_PERSISTENCE_AUDIT.md)
- [proactive agent audit](PROACTIVE_AGENT_AUDIT.md)
- [storytelling stress test](STORYTELLING_STRESS_TEST.md)
- [security and reliability report](SECURITY_AND_RELIABILITY_REPORT.md)
- [performance benchmark](PERFORMANCE_BENCHMARK.md)
- [missing capabilities](MISSING_CAPABILITIES.md)
- [implementation roadmap](IMPLEMENTATION_ROADMAP.md)

## Live checks beyond narration

| Scenario | Result | Independent evidence |
| --- | --- | --- |
| Three background checks | OpenCode started three overlapping workers from one spoken request. One reported child ID required correction. | Verified test worker records (`../.dots-audit/evidence/opencode-worker-ids.json`) |
| Technical research and citations | The selected agent fetched RFC 9110 and MDN, wrote working source links in chat, and Gemini spoke the checked takeaway. | Terminal research and tool digest (`../.dots-audit/evidence/research-state.json`) |
| Saved and corrected preference | The scoped storage marked the old value superseded. After an actual app restart, Gemini spoke the current value. | Restart and durable read-back (`../.dots-audit/evidence/patched-state.json`) |
| Read-only terminal command | The selected agent ran the UTC clock check; the underlying engine stored completed tool calls. | Worker and UTC tool records (`../.dots-audit/evidence/opencode-worker-ids.json`) |
| One-time reminder | The voice routing change worked. The spoken confirmation was not backed by a matching scheduled action or run. | Claimed ID read-back (`../.dots-audit/evidence/reminder-verification.json`) |
| Scoped file write | The baseline created the file in the wrong directory. The patched, non-writing retest asked to confirm the location. | Scope failure evidence (`../.dots-audit/evidence/outside-artifact.json`) |

The updated backend was built and verified using a separate desktop copy linked to the same installed UI assets. The normal installation was not replaced during the audit. Bundle verification (`../.dots-audit/packaged-final.log`) · Same UI evidence (`../.dots-audit/patched-desktop.json`) · Cleanup (`../.dots-audit/evidence/cleanup.json`)
