#!/usr/bin/env bash
set -euo pipefail

test "$GITHUB_REPOSITORY" = PiyushSinghjnp/OpenMausBot
test "$GITHUB_REF" = refs/heads/main
[[ "$CANDIDATE_BRANCH" =~ ^fork-sync/v[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{12}-[0-9a-f]{12}$ ]]
ref="refs/heads/$CANDIDATE_BRANCH"
if ! git diff --quiet HEAD "$ref" -- .github/workflows; then
  echo 'GitHub workflow edits require review. The exact integration branch is available in the preview bundle.' >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi

remote=https://github.com/PiyushSinghjnp/OpenMausBot.git
candidate=$(git rev-parse "$ref")
existing=$(git ls-remote "$remote" "$ref" | cut -f 1)
if [ "$existing" = "$candidate" ]; then
  exit 0
fi
if [ -n "$existing" ]; then
  echo 'The remote preview branch already points to a different commit. Use the preview bundle.' >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi
if ! git -c credential.helper= -c 'credential.helper=!gh auth git-credential' \
  push --force-with-lease="$ref:" "$remote" "$ref:$ref"; then
  echo 'GitHub rejected branch creation. The exact branch remains available in the preview bundle.' >> "$GITHUB_STEP_SUMMARY"
fi
