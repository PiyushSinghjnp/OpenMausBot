# Updating the personal OpenMausBot fork

## Upstream preview and notification

**Fork sync preview** checks stable, published releases of `milind-soni/OpenMausBot` every six hours. GitHub runs schedules from the default branch, so enable the workflow on `PiyushSinghjnp/OpenMausBot` after this change lands on `main`. GitHub may delay scheduled runs or disable them on an inactive public repository. [GitHub scheduled workflow behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

For each new release, the workflow mentions `@PiyushSinghjnp` in a commit comment on the fork and links to the preview run. The release ID prevents repeat mentions. Check GitHub notification preferences for mentions. To test again, run **Fork sync preview** manually and optionally enter a published release tag. You can also select unreleased upstream `main` for a local preview artifact. Manual previews leave commit comments alone.

The preview pins the upstream tag's commit, compares it with the exact fork SHA, and creates a two-parent candidate only when the merge is clean. It checks both parents before running lint, TypeScript, the renderer and packaged-server build, and targeted Gemini Live, worker, memory, narration, security, and phone web regressions on Windows and Linux. Candidate steps run on hosted runners with read-only repository permissions and without release credentials. A conflict report identifies the paths for manual review.

The `fork-preview-<tag>` artifact holds `merge.txt` and, for a clean merge, `candidate.bundle`. The workflow tries to create a new `fork-sync/…` branch on the fork when the candidate leaves its workflows alone. If workflows changed or GitHub rejects the push, the tested commit remains in the bundle. Fetch it locally with `git fetch ./candidate.bundle refs/heads/<branch-from-run-summary>` and inspect `FETCH_HEAD`. A published preview branch can still fail validation. Review the preview result and fork-specific changes before opening or merging a pull request. The preview automation never writes to `main`.

## Prepare a Windows release

1. Review and merge a passing update into the fork. Review CI and the data-format check on the resulting `main` commit. Run **CI** manually on `main` if a complete run is needed.
2. As the repository owner, run **Prepare fork Windows release** from `main`. Enter the full reviewed commit SHA. For the first fork release, also enter the commit SHA of the installed build you would roll back to. Later runs resolve the highest published `fork-v…` release and check its data format directly from its tagged source.
3. The workflow checks CI at the exact SHA, the old and new data formats, and that `main` still points to that SHA. It creates a Windows x64 NSIS installer, tests the packaged server and browser, and verifies the feed and installer checksums. The write-enabled job creates an unpublished draft on the personal fork and records the installer hashes and rollback baseline. No `RELEASES_PAT` is needed.
4. Review the draft and save a copy of the previous fork installer. Verify the installer on a disposable Windows profile before publishing. Publishing the draft **as Latest** makes its `latest.yml` visible to the installed fork. Keep one release draft at a time and publish in version order. The existing update preference still controls background installation.

Use the fork-branded `OpenMausBot-Piyush-<version>-setup.exe` checked by this workflow. The Windows updater pins the fork's HTTPS Releases feed and accepts only its versioned full NSIS installer with matching SHA-512 metadata. It rejects prereleases, older versions, cross-repository URLs, and upstream installer names. The release currently uses GitHub account and repository access, HTTPS and artifact hashes as its trust chain. There is no fork Authenticode signing certificate configured. This pipeline produces Windows x64 releases. The upstream macOS, Linux and standalone server release machinery is separate.

## First migration and rollback

- An already-installed build can still use the feed it shipped with. Turn off automatic updates in that build, quit OpenMausBot completely, and run the verified fork installer in place under the same Windows account. The first fork installer can use the same version as the current installation. Later automatic upgrades require a higher version. Avoid installing official packages over the fork manually.
- Before any update, quit the app and save a private copy of `%APPDATA%\OpenMausBot`, `%USERPROFILE%\.openmausbot`, and any additional local environment or custom `OMB_DATA_DIR` you use. Include the complete directories so SQLite sidecars, credentials, and pairing state stay with their matching workspace. Windows-encrypted credentials may only be recoverable on the same Windows account and computer. Keep backups local and private.
- The installer keeps the existing application identity, per-user installation and profile paths. It leaves application data in place. A release is blocked if the rollback build cannot read the new workspace data format. This check covers the declared format contract. A closed-app backup still provides recovery from migration bugs or older software outside that contract.
- For a manual rollback, turn off automatic updates, quit the app, and reinstall the saved fork build. If restoring a backup, hold onto a separate copy of the newer data first and restore the complete matching profile and workspace snapshots together. Changes made after the backup will be absent from the restored copy. Automatic downgrade is disabled.

## iPhone web app

If the iPhone web app uses the Windows desktop's reachable HTTPS workspace address, it gets the updated renderer from that desktop the next time it opens or reloads. A new renderer has different asset URLs, and the browser revalidates the HTML using its content fingerprint. Keep the existing URL and browser storage to retain pairing. A phone connected to a separately hosted workspace gets its renderer from that server. [Phone web app connection details](phone-web-app.md)
