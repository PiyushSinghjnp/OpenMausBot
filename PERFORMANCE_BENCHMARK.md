# Performance benchmark

Evidence paths outside this repository identify artifacts kept in the local audit workspace. The reports record the results and procedures.

## Actual Windows desktop and Gemini Live

| Measurement | Observed | Method |
| --- | --- | --- |
| Start to provider setup | 10 samples, median 2507 ms, P95 3594 ms, range 2104–3594 ms. | Normal call button click to real provider setupComplete. This omits any later acoustic playback. |
| End of speech to first rendered signal | 9 samples, median 840 ms, P95 1360 ms, range 450–1360 ms. | Prerecorded prompt playback end to first qualifying PCM block at the Web Audio sink. Only isolated short replies are included. |
| Barge-in to acoustic silence | Unqualified | Synthetic input and a browser PCM tap. No physical speaker/microphone timestamps or valid complete latency distribution. |
| Task acknowledgement / terminal / spoken notification | Real case traces contain timestamps; no reliable P95 distribution | Use the evidence in A02, A06 and A12 to correlate the scoped terminal and spoken result. |
| Extended process consumption | 101 samples across 1537 seconds. Combined process working set started at 664 MiB, peaked at 784 MiB and ended at 377 MiB. Summed cumulative CPU changed by 546.8 process-seconds. Process churn affects this delta. | Disposable process tree only. The instrumented browser includes a PCM recorder and CDP overhead. The aggregate working set may count shared pages. |

73 provider usage packets were retained in the case traces. They are per-packet metadata and may repeat cumulative usage. They are not a project bill and were not summed as spend. The published paid-tier base audio rates are $0.005 per input minute and $0.018 per output minute. Context and other costs can differ. The audit did not retrieve account billing or establish that the application spend cap covers this Google API key. [Google Gemini 4 Live pricing](https://aistudio.google.com/docs/pricing#gemini-4-live)

## Deterministic harness timing

| Series | Fixture median/P95 |
| --- | --- |
| idleTurns | 20 samples, median 0 ms, P95 0 ms, range 0–2 ms. |
| blockedTurns | 20 samples, median 0 ms, P95 0 ms, range 0–0 ms. |
| bargeIn | 13 samples, median 0 ms, P95 1 ms, range 0–1 ms. |
| startup | 6 samples, median 15 ms, P95 27 ms, range 13–27 ms. |
| receipt | 5 samples, median 475 ms, P95 480 ms, range 429–480 ms. |
| releaseToChat | 2 samples, median 1080 ms, P95 2070 ms, range 90–2070 ms. |
| completionToChat | 2 samples, median 27 ms, P95 32 ms, range 22–32 ms. |
| completionToAudio | 1 samples, median 38 ms, P95 38 ms, range 38–38 ms. |
| chatObservedToAudio | 1 samples, median 6 ms, P95 6 ms, range 6–6 ms. |

These are repeatable mock socket measurements using the actual local controller and selected-driver dispatch path. Do not compare their timing directly with real Gemini or user-perceived performance. Raw fixture timings (`../.dots-audit/gemini-fixture-metrics.json`) · Process samples (`../.dots-audit/process-samples.jsonl`) · [Per-case evidence](VOICE_END_TO_END_TEST_RESULTS.md)
