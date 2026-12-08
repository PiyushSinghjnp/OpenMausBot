# Gemini 4 Live performance report

## Corrective-upgrade Windows fixture

The isolated harness used mock Gemini packets and simulated PCM. The compute gate stayed closed through all 20 blocked-cohort turns. Timings are milliseconds and use nearest-rank P95. The earlier fixture used the same measurement definitions. Host contention and the small completion samples limit comparisons.

| Measurement | Earlier incremental median / P95 | Corrective run median / P95 | N |
| --- | ---: | ---: | ---: |
| Idle PCM dispatch | 0.12 / 0.25 | 0.044 / 0.057 | 20 |
| PCM dispatch with compute held | 0.12 / 0.19 | 0.048 / 0.063 | 20 |
| Interruption to simulated silence | 0.03 / 0.36 | 0.009 / 0.147 | 13 |
| Call setup | 28.17 / 88.81 | 10.880 / 38.717 | 15 |
| Delegation receipt | 484.73 / 619.10 | 434.176 / 439.310 | 5 |
| Completion to chat observation | 183 / 211 | 42 / 57 | 2 |
| Completion to simulated speech | 230 / 230 | 32 / 32 | 1 |

The fixture driver used 266 ms of CPU in 18.02 seconds. Its RSS went from 145.20 to 146.86 MiB and its heap used went from 78.04 to 81.05 MiB. These samples exclude the harness and fake-engine processes. The continuation quiet window is 120 ms. No fresh measurements of real acoustic delay, provider inference or extended narrative quality were taken. [Measurement fixture](scripts/testing/live-gemini.audit.e2e.test.ts)

## Incremental fixture measurements

The deterministic PCM fixture injected 20 ordinary turns and 20 while compute work was blocked. Values are elapsed milliseconds and P95 uses nearest rank. This is the local adapter and harness, with no physical audio or provider inference latency. Baseline values come from the prior parity fixture and are rounded there. The two runs were not tightly controlled across host load.

| Metric | Reviewed baseline median / P95 | Branch median / P95 | Branch samples |
| --- | ---: | ---: | ---: |
| Idle conversation PCM dispatch | 0 / 0 | 0.12 / 0.25 | 20 |
| PCM dispatch while compute is blocked | 0 / 0 | 0.12 / 0.19 | 20 |
| Interruption to simulated silence | 0 / 1 | 0.03 / 0.36 | 13 |
| Startup | 15 / 27 | 28.17 / 88.81 | 7 |
| Delegation receipt | 475 / 480 | 484.73 / 619.10 | 5 |
| Agent completion to chat observation | 27 / 32 | 183 / 211 | 2 |
| Agent completion to simulated spoken update | 38 / 38 | 230 / 230 | 1 |

The blocked agent did not delay the injected conversation. The harness recorded about 1.11 seconds of process CPU over 19.61 seconds, with roughly 68.2 MB RSS at the start and 58.9 MB at the end. Startup and completion tails were higher in this run. The completion sample is too small to establish a regression or improvement. No new real extended narration capture was made. The historical 9.81-second story gap includes provider and application time, so it cannot be attributed to the client timer. [Existing fixture baseline](PERFORMANCE_BENCHMARK.md)

## Actual short provider checks

The disposable Windows desktop used the configured Google credential and `models/gemini-4-live`. With default automatic VAD, setup took 4.41 seconds in one call. Four clean recorded-input turns reached first captured audio at 462, 680, 813 and 961 ms after the prompt ended. The hesitation and following quiet-input cases produced audio before their prompts ended, so those cases have no valid ordinary response-latency sample. Provider audio was captured in the renderer. Physical output and microphone acoustics were not measured.

The four-turn comparison used Google's lower end-of-speech sensitivity. The short Lisbon reply took 890 ms versus 680 ms on default. The caller's self-correction eventually produced Canberra, after the provider had already produced Vienna for the opening question. The subsequent fast-input case was also incomplete. The branch keeps the default provider setting. [Case results](TEST_RESULTS.md)

The source and verification commands linked below reproduce the fixtures. Machine-specific test logs and raw samples were kept with the local audit.

