import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { resolveAcpClientPath } from "./drivers/acp/client-path.ts";

const CHANGE = /\b(?:create|write|edit|save|modify|delete|remove|move|rename|copy|overwrite|replace|patch|update|generate|put|make)\b/iu;
const EXPLICIT_FILE = /\b(?:files?|folders?|directory|directories|workspace|path|documents?|spreadsheets?|pdf)\b|[\\/]/iu;
const FILENAME = /\.[\w-]{1,12}\b/u;
const SAVED_MEMORY = /\b(?:my|the)\s+(?:saved\s+)?(?:[\p{L}\p{N}-]+\s+){0,8}(?:preferences?|memor(?:y|ies))\b/iu;
const ABSOLUTE_PATH = /["'`]((?:[a-z]:[\\/]|\/)[^"'`\r\n]+)["'`]|(?:^|\s)((?:[a-z]:[\\/]|\/(?!\/))[^\s"'`<>|,;]+)/giu;

export function spokenPaths(text: string): string[] {
  return [...new Set([...text.matchAll(ABSOLUTE_PATH)].map((match) => match[1] ?? match[2]!.replace(/[.!?]+$/, "")))];
}

export async function canonicalVoicePath(path: string, workspace: string): Promise<string> {
  if (!isAbsolute(path) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path) || /[<>|?*]/.test(path) ||
      Array.from(path).some((character) => character.charCodeAt(0) < 32)) throw new Error("Expected an exact workspace path.");
  if (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(":") ||
      path.split(/[\\/]/).some((piece) => /[. ]$/.test(piece) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(piece)))) {
    throw new Error("Expected an ordinary Windows file path.");
  }
  if (!relative(workspace, path) || (await lstat(workspace)).isSymbolicLink()) throw new Error("Expected a file in a real workspace directory.");
  const requested = resolve(path);
  const canonical = await resolveAcpClientPath(requested, workspace);
  const rel = relative(requested, canonical);
  if (rel || !(await lstat(dirname(canonical))).isDirectory()) throw new Error("The destination must have an existing, unredirected folder.");
  const info = await lstat(canonical).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("The destination must be a regular file with one link.");
  return canonical;
}

export async function voiceDestinationRefusal(text: string, workspace: string, allowLocalDevice: boolean): Promise<string | null> {
  const paths = spokenPaths(text);
  const verb = CHANGE.exec(text);
  const destination = verb ? text.slice(verb.index + verb[0].length) : "";
  const filenameCandidate = SAVED_MEMORY.test(text) ? destination.replace(/(?<=[\p{Ll}\p{N}])\.(?=\p{Lu}[\p{Ll}]+\s)/gu, ". ") : destination;
  if (!paths.length && !EXPLICIT_FILE.test(destination) && !FILENAME.test(filenameCandidate)) return null;
  if (allowLocalDevice && paths.length && !text.includes("\\\\")) {
    try {
      await Promise.all(paths.map((path) => canonicalVoicePath(path, workspace)));
      return null;
    } catch { /* ambiguous, missing or out of scope */ }
  }
  return "The call could not verify the exact authorized file destination on this computer. Ask the caller to type the request and full destination in the existing chat. No work was started.";
}

export async function authorizeVoiceWrite(requested: unknown, workspace: string, targets: readonly string[]): Promise<string> {
  if (typeof requested !== "string") throw new Error("An exact file destination is required.");
  const path = await canonicalVoicePath(isAbsolute(requested) ? requested : `${workspace}${sep}${requested}`, workspace);
  for (const target of targets) {
    const allowed = await canonicalVoicePath(target, workspace).catch(() => null);
    if (allowed && relative(path, allowed) === "") return path;
  }
  throw new Error("This path was not authorized by the caller. Ask them to type the exact file request in chat.");
}
