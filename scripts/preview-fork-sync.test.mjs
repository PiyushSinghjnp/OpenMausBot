import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./preview-fork-sync.mjs", import.meta.url));
let cwd;
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (file, value) => writeFileSync(join(cwd, file), `${value}\n`);
const commit = () => {
  git("add", "--all");
  git("-c", "user.name=Fork Sync Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture change");
};
const preview = (fork, upstream) => spawnSync(process.execPath, [script, fork, upstream], { cwd, encoding: "utf8" });

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "omb-fork-sync-"));
  git("init", "-b", "upstream");
  write("profiles.json", "Original upstream catalog");
  write("shared.ts", "original");
  commit();
  git("switch", "-c", "fork");
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe("fork merge preview", () => {
  it("allows independent catalog updates without changing the checkout", () => {
    write("fork-profiles.json", "Fork catalog");
    commit();
    const fork = git("rev-parse", "HEAD");
    git("switch", "upstream");
    write("profiles.json", "New upstream catalog");
    commit();
    git("switch", "fork");

    const result = preview("fork", "upstream");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("without conflicts");
    expect(git("rev-parse", "HEAD")).toBe(fork);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("reports overlapping source edits and preserves the current branch", () => {
    write("shared.ts", "fork change");
    commit();
    git("switch", "upstream");
    write("shared.ts", "upstream change");
    commit();
    git("switch", "fork");

    const result = preview("fork", "upstream");
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("shared.ts");
    expect(git("branch", "--show-current")).toBe("fork");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("distinguishes invalid refs from conflicts", () => {
    const result = preview("--help", "upstream");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Could not resolve");
  });
});
