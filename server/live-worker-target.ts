export interface LiveWorkerTarget {
  workerId: string;
  ordinal?: number;
  name?: string;
  title?: string;
  objective?: string;
}

export type LiveWorkerAction = "cancel" | "revise" | "pause" | "resume";

const actions: Record<LiveWorkerAction, RegExp> = {
  cancel: /^(?:cancel|stop|abort|radd|bandh?)\b|बंद करो|रोको|रद्द करो|\b(?:band karo|rok do|radd karo)\b/iu,
  revise: /^(?:revise|change|update|adjust)\b|^tell\b.+\bto\b|बदलो|बदल दो/iu,
  pause: /^(?:pause|hold)\b|रोक कर रखो/iu,
  resume: /^(?:resume|unpause)\b|फिर से शुरू करो/iu,
};

const subjectOf = (text: string) => text.split(/\s+(?:to|so that|with these instructions)\s+|[;]|[.!?]\s/u, 1)[0] ?? "";
const commandText = (text: string) => text.normalize("NFKC").trim()
  .replace(/^(?:(?:please|actually|okay|ok|achha|can you|could you|would you)\b[,\s]+)+/iu, "");

export function confirmsWorkerAction(text: string, action: LiveWorkerAction): boolean {
  const request = commandText(text);
  const command = action === "revise" ? subjectOf(request) : request;
  return actions[action].test(request) && !/\b(?:not|never|don['’]?t|mat|nahi|if|unless|after|when|later|tomorrow)\b|मत|नहीं/iu.test(command);
}

// Common spoken ordinals complement numeric selectors, which work for every worker number.
const spokenOrdinals = new Map([
  [1, ["first", "पहला", "पहले", "pehla", "pehle"]],
  [2, ["second", "दूसरा", "दूसरे", "dusra", "dusre", "doosre"]],
  [3, ["third", "तीसरा", "तीसरे", "teesra", "teesre"]],
]);
const normalized = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
const workerNouns = ["worker", "task", "teammate", "वर्कर", "टास्क"];
export const namesWorker = (text: string): boolean =>
  /\b(?:workers?|teammates?|(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th)) task|task (?:number )?\d+)\b/iu.test(text) ||
  /वर्कर|टीममेट/u.test(text);

/**
 * A mutation's selector comes from the caller. The proposed ID only cross-checks that selector.
 * Ordinals use the same conversation-wide numbering as the status response.
 */
export function resolveLiveWorker<T extends LiveWorkerTarget>(
  text: string, workers: readonly T[], proposedId?: string, action?: LiveWorkerAction,
): T | undefined {
  let subject = action === "revise" ? subjectOf(commandText(text)) : action ? commandText(text) : text;
  if (action) {
    subject = subject.replace(/^(?:cancel|stop|abort|radd|bandh?|revise|change|update|adjust|tell|pause|hold|resume|unpause)\b\s*/iu, "")
      .replace(/\s*(?:(?:ko|को)\s+)?(?:बंद करो|रोको|रद्द करो|बदलो|बदल दो|रोक कर रखो|फिर से शुरू करो|band karo|rok do|radd karo)[?.!]*\s*$/iu, "")
      .replace(/^(?:(?:the )?(?:instructions|brief) (?:for|of)|(?:the )?dispatch of)\s+/iu, "");
  }
  const phrase = normalized(subject).replace(/^(?:(?:just|only|the) )+/u, "").replace(/ (?:please|right now)$/u, "");
  const withoutNoun = new Set([phrase]);
  for (const noun of workerNouns) {
    if (phrase.startsWith(`${noun} `)) withoutNoun.add(phrase.slice(noun.length + 1).replace(/^number /u, ""));
    if (phrase.endsWith(` ${noun}`)) withoutNoun.add(phrase.slice(0, -(noun.length + 1)));
  }
  const selected = workers.filter((worker) => {
    const aliases = [worker.workerId, worker.name, worker.title, worker.objective].flatMap((label) => label ? [normalized(label)] : []);
    if (worker.ordinal === undefined) return [...withoutNoun].some((value) => aliases.includes(value));
    const ord = String(worker.ordinal);
    const compares = new Set([...aliases, ord, ...(spokenOrdinals.get(worker.ordinal) ?? [])]);
    return [...withoutNoun].some((value) => compares.has(value) || value.match(/^(\d+)(?:st|nd|rd|th)$/u)?.[1] === ord);
  });
  if (selected.length !== 1) return undefined;
  const worker = selected[0]!;
  return !proposedId || worker.workerId === proposedId ? worker : undefined;
}
