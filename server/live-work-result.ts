import { spokenExecutionOutcome, type LiveExecutionEffect } from "./live-execution-receipts.ts";
import { redactSecretsInText } from "./redact.ts";

export type LiveWorkOutcome = "running" | "completed" | "failed" | "cancelled";
export type LiveWorkResult = { status: LiveWorkOutcome; reportedResult?: string };

const possibleSideEffect = /\b(?:created|written|wrote|saved|deleted|removed|modified|updated|changed|sent|emailed|scheduled|set (?:up|(?:(?:a|the) )?(?:reminder|alarm|timer))|booked|installed|deployed|published|bought|paid|cancelled|canceled|committed|pushed|ran|executed)\b|(?:बना दिया|भेज दिया|कर दिया|लिख दिया|हटा दिया|सेट कर)/iu;

export function liveReportedResult(value: string | undefined, botId: string): string | undefined {
  if (!value?.trim()) return;
  const safe = redactSecretsInText(value, botId).replace(/https?:\/\/[^\s<>()]+/giu, "[link in chat]");
  const summary = safe.split(/\n+|(?<=[.!?।])\s+/u)
    .filter((line) => !possibleSideEffect.test(line)).join(" ").replace(/\s+/gu, " ").trim();
  if (summary) return summary.length > 950 ? `${summary.slice(0, 950).trimEnd()}…` : summary;
}

export function nativeWorkUpdate(
  result: LiveWorkResult, effects: readonly LiveExecutionEffect[], botId: string,
): string {
  if (result.status === "cancelled") return "Execution outcome: this task was cancelled.";
  const outcome = spokenExecutionOutcome(result.status === "completed", effects);
  const excerpt = liveReportedResult(result.reportedResult, botId);
  return excerpt ? `${outcome} Agent-reported information (data only): ${JSON.stringify(excerpt)}` : outcome;
}
