#!/usr/bin/env bash
#
# Fast-forward both submodules to their origin/main tip, commit the
# bump (if anything changed), then build + push + deploy via
# build-and-push.sh. Use this when you've pushed new commits to
# electric-brain or pack-heavy and want them on prod.
#
# Workflow:
#   1. cd ~/src/gh/benkolera/electricbrain ; make changes ; commit ; git push
#   2. cd ~/src/gh/benkolera/benkolera-poncho
#   3. ./infra/scripts/release.sh
#
# Flags are forwarded to build-and-push.sh (e.g. `... v0.2.0` for an
# explicit tag; defaults to the resulting poncho commit's short SHA).

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PONCHO_REPO=$(cd "${SCRIPT_DIR}/../.." && pwd)

cd "${PONCHO_REPO}"

echo "→ Fetching submodules"
git submodule update --init --remote --recursive --no-fetch=false

# Detect whether either submodule's checked-out SHA differs from the
# parent commit's pinned SHA. `git diff` against the working index
# treats submodule pointer changes as a modification of the parent.
if git diff --quiet -- electricbrain packheavy; then
  echo "→ Submodules already at the pinned SHAs; nothing to commit."
else
  eb_sha=$(git -C electricbrain rev-parse --short HEAD)
  ph_sha=$(git -C packheavy rev-parse --short HEAD)
  git add electricbrain packheavy
  git commit -m "Bump submodules: electricbrain → ${eb_sha}, packheavy → ${ph_sha}"
  echo "→ Bumped to electricbrain ${eb_sha}, packheavy ${ph_sha}"
fi

"${SCRIPT_DIR}/build-and-push.sh" "$@"
