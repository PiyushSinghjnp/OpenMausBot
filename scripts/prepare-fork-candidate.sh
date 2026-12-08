#!/usr/bin/env bash
set -euo pipefail

root="$RUNNER_TEMP/fork-preview"
mkdir -p "$root"
exec > >(tee "$root/merge.txt") 2>&1
base=$(git rev-parse HEAD)
[[ "$UPSTREAM_SHA" =~ ^[0-9a-f]{40}$ ]]
if [ "$TAG" = upstream-main ]; then
  test "$RELEASE_REF" = refs/heads/main
else
  [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
  test "$RELEASE_REF" = "refs/tags/$TAG"
fi
test "$CANDIDATE_BRANCH" = "fork-sync/$TAG-${base:0:12}-${UPSTREAM_SHA:0:12}"
test "$base" = "$GITHUB_SHA"

git fetch --no-tags -- https://github.com/milind-soni/OpenMausBot.git "$RELEASE_REF"
test "$(git rev-parse 'FETCH_HEAD^{commit}')" = "$UPSTREAM_SHA" || {
  echo 'The upstream ref moved after detection. Run the preview again.'
  exit 1
}
node scripts/preview-fork-sync.mjs "$base" "$UPSTREAM_SHA" > "$root/merge-tree.txt" 2>&1 || {
  cat "$root/merge-tree.txt"
  exit 1
}
cat "$root/merge-tree.txt"
tree=$(head -n 1 "$root/merge-tree.txt")
test "$(git cat-file -t "$tree")" = tree
stamp=$(git show -s --format=%cI "$base")
snapshot=$(GIT_AUTHOR_DATE="$stamp" GIT_COMMITTER_DATE="$stamp" \
  git -c user.name='Fork sync preview' -c user.email='preview@localhost' \
  commit-tree "$tree" -p "$base" -p "$UPSTREAM_SHA" -m "Preview upstream $TAG")
git branch "$CANDIDATE_BRANCH" "$snapshot"
git bundle create "$root/candidate.bundle" "refs/heads/$CANDIDATE_BRANCH" "^$base"
printf '\nCandidate `%s` on `%s`\n' "$snapshot" "$CANDIDATE_BRANCH" >> "$GITHUB_STEP_SUMMARY"