The first sections record the original dual-agent audit. The [continuous narration measurements](#continuous-narration-measurements) cover the new controller and playback accounting.

## Measurement boundary

The Windows x64 fixture used the real OpenMausBot harness, its real HTTP relay and selected compute dispatcher, a loopback token issuer, and the production Gemini adapter. Gemini speech and playback were simulated. A filesystem signal held the selected fake Claude process after it entered the working state. The test completed 20 conversational turns before dispatch, then 20 while that process was held. All 40 audio responses and caller transcripts arrived without releasing the engine early.

Times below are milliseconds. The median uses the middle sample, or the mean of the two middle samples. P95 uses the nearest-rank method. Results with fewer than 20 samples are descriptive and cannot estimate a population P95. The provider, real output hardware, WAN/Tailscale delays and browser scheduling were outside this experiment.

| Measurement | Start and end | N | Median | P95 |
| --- | --- | ---: | ---: | ---: |
| Call startup | Session HTTP request to the renderer’s ready callback after mock socket setup and microphone start | 5 | 14.838 | 27.463 |
| End of speech to playback, idle | Mock `ACTIVITY_END` to the first PCM buffer accepted by the mock audio sink | 20 | 0.069 | 0.200 |
| End of speech to playback, compute held | Same measurement, with the engine marked busy and unable to complete | 20 | 0.052 | 0.116 |
| Barge-in to silence | Simulated provider interruption to zero scheduled bytes on the mock sink | 13 | 0.079 | 0.473 |
| Task acknowledgement | Model’s `delegate` event to the validated receipt on the mock socket, including transcript coalescing | 5 | 478.407 | 521.495 |
| Completion to terminal chat update | Server’s `turnCompletedAt` timestamp to the first test HTTP poll that saw the terminal message | 2 | 43.500 | 63.000 |
| Completion to spoken update | Same server timestamp to mock PCM playback of the correlated spoken result | 1 | 79.000 | 79.000 |
| Gate release to terminal chat update | Releasing fake compute to seeing its terminal chat record, including engine and poll delays | 2 | 1,099.192 | 2,069.316 |
| Observed chat update to spoken update | First terminal HTTP poll hit to mock PCM playback of the correlated result | 1 | 16.539 | 16.539 |

The local playback P95 was 0.200 ms while idle and 0.116 ms with compute held. Both cohorts played all 20 turns. The longest sample with compute held was 1.395 ms. The fixture delivered provider audio immediately after its VAD event, so these timings measure in-process packet handling. Real generation and acoustic delays were outside this test. [Raw timing samples fixture](scripts/testing/live-gemini.audit.e2e.test.ts)

## CPU, memory and extended audio

The 40-turn measurement window lasted 18.33 seconds. The Vitest driver process reported 484 ms user CPU and 63 ms system CPU, about 3.0% of one core over that window. JavaScript heap used went from 74.44 MiB to 75.46 MiB and process RSS went from 137.38 MiB to 138.37 MiB. These are endpoint samples. The separately running harness and fake-engine child process CPU and memory are excluded from those counters. [Resource samples fixture](scripts/testing/live-gemini.audit.e2e.test.ts)

The audio graph benchmark fed 1,800 consecutive one-second buffers, or 86.4 MB of 24 kHz, 16-bit mono PCM, through the production browser audio adapter on a virtual clock. Queue depth peaking at one source and draining to zero confirms lifecycle bounds at the simulated delivery rate. The test loop took 237 ms of wall time with 188 ms user CPU and 203 ms system CPU. RSS started at 107 MiB, reached a sampled peak of 201 MiB, and ended at 177 MiB. JavaScript heap started at 43.4 MiB, reached a sampled peak of 46.4 MiB, and ended at 39.4 MiB. No GC was forced, so retained process memory at the final sample includes PCM allocations awaiting collection. [Audio graph test](src/lib/live-call-gemini-audio.test.ts) · [Raw audio resource samples fixture](src/lib/live-call-gemini-audio.test.ts)

## Unmeasured

No real Gemini audio, hardware capture or output, browser network travel time, or iPhone Safari system measurements were taken. Real startup, voice generation, acoustic cutoff and text-to-speech latency require the manual-device and authorized-account tests. [Manual checks](TEST_PLAN.md#windows-and-iphone-manual-verification)

## Continuous narration measurements

The controller test advanced a virtual clock through a 7,200-second spoken target across 360 provider passages. It elapsed in 362 ms of real wall time in the sampled run. The Vitest worker used 406 ms of user CPU and 16 ms of system CPU. JavaScript heap was 76.7 MiB before and 79.1 MiB after. RSS was 125.2 MiB before and 145.9 MiB after. The fake socket supplies a small PCM marker and per-passage playback durations. [Controller metrics fixture](src/lib/live-call-gemini.test.ts) · [Controller assertions](src/lib/live-call-gemini.test.ts)

The production browser audio adapter was tested separately against a virtual Web Audio graph. It decoded and scheduled 345.6 MB of 24 kHz, 16-bit PCM over 7,200 virtual seconds, with at most one source queued in this paced delivery scenario and zero sources left at cleanup. The sampled run took 1,018 ms wall time, 1,344 ms user CPU and 313 ms system CPU. Heap was 40.7 MiB at the start and peaked at 40.7 MiB. RSS was 179.2 MiB at the start and peaked at 183.0 MiB. These process-wide samples include runtime allocations and garbage collection. They measure local fixture throughput and cleanup. [Audio metrics fixture](src/lib/live-call-gemini-audio.test.ts) · [Audio graph assertions](src/lib/live-call-gemini-audio.test.ts)

The controller waits 120 ms at an idle boundary before asking for the next passage. This is a configured barge-in window. Real inter-passage gaps also depend on when Gemini emits its terminal event, how much audio remains queued, generation latency, network travel and device output. Actual audible duration, interruption latency, CPU and memory during a live two-hour call, and narrative quality and continuity require the real-device test. [Manual narration verification](TEST_PLAN.md#continuous-narration)

The final production-harness regression repeated the original 20 idle and 20 blocked-compute conversational turns. All 40 completed before the test released the compute gate. Local mock-sink timings are in milliseconds. The small samples for chat delivery and spoken delivery are individual fixture observations. [Final regression metrics fixture](scripts/testing/live-gemini.audit.e2e.test.ts)

| Measurement | N | Median | P95 |
| --- | ---: | ---: | ---: |
| Session start to ready | 6 | 22.951 | 36.140 |
| End of speech to mock playback, idle | 20 | 0.116 | 0.197 |
| End of speech to mock playback, blocked compute | 20 | 0.101 | 0.160 |
| Interruption to empty fixture queue | 13 | 0.043 | 0.898 |
| Delegation to confirmed receipt | 5 | 504.848 | 568.678 |
| Terminal result to observed chat update | 2 | 62.500 | 94.000 |
| Terminal result to mock playback | 1 | 106.000 | 106.000 |
