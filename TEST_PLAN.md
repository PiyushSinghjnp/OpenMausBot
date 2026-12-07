# Gemini 4 Live verification plan

For the incremental upgrade, use the existing fake-Gemini harness and accelerated narration cases. Exercise committed scheduler effects, false success suppression, destination and recipient mismatches, scoped task controls, stale recall, virtual-clock interruption and checkpoint restoration. Keep real-provider verification to short turns in a disposable profile. The long recordings described further down belong to the earlier audit.

The audit follows the acceptance criteria in the backend-only Gemini Live specification. The fixture launches the actual OpenMausBot harness with a temporary profile, a loopback Gemini token server, and the repository’s fake Claude driver. A filesystem signal controls when that driver may finish. The renderer uses the production Gemini adapter and relay with deterministic provider sockets. Audio graph tests use the real capture and playback adapter with mock Web Audio and media-device objects.

The checkout is an extracted source tree. Compare it against the pre-implementation copy with `git diff --no-index`. Compare component and locale sources, assets, desktop shell code, and entry HTML separately. Use existing call and composer component tests for rendered interaction coverage. Keep the live desktop workspace and its credential store separate from automated fixtures.

## Automated cases

| ID | Layer | Stimulus and expected behaviour |
| --- | --- | --- |
| E01 | Harness, HTTP, security | Advertise native Gemini and issue one constrained `gemini-4-live` token in a two-start race. Reject cross-origin, cross-thread, malformed, out-of-order and invalid-token requests. Keep the fixture key out of responses and logs. |
| E02/P01 | Harness, engine, audio, concurrency | Play 20 scripted English, Hindi and mixed-language conversational turns with no compute work. Delegate one finalized request to the selected engine and block its completion. Play 20 more turns before releasing the engine. Interrupt and reconnect during work. Verify one linked dispatch, one actual terminal result and one audible update of that result. |
| E03 | Harness, compute lifecycle | Submit two requests while the engine is busy. Check that the real dispatcher acknowledges their admission and work survives hang-up. Verify the original thread receives the result and the next bot cannot retrieve those messages. |
| E04 | Harness, shared context | Feed saved spoken history into a typed follow-up. Verify the existing typed-reply setting controls whether that exchange reaches the live model. |
| E05 | Harness, task outcomes | Release a deliberately failing turn, then explicitly stop a second turn. Check the canonical status and one accurate notice for each. |
| E06 | Harness, paired auth | Reject a client-only session and deny a different admin relay, renewal, and hang-up access. Let the owner renew repeatedly subject to the issuance interval and then end the call. |
| V01 | Provider adapter | Finish audio before a trailing user transcript settles. Persist the caller’s finalized line first. |
| V02 | Capture | Request browser speech filters and resample 48 kHz input to ordered 40 ms, mono, 16 kHz PCM chunks. Check signed samples and mute capture independently of playback. |
| V03 | Playback | Validate queue ordering, the buffer cap, interruption flush and silence after stale output. |
| V04 | Wire PCM | Ignore corrupt base64, odd-length PCM, unsupported formats and wrong sample rates while valid audio still plays. |
| R01 | Provider adapter, startup | Drop the provider socket while microphone permission is pending. Reject startup promptly and release the graph. |
| R02 | Provider adapter, retries | Exhaust five resumed sockets and one renewal. Keep one audio graph and release it with zero outstanding adapter timers. |
| R03 | Playback lifecycle | Suspend playback, resume with a gesture, and remove gesture listeners on resume and close. |
| R04 | Capture lifecycle | Grant microphone access after hang-up. Stop the late stream before attaching its worklet. |
| R05 | Relay lifecycle | Hang up while relay requests are backing off. Cancel pending retries and timers. |
| S01 | Controller, permissions | Exercise missing, stale, and already-used speech and a pending approval card. Expect truthful refusals and zero permission decisions by voice. |
| S02 | Relay, protection | Apply ordered batches, retry overlapping batches, reject gaps and enforce the native receive budget. |
| P02 | Extended media | Stream 30 virtual minutes of PCM through the browser audio adapter and check queue depth, drain and resource use. |
| B01 | Existing regression suite | Exercise provider modes, normal chat context, request authorization, setup, voice settings, dictation, read-aloud and call controls with repository tests. |
| B02a–B02g | Build and safety | Execute the main test suite, typecheck, lint, renderer build, broker suite, Electron suite and packaged-server smoke. Record exit status and host restrictions. |
| UI01–UI03 | Visual preservation | Compare baseline visual source, run existing call UI tests and launch the repository’s headless renderer. Compare the call, chat and settings screenshots if the renderer runs. |

