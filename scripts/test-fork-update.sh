#!/usr/bin/env bash
set -euo pipefail

tests=(
  electron/fork-update-feed.test.mjs electron/updater.test.mjs \
  scripts/preview-fork-sync.test.mjs scripts/fork-updates.test.mjs \
  scripts/gen-app-fixtures.test.ts scripts/testing/file-size-ratchet.test.ts \
  server/drivers/agents-{catalog-wire,bridge-wire,tool-cues}.test.ts \
  server/runtime/runtime.test.ts server/live-call-controller.test.ts \
  server/live-worker-target.test.ts server/live-execution-receipts.test.ts \
  server/memory-entries.test.ts server/memory-store.test.ts \
  server/data-format.test.ts server/static-files.test.ts server/phone-secret.test.ts \
  scripts/testing/web-app-assets.test.ts \
  src/lib/live-call-gemini.test.ts src/lib/live-call-gemini-audio.test.ts src/lib/live-call-narration.test.ts
)
for test_file in "${tests[@]}"; do
  test -f "$test_file" || { echo "Missing fork regression suite $test_file"; exit 1; }
done

pnpm install --frozen-lockfile
pnpm run lint
pnpm run build
pnpm run test:packaged-server
pnpm exec vitest run "${tests[@]}"
