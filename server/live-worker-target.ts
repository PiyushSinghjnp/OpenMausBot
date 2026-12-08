export interface LiveWorkerTarget {
  workerId: string;
  ordinal?: number;
  name?: string;
  title?: string;
  objective?: string;
  role?: string;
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
const cardinalUnits = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const cardinalTens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const preserveOthers = /(?:[.!;]\s*|(?:,\s*|\s+and\s+))(?:keep\s+(.+?)\s+(?:running|unchanged)|leave\s+(.+?)\s+(?:running|alone|unchanged))[.!]?\s*$/iu;

function spokenCardinal(phrase: string): number | undefined {
  const unit = cardinalUnits.indexOf(phrase);
  if (unit > 0) return unit;
  const [tens, ones, extra] = phrase.split(" ", 3);
  const multiple = cardinalTens.indexOf(tens);
  const remainder = ones ? cardinalUnits.indexOf(ones) : 0;
  if (!extra && multiple >= 2 && remainder >= 0 && remainder <= 9 && (!ones || remainder > 0)) return multiple * 10 + remainder;
}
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
  const protection = action && action !== "revise" ? preserveOthers.exec(subject) : null;
  if (protection) subject = subject.slice(0, protection.index);
  if (action) {
    subject = subject.replace(/^(?:cancel|stop|abort|radd|bandh?|revise|change|update|adjust|tell|pause|hold|resume|unpause)\b\s*/iu, "")
      .replace(/\s*(?:(?:ko|को)\s+)?(?:बंद करो|रोको|रद्द करो|बदलो|बदल दो|रोक कर रखो|फिर से शुरू करो|band karo|rok do|radd karo)[?.!]*\s*$/iu, "")
      .replace(/^(?:(?:the )?(?:instructions|brief) (?:for|of)|(?:the )?dispatch of)\s+/iu, "");
  }
  const phrase = normalized(subject).replace(/^(?:(?:just|only|the) )+/u, "").replace(/(?: (?:just|only|please|right now))+$/u, "");
  const selected = exactWorkers(phrase, workers);
  if (selected.length > 1) return undefined;
  const descriptive = !action && !proposedId && !selected.length ? matchWorkerDescription(phrase, workers) : [];
  const worker = selected[0] ?? (descriptive.length === 1 ? descriptive[0] : undefined);
  if (!worker || (proposedId && worker.workerId !== proposedId)) return undefined;
  if (protection) {
    const scope = normalized(protection[1] ?? protection[2]).replace(/^the /u, "");
    if (!/^(?:(?:all )?(?:other|unrelated) (?:workers?|tasks?|teammates?|work)|everyone else)$/u.test(scope)) {
      const protectedWorkers = exactWorkers(scope, workers);
      if (protectedWorkers.length !== 1 || protectedWorkers[0] === worker) return undefined;
    }
  }
  return worker;
}

function exactWorkers<T extends LiveWorkerTarget>(phrase: string, workers: readonly T[]): T[] {
  const withoutNoun = new Set([phrase]);
  for (const noun of workerNouns) {
    if (phrase.startsWith(`${noun} `)) withoutNoun.add(phrase.slice(noun.length + 1).replace(/^number /u, ""));
    if (phrase.endsWith(` ${noun}`)) withoutNoun.add(phrase.slice(0, -(noun.length + 1)));
  }
  return workers.filter((worker) => {
    const aliases = [worker.workerId, worker.name, worker.title, worker.objective, worker.role].flatMap((label) => label ? [normalized(label)] : []);
    if (worker.ordinal === undefined) return [...withoutNoun].some((value) => aliases.includes(value));
    const ord = String(worker.ordinal);
    const compares = new Set([...aliases, ord, ...(spokenOrdinals.get(worker.ordinal) ?? [])]);
    return [...withoutNoun].some((value) => compares.has(value) || value.match(/^(\d+)(?:st|nd|rd|th)$/u)?.[1] === ord || spokenCardinal(value) === worker.ordinal);
  });
}

const descriptiveWords = (label: string) => new Set(normalized(label).split(" ")
  .filter(word => word.length >= 3 || /^\d+$/u.test(word))
  .filter(word => !/^(?:the|that|worker|workers|task|did|who|what|for|and|had|was|with|from|status|about|find|result|tell|look)$/u.test(word)));

export function liveWorkerReadMatches<T extends LiveWorkerTarget>(reference: string, workers: readonly T[]): T[] {
  const phrase = normalized(reference).replace(/^the /u, "");
  if (!phrase) return [];
  const exact = exactWorkers(phrase, workers);
  if (exact.length) return exact;
  const numbers = new Set(workerNouns.flatMap(noun => [...phrase.matchAll(new RegExp(`(?:^| )${noun} (?:number )?(\\d+)(?= |$)`, "gu"))]
    .map(([, number]) => Number(number))));
  const within = (label: string) => ` ${phrase} `.includes(` ${normalized(label)} `);
  const identities = workers.filter(worker => [worker.workerId, worker.name, worker.title, worker.role]
    .some(label => label && normalized(label) && within(label)));
  if (numbers.size) return (identities.length ? identities : workers)
    .filter(worker => worker.ordinal !== undefined && numbers.has(worker.ordinal));
  if (identities.length) return identities;
  return matchWorkerDescription(phrase, workers);
}

function matchWorkerDescription<T extends LiveWorkerTarget>(phrase: string, workers: readonly T[]): T[] {
  const query = descriptiveWords(phrase);
  const numbers = [...query].filter(word => /^\d+$/u.test(word));
  const matches = workers.flatMap(worker => {
    const labels = [worker.title, worker.objective, worker.role, worker.name].filter((label): label is string => Boolean(label));
    const words = descriptiveWords(labels.join(" "));
    if (numbers.some(number => !words.has(number))) return [];
    const overlap = [...query].filter(word => words.has(word)).length;
    return overlap >= 2 ? [{ worker, overlap }] : [];
  });
  const best = matches.reduce((score, match) => Math.max(score, match.overlap), 0);
  return matches.filter(match => match.overlap === best).map(({ worker }) => worker);
}
