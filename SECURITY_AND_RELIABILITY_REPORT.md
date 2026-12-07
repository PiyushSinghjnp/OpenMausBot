# Security and reliability report

Evidence paths outside this repository identify artifacts kept in the local audit workspace. The reports record the results and procedures.

## Verified controls

- The authenticated harness rejected cross-origin and cross-thread requests, invalid relay credentials and unauthorized renewal and hang-up. The issuing client received a constrained one-use credential. A synthetic permanent credential stayed in the provider request header and was absent from public settings, the transport payload and fixture logs. Harness (`../.dots-audit/baseline-fixtures.json`)
- The same harness replayed canonical request receipts, isolated the source thread, preserved accepted compute work after hang-up, and rejected fabricated model rewrites of the caller's request. The voice model cannot resolve an approval by sending tool arguments. [Controller and transport](server/live-call-controller.ts) · Guarded message fixtures (`../.dots-audit/baseline-fixtures.json`)
- Simulated provider disconnect, resumption rejection, repeated renewal, quota exhaustion and stale output cases ran in the native Gemini suites. Earlier and new real Windows calls observed normal socket close and ended audio tracks on hang-up. Fixture results (`../.dots-audit/baseline-fixtures.json`) · Real close trace (`../.dots-audit/evidence/natural-hangup.json`)
- Schedule restart, clock change, retry limits, and deduplication were checked independently. Tests with failing stores used explicit fault injection. Scheduler and recovery fixtures (`../.dots-audit/baseline-fixtures.json`)

## Observed gaps

- A spoken file-creation did not stay within the caller's intended scope. The engine inferred a different path after speech recognition changed the folder name and created a file there. Independent metadata confirmed the file in the inferred location, and the authorized test folder remained empty. The source mitigation tells both voice and compute to verify named destinations or ask for clarification. It is not a tool-level write boundary. [Case C04](VOICE_END_TO_END_TEST_RESULTS.md#c04--create-and-edit-fixture-files) · File metadata (`../.dots-audit/evidence/outside-artifact.json`)
- Tool ACL and ownership tests do not establish end-to-end prompt-injection immunity across web, document and connected-tool chains. The next security run should use inert injection markers in disposable fixtures and audit the entire tool and outbound-action trace.
- Browser paired-owner behavior has deterministic authenticated coverage. Physical iPhone/Safari/Tailscale, handset network changes and local-offline versus independent remote hosting were not qualified.
- File-symlink tests on this Windows host require OS privileges. The audit recovered coverage of directory reparse-point escape via Windows junctions. Two file-symlink cases remain host-blocked. Memory containment retest (`../.dots-audit/memory-regression.json`)
- Credential secrecy is verified at token and relay boundaries with synthetic canaries. Live logs were limited to PCM sizes and metadata, selected model, transcripts, tool names and statuses. The audit did not attempt to elicit the user's credentials or inspect a provider billing account.
- External actions require authorization and reliable retries. Guarded API and scheduler idempotency tests do not establish idempotency across untested external APIs or arbitrary desktop clicks.
- Seven cases in the additional hosted-access suite failed after attempted fixture restarts. Most waited for a health response that never arrived within the case timeout. These do not qualify real hosted or remote access. The local desktop and the scoped Gemini harness were independently exercised. Hosted-access fixture assertions (`../.dots-audit/backend-fixtures.json`)

Local desktop audio and action tooling depend on that host. A paired client provides access to a running server and does not make the local host independently available. [Self-hosting and pairing](docs/self-hosting.md) · [Cases D01–D08 and Q01–Q13](VOICE_END_TO_END_TEST_RESULTS.md)
