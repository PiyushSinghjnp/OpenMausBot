import { z } from "zod";
import { createHash } from "node:crypto";

import type { RequestAuth } from "../request-auth.ts";
import { parseWhen, validZone, wallClockLabel, WHEN_HELP } from "../host/check-back-time.ts";
import { checkBackList, CONDITION_MAX, NOTE_MAX, type CheckBackRecord, type CheckBacks } from "../host/check-backs.ts";
import type { WorkOrigin } from "../peer-provenance.ts";
import { identifyLiveCheckBack, verifyLiveCheckBack } from "../live-check-back-intent.ts";
import { refusalText } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const CHECK_BACK_MESSAGES = {
  notYours: "This conversation is not yours.",
  room: "A check-back is set in a one-to-one chat, not in a room. Tell the person you can do it from your own chat with them.",
  notPerson: "A check-back needs the person's own request behind this turn; work handed on by a bot, a routine or an outside event can't set one. Finish in this turn.",
  guest: "Only the owner of this Cloud can have a bot check back later. Finish in this turn.",
} as const;

const bodySchema = z.object({
  when: z.string().max(200).optional(),
  note: z.string().max(NOTE_MAX * 2).optional(),
  if: z.string().max(CONDITION_MAX * 2).optional(),
  cancel: z.string().max(200).optional(),
}).strict();

export interface CheckBackTurnFacts {
  owned: boolean; room: boolean; depth: number; handedOff: boolean; routineRun: boolean; outsideDriven: boolean; personStarted: boolean; guest: boolean;
}

/** Who may set or cancel a check-back: a turn the person's own request started in their one-to-one chat, or a check-back's
 * own turn, which keeps that request's origin. */
export function checkBackRefusal(turn: CheckBackTurnFacts): string | null {
  if (!turn.owned) return CHECK_BACK_MESSAGES.notYours;
  if (turn.room) return CHECK_BACK_MESSAGES.room;
  if (turn.guest) return CHECK_BACK_MESSAGES.guest;
  if (turn.depth > 0 || turn.handedOff || turn.routineRun || turn.outsideDriven || !turn.personStarted) return CHECK_BACK_MESSAGES.notPerson;
  return null;
}

export interface CheckBackToolDeps {
  checkBacks: Pick<CheckBacks, "create" | "list" | "cancel">;
  requireActive(): void;
  botId(): string;
  threadId(): string;
  refusal(): string | null;
  /** The person's zone, for a day and a time without an offset. */
  zone(): string;
  /** The origin of the request this turn works for, from the harness's records. */
  origin(): WorkOrigin;
  /** The owner's line this turn answers, only when it could use the lent computer (host/cloud-lending-turns.ts). */
  ownerLine?(): string | undefined;
  /** Settles what `ownerLine` reads without holding the event loop, just before it is asked. */
  ready?(): Promise<void>;
  readBody(): Promise<unknown>;
  now?: () => number;
  committed?(action: "created" | "cancelled", record: CheckBackRecord): void;
  scopedRequest?(): { id: string; text?: string; priorCreation?: string; allowsCancelAll: boolean; allowsCreate: boolean; allowsCancel: boolean } | undefined;
}

/** The check_back tool: set one (when + note), cancel one (cancel: id or "all"), or list them (neither). */
export function createCheckBackToolRoutes(deps: CheckBackToolDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (path !== "/api/internal/check-backs") return PASS;
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    deps.requireActive();
    const parsed = bodySchema.safeParse(await deps.readBody());
    await deps.ready?.();
    const response = runCheckBackTool(deps, parsed);
    return json(res, response.status, response.body);
  };
}

