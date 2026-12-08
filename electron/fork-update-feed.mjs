export const FORK_REPOSITORY = "PiyushSinghjnp/OpenMausBot";
export const FORK_UPDATE_URL = `https://github.com/${FORK_REPOSITORY}/releases/latest/download/`;

export const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
export const forkInstaller = (version) => `OpenMausBot-Piyush-${version}-setup.exe`;

export function isForkWindowsUpdate(info) {
  if (typeof info?.version !== "string" || !stableVersion.test(info.version) || info.packages != null) return false;
  const installer = forkInstaller(info.version);
  const file = Array.isArray(info.files) && info.files.length === 1 ? info.files[0] : null;
  return info.path === installer && file?.url === installer && typeof file.sha512 === "string"
    && /^[A-Za-z0-9+/]{86}==$/.test(file.sha512) && info.sha512 === file.sha512;
}

export function configureForkWindowsUpdates(updater) {
  const supported = updater.isUpdateSupported;
  updater.setFeedURL({ provider: "generic", url: FORK_UPDATE_URL, useMultipleRangeRequest: false });
  updater.allowDowngrade = false;
  updater.allowPrerelease = false;
  updater.disableWebInstaller = true;
  updater.isUpdateSupported = (info) => isForkWindowsUpdate(info) && (supported?.call(updater, info) ?? true);
}
