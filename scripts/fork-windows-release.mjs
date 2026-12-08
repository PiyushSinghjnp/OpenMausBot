import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync, writeFileSync, mkdirSync, copyFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FORK_REPOSITORY, FORK_UPDATE_URL, forkInstaller, isForkWindowsUpdate, stableVersion } from "../electron/fork-update-feed.mjs";
import { declaredDataFormat, dataFormatStepProblem } from "./record-data-format.mjs";
import { commitSha, compareVersions } from "./fork-upstream-releases.mjs";

const STABLE_FORK_TAG = /^fork-v(\d+\.\d+\.\d+)$/;
const FORMAT_SOURCE = "server/data-format.ts";
const ARTIFACTS = join("release", "fork-release");
const MANIFEST = "fork-release.json";
const safeTag = (version) => `fork-v${version}`;
const releaseFiles = (version) => [forkInstaller(version), `${forkInstaller(version)}.blockmap`, "latest.yml"];
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" });
const atCommit = (commit, path) => git("show", `${commit}:${path}`);

export function findRollbackRelease(releases) {
  assert(!releases.some((entry) => entry.draft && STABLE_FORK_TAG.test(entry.tag_name)), "Review the existing fork draft before preparing another");
  return releases.filter((entry) => !entry.draft && !entry.prerelease && STABLE_FORK_TAG.test(entry.tag_name))
    .sort((a, b) => compareVersions(b.tag_name.slice(6), a.tag_name.slice(6)))[0];
}

export function verifyRollback(version, source, baselineVersion, baselineSource, hasPublishedRelease) {
  const comparison = compareVersions(version, baselineVersion);
  assert(comparison > 0 || (!hasPublishedRelease && comparison === 0), "The release version must advance beyond the last published fork version");
  const previous = { version: baselineVersion, ...declaredDataFormat(baselineSource) };
  const next = declaredDataFormat(source);
  const problem = dataFormatStepProblem(next, previous);
  assert(!problem, problem);
  return { dataFormat: next, previous };
}

export function assertWindowsMetadata(config, manifest, version) {
  assert.equal(config.provider, "generic");
  assert.equal(config.url, FORK_UPDATE_URL);
  assert.equal(config.useMultipleRangeRequest, false);
  assert.equal(manifest.version, version);
  assert(isForkWindowsUpdate(manifest), "Update metadata does not identify a single full fork installer");
}