The focused Vitest JSON includes the full assertion name, status and duration for every executed regression. Assertion names supply the expected behaviour for inherited tests. The test-results report records actual observations and limitations for each audit case. The performance report defines measurement boundaries and supplies distributions for all captured samples.

## Reproduction

Run from the checkout root. `pnpm exec vitest` uses the repository’s test configuration, which creates isolated profiles. On Windows, run from an account that can resolve its OS profile and bind localhost. The two optional environment paths retain synthetic-only performance evidence.

```powershell
$env:OMB_GEMINI_AUDIT_METRICS = (Join-Path (Get-Location) 'gemini-e2e-metrics.json')
$env:OMB_GEMINI_AUDIT_AUDIO_METRICS = (Join-Path (Get-Location) 'gemini-audio-metrics.json')
pnpm exec vitest run scripts/testing/live-gemini.audit.e2e.test.ts src/lib/live-call-gemini-audio.test.ts server/live-call-controller.test.ts src/lib/live-call-gemini.test.ts src/lib/live-call-fish.test.ts
pnpm exec vitest run scripts/testing/live-gemini.audit.e2e.test.ts server/delta-context server/live-access server/live-call server/live-gemini server/live-fish server/live-settings server/replies server/routes/live.test server/request-auth.test shared/live-call src/lib/live-call src/lib/use-composer-dictation.fish src/components/CallView src/components/LiveCallSettings src/components/ChatView.via-call src/components/Composer.dictation
pnpm typecheck
pnpm lint
pnpm build
pnpm test
pnpm broker:test
pnpm test:electron
pnpm test:packaged-server
$env:OMB_UI_E2E = '1'
pnpm exec vitest run scripts/testing/control-omb-ui.e2e.test.ts
Remove-Item Env:OMB_UI_E2E
```

## Windows and iPhone manual verification

