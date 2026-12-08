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

export function authorizesSpokenAttachment(request: string): boolean {
  return request.split(/(?<=[.!?।])\s+/u).some(clause => {
    if (/\b(?:not|never|don['’]?t|avoid|without|unless)\b|मत|नहीं/iu.test(clause)) return false;
    return /\b(?:attach|share|upload|export|send|deliver|give me|download(?:able)?)\b[^.!?]{0,160}\b(?:files?|report|documents?|spreadsheets?|pdf|markdown|slides?|presentation|image|recording)\b/iu.test(clause) ||
      /\b(?:files?|report|documents?|spreadsheets?|pdf|markdown|slides?|presentation|image|recording)\b[^.!?]{0,100}\b(?:attach|downloadable|upload|export)\b/iu.test(clause) ||
      /(?:फ़ाइल|फाइल|दस्तावेज़|रिपोर्ट).{0,100}(?:अटैच|संलग्न|डाउनलोड|भेज)/u.test(clause);
  });
}

export const MANAGED_LIVE_REPORT_INSTRUCTIONS = "The caller asked for an app-managed Markdown report in this chat. Put the complete report as Markdown in your final chat answer. OpenMausBot will save it and attach it after the turn. Do not use tools to write, attach or locate a destination file for this report. You may use authorized read-only tools for its content.";

export async function saveLiveMarkdown(scope: LiveReceiptScope, text: string): Promise<Extract<NonNullable<Message["attachments"]>[number], { kind: "file" }>> {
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
