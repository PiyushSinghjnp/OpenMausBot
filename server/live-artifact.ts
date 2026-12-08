import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { saveFile } from "./attachments.ts";
import type { LiveReceiptScope } from "./live-execution-receipts.ts";
import { spokenPaths } from "./live-file-scope.ts";
import type { Message } from "./store.ts";

export function wantsManagedMarkdown(request: string): boolean {
  return /\b(?:draft|write|prepare|create|generate|make|attach)\b[^.!?]{0,200}\b(?:report|document|summary|notes)\b/iu.test(request) &&
    /\b(?:report|document|in (?:this|the) chat|as (?:an? )?attachment|in markdown|downloadable)\b/iu.test(request) &&
    !/\b(?:not|never|don['’]?t|do not|instead of|onto|folder|directory|desktop|pdf|word|excel|powerpoint)\b|[\\/]|\b\w+\.[a-z]{1,10}\b/iu.test(request) &&
    !spokenPaths(request).length;
}

export async function saveLiveMarkdown(scope: LiveReceiptScope, text: string): Promise<NonNullable<Message["attachments"]>[number]> {
  const key = createHash("sha256").update(JSON.stringify(["live-markdown", scope.user, scope.botId, scope.threadId, scope.requestId]))
    .digest("hex");
  const uploadId = `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
  const content = Buffer.from(text.trim(), "utf8");
  if (content.length > 512 * 1024) throw new Error("The managed document exceeds its size allowance.");
  const saved = await saveFile((async function* () { yield content; })(), "Report.md", "text/markdown", {
    uploadId, expectedBytes: content.length,
  });
  if (!(await readFile(saved.path)).equals(content)) throw new Error("The saved document could not be verified.");
  return { kind: "file", ...saved };
}
