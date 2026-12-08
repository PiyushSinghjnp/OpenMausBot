import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { FORK_UPDATE_URL, forkInstaller } from "../electron/fork-update-feed.mjs";
import { describeCandidate, selectUpstreamReleases } from "./fork-upstream-releases.mjs";
import { assertWindowsMetadata, findRollbackRelease, verifyRollback } from "./fork-windows-release.mjs";

const release = (id, tag_name, extra = {}) => ({ id, tag_name, draft: false, prerelease: false, published_at: "2026-12-08T00:00:00Z", ...extra });
const format = (writes, reads) => `export const DATA_FORMAT = { writes: ${writes}, reads: ${reads} } as const;`;
const readYaml = (path) => parse(readFileSync(new URL(path, import.meta.url), "utf8"));

describe("upstream release discovery", () => {
  it("finds every newer stable release in version order, ignores drafts and rejects untrusted notification markers", () => {
    const activeSince = Date.parse("2026-12-08T00:00:00Z");
    const releases = [release(6, "v0.1.210"), release(5, "v0.1.202"), release(4, "v0.1.201"), release(3, "v0.1.200"),
      release(2, "v0.1.199", { published_at: "2026-12-07T00:00:00Z" }), release(7, "v0.1.211", { draft: true }),
      release(8, "v0.1.212", { prerelease: true }), release(9, "v0.1.213; echo arbitrary")];
    const comments = [
      { user: { login: "someone" }, body: "<!-- fork-upstream-release:6 -->" },
      { user: { login: "github-actions[bot]" }, body: "<!-- fork-upstream-release:5 -->" },
    ];
    expect(selectUpstreamReleases(releases, comments, activeSince).map((entry) => entry.id)).toEqual([3, 4, 6]);
    expect(selectUpstreamReleases(releases, comments, activeSince, "v0.1.199").map((entry) => entry.id)).toEqual([2]);
    expect(() => selectUpstreamReleases(releases, comments, activeSince, "v0.1.211")).toThrow(/published stable/);
  });

  it("names branches using the release and both immutable parents", () => {
    expect(describeCandidate("v0.1.200", "a".repeat(40), "b".repeat(40))).toBe("fork-sync/v0.1.200-aaaaaaaaaaaa-bbbbbbbbbbbb");
    expect(() => describeCandidate("main", "a".repeat(40), "b".repeat(40))).toThrow(/identity/);
  });
});

describe("fork release qualification", () => {
  it("selects the highest published fork version and refuses overlapping drafts", () => {
    expect(findRollbackRelease([
      release(1, "v9.0.0"), release(2, "fork-v0.1.200"), release(3, "fork-v0.1.199"),
    ]).id).toBe(2);
    expect(() => findRollbackRelease([release(1, "fork-v0.1.200", { draft: true })])).toThrow(/existing fork draft/);
  });

  it("requires backward-readability against the actual preceding build and blocks downgrades", () => {
    expect(verifyRollback("0.1.200", format(2, 3), "0.1.199", format(2, 2), true).dataFormat).toEqual({ writes: 2, reads: 3 });
    expect(verifyRollback("0.1.200", format(3, 3), "0.1.199", format(2, 3), true).dataFormat).toEqual({ writes: 3, reads: 3 });
    expect(() => verifyRollback("0.1.200", format(3, 3), "0.1.199", format(2, 2), true)).toThrow(/rolling back/);
    expect(() => verifyRollback("0.1.198", format(2, 2), "0.1.199", format(2, 2), true)).toThrow(/advance/);
    expect(() => verifyRollback("0.1.199", format(2, 2), "0.1.199", format(2, 2), true)).toThrow(/advance/);
    expect(verifyRollback("0.1.199", format(2, 2), "0.1.199", format(2, 2), false).previous.version).toBe("0.1.199");
  });

  it("preserves installer identity and data and verifies the fork feed and metadata together", () => {
    const original = readYaml("../electron-builder.yml");
    const overlay = readYaml("../electron-builder.fork.yml");
    expect(original).toMatchObject({ appId: "com.openmausbot.app", productName: "OpenMausBot", nsis: { oneClick: true, perMachine: false } });
    expect(overlay.extends).toBe("./electron-builder.yml");
    expect(overlay).not.toHaveProperty("appId");
    expect(overlay).not.toHaveProperty("productName");
    expect(overlay.nsis.deleteAppDataOnUninstall).toBe(false);
    const version = "0.1.200";
    const path = forkInstaller(version);
    const sha512 = Buffer.alloc(64, 2).toString("base64");
    const manifest = { version, path, sha512, files: [{ url: path, sha512 }] };
    const [config] = overlay.win.publish;
    expect(() => assertWindowsMetadata(config, manifest, version)).not.toThrow();
    expect(() => assertWindowsMetadata({ ...config, url: FORK_UPDATE_URL.replace("PiyushSinghjnp", "milind-soni") }, manifest, version)).toThrow();
    expect(() => assertWindowsMetadata(config, { ...manifest, version: "0.1.198" }, version)).toThrow();
  });
});
