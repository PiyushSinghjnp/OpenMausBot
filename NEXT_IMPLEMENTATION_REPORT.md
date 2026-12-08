# Incremental Gemini Live upgrade

Development branch `dev/advanced-live-call`, based on the reviewed commit `ce14c63df00dd1c4f7ea56e85fc60269cd13258f`. The original working directory and installed desktop are separate from the development checkout. No presentation files changed.

## Implementation checklist

| Classification | Finding | Branch change |
| --- | --- | --- |
| Already verified at baseline | Native speech, selected compute agent, asynchronous delegation, original chat delivery, arbitrary durations and repeated credential renewal | The same Gemini 4 Live and selected-agent paths remain. The fixture still holds compute work while 20 independent voice turns complete. |
| Confirmed defect | Model prose could make an uncommitted reminder or other external action sound successful | Terminal status describes the agent turn. The server records effect receipts from committed scheduling, file write read-back or approved mail provider results. Synthetic model claims do not enter the unsolicited spoken update. |
| Confirmed defect | The misheard file request reached a folder outside the intended workspace | Admission checks literal destinations against the current authorized workspace. For ACP client writes and reported native edit permissions, the boundary also checks the exact destination. OpenCode voice turns request explicit approval for shell and edit permissions and deny external directories. An ambiguous location requires the existing chat. |
| Needs improvement | Activity-start, corrections, quiet speech and speech style | The adapter flushes queued playback on a provider activity-start and fences stale frames. An incomplete phrasing cue gives pending tool dispatch extra time to settle. Provider VAD defaults, native audio and language autodetection stay in place. Physical noise, echo and whisper performance remain separate tests. |
| Confirmed defect | Timed narration could end 10% early or treat repeated early exhaustion as completion | Time tolerance is 3%, capped at 30 seconds. Repeated early exhaustion produces a stalled state. Phrase overlap catches near-verbatim repeats, with distinct scenes sharing names allowed. |
| Missing at baseline | Narration recovery after renderer or application restart | Server-backed checkpoints are scoped to the caller, bot and thread. A new authorized call loads a paused snapshot. The caller must explicitly resume it. A completed or cancelled checkpoint is represented by a terminal marker with the passage text removed. |
| Confirmed defect | Tool ID tracking could stop accepting new events after 6,000 tool calls | Canonical relay IDs use a monotonically increasing sequence. The server rejects old IDs without retaining the entire session. Legacy and provider ID caches remain bounded. |
| Missing at baseline | Individual control through the existing worker runtime | The status tool can address native tasks and managed workers using durable coordinator identities. Caller-scoped worker actions support selective cancellation, queued revision and pause or resume, and running revision where the adapter supports it. A worker's result and runtime state carry separate fields. |
| Needs improvement | Recovery of background work after a process crash | The existing scheduler and coordinator remain responsible for durable recovery. The restart check fences replay of an interrupted voice request with uncertain effects. Queued work continues under the existing queue. |
| Missing at baseline | On-demand relevant cross-thread recall inside a native call | Bounded existing memory indexes and past-chat search are available through a native recall tool. It takes a phrase from fresh caller speech and retains existing visibility and bot boundaries. Memory save, correction and deletion use the selected agent and existing tools. Historical chat can still contain an earlier value after a memory entry is deleted. |
| Missing or only partial | Provider-private worker control, generalized external action verification and cross-provider workflow plans | Calls use the existing app assignments for individually controllable work. Provider-private child sessions have no authoritative app control bridge. Active engine suspension and generalized cross-provider conflict adjudication remain open. |
| Environment-dependent | Physical audio, authenticated iPhone/Tailscale and connected accounts | Recorded/provider and fixture results have separate evidence. No physical device or real external messaging approval was assumed. |

## Files and runtime contracts

