import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import type { LiveReceiptScope } from "./live-execution-receipts.ts";

const MAX_RECORDED_WORKERS = 8_192;
const workerIds = z.array(z.string().min(1).max(200)).max(MAX_RECORDED_WORKERS);

export function createLiveWorkerReferences(dataDir: string) {
  const root = join(dataDir, "live-worker-references");
  return (scope: Omit<LiveReceiptScope, "requestId">, visible: readonly string[]): Map<string, number> => {
    if (!visible.length) return new Map();
    const key = createHash("sha256").update(JSON.stringify([scope.user, scope.botId, scope.threadId])).digest("hex");
    const path = join(root, `${key}.json`);
    let ids: string[];
    try {
      ids = workerIds.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return new Map();
      ids = [];
    }
    const ordinals = new Map(ids.map((id, index) => [id, index + 1]));
    if (ordinals.size !== ids.length) return new Map();
    const count = ids.length;
    for (const id of visible) {
      if (ids.length >= MAX_RECORDED_WORKERS) break;
      if (!ordinals.has(id) && id && id.length <= 200) {
        ids.push(id);
        ordinals.set(id, ids.length);
      }
    }
    if (ids.length !== count) {
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        writeFileAtomic(path, JSON.stringify(ids), { mode: 0o600 });
      } catch {
        for (const id of ids.slice(count)) ordinals.delete(id);
      }
    }
    return ordinals;
  };
}
