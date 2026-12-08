import { describe, expect, it, vi } from "vitest";
import { FORK_UPDATE_URL, configureForkWindowsUpdates, forkInstaller, isForkWindowsUpdate } from "./fork-update-feed.mjs";

const checksum = Buffer.alloc(64, 1).toString("base64");
const version = "0.2.18";
const name = forkInstaller(version);
const metadata = { version, path: name, sha512: checksum, files: [{ url: name, sha512: checksum }] };

describe("fork Windows update trust boundary", () => {
  it("pins the repository and preserves the updater's compatibility checks", () => {
    const updater = { setFeedURL: vi.fn(), isUpdateSupported: vi.fn((info) => !info.minimumSystemVersion) };
    configureForkWindowsUpdates(updater);
    expect(updater.setFeedURL).toHaveBeenCalledWith({ provider: "generic", url: FORK_UPDATE_URL, useMultipleRangeRequest: false });
    expect(updater).toMatchObject({ allowDowngrade: false, allowPrerelease: false, disableWebInstaller: true });
    expect(updater.isUpdateSupported(metadata)).toBe(true);
    expect(updater.isUpdateSupported({ ...metadata, minimumSystemVersion: "99.0.0" })).toBe(false);
  });

  it.each([
    { files: [{ url: "https://github.com/milind-soni/OpenMausBot/releases/latest/download/OpenMausBot-setup.exe", sha512: checksum }] },
    { files: [{ url: `../${name}`, sha512: checksum }] },
    { files: [{ url: `${name}?redirect=elsewhere`, sha512: checksum }] },
    { files: [{ url: `OpenMausBot-${version}-setup.exe`, sha512: checksum }] },
    { packages: { x64: { path: "other.exe" } } },
    { files: [metadata.files[0], { url: "other.exe", sha512: checksum }] },
    { version: "0.2.18-beta.1" },
    { sha512: "bad checksum" },
    { files: [{}] },
  ])("rejects unexpected metadata %j", (override) => {
    expect(isForkWindowsUpdate({ ...metadata, ...override })).toBe(false);
  });
});