- Individual worker control. The coordinator root stores the original voice chat request. OpenMausBot's existing assignment tools create workers, and Gemini can query their runtime state and change one authorized worker through the existing call. Each voice-owned worker retains explicit approval. A restarted runtime retains queued worker instructions and dispatch holds under its ordinary queue expiry.
- Call admission, provider setup, authenticated relay, task and memory tools. `server/live-call-controller.ts`, `server/live-fish.ts`, `server/live-gemini.ts`, `server/index.ts`, `server/routes/live.ts` and the shared Live protocol.
- Execution evidence and boundaries. `server/live-execution-receipts.ts`, `server/live-file-scope.ts`, the ACP client and OpenCode adapters, scheduler and app-event tool boundaries, and the native email host.
- Playback and recovery. `src/lib/live-call-gemini.ts`, `src/lib/live-call-narration.ts`, `src/lib/live-call-fish.ts` and `server/live-narration-checkpoints.ts`.
- Regression coverage. Existing Gemini audit harness with a new committed reminder and wrong-path case, receipt and narrator tests, unsafe recipient fixture, and Windows scheduler and junction fixture corrections.

The branch diff against `ce14c63d` is the file inventory. It includes the nonvisual runtime, these tests and the requested audit documentation. No source files under `src/components`, `src/styles`, `src/App.tsx` or `public` changed.

## Verification boundary

Earlier real recordings carry the historical 113-case denominator. The focused branch run passed 515 tests, with four conditional skips. The scoped-control follow-up passed all 170 controller tests. Renderer and server builds, type checking, lint and the packaged-server smoke passed. Ten short turns used actual Gemini in the isolated Windows desktop with recorded input, across the default and the rejected alternative endpoint settings. Ordinary English, Hindi and Hinglish responses were observed. Audio still started early in the correction case. Extended storytelling stayed on virtual clocks for this upgrade.

A model's written result remains visible in canonical chat. Automatic external-action confirmation requires a trusted witness. Adapter tests exercise timing and isolation using simulated audio. The final Electron run had 2,732 passes and two Windows file-symlink failures. The synthetic email file-link case has the same privilege limit. All three inherited headless-browser cases failed before opening the renderer. The disposable Electron desktop verified the rendered call surface separately. The physical microphone, iPhone/Tailscale and real connected-account workflows remain unverified.

The OpenCode permission changes apply to voice-owned turns at the engine and ACP boundaries. Full operating-system isolation for permissive child processes, shells, external MCP adapters, and concurrently modified directories requires a separate host policy. A matching spoken filename inside an authorized workspace can still be a transcription error. Sensitive operations use the existing review surface. Connector-specific evidence for calendar commits, general research provenance and engine-owned artifacts still requires dedicated runtime witnesses.

Gemini 4 Live provides activity-start, activity-end and interruption events with automatic VAD. The branch retains Google’s default detector thresholds. The new dispatch timing handles incomplete phrases locally and leaves ordinary speech independent of the selected model. Gemini 4 Live's native voice instructions govern pace and expression. The older affective-dialog option is unavailable on this model. [Google Live API reference](https://aistudio.google.com/api-reference/live) · [Google Live capabilities](https://aistudio.google.com/docs/live-api/capabilities)

Evidence and verification commands are recorded alongside the [test results](TEST_RESULTS.md), [performance report](PERFORMANCE_REPORT.md) and [security report](SECURITY_AND_RELIABILITY_REPORT.md).

## Fork sync maintenance

In GitHub Actions, run **Fork sync preview** on the fork branch you plan to sync. It fetches the parent repository's default branch and checks the merge. The workflow reports any conflicting paths and leaves both remote branches untouched. A clean preview applies to the two commit IDs reported by the run.

The customized agent-catalog snapshots live in `server/drivers/agents-catalog-goldens/fork/`. Upstream can update its snapshots independently. If an upstream catalog change causes the fork's byte-for-byte check to fail, regenerate and verify the fork snapshots with these PowerShell commands.

```powershell
$env:UPDATE_AGENTS_CATALOG_GOLDENS = '1'
pnpm exec vitest run server/drivers/agents-catalog-wire.test.ts server/drivers/agents-bridge-wire.test.ts server/drivers/own-mcp-session-budget.test.ts
Remove-Item Env:UPDATE_AGENTS_CATALOG_GOLDENS
pnpm exec vitest run server/drivers/agents-catalog-wire.test.ts server/drivers/agents-bridge-wire.test.ts server/drivers/own-mcp-session-budget.test.ts
```

Review the generated diff before committing it. Shared source can still conflict when both repositories edit the same code or when either repository moves a file the other changes.
