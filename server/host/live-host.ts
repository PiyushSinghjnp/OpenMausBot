import type { ModelSelection, ResolvedSender } from "../../shared/wire.ts";
import { loadConfig, saveConfig, type AppConfig } from "../config.ts";
import type { ProviderAdapter } from "../contracts.ts";
import type { Coordinator, HandoffView } from "../coordinator.ts";
import type { DirectSendInput, DirectSendReceipt } from "../direct-send.ts";
import { sinceFreshStart } from "../fresh-start.ts";
import { azureLiveCallRefusal } from "../live-access.ts";
import { LiveCallController, LiveCallSignedOutError, type LiveCallDeps } from "../live-call-controller.ts";
import { recordLiveCall, titleLiveCall } from "../live-call-record.ts";
import { liveHistoryFrom, LiveSessionError, type LiveBot, type LiveHistoryMessage, type LiveVoiceModels } from "../live-call.ts";
import { localLiveCodex } from "../live-codex.ts";
import { createLiveExecutionReceipts, type LiveExecutionEffect, type LiveReceiptScope } from "../live-execution-receipts.ts";
import { voiceDestinationRefusal } from "../live-file-scope.ts";
import { createLiveNarrationCheckpoints } from "../live-narration-checkpoints.ts";
import { liveSessionWiring } from "../live-session-wiring.ts";
import { liveCallSettings, liveSettingsFor, saveLiveSettings } from "../live-settings.ts";
import { namesWorker, resolveLiveWorker } from "../live-worker-target.ts";
import { recallMessages } from "../message-db.ts";
import { redactSecretsInText } from "../redact.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createLiveRoutes, type LiveRouteDeps } from "../routes/live.ts";
import type { SessionRegistry } from "../sessions.ts";
import { cancelSteeredMessage, isSteeredMessageQueued, queuedSteerSender } from "../steer-queue.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { generateThreadTitle } from "../thread-title-generate.ts";
import { callTitleExcerpt } from "../thread-title.ts";
import { toUtterances } from "../tts/speech-text.ts";
import { usageTriggerFor } from "../usage-ledger.ts";
import { searchMemoryFiles, workspaceDir } from "../workspace.ts";
import type { Actor, createRunOwners } from "./run-owner.ts";
import type { ThreadTitleGate } from "./thread-titles.ts";

type TurnScope = { botId: string; threadId: string; generation: string };
type RequestOwner = { messageId?: string; stopped?: boolean; generations: ReadonlySet<string> };

export function findNativeVoiceSource(store: Pick<Store, "activePath">, threadId: string, row: Message | undefined): Message | undefined {
  if (!row?.replyToId || row.via !== "call") return;
  const source = store.activePath(threadId).find((line) => line.id === row.replyToId);
  return isNativeVoiceSource(row, source) ? source : undefined;
}

function isNativeVoiceSource(row: Message, source: Message | undefined): boolean {
  return Boolean(row.role === "user" && row.callId && row.via === "call" && row.replyToId &&
    row.sendId === `voice-${row.callId}-${row.replyToId}` && source?.role === "user" &&
    source.voiceTurn?.callId === row.callId && source.sender?.id === row.sender?.id);
}

