import { attachForTurn, attachedFileLine, type SavedBotAttachment } from "../bot-attachment.ts";
import { attachNotFound } from "../attach-file-hint.ts";
import { authorizesSpokenAttachment } from "../live-artifact.ts";
import type { LiveExecutionEffect } from "../live-execution-receipts.ts";
import type { Message } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const MAX_ATTACHED_FILES_PER_TURN = 10;

interface AttachmentTurn {
  save(path: string, name: string | undefined): Promise<SavedBotAttachment>;
  stillLive(): boolean;
}

interface InternalAttachmentDeps {
  turn: { attachedFiles?: number };
  conversation(): { from?: Message["from"] } | undefined;
  spokenRequest(): string | undefined;
  readBody(): Promise<Record<string, unknown>>;
  prepare(): Promise<AttachmentTurn>;
  alreadyShown(saved: SavedBotAttachment): boolean;
  append(message: Omit<Message, "id" | "at">): Message;
  sentInTurn(): string | undefined;
  attached(saved: SavedBotAttachment): void;
  remove(path: string): void;
  discard(saved: SavedBotAttachment): void;
  workspace: { inLocalVm(): boolean; vmRoot: string; roots(): readonly string[]; attachmentsDir: string };
  recordEffect(effect: LiveExecutionEffect): void;
}

export function createInternalAttachmentRoute(deps: InternalAttachmentDeps): RouteHandler {
  return async ({ method, path, res, json }) => {
    if (method !== "POST" || path !== "/api/internal/attach-file") return PASS;
    const conversation = deps.conversation();
    if (!conversation) return json(res, 403, { error: "source conversation does not belong to sender" });
    const spokenRequest = deps.spokenRequest();
    if (spokenRequest !== undefined && !authorizesSpokenAttachment(spokenRequest)) {
      return json(res, 403, { error: "The current caller request did not authorize sending an attachment to chat." });
    }
    const body = await deps.readBody();
    const requestedPath = typeof body.path === "string" ? body.path : "";
    const requestedName = typeof body.name === "string" ? body.name : undefined;
    try {
      const turn = await deps.prepare();
      const outcome = await attachForTurn(deps.turn, MAX_ATTACHED_FILES_PER_TURN, {
        save: () => turn.save(requestedPath, requestedName),
        stillLive: () => turn.stillLive(),
        publish: (saved) => {
          if (saved.fresh === undefined && deps.alreadyShown(saved)) return deps.remove(saved.attachment.path);
          const attachment = saved.attachment;
          const message = deps.append(attachedFileLine(attachment, deps.sentInTurn(), conversation.from));
          deps.attached(saved);
          if (message.attachments?.some(file => file.path === attachment.path)) {
            deps.recordEffect({ kind: "attachment", operation: "attached", effectId: message.id,
              toolCallId: `attach_file-${message.id}`, purpose: attachment.kind === "file" ? attachment.name : undefined });
          }
        },
        discard: deps.discard,
      });
      if (outcome.status === "limit") {
        return json(res, 429, { error: `You already attached ${MAX_ATTACHED_FILES_PER_TURN} files this turn. Put the rest in one document or archive summary instead.` });
      }
      if (outcome.status === "ended") {
        return json(res, 409, { error: "This turn ended before the file could be attached, so nothing was posted." });
      }
      const { saved } = outcome;
      const label = saved.attachment.kind === "file"
        ? saved.attachment.name
        : (requestedName?.trim() || requestedPath.split(/[\\/]/).at(-1) || "image");
      return json(res, 200, { ok: true, name: label, bytes: saved.bytes });
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
      let message: string;
      if (status === 404) {
        const { workspace } = deps;
        const root = workspace.inLocalVm() ? workspace.vmRoot : workspace.roots().find(path => path !== workspace.attachmentsDir);
        message = attachNotFound(requestedPath, root);
      } else message = error instanceof Error ? error.message : "could not attach that file";
      return json(res, status, { error: message });
    }
  };
}
