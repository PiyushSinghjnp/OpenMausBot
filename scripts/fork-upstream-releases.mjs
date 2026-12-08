import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { FORK_REPOSITORY, stableVersion } from "../electron/fork-update-feed.mjs";

export const UPSTREAM = "milind-soni/OpenMausBot";
export const upstreamGit = `https://github.com/${UPSTREAM}.git`;
export const commitSha = /^[a-f0-9]{40}$/;
const marker = (id) => `<!-- fork-upstream-release:${id} -->`;

export function compareVersions(left, right) {
  if (!stableVersion.test(left) || !stableVersion.test(right)) throw new Error("Expected numeric stable versions");
  const rightParts = right.split(".").map(BigInt);
  for (const [index, part] of left.split(".").map(BigInt).entries()) {
    if (part !== rightParts[index]) return part > rightParts[index] ? 1 : -1;
  }
  return 0;
}

export function selectUpstreamReleases(releases, comments, activeSince, requestedTag = "") {
  const seen = new Set(comments.filter((comment) => comment.user?.login === "github-actions[bot]")
    .map((comment) => /^<!-- fork-upstream-release:(\d+) -->$/m.exec(comment.body)?.[1]));
  const eligible = releases.filter((release) => Number.isSafeInteger(release.id) && Number.isFinite(Date.parse(release.published_at))
    && !release.draft && !release.prerelease && typeof release.tag_name === "string"
    && release.tag_name.startsWith("v") && stableVersion.test(release.tag_name.slice(1)));
  if (requestedTag) {
    const release = eligible.find((item) => item.tag_name === requestedTag);
    if (!release) throw new Error("The requested tag is not a published stable upstream release");
    return [release];
  }
  return eligible.filter(({ id, published_at }) => !seen.has(String(id)) && Date.parse(published_at) >= activeSince)
    .sort((a, b) => compareVersions(a.tag_name.slice(1), b.tag_name.slice(1)));
}

function apiPages(path) {
  return JSON.parse(execFileSync("gh", ["api", "--paginate", "--slurp", path], { encoding: "utf8" })).flat();
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

export function describeCandidate(tag, base, upstream) {
  if (!(tag === "upstream-main" || /^v\d+\.\d+\.\d+$/.test(tag)) || !commitSha.test(base) || !commitSha.test(upstream)) {
    throw new Error("Invalid integration identity");
  }
  return `fork-sync/${tag}-${base.slice(0, 12)}-${upstream.slice(0, 12)}`;
}

function pinCandidate(tag, ref, id) {
  const objects = new Map(git("ls-remote", "--exit-code", upstreamGit, ref, `${ref}^{}`).split("\n").map((line) => line.split("\t").reverse()));
  const sha = objects.get(`${ref}^{}`) ?? objects.get(ref);
  if (!commitSha.test(sha ?? "")) throw new Error(`Cannot resolve the upstream tag ${tag}`);
  const base = process.env.GITHUB_SHA;
  return { tag, ref, sha, id, branch: describeCandidate(tag, base, sha) };
}

function writeOutputs(updates) {
  appendFileSync(process.env.GITHUB_OUTPUT, `updates=${JSON.stringify(updates)}\n`);
  for (const update of updates) console.log(`${update.tag} at ${update.sha}, ${update.branch}`);
  if (!updates.length) console.log("No new stable upstream releases.");
}

function discover() {
  const requested = process.env.UPSTREAM_TAG;
  const scheduled = process.env.GITHUB_EVENT_NAME === "schedule";
  if (!scheduled && process.env.UPSTREAM_HEAD === "true") {
    if (requested) throw new Error("Select the upstream branch or a release tag");
    writeOutputs([pinCandidate("upstream-main", "refs/heads/main")]);
    return;
  }
  const releases = apiPages(`repos/${UPSTREAM}/releases?per_page=100`);
  const comments = scheduled ? apiPages(`repos/${FORK_REPOSITORY}/comments?per_page=100`) : [];
  const activeSince = scheduled ? Date.parse(git("log", "--diff-filter=A", "-1", "--format=%cI", "--", "scripts/fork-upstream-releases.mjs")) : 0;
  if (!Number.isFinite(activeSince)) throw new Error("Cannot locate the upstream watcher's introduction in Git history");
  const chosen = selectUpstreamReleases(releases, comments, activeSince, requested);
  writeOutputs((scheduled ? chosen.slice(0, 32) : chosen.slice(-1))
    .map(({ tag_name, id }) => pinCandidate(tag_name, `refs/tags/${tag_name}`, id)));
}

function notify() {
  const { GITHUB_SHA: commit, GITHUB_RUN_ID: run, UPSTREAM_TAG: tag, UPSTREAM_RELEASE_ID: id } = process.env;
  if (!commitSha.test(commit ?? "") || !/^\d+$/.test(run ?? "") || !/^v\d+\.\d+\.\d+$/.test(tag ?? "") || !/^\d+$/.test(id ?? "")) {
    throw new Error("Invalid notification identity");
  }
  if (apiPages(`repos/${FORK_REPOSITORY}/comments?per_page=100`).some((comment) =>
    comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(`${marker(id)}\n`))) return;
  const body = `${marker(id)}\n@PiyushSinghjnp upstream published [${tag}](https://github.com/${UPSTREAM}/releases/tag/${tag}).\n\n[Follow the isolated sync preview](https://github.com/${FORK_REPOSITORY}/actions/runs/${run}). Main and the desktop release feed require separate approval.`;
  execFileSync("gh", ["api", "--method", "POST", `repos/${FORK_REPOSITORY}/commits/${commit}/comments`, "-f", `body=${body}`], { stdio: "inherit" });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.env.GITHUB_REPOSITORY !== FORK_REPOSITORY) throw new Error("Expected the personal fork");
  if (process.argv[2] === "notify" && process.env.GITHUB_REF !== "refs/heads/main") {
    throw new Error("Notifications require the fork's main branch");
  }
  if (process.argv[2] === "discover") discover();
  else if (process.argv[2] === "notify") notify();
  else throw new Error("Expected discover or notify");
}