interface LiveHostDeps {
  store: Pick<Store, "activePath" | "appendMessage" | "bot" | "botByThread" | "groupTaskByThread" | "messagesFor" | "messagesTail" | "onChange" | "patchMessage" | "projectBotForTask" | "taskByThread" | "tasks">;
  cfg: AppConfig;
  sessions: Pick<SessionRegistry, "isLive">;
  coordinator: Pick<Coordinator, "children" | "inThread" | "node" | "pauseHandoff" | "recordHandoffRevision" | "reviseQueuedHandoff" | "stopHandoff">;
  dataDir: string;
  localCodex: boolean;
  cloudHome: boolean;
  adminActivityRecording(): boolean;
  appLanguage(): string | undefined;
  turnSelection(botId: string, threadId: string): ModelSelection | undefined;
  modelName(selection: ModelSelection): string;
  threadTitleGate(bot: BotRecord, ownOnly: boolean): ThreadTitleGate;
  runningModel(threadId: string): ModelSelection | undefined;
  directRequest(threadId: string): RequestOwner | undefined;
  generation(threadId: string): string | undefined;
  coordinationNode(generation: string): string | undefined;
  runningAdapter(threadId: string): ProviderAdapter | undefined;
  openPersonCard(threadId: string): unknown;
  visibleFor(auth: RequestAuth): { thread(threadId: string): boolean; group(groupId: string): boolean };
  actorKey(auth: Extract<RequestAuth, { kind: "session" }>): string;
  acceptDirectSend(input: DirectSendInput): Promise<DirectSendReceipt>;
  messageSender(auth: RequestAuth): ResolvedSender | undefined;
  runActor(auth: RequestAuth): Actor;
  sendIdFor(auth: RequestAuth): string | undefined;
  markTaskContextExternallyUpdated(bot: BotRecord, threadId: string): void;
  runOwners: Pick<ReturnType<typeof createRunOwners>, "removeRefusal" | "stopRefusal">;
  threadBusy(botId: string, threadId: string): boolean;
  stopThreadForPerson(botId: string, threadId: string, sender?: ResolvedSender): Promise<void>;
  personPrompt(threadId: string, sender: ResolvedSender | undefined, text: string): string;
  threadReadableFrom(threadId: string): (other: string) => boolean;
  mayReach(from: string, to: string): boolean;
  confined(threadId: string): boolean;
  botApiThread(threadId: string): boolean;
  memoryIds(botId: string, threadId: string): string[];
  respondToCard(input: Parameters<LiveCallDeps["respond"]>[0] & { via: "call" }): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
  broadcast: LiveCallDeps["broadcast"];
  codexProgress: LiveCallDeps["codexProgress"];
  providerConfigBusy(): boolean;
  settingsChanged(): void;
  deviceRevoked: LiveRouteDeps["deviceRevoked"];
}

export function automationEffect(action: string): LiveExecutionEffect["operation"] | undefined {
  switch (action) {
    case "create": return "created";
    case "update": return "changed";
    case "pause": return "paused";
    case "resume": return "resumed";
    case "delete": return "cancelled";
    default: return undefined;
  }
}

