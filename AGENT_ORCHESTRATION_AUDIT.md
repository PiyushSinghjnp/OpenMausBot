# Agent orchestration audit

The corrective branch persists spoken worker numbers per caller, bot and thread. Canonical assignment IDs remain authoritative. Voice-scoped cancellation fences the recorded objective in the request tree, while a different objective may still go to the same bot. A `verified:ID` dependency also requires a runtime receipt from the prerequisite assignment. The configured agent owns task decomposition, replanning and adjudication. The runtime reports whether cancellation was recorded and whether process termination could be established. [Coordinator tests](server/runtime-coordinator.test.ts) · [Verified dependency tests](server/runtime/runtime.test.ts)

The application coordinator owns the assignment graph in its existing SQLite ledger. `coordinate_bots` and `start_thread` with `report_back` accept prerequisite assignment IDs from the same requester. Independent assignments are eligible in parallel. A dependent becomes eligible after all prerequisite agent turns complete, and a failed prerequisite ends its dependents without dispatch. The requester receives the ordinary scoped reports and can aggregate them in its original conversation. A prerequisite receipt establishes execution order. Any facts or artifacts needed by the next worker still use existing scoped data and file channels.

Compute engines join through the existing turn adapter and model registry. The scheduler uses assignment IDs and generic turn results. Running steering is available when a bound adapter exposes it and the worker still owns the turn. The ledger records whether each submitted revision was accepted, refused or left uncertain. Recovery avoids resending a revision with an uncertain outcome. Gemini 4 Live continues to read and speak work records through the native call.

The development branch separates acceptance, active dispatch, agent-turn completion and verified tool effects. Native voice work stores its canonical chat request on the existing coordinator root. The caller can look up owned workers and their descendants by their coordinator IDs, titles or conversation worker numbers across calls in the same thread. Worker cancellation stops the selected subtree. Revision uses the adapter's steering operation where available, or stores the caller's instructions for a queued worker. Pause and resume control dispatch before a worker starts, subject to the normal queue expiry. Engine-internal child sessions remain outside this contract. Interrupted voice work with uncertain external effects is fenced from automatic restart replay. [Incremental verification](NEXT_IMPLEMENTATION_REPORT.md)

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
    Agent -->|Existing assignment tools| Coordinator[OpenMausBot coordinator]
    Controller -->|Scoped worker status and controls| Coordinator
    Coordinator -->|Independent assignments| Workers[Managed workers]
```

| Area | What the evidence qualifies | Remaining gap |
| --- | --- | --- |
| Basic routing | Real speech answered factual and conversational questions directly. The selected OpenCode agent accepted natural spoken work. | A multi-provider routing quality test and independently scored reasoning tasks. |
| Concurrency | A deterministic gate held one selected engine task while 20 further voice turns succeeded. A real spoken request caused OpenCode to start three overlapping child sessions. | Qualify a real conversational turn while all three workers are provably blocked, and test revoking authority from one worker independently. |
| Work identity | The controller distinguishes the talking model, selected model and running model. Managed workers expose runtime IDs, titles, status and supported controls, including nested workers, for the caller's original thread. The earlier OpenCode run exposed three engine-private child starts within 22 ms and one model-reported ID typo. | Real-provider qualification of the updated, app-managed worker routing. |
| Approval | The same compute approval and command policies apply to delegated requests. A tool call from the voice model cannot approve a sensitive action. | A complete synthetic voice-triggered approve/deny decision with independently verified side effects. |
| Result delivery | One authoritative terminal chat result is relayed as a spoken update in the controlled harness. A prior real desktop calculation produced one correct spoken announcement. | Real concurrent-turn interruption and uncertainty qualification for complex results. |
| Coordination | Application team and automation paths exist separately from the selected voice thread. | Durable fan-out and joins, dependencies, conflict adjudication and a fallback policy specific to voice-started work. |

One native Gemini session relays status and outcome updates for the managed workers. The caller can keep talking during independent work. Worker findings are labelled as agent output. The existing execution receipt system provides proof of external effects where a tool supports verification. [Controller](server/live-call-controller.ts) · [Gemini setup and tools](server/live-gemini.ts) · [Worker integration fixture](scripts/testing/live-gemini.audit.e2e.test.ts) · [Case results](VOICE_END_TO_END_TEST_RESULTS.md)

Dots is publicly described as able to use background agents for parallel work. That establishes a comparator capability, without specifying its worker count or internal scheduling algorithm. [OpenAI Meet dots](https://learn.chatgpt.com/docs/dots)