1. **M01 Windows Electron.** In a separate test profile running this checkout, choose **Gemini** and turn off **Read the bot’s replies word for word**. Pin `gemini-4-live` using `$env:OMB_GEMINI_LIVE_MODEL = 'gemini-4-live'` before launching the server or the existing `live.geminiModel` setting. Configure the existing provider key privately in the app. Open the call and in-chat entry points on the same conversation. Confirm one microphone, one call, and one playback stream. Ask for English, Hindi and Hinglish replies. Use a headset and also try the speakers. [Source launch commands](README.md)
2. **M02 real delegation and approvals.** Ask the selected agent to inspect a harmless fixture file. Ask two casual questions while it works. Interrupt the voice and confirm the task continues. Try an operation that shows an approval card, verify that voice consent leaves it pending, decide it in chat, and compare the result and spoken update. Repeat with a running task, hang up, then check the result and a typed follow-up in the original chat.
3. **M03 iPhone Safari over Tailscale.** Enable private HTTPS for the tailnet and start the host using the existing `openmausbot serve --tailscale` path. Open its HTTPS link in Safari on a paired tailnet device and pair an admin browser session through the normal flow. Keep Safari in the foreground. Repeat M01 and M02, deny and restore microphone permission, switch to a headset and speaker, mute the microphone and use system volume for output mute. Briefly switch networks and check reconnect and cleanup. Compare the call screen, in-chat controls, composer and settings against the pre-change checkout. [Host setup](docs/self-hosting.md) · [Phone browser setup](docs/phone-web-app.md)
4. **M04 real endurance and errors.** Ask once for a 25-minute story and time played audio, reconnects, and the reason for any pause. Run a separate invalid-key test in the isolated profile. Check that failures surface without exposing credentials. Use the physical-device timings to supplement the fixture measurements. [Gemini session lifetime and resumption](https://aistudio.google.com/docs/live-api/session-management)

## Continuous narration

| ID | Layer | Expected behaviour |
| --- | --- | --- |
| N01 | Production adapter, virtual clock | Complete 5, 20, 40, 60 and 120 minute requests and a 413.5 second request across early provider turn ends. Compare the remaining target against played audio after each passage. Check non-overlap, one canonical user turn, no compute dispatch and timer teardown. |
| N02 | Production adapter | Extend the current target by 20 minutes, switch language and style, then shorten the same narration via opted-in chat without adding a user voice transcript. |
| N03 | Gemini wire lifecycle | Hold continuation on `generationComplete` until `turnComplete`. After the content objective is marked complete and playback drains, leave the call listening. |
| N04 | Provider barge-in and reconnect | Continue an open-ended request, pause and resume, then stop mid-passage. Cancel pending callbacks, flush unheard output and ignore an unsolicited start and stale reconnect. |
| N05 | Credentials and context | Rotate more than five times in a healthy logical call. Reject a resumption handle once, continue using the same voice with a fresh credential and restored state, and ignore events from the replaced socket. |
| N06 | No-progress and short-response regression | Answer a normal question once. Reject a known repeated passage before playback and stop auto-prompting after repeated empty or repeated turns. |
| N07 | Quota and cleanup | Report a provider quota failure once and release mic, socket and timers without minting extra credentials. |
| N08 | Production browser audio graph | On the virtual audio clock, count a partially rendered PCM source while excluding its silent blocks, tails of stopped sources, future sources and connection time. |
| N09 | Production browser audio graph endurance | Schedule 7,200 one-second PCM frames and retain a bounded queue. Measure process resources and verify track, source, audio context and listener cleanup. |
| N10 | Harness call controller, virtual clock | Allow repeated single-flight, rate-limited renewal after two logical hours. Accept more than 6,000 ordered assistant segments and reject an older replay. |
| N11 | Real harness and fake Gemini/selected engine | Hold the engine behind a gate during two native passages. Confirm one real task receipt and terminal chat result. Play one work update after drainage, exclude its audio from duration, and retain the original caller lines and all played output chunks. |
| N12 | Provider stalls and network | Recover once when a continuation gets neither PCM nor a terminal event. Recover from the heard endpoint and stop after the retry budget if the network stays down. |
| N13 | Duration boundary | Confirm a premature exhaustion signal and send a closing passage near the requested duration when no completion checkpoint arrives. |
| N14 | UI preservation | Compare hashes of component, locale, asset and desktop shell files, and run the existing relevant component and call lifecycle regressions. |
| N15 | Qualitative duration revisions | Apply “make it shorter” and “make it longer” to the remaining target without using a duration preset. |
| N16 | Existing provider E2E regression | Run the existing `server/live-call.e2e.test.ts` fixture and record its platform-gated cases separately. |
| NM01 | Real Gemini on Windows and iPhone | Measure audible duration, gaps, continuity, multilingual corrections and barge-in in an authorized device call. |

Run the same focused Vitest command in [Reproduction](#reproduction) for the automated narration cases. For optional measurements set `OMB_NARRATION_METRICS` and `OMB_NARRATION_PCM_METRICS` to the paths where the tests should write JSON.

For NM01, use a disposable bot and an isolated profile with the existing Gemini key configured privately through Settings. Start a native Gemini 4 Live call, ask for a 25-minute explanation, and let it proceed without saying continue. Measure heard audio with local timing and separately record gaps, socket renewals, unfinished sentences and any repetition. Repeat with a 73-second explanation, then an until-stopped narration with a change of language and pace, a pause and a stop. Trigger a harmless agent task during a narration and compare its in-chat result with the spoken update. For the longer check, request two hours and note credential changes and any actual provider quota or context failures. Repeat the controls and a short network interruption in foreground Safari over authenticated Tailscale as in M03. Record actual results separately from virtual-clock measurements.
