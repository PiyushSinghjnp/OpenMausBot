import { spawnSync } from "node:child_process";

const [fork, upstream, ...extra] = process.argv.slice(2);
if (!fork || !upstream || extra.length) {
  console.error("Usage: node scripts/preview-fork-sync.mjs <fork-ref> <upstream-ref>");
  process.exit(2);
}

function resolveCommit(ref) {
  const result = spawnSync("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { encoding: "utf8" });
  if (result.status !== 0) {
    console.error(`Could not resolve ${ref} to a commit. ${result.error?.message ?? result.stderr.trim()}`);
    process.exit(2);
  }
  return result.stdout.trim();
}

const forkCommit = resolveCommit(fork);
const upstreamCommit = resolveCommit(upstream);
const preview = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", forkCommit, upstreamCommit], { stdio: "inherit" });
if (preview.status === 0) console.log(`Git can merge ${upstreamCommit} into ${forkCommit} without conflicts.`);
else if (preview.status === 1) console.error("Git found merge conflicts. Review the paths above before syncing the fork.");
else console.error(`Git could not preview the merge. ${preview.error?.message ?? "See the Git error above."}`);
process.exitCode = preview.status === 0 ? 0 : preview.status === 1 ? 1 : 2;