function runCheckBackTool(deps: Omit<CheckBackToolDeps, "readBody" | "ready">, parsed: ReturnType<typeof bodySchema.safeParse>) {
  const now = deps.now ?? Date.now;
  const result = (status: number, body: { text: string } | { error: string }) => ({ status, body });
  if (!parsed.success) return result(400, { error: `check_back takes when and note (and optionally if), or cancel. ${WHEN_HELP}` });
  const body = parsed.data, botId = deps.botId(), threadId = deps.threadId();
  const pending = () => deps.checkBacks.list(botId, threadId);
  const listed = () => {
    const here = pending();
    return here.length ? `Check-backs waiting in this conversation:\n${checkBackList(here)}` : "No check-backs are waiting in this conversation.";
  };
  if (body.when === undefined && body.note === undefined && body.cancel === undefined) return result(200, { text: listed() });
  const refused = deps.refusal();
  if (refused) return result(403, { error: refused });
  const scope = deps.scopedRequest?.();
  if (body.cancel !== undefined) {
    if (scope && (!scope.allowsCancel || body.cancel.trim() === "all" && !scope.allowsCancelAll)) return result(403, { error: "The caller did not authorize cancelling those check-backs." });
    if (scope?.text && body.cancel.trim() !== "all" && identifyLiveCheckBack(scope.text, pending()) !== body.cancel.trim()) {
      return result(409, { error: "The requested cancellation did not match one pending check-back. Ask the caller which reminder to stop." });
    }
    const ids = body.cancel.trim() === "all" ? pending().map((record) => record.id) : [body.cancel.trim()];
    const mine = new Set(pending().map((record) => record.id));
    deps.requireActive();
    const stopped = ids.flatMap((one) => {
      const record = mine.has(one) ? deps.checkBacks.cancel(one) : null;
      if (!record || pending().some(({ id }) => id === one)) return [];
      deps.committed?.("cancelled", record);
      return [one];
    });
    if (!stopped.length) return result(404, { error: `No check-back here has that id. ${listed()}` });
    return result(200, { text: `Cancelled ${stopped.length === 1 ? "it" : `${stopped.length} check-backs`}. ${listed()}` });
  }
  if (scope && !scope.allowsCreate) return result(403, { error: "Setting a check-back requires an explicit request from the caller." });
  const note = body.note?.replace(/\s+/g, " ").trim() ?? "";
  if (!note || !body.when?.trim()) return result(400, { error: `check_back needs both when and note. ${WHEN_HELP}` });
  const zone = validZone(deps.zone()) ? deps.zone() : "UTC";
  const at = now();
  const when = parseWhen(body.when, at, zone);
  if (!when.ok) return result(400, { error: when.error });
  const condition = body.if?.replace(/\s+/g, " ").trim();
  const verified = scope?.text ? verifyLiveCheckBack({ request: scope.text, when: body.when, note, condition, zone, now: at }) : undefined;
  if (verified && "error" in verified) return result(409, { error: verified.error });
  if (scope?.priorCreation && !pending().some(({ id }) => id === scope.priorCreation)) {
    return result(409, { error: "This request already created a check-back that is no longer pending. A fresh caller request is required to create another." });
  }
  const requestKey = scope ? createHash("sha256").update(JSON.stringify(verified ? [scope.id, zone, verified.purpose] : [scope.id, body.when.trim(), zone, note, condition])).digest("hex") : undefined;
  const authorizedNote = verified?.purpose ?? note;
  deps.requireActive();
  const created = deps.checkBacks.create({ botId, threadId, note: authorizedNote, ...(condition ? { condition } : {}), dueAt: verified?.dueAt ?? when.at, zone, origin: deps.origin(), ownerLine: deps.ownerLine?.(), requestKey });
  if (!created.ok) return result(409, { error: created.error });
  const stored = pending().find(({ id }) => id === created.record.id);
  if (!stored || stored.botId !== botId || stored.threadId !== threadId || stored.dueAt !== created.record.dueAt ||
      stored.zone !== zone || stored.note !== authorizedNote.slice(0, NOTE_MAX) || stored.condition !== (condition?.slice(0, CONDITION_MAX) || undefined)) {
    return result(409, { error: "The check-back outcome could not be verified. List the pending check-backs before retrying." });
  }
  deps.committed?.("created", stored);
  const label = wallClockLabel(stored.dueAt, zone);
  return result(201, {
    text: `You will be woken here at ${label} (${zone}; ${new Date(stored.dueAt).toISOString()}), check-back id ${stored.id}. A quiet line in this chat shows it, with Cancel. Tell the person in one short sentence and end your turn; do not wait or poll. ${zone === deps.zone() ? "" : "The person's zone could not be read, so UTC was used. "}`.trim(),
  });
}

export function runSpokenCheckBack(deps: Omit<CheckBackToolDeps, "readBody" | "ready">, request: string, when: string | undefined) {
  const cancel = when ? undefined : identifyLiveCheckBack(request, deps.checkBacks.list(deps.botId(), deps.threadId()), true);
  if (!when && !cancel) return { status: 409, body: { error: "No unique pending check-back matched. Ask which reminder the caller wants to cancel." } };
  return runCheckBackTool(deps, bodySchema.safeParse(when ? { when, note: request } : { cancel }));
}

export interface CheckBackRoutesDeps {
  checkBacks: Pick<CheckBacks, "get" | "cancel">;
  sees(auth: RequestAuth, threadId: string): boolean;
  /** Why this person may not act on the line; the same rule as answering a card in that chat. */
  refusal(auth: RequestAuth, threadId: string, messageId: string): string | null;
}

/** The line's Cancel. Only a person's press reaches it: no bot tool calls this route. */
export function createCheckBackRoutes(deps: CheckBackRoutesDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    const match = /^\/api\/check-backs\/([\w-]+)\/cancel$/.exec(path);
    if (!match) return PASS;
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    const record = deps.checkBacks.get(match[1]!);
    if (!record || !deps.sees(auth, record.threadId)) return json(res, 404, { error: "That check-back already ran or was cancelled." });
    const refused = deps.refusal(auth, record.threadId, record.lineMessageId ?? record.id);
    if (refused) return json(res, 403, refusalText(refused));
    if (!deps.checkBacks.cancel(record.id)) return json(res, 409, { error: "That check-back already started." });
    return json(res, 200, { ok: true });
  };
}
