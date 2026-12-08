// ACP's client file methods (fs/read_text_file, fs/write_text_file), answered inside the turn's folder.
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveAcpClientPath } from "./client-path.ts";
import { authorizeVoiceWrite } from "../../live-file-scope.ts";
import type { TurnImageInput } from "../../contracts.ts";
import { writeFileAtomic } from "../../atomic.ts";

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;

export async function answerClientFileRequest(msg: any, context: {
  send: (obj: unknown) => void;
  cwd: string;
  enabled: boolean;
  /** Server-owned directories a read may also reach; writes stay inside `cwd`. */
  readRoots: () => readonly string[] | undefined;
  voiceWrite?: { targets: readonly string[]; verified(path: string, toolCallId: string): void };
}): Promise<void> {
  const { send } = context;
  try {
    if (!context.enabled) throw new Error("Client file access is disabled.");
    const params = msg.params ?? {};
    const reading = msg.method === "fs/read_text_file";
    const path = !reading && context.voiceWrite ? await authorizeVoiceWrite(params.path, context.cwd, context.voiceWrite.targets)
      : await resolveAcpClientPath(params.path, context.cwd, reading ? context.readRoots() : undefined);
    if (msg.method === "fs/read_text_file") {
      const info = await stat(path);
      if (!info.isFile() || info.size > CLIENT_FILE_MAX_BYTES) {
        throw new Error(`ACP can only read text files under ${CLIENT_FILE_MAX_BYTES} bytes.`);
      }
      const content = await readFile(path, "utf8");
      if (params.line == null && params.limit == null) {
        send({ jsonrpc: "2.0", id: msg.id, result: { content } });
        return;
      }
      const line = typeof params.line === "number" && Number.isInteger(params.line) && params.line > 0 ? params.line : 1;
      const limit = typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit >= 0 ? params.limit : undefined;
      const lines = content.split("\n");
      const start = line - 1;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: lines.slice(start, limit === undefined ? undefined : start + limit).join("\n") },
      });
      return;
    }
    if (typeof params.content !== "string" || Buffer.byteLength(params.content) > CLIENT_FILE_MAX_BYTES) {
      throw new Error(`ACP can only write text files under ${CLIENT_FILE_MAX_BYTES} bytes.`);
    }
    if (context.voiceWrite) {
      writeFileAtomic(path, params.content, { mode: 0o600 });
      const checked = await authorizeVoiceWrite(path, context.cwd, context.voiceWrite.targets);
      if (await readFile(checked, "utf8") !== params.content) throw new Error("The write outcome is uncertain. Inspect the destination before retrying.");
      context.voiceWrite.verified(checked, String(msg.id));
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, params.content, "utf8");
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } catch (error) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32602, message: error instanceof Error ? error.message : String(error) },
    });
  }
}

export async function allowsAcpVoiceEdit(toolCall: { locations?: unknown; rawInput?: Record<string, unknown> }, cwd: string, targets: readonly string[]): Promise<boolean> {
  const locations: unknown[] = Array.isArray(toolCall.locations) ? toolCall.locations.map((location: { path?: unknown }) => location?.path) : [];
  const raw = toolCall.rawInput;
  const paths = [...locations, ...[raw?.filePath, raw?.path, raw?.from, raw?.to].filter((path) => path !== undefined)];
  if (!paths.length) return false;
  try {
    await Promise.all(paths.map((path) => authorizeVoiceWrite(path, cwd, targets)));
    return true;
  } catch {
    return false;
  }
}

export async function readAcpImageBlocks(images: readonly TurnImageInput[]) {
  return Promise.all(images.map(async (image) => ({
    type: "image" as const,
    data: (await readFile(image.path)).toString("base64"),
    mimeType: image.mime,
  })));
}