async function digest(file, algorithm, encoding) {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

function assertOwnerDispatch() {
  assert.equal(process.env.GITHUB_REPOSITORY, FORK_REPOSITORY);
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(process.env.GITHUB_ACTOR, FORK_REPOSITORY.split("/")[0]);
  assert.equal(process.env.GITHUB_TRIGGERING_ACTOR, process.env.GITHUB_ACTOR);
  const source = process.env.RELEASE_COMMIT;
  assert(commitSha.test(source ?? ""), "Provide the full reviewed commit SHA");
  assert.equal(source, process.env.GITHUB_SHA, "Dispatch must select the reviewed main commit");
  assert.equal(source, git("rev-parse", "HEAD"));
  const current = JSON.parse(gh("api", `repos/${FORK_REPOSITORY}/git/ref/heads/main`)).object.sha;
  assert.equal(source, current, "Main changed. Review and dispatch again for the new commit");
  return source;
}

function plan(source) {
  const runs = JSON.parse(gh("api", `repos/${FORK_REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&head_sha=${source}&status=success`)).workflow_runs;
  const run = runs.find((item) => item.head_sha === source && item.conclusion === "success"
    && ["push", "schedule", "workflow_dispatch"].includes(item.event));
  assert(run, "The exact main commit needs a successful CI run before a fork release");
  const { version } = JSON.parse(atCommit(source, "package.json"));
  assert(stableVersion.test(version), "A fork installer requires a stable version");
  const releases = JSON.parse(gh("api", "--paginate", "--slurp", `repos/${FORK_REPOSITORY}/releases?per_page=100`)).flat();
  const previousRelease = findRollbackRelease(releases);
  let rollback = process.env.ROLLBACK_COMMIT;
  if (previousRelease) {
    rollback = git("rev-parse", "--verify", `refs/tags/${previousRelease.tag_name}^{commit}`);
  }
  assert(commitSha.test(rollback ?? ""), "Specify the full commit SHA of the build you are migrating from for the first fork release");
  assert.notEqual(rollback, source, "The rollback baseline must identify a previous build");
  git("merge-base", "--is-ancestor", rollback, source);
  const { version: baselineVersion } = JSON.parse(atCommit(rollback, "package.json"));
  if (previousRelease) assert.equal(previousRelease.tag_name, safeTag(baselineVersion));
  const formats = verifyRollback(version, atCommit(source, FORMAT_SOURCE), baselineVersion, atCommit(rollback, FORMAT_SOURCE), !!previousRelease);
  return { version, commit: source, rollbackCommit: rollback, ciRunId: run.id, ...formats };
}

async function collectInstaller(receipt) {
  const { parse } = await import("yaml");
  const config = parse(readFileSync("release/win-unpacked/resources/app-update.yml", "utf8"));
  const metadata = parse(readFileSync("release/latest.yml", "utf8"));
  assertWindowsMetadata(config, metadata, receipt.version);
  assert.equal(await digest(join("release", forkInstaller(receipt.version)), "sha512", "base64"), metadata.sha512);
  mkdirSync(ARTIFACTS);
  const assets = {};
  for (const name of releaseFiles(receipt.version)) {
    const file = join(ARTIFACTS, name);
    copyFileSync(join("release", name), file);
    assert(statSync(file).size > 0, `Empty asset ${name}`);
    assets[name] = await digest(file, "sha256", "hex");
  }
  writeFileSync(join(ARTIFACTS, MANIFEST), `${JSON.stringify({ ...receipt, assets }, null, 2)}\n`);
}

async function draftRelease(expected) {
  const { version } = expected;
  const recorded = JSON.parse(readFileSync(join(ARTIFACTS, MANIFEST), "utf8"));
  const { assets, ...receipt } = recorded;
  assert.deepEqual(receipt, expected);
  const files = releaseFiles(version);
  for (const name of files) {
    assert.equal(await digest(join(ARTIFACTS, name), "sha256", "hex"), assets[name], `Artifact changed: ${name}`);
  }
  const tag = safeTag(version);
  assert.equal(git("ls-remote", "--tags", `https://github.com/${FORK_REPOSITORY}.git`, `refs/tags/${tag}`), "", "The release tag already exists");
  const notes = `Verified Windows x64 fork build of ${expected.commit}. CI run ${expected.ciRunId}.\n\nRollback baseline: ${expected.rollbackCommit} (${expected.previous.version}). Keep the prior fork installer and a closed-app backup of your application and workspace profiles.\n\nKeep this as a draft until you have reviewed the build and release assets. Publishing as Latest enables updates.`;
  console.log(gh("release", "create", tag, "--repo", FORK_REPOSITORY, "--draft", "--target", expected.commit,
    "--title", `OpenMausBot Piyush fork ${version}`, "--notes", notes, ...[...files, MANIFEST].map((name) => join(ARTIFACTS, name))));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === "collect") {
    const receipt = JSON.parse(process.env.FORK_RELEASE_PLAN);
    assert.equal(git("rev-parse", "HEAD"), receipt.commit);
    await collectInstaller(receipt);
  } else {
    const receipt = plan(assertOwnerDispatch());
    if (process.argv[2] === "plan") appendFileSync(process.env.GITHUB_OUTPUT, `plan=${JSON.stringify(receipt)}\n`);
    else if (process.argv[2] === "draft") {
      const { ciRunId } = JSON.parse(process.env.FORK_RELEASE_PLAN);
      await draftRelease({ ...receipt, ciRunId });
    } else throw new Error("Expected plan, collect or draft");
  }
}
