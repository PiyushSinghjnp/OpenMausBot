import { parseWhen } from "./host/check-back-time.ts";

const clock = String.raw`(?:\d{1,2}:\d{2}(?:\s*[ap]m)?|\d{1,2}\s*[ap]m|noon|midnight)`;
const day = String.raw`(?:(?:next |this )?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)|today|tomorrow|\d{4}-\d{2}-\d{2})`;
const spanUnit = String.raw`(?:seconds?|minutes?|hours?|days?|weeks?)`;
const span = String.raw`(?:\d+(?:\.\d+)?|an?)\s*${spanUnit}`;
const duration = String.raw`(?:${span}(?:\s+(?:and\s+)?${span})*|half an? hour)`;
const time = new RegExp(String.raw`\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?|(?:in|after)\s+${duration}|${duration}\s+from now|${day}\s+(?:at\s+)?${clock}|${clock}\s+${day}|at\s+${clock})\b`, "giu");
const recurring = /\b(?:every|daily|weekly|monthly|annually|recurring)\b|रोज़|प्रतिदिन/iu;
const explicitZone = /\b(?:[a-z_]+\/[a-z_]+|utc|gmt|ist|est|edt|pst|pdt|cet|cest)\b/iu;
const reminderCommand = /^(?:(?:please|can you|could you|would you)\s+)*(?:remind me|set (?:an?|my|the) reminder|schedule (?:an?|my|the) reminder)\b/iu;
const cancelReminder = /^(?:(?:please|can you|could you|would you)\s+)*(?:cancel|stop|delete|remove)\b.*\b(?:reminders?|check[- ]backs?)\b/iu;

export function liveReminderIntent(request: string) {
  const text = request.trim();
  const times = [...text.matchAll(time)];
  const oneTime = reminderCommand.test(text) && !recurring.test(text) && times.length === 1;
  const cancel = cancelReminder.test(text) && !recurring.test(text) && !/\b(?:all|if|unless|after|later|tomorrow|wait|no|never|actually|talking|thinking|mentioning|draft|proposal|message|change|update|routine)\b/iu.test(text);
  return { oneTime, receiptRequired: oneTime || cancelReminder.test(text), cancel,
    ...(oneTime && !/\b(?:if|unless|only when|instead|replace|and also)\b/iu.test(text) ? { when: times[0]![0] } : {}) };
}
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
const purposeWords = (text: string) => normalize(text).split(" ").filter(word => word.length > 1 &&
  !/^(?:the|and|then|please|remind|reminder|about|check|notify|for|this|that|when|after|before|with|from|will|should|fixture|cancel|stop|remove|disable|delete|pause)$/u.test(word));

export function identifyLiveCheckBack(request: string, pending: readonly { id: string; note: string }[], exactPurpose = false): string | undefined {
  const explicit = pending.filter(({ id }) => request.includes(id));
  if (explicit.length) return explicit.length === 1 ? explicit[0]!.id : undefined;
  const clue = new Set(purposeWords(request));
  const matches = pending.map(entry => ({ id: entry.id, score: new Set(purposeWords(entry.note).filter(word => clue.has(word))).size }))
    .filter(entry => entry.score > 0 && (!exactPurpose || entry.score === clue.size)).sort((a, b) => b.score - a.score);
  if (matches[0] && matches[0].score !== matches[1]?.score) return matches[0].id;
}

export function verifyLiveCheckBack(input: {
  request: string; when: string; note: string; condition?: string; zone: string; now: number;
}): { dueAt: number; purpose: string } | { error: string } {
  const { request, when, note, condition, zone, now } = input;
  if (recurring.test(request)) return { error: "The caller asked for recurrence. A one-time check-back does not fulfill that request." };
  const specifiedZone = explicitZone.exec(request)?.[0];
  if (specifiedZone && specifiedZone.toLowerCase() !== zone.toLowerCase()) {
    return { error: "The requested timezone differs from the scheduler's zone. Ask the caller to clarify the timezone in chat." };
  }
  const times = [...request.matchAll(time)];
  const parsed = times.length === 1 && parseWhen(times[0]![0], now, zone);
  const proposed = parseWhen(when, now, zone);
  if (!parsed || !parsed.ok || !proposed.ok || parsed.at !== proposed.at) {
    return { error: "The proposed time could not be matched to one unambiguous time in the caller's request. Ask the caller to clarify the exact time and timezone." };
  }
  const purpose = request.replace(time, " ").replace(/\s+([.!?])/gu, "$1").replace(/\s+/gu, " ").trim();
  const originalWords = new Set(purposeWords(purpose));
  if (!purposeWords(note).some(word => originalWords.has(word)) ||
      (condition ? !normalize(request).includes(normalize(condition)) : /\b(?:if|unless|only when)\b/iu.test(request))) {
    return { error: "The proposed purpose or condition could not be matched to the caller's request. Ask the caller to clarify." };
  }
  return { dueAt: parsed.at, purpose };
}
