# Agent orchestration audit

The development branch separates acceptance, active dispatch, agent-turn completion and verified tool effects. Status matches canonical request IDs and the current caller, bot and thread. The existing job coordinator supplies app-managed workers. Selected-engine steering applies to the active parent when supported, and worker cancellation applies to a matched app-managed assignment. Engine-internal OpenCode child IDs remain outside this contract. The coordinator's existing parallel work and restart logic stay in use. Interrupted voice work with uncertain external effects is fenced from automatic restart replay. [Incremental verification](NEXT_IMPLEMENTATION_REPORT.md)

Evidence paths outside this repository identify artifacts kept in the local audit workspace. The reports record the results and procedures.

OpenMausBot has two independent execution paths. Gemini Live owns speech capture, generation, playback and interruption. The selected chat agent owns compute and tools. A caller's finalized voice transcript is the source of delegated work. The controller verifies that provenance, uses existing thread admission, and correlates task receipts and terminal chat records.

```mermaid
flowchart LR
    Caller -->|Speech and interruption| Gemini[Gemini Live]
    Gemini -->|Delegate a finalized request| Controller[Authenticated call controller]
    Controller -->|Existing admission and approvals| Agent[Selected chat agent]
    Agent -->|Progress and terminal result| Chat[Original chat]
    Chat -->|Scoped update| Controller
    Controller -->|Grounded spoken update| Gemini
    Agent -->|Existing authorized tools| Tools[Files, apps, memory and routines]
  Agent -->|Engine-managed fan-out| Workers[OpenCode child workers]
```

| Area | What the evidence qualifies | Remaining gap |
| --- | --- | --- |
| Basic routing | Real speech answered factual and conversational questions directly. The selected OpenCode agent accepted natural spoken work. | A multi-provider routing quality test and independently scored reasoning tasks. |
| Concurrency | A deterministic gate held one selected engine task while 20 further voice turns succeeded. A real spoken request caused OpenCode to start three overlapping child sessions. | Qualify a real conversational turn while all three workers are provably blocked, and test revoking authority from one worker independently. |
| Work identity | The controller distinguishes the talking model, selected model and running model. It carries accepted parent request IDs and authenticates the original thread. The engine's session table confirmed three child starts within 22 ms and exposed one initial typo in a reported ID. | User-addressable IDs and worker names across threads, including query, revision and targeted cancellation. |
| Approval | The same compute approval and command policies apply to delegated requests. A tool call from the voice model cannot approve a sensitive action. | A complete synthetic voice-triggered approve/deny decision with independently verified side effects. |
| Result delivery | One authoritative terminal chat result is relayed as a spoken update in the controlled harness. A prior real desktop calculation produced one correct spoken announcement. | Real concurrent-turn interruption and uncertainty qualification for complex results. |
| Coordination | Application team and automation paths exist separately from the selected voice thread. | Durable fan-out and joins, dependencies, conflict adjudication and a fallback policy specific to voice-started work. |

The fixture evidence covers admission, isolation, failure, cancellation and task survival after hang-up. The actual three-worker run confirms the current OpenCode configuration can implement fan-out behind a single voice handoff. Worker-specific control in the native call is a separate capability. [Controller](server/live-call-controller.ts) · [Gemini setup and tools](server/live-gemini.ts) · OpenCode worker records (`../.dots-audit/evidence/opencode-worker-ids.json`) · [Case results](VOICE_END_TO_END_TEST_RESULTS.md)

Dots is publicly described as able to use background agents for parallel work. That establishes a comparator capability, without specifying its worker count or internal scheduling algorithm. [OpenAI Meet dots](https://learn.chatgpt.com/docs/dots)