export function createLiveHost(deps: LiveHostDeps) {
  const {
    store, cfg, sessions, coordinator, adminActivityRecording, appLanguage, turnSelection, modelName, threadTitleGate, openPersonCard,
    actorKey, acceptDirectSend, messageSender, runActor, markTaskContextExternallyUpdated, runOwners, threadBusy,
    stopThreadForPerson, personPrompt, threadReadableFrom, botApiThread, respondToCard,
  } = deps;
  // Live calls: the client holds the WebRTC audio; the key never leaves the harness, which creates the session.
  function liveBotFor(botId: string): LiveBot {
    const bot = store.bot(botId);
    if (!bot) throw new LiveSessionError("That bot no longer exists.", 404);
    return { name: bot.name, title: bot.title, description: bot.description, voice: bot.voice };
  }
  function liveHistoryFor(threadId: string): LiveHistoryMessage[] {
    return liveHistoryFrom(sinceFreshStart(store.activePath(threadId)));
  }
  function liveVoiceModelsFor(botId: string, threadId: string): LiveVoiceModels {
    const task = store.taskByThread(botId, threadId);
    if (!task) return {};
    const next = turnSelection(botId, threadId);
    const running = task.busy ? deps.runningModel(threadId) : undefined;
    return {
      nextTask: next && redactSecretsInText(modelName(next), botId),
      runningTask: running && redactSecretsInText(modelName(running), botId),
    };
  }
  /** A signed-out or removed person's call must not keep reaching the bot or spending the key. */
  function liveSignedIn(auth: RequestAuth): boolean {
    return auth.kind !== "session" || sessions.isLive(auth.session.id);
  }
  /** On the bot's own engine, which already saw the requests, so nothing new reaches OpenAI. */
  function liveCallTitle(botId: string, threadId: string, excerpt: string): Promise<string | null> | null {
    const bot = store.projectBotForTask(botId, threadId);
    if (!bot) return null;
    const gate = threadTitleGate(bot, true);
    return gate.ok ? generateThreadTitle(gate.instance, excerpt, "call") : null;
  }
  const liveWiring = liveSessionWiring({ codex: () => localLiveCodex(cfg, deps.localCodex), bot: liveBotFor, history: liveHistoryFor, voiceModels: liveVoiceModelsFor, cloudHome: deps.cloudHome, othersOnLoopback: adminActivityRecording, saveAgent: (agent) => { saveConfig({ live: agent }); Object.assign(cfg, loadConfig()); }, language: appLanguage, fishAgentLanguage: () => cfg.live?.fishAgentLanguage, historyLimits: () => cfg.live });
  const liveExecution = createLiveExecutionReceipts(deps.dataDir);
  function nativeRequestAt(capability: TurnScope): { row: Message; source: Message } | undefined {
    const { botId, threadId, generation } = capability;
    const owner = deps.directRequest(threadId);
    if (!owner?.messageId || owner.stopped || !owner.generations.has(generation) || !store.taskByThread(botId, threadId)) return;
    const row = store.activePath(threadId).find((line) => line.id === owner.messageId);
    const source = findNativeVoiceSource(store, threadId, row);
    return row && source ? { row, source } : undefined;
  }
  function voiceScheduleScope(capability: TurnScope) {
    const native = nativeRequestAt(capability);
    if (!native) return;
    const text = (native.source.text ?? "").trim();
    const negative = /\b(?:never|don['\u2019]?t|do not)\b|\u092E\u0924|\u0928\u0939\u0940\u0902/iu.test(text);
    const setup = /(?:^|\b(?:please|can you|could you|would you)\s+)(?:remind|schedule|monitor|watch|check back|follow up|notify|ping me|let me know|tell me when|set up|create|start|change|update|resume|run)\b/iu;
    const scheduleTerms = /\b(?:remind(?:er)?|schedule|routine|automation|monitor(?:ing)?|watch|check back|follow up|notify|ping me|let me know|tell me when|every|daily|weekly|tomorrow)\b/iu;
    const timedRequest = /^(?:every|in|at|tomorrow|when|whenever)\b.{0,100}\b(?:remind me|let me know|notify me|check back|send me|summarize|review)\b/iu;
    const cancel = /(?:^|\b(?:please|can you|could you|would you)\s+)(?:cancel|stop|remove|disable|delete|pause)\b/iu;
    return { id: native.row.id,
      allowsCreate: !negative && (setup.test(text) && scheduleTerms.test(text) || timedRequest.test(text) || /\u092F\u093E\u0926 \u0926\u093F\u0932\u093E/iu.test(text)),
      allowsCancel: !negative && (cancel.test(text) || /\u092C\u0902\u0926 \u0915\u0930\u094B|\u0930\u0926\u094D\u0926 \u0915\u0930\u094B|\u0930\u094B\u0915\u094B/iu.test(text)),
      allowsCancelAll: /\b(?:all|every)\b|\u0938\u092D\u0940|\u0938\u093E\u0930\u0947/iu.test(text),
    };
  }
  function recordLiveEffect(capability: TurnScope, effect: LiveExecutionEffect): void {
    const { botId, threadId } = capability;
    const native = nativeRequestAt(capability);
    if (!native) return;
    const scope: LiveReceiptScope = { botId, threadId, user: native.row.sender?.id ?? "local-owner", requestId: native.row.id };
    try { liveExecution.record(scope, effect); }
    catch { console.warn("Could not record a verified live execution effect."); }
  }
  function ownLiveRequest(auth: RequestAuth, threadId: string, taskId: string): Message | undefined {
    const row = store.activePath(threadId).find((line) => line.id === taskId);
    const person = auth.kind === "session" ? actorKey(auth) : undefined;
    return row && row.sender?.id === person && findNativeVoiceSource(store, threadId, row) ? row : undefined;
  }
  function liveWorkers(auth: RequestAuth, botId: string, threadId: string) {
    const visible = deps.visibleFor(auth);
    if (!liveSignedIn(auth) || !store.taskByThread(botId, threadId) || !visible.thread(threadId)) return [];
    const lines = new Map(store.activePath(threadId).map((row) => [row.id, row]));
    const actor = auth.kind === "session" ? actorKey(auth) : undefined;
    const owner = deps.directRequest(threadId);
    const nodes = coordinator.inThread(threadId).filter((node) => !node.parentId && node.botId === botId);
    const workers = nodes.flatMap((root) => {
      const taskId = root.voiceRequestId ?? (owner?.generations.has(root.id) ? owner.messageId : undefined);
      const row = taskId && lines.get(taskId);
      const source = row && row.replyToId ? lines.get(row.replyToId) : undefined;
      if (!taskId || !row || row.sender?.id !== actor || !isNativeVoiceSource(row, source)) return [];
      const requestId = taskId;
      return coordinator.children(root.id).flatMap(function collect(node): Array<{ node: HandoffView; taskId: string; workerId: string; name?: string; title?: string }> {
        if (!visible.thread(node.threadId) || (node.groupId && !visible.group(node.groupId))) return [];
        const redact = (text: string | undefined) => text && redactSecretsInText(text, node.botId).slice(0, 120);
        const title = node.groupId ? store.groupTaskByThread(node.groupId, node.threadId)?.title : store.taskByThread(node.botId, node.threadId)?.title;
        return [{ node, taskId: requestId, workerId: node.id, name: redact(store.bot(node.botId)?.name), title: redact(title) },
          ...coordinator.children(node.id).flatMap(collect)];
      });
    }).sort((a, b) => a.node.createdAt - b.node.createdAt || a.workerId.localeCompare(b.workerId));
    return workers.map((worker, index) => ({ ...worker, ordinal: index + 1 }));
  }

  function liveWorkerSteering(node: HandoffView) {
    const generation = deps.generation(node.threadId);
    if (node.groupId || node.status !== "running" || !generation || deps.coordinationNode(generation) !== node.id ||
        store.taskByThread(node.botId, node.threadId)?.activity === "waiting-on-you" || openPersonCard(node.threadId)) return;
    const adapter = deps.runningAdapter(node.threadId);
    return adapter?.steer ? { generation, adapter } : undefined;
  }
  const liveCalls = new LiveCallController({
    store,
    send: async ({ auth, botId, threadId, text, callId, sourceMessageId }) => {
      if (!liveSignedIn(auth)) throw new LiveCallSignedOutError();
      const source = sourceMessageId ? store.activePath(threadId).find((row) => row.id === sourceMessageId && row.role === "user" && row.voiceTurn?.callId === callId) : undefined;
      if (sourceMessageId && !source) throw new Error("The voice request is no longer in this conversation.");
      if (source && (source.sender?.id !== (auth.kind === "session" ? actorKey(auth) : undefined) ||
          !deps.visibleFor(auth).thread(threadId))) throw new Error("The caller no longer owns this request.");
      const runningRequest = deps.directRequest(threadId)?.messageId;
      const receipt = await acceptDirectSend({
        botId, threadId, text: source ? "Work on the linked voice request." : text,
        sendId: source ? `voice-${callId}-${source.id}` : deps.sendIdFor(auth),
        ...(source ? { replyTo: source } : {}),
        sender: messageSender(auth) ?? (auth.kind === "session" ? { name: "User", id: actorKey(auth) } : undefined),
        trigger: usageTriggerFor(auth),
        via: "call",
        callId,
        personPresent: true, admin: runActor(auth).admin,
      });
      if ("queued" in receipt) return { kind: "queued", queueId: receipt.queueId };
      return { kind: receipt.steered ? "steered" : "started", messageId: receipt.message.id, ...(source && receipt.steered && runningRequest ? { requestMessageId: runningRequest } : {}) };
    },
    recordVoice: ({ auth, botId, threadId, callId, segmentId, role, text }) => {
      const bot = store.bot(botId);
      if (!bot || !liveSignedIn(auth) || !store.taskByThread(botId, threadId)) return undefined;
      const row = store.appendMessage(threadId, {
        role, kind: "text", text, voiceTurn: { callId, segmentId },
        ...(role === "user" ? { via: "call" as const, callId, sender: messageSender(auth) ?? (auth.kind === "session" ? { name: "User", id: actorKey(auth) } : undefined) } : {}),
      });
      markTaskContextExternallyUpdated(bot, threadId);
      return row.id;
    },
    recentVoiceHistory: liveHistoryFor,
    narrationCheckpoints: createLiveNarrationCheckpoints(deps.dataDir),
    verifiedEffects: liveExecution.read,
    runtimeOutcome: ({ auth, botId, threadId, requestId }) => {
      if (!liveSignedIn(auth) || !deps.visibleFor(auth).thread(threadId) || !ownLiveRequest(auth, threadId, requestId)) return;
      const node = coordinator.inThread(threadId).findLast(row => !row.parentId && row.botId === botId && row.voiceRequestId === requestId);
      if (!node) return;
      if (node.status === "completed" || node.status === "failed" || node.status === "cancelled") return node.status;
      return "running";
    },
    scopedTasks: ({ auth, botId, threadId, taskId, workerId, workerRef }) => {
      if (!liveSignedIn(auth) || !store.taskByThread(botId, threadId) || !deps.visibleFor(auth).thread(threadId)) return;
      const actor = auth.kind === "session" ? actorKey(auth) : undefined;
      const { messages: lines } = store.messagesTail(threadId, 220);
      const requests = lines.filter((line) => line.role === "user" && line.sender?.id === actor && (!taskId || taskId === line.id) &&
        line.via === "call" && line.replyToId && line.sendId === `voice-${line.callId}-${line.replyToId}`).slice(-6);
      const roots = new Map(coordinator.inThread(threadId).filter((row) => row.botId === botId && !row.parentId && row.voiceRequestId)
        .map((row) => [row.voiceRequestId, row]));
      const tasks = requests.map((line) => {
        const terminal = lines.findLast((other) => other.requestMessageId === line.id && other.turnSucceeded !== undefined && !other.from);
        const running = deps.directRequest(threadId)?.messageId === line.id;
        const runtime = roots.get(line.id);
        const waiting = store.taskByThread(botId, threadId)?.activity === "waiting-on-you";
        const status = line.requestCancelled || runtime?.status === "cancelled" ? "cancelled"
          : runtime?.status === "completed" ? "coordination completed"
            : runtime?.status === "failed" ? "failed"
              : runtime || running ? waiting ? "waiting for a response in chat" : runtime?.status === "waiting" ? "waiting on workers" : "running"
                : terminal ? terminal.turnSucceeded ? "agent turn completed" : "agent turn failed" : "outcome uncertain";
        return { taskId: line.id, status, effects: taskId ? liveExecution.read({ user: actor ?? "local-owner", botId, threadId, requestId: line.id }) : undefined };
      });
      const scoped = liveWorkers(auth, botId, threadId).filter((worker) => !taskId || worker.taskId === taskId);
      const visibleWorkers = new Map(scoped.map(({ workerId, node }) => [workerId, node]));
      const exact = workerId ?? (workerRef ? resolveLiveWorker(workerRef, scoped)?.workerId : undefined);
      const candidates = exact || workerRef ? scoped.filter((worker) => worker.workerId === exact) : scoped;
      const active = candidates.filter(({ node }) => !["completed", "failed", "cancelled"].includes(node.status));
      const finished = candidates.filter(({ node }) => ["completed", "failed", "cancelled"].includes(node.status));
      const workers = (exact ? candidates : [...active.slice(0, 20), ...finished.slice(-4)]).map(({ node, taskId, workerId, name, title, ordinal }) => {
        const unstarted = node.status === "queued" && node.executions === 0;
        return {
          workerId, taskId, ordinal, name, title, parentWorkerId: node.parentId === node.rootId ? undefined : node.parentId,
          status: node.pausedByCaller ? "paused before dispatch" : node.status,
          ...(node.dependsOn?.length ? { prerequisites: node.dependsOn.filter(id => visibleWorkers.has(id)).map(id => ({
            workerId: id, status: visibleWorkers.get(id)?.status,
          })), waitingForPrerequisites: node.status === "queued" && node.dependsOn.some(id => coordinator.node(id)?.status !== "completed") } : {}),
          outcome: node.outcome,
          ...(node.runningRevision ? { lastRevision: node.runningRevision.state === "submitted" && node.status !== "running" ? "uncertain" : node.runningRevision.state } : {}),
          lastProgressAt: node.lastProgressAt, models: liveVoiceModelsFor(node.botId, node.threadId),
          controls: { cancel: !["completed", "failed", "cancelled"].includes(node.status), pause: unstarted && !node.pausedByCaller,
            resume: Boolean(node.pausedByCaller), revise: unstarted || Boolean(liveWorkerSteering(node)) },
          ...(exact && ["completed", "failed"].includes(node.status) ? {
            reportedResult: redactSecretsInText(node.result, node.botId).slice(0, 1_400), externalActionVerified: false,
          } : {}),
        };
      });
      const workerCounts = candidates.reduce<Partial<Record<HandoffView["status"], number>>>((counts, { node }) => {
        counts[node.status] = (counts[node.status] ?? 0) + 1;
        return counts;
      }, {});
      return { tasks, workers, workerCounts, additionalActiveWorkers: Math.max(0, active.length - 20),
        ...(workerRef && !exact ? { workerLookup: "No unique match. Ask for the worker number or ID." } : {}) };
    },
    controlVoiceWorker: async ({ auth, botId, threadId, taskId, workerId, action, text, sourceId }) => {
      const workers = liveWorkers(auth, botId, threadId);
      const worker = resolveLiveWorker(text, workers, workerId, action);
      if (!worker || (taskId && taskId !== worker.taskId)) {
        const clearlyParent = (taskId && text.includes(taskId)) || /\b(?:whole|entire|parent|main) (?:task|request)\b/iu.test(text);
        if (workerId || namesWorker(text) || (workers.length > 0 && !clearlyParent)) {
          return "No work was changed. Ask the caller to identify one worker by its name, number, or canonical ID.";
        }
        return;
      }
      const { node } = worker;
      if (["completed", "failed", "cancelled"].includes(node.status)) return "That worker has already ended. Check its recorded outcome.";
      if (action === "cancel") {
        return coordinator.stopHandoff(node.id) === "stopped"
          ? "Cancellation was recorded for the selected worker and its dependents."
          : "No worker was stopped. Check its latest status.";
      }
      if (action === "pause" || action === "resume") {
        if (action === "pause" && node.pausedByCaller) return "That worker's dispatch is already paused.";
        if (action === "resume" && node.status === "running") return "That worker is already running.";
        if (!coordinator.pauseHandoff(node.id, action === "pause")) {
          return node.status === "running" ? "This running worker cannot be suspended safely. It is still running."
            : "That worker is not in a queue state that supports this action.";
        }
        return action === "pause" ? "That worker's dispatch is paused." : "That worker is eligible for dispatch again.";
      }
      if (coordinator.reviseQueuedHandoff(node.id, text)) return "The caller's revised instructions were saved for this worker's first turn.";
      const steering = liveWorkerSteering(node);
      if (!steering) return "This worker cannot accept a revision in its current engine or state.";
      if (!coordinator.recordHandoffRevision(node.id, sourceId, "submitted")) return "No new revision was submitted. Check the worker's last revision.";
      const result = await steering.adapter.steer!(node.threadId, personPrompt(node.threadId, messageSender(auth), text)).catch(() => "indeterminate" as const);
      if (deps.generation(node.threadId) !== steering.generation || result === "indeterminate") {
        coordinator.recordHandoffRevision(node.id, sourceId, "uncertain");
        return "Revision outcome is uncertain. Check the worker before retrying.";
      }
      coordinator.recordHandoffRevision(node.id, sourceId, result === "steered" ? "accepted" : "refused");
      return result === "steered" ? "The worker's engine accepted the revised instructions." : "The worker did not accept the revision.";
    },
    cancelVoiceTask: async ({ auth, botId, threadId, taskId, queued }) => {
      if (!liveSignedIn(auth) || !store.taskByThread(botId, threadId) || !deps.visibleFor(auth).thread(threadId)) return "The requested work is unavailable.";
      const actor = runActor(auth);
      if (queued) {
        const waiting = queuedSteerSender(botId, threadId, taskId);
        if (!waiting || runOwners.removeRefusal(threadId, waiting.sender, actor)) return "That queued task is unavailable.";
        return cancelSteeredMessage(botId, taskId, threadId) ? "That queued task was cancelled." : "The task left the queue. Check task status before retrying.";
      }
      if (runOwners.stopRefusal(threadId, actor) || !ownLiveRequest(auth, threadId, taskId)) return "The requested work is unavailable.";
      const current = deps.directRequest(threadId);
      if (current?.messageId !== taskId || current.stopped || !threadBusy(botId, threadId)) return "That request is no longer the active turn.";
      await stopThreadForPerson(botId, threadId, messageSender(auth));
      return deps.directRequest(threadId)?.messageId === taskId && !deps.directRequest(threadId)?.stopped
        ? "A stop was requested. Check the chat for its outcome." : "The stop was recorded for that task.";
    },
    reviseVoiceTask: async ({ auth, botId, threadId, taskId, text }) => {
      const owner = deps.directRequest(threadId);
      const instance = deps.runningAdapter(threadId);
      if (!liveSignedIn(auth) || !deps.visibleFor(auth).thread(threadId) || !store.taskByThread(botId, threadId) ||
          owner?.messageId !== taskId || owner.stopped || !ownLiveRequest(auth, threadId, taskId) || runOwners.stopRefusal(threadId, runActor(auth))) {
        return "That request is no longer the caller's active turn.";
      }
      if (!instance?.capabilities.queueing || !instance.steer) return "This engine does not expose in-place revision.";
      const result = await instance.steer(threadId, personPrompt(threadId, messageSender(auth), text)).catch(() => "indeterminate" as const);
      if (deps.directRequest(threadId) !== owner || result === "indeterminate") return "Revision outcome is uncertain. Check the chat before retrying.";
      return result === "steered" ? "The revised instructions were delivered to that running turn. Its permissions are unchanged." : "The running turn did not accept the revision.";
    },
    recallVoice: ({ auth, botId, threadId, terms }) => {
      const visible = deps.visibleFor(auth);
      const bot = store.bot(botId);
      if (!bot || bot.memoryEnabled === false || !liveSignedIn(auth) || !visible.thread(threadId) || !store.taskByThread(botId, threadId)) return [];
      const readable = threadReadableFrom(threadId);
      const threads = store.tasks(botId).filter((task) => task.threadId !== threadId && visible.thread(task.threadId) &&
        readable(task.threadId) && deps.mayReach(task.threadId, threadId) && !deps.confined(task.threadId) && !botApiThread(task.threadId))
        .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt)).slice(0, 100).map((task) => task.threadId);
      const excerpt = (text: string) => redactSecretsInText(text, botId).slice(0, 350);
      const notes = deps.memoryIds(botId, threadId).slice(0, 4).flatMap((id) => searchMemoryFiles(id, terms, 4)).slice(0, 4)
        .map((entry) => ({ ...entry, snippet: excerpt(entry.snippet) }));
      const conversations = recallMessages(terms, threads, 4).map((hit) => ({
        threadId: hit.threadId, messageId: hit.messageId, at: hit.at, role: hit.role, excerpt: excerpt(hit.snippet),
      }));
      return { notes, conversations };
    },
    voiceScopeRefusal: async ({ auth, botId, threadId, text }) => {
      const task = store.taskByThread(botId, threadId);
      const workspace = task?.cwd ?? store.bot(botId)?.cwd ?? workspaceDir(botId);
      const allowed = Boolean(task && liveSignedIn(auth) && deps.visibleFor(auth).thread(threadId) &&
        (auth.kind === "loopback" ? auth.trust !== "service" : auth.scopes.includes("admin")));
      return voiceDestinationRefusal(text, workspace, allowed);
    },
    voiceModels: liveVoiceModelsFor,
    respond: async (input) => {
      const result = await respondToCard({ ...input, via: "call" });
      if (result.ok) return { ok: true };
      if (result.status === 401) throw new LiveCallSignedOutError();
      return { ok: false, error: result.error };
    },
    queued: isSteeredMessageQueued, signedIn: liveSignedIn,
    personKey: (auth) => auth.kind === "session" ? actorKey(auth) : undefined,
    activity: (botId, threadId) => {
      const task = store.taskByThread(botId, threadId);
      if (!task?.busy) return "idle";
      return task.activity === "waiting-on-you" ? "waiting" : "working";
    },
    broadcast: deps.broadcast,
    codexProgress: deps.codexProgress,
    settings: (botId) => liveCallSettings(cfg, botId ? store.bot(botId) ?? undefined : undefined), botVoice: (botId) => store.bot(botId)?.liveVoice,
    azureRefusal: (auth) => azureLiveCallRefusal(auth, { othersOnLoopback: adminActivityRecording() }),
    ...liveWiring.calls,
    speakable: (text) => toUtterances(text),
    // One "call" row per call: its id, times and length, never anything said on it.
    recordCall: (input) => {
      const row = recordLiveCall({
        chatExists: (botId, threadId) => Boolean(store.taskByThread(botId, threadId)),
        appendMessage: (threadId, message) => store.appendMessage(threadId, message),
      }, input);
      if (row) {
        void titleLiveCall({
          messagesFor: (threadId) => store.messagesFor(threadId),
          patchMessage: (threadId, messageId, patch) => store.patchMessage(threadId, messageId, patch),
          excerpt: callTitleExcerpt,
          title: liveCallTitle,
          scrub: redactSecretsInText,
        }, { threadId: input.threadId, row });
      }
    },
    log: (line) => console.log(line),
  });

  function reportLiveWorker(node: HandoffView): void {
    const root = coordinator.node(node.rootId);
    if (!root?.voiceRequestId) return;
    liveCalls.workerUpdate(root.threadId, root.botId, node.id, (auth) => {
      const worker = liveWorkers(auth, root.botId, root.threadId).find((candidate) => candidate.workerId === node.id);
      if (!worker) return;
      const identity = JSON.stringify({ ordinal: worker.ordinal, title: worker.title ?? worker.name, workerId: worker.workerId });
      if (node.status === "completed") return `Worker ${identity} finished its agent turn.`;
      if (node.outcome === "dependency_failed") return `Worker ${identity} could not run because a prerequisite failed or was cancelled.`;
      if (node.status === "failed") return `Worker ${identity} failed its assigned turn.`;
      if (node.status === "cancelled") return `Worker ${identity} was cancelled.`;
    });
  }

  const routes = createLiveRoutes({
    calls: liveCalls, deviceRevoked: deps.deviceRevoked,
    resolveTarget: (botId, threadId) => {
      const bot = store.bot(botId);
      if (!bot) return null;
      const target = threadId ?? bot.threadId;
      if (store.botByThread(target)?.id !== bot.id) return null;
      return { botId: bot.id, botName: bot.name, threadId: target };
    },
    settings: () => liveSettingsFor(cfg),
    fishRelay: liveWiring.fishRelay,
    saveSettings: async (patch) => {
      if (deps.providerConfigBusy()) throw Object.assign(new Error("Settings are already being updated. Try again in a moment."), { status: 409 });
      saveLiveSettings(cfg, patch);
      Object.assign(cfg, loadConfig());
      deps.settingsChanged();
      return liveSettingsFor(cfg);
    },
  });
  return { calls: liveCalls, routes, reportLiveWorker, nativeRequestAt, voiceScheduleScope, recordLiveEffect };
}
