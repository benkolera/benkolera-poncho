#!/usr/bin/env bash
#
# Build the bundled poncho ARM64 Docker image (electricbrain + packheavy
# in one BEAM), push to ECR, set the new tag in Pulumi config, and run
# `pulumi up` to roll the ECS service.
#
# Build context is the PARENT of the poncho repo so that sibling
# electricbrain/ and packheavy/ directories are visible to COPY.
#
# Usage:
#   ./infra/scripts/build-and-push.sh           # tag = short git SHA
#   ./infra/scripts/build-and-push.sh v0.1.0    # explicit tag
#
# Env overrides:
#   AWS_REGION   (default: ap-southeast-2)
#   STACK        (default: prod)
#   PLATFORM     (default: linux/arm64 — matches Fargate runtimePlatform)
#   SKIP_DEPLOY  (set to any value to skip `pulumi config set` + `pulumi up`)
#   IMAGE_NAME   (default: packheavy — kept as the ECR repo name for
#                 Pulumi-state continuity even though the image bundles
#                 both apps)

set -euo pipefail

AWS_REGION="${AWS_REGION:-ap-southeast-2}"
STACK="${STACK:-prod}"
PLATFORM="${PLATFORM:-linux/arm64}"
IMAGE_NAME="${IMAGE_NAME:-packheavy}"

# Layout:
#   PONCHO_REPO/infra/scripts/build-and-push.sh   ← this script
#   PONCHO_REPO/Dockerfile                        ← build instructions
#   BUILD_CTX = parent of PONCHO_REPO             ← so sibling repos visible
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
INFRA_DIR=$(cd "${SCRIPT_DIR}/.." && pwd)
PONCHO_REPO=$(cd "${INFRA_DIR}/.." && pwd)
BUILD_CTX=$(cd "${PONCHO_REPO}/.." && pwd)

TAG="${1:-$(git -C "${PONCHO_REPO}" rev-parse --short HEAD)}"

REPO_URL=$(pulumi -C "${INFRA_DIR}" stack output ecrRepositoryUrl --stack "${STACK}")
if [[ -z "${REPO_URL}" || "${REPO_URL}" == "null" ]]; then
  echo "✗ ecrRepositoryUrl is empty. Run \`pulumi up\` first." >&2
  exit 1
fi

REGISTRY="${REPO_URL%%/*}"

echo "→ Tag:       ${TAG}"
echo "→ Repo:      ${REPO_URL}"
echo "→ Platform:  ${PLATFORM}"
echo "→ Build ctx: ${BUILD_CTX}"
echo

# Docker reads .dockerignore from the build-context root, not next to
# the Dockerfile. Symlink the canonical copy from the poncho repo into
# the build context for the duration of the build, then clean up.
DOCKERIGNORE_SRC="${PONCHO_REPO}/.dockerignore"
DOCKERIGNORE_DST="${BUILD_CTX}/.dockerignore"
if [[ -f "${DOCKERIGNORE_SRC}" ]]; then
  ln -sf "${DOCKERIGNORE_SRC}" "${DOCKERIGNORE_DST}"
  trap 'rm -f "${DOCKERIGNORE_DST}"' EXIT
fi

echo "→ Logging in to ECR"
aws ecr get-login-password --region "${AWS_REGION}" \
  | docker login --username AWS --password-stdin "${REGISTRY}"

echo "→ Building image"
docker buildx build \
  --platform "${PLATFORM}" \
  --file "${PONCHO_REPO}/Dockerfile" \
  --tag "${IMAGE_NAME}:${TAG}" \
  --tag "${REPO_URL}:${TAG}" \
  --load \
  "${BUILD_CTX}"

echo "→ Pushing"
docker push "${REPO_URL}:${TAG}"

if [[ -n "${SKIP_DEPLOY:-}" ]]; then
  cat <<EOF

Done (deploy skipped). To roll out manually:

  pulumi -C ${INFRA_DIR} config set packheavy:imageTag ${TAG}
  pulumi -C ${INFRA_DIR} up
EOF
  exit 0
fi

echo "→ Setting packheavy:imageTag=${TAG}"
pulumi -C "${INFRA_DIR}" config set packheavy:imageTag "${TAG}" --stack "${STACK}"

echo "→ pulumi up"
pulumi -C "${INFRA_DIR}" up --stack "${STACK}" --yes
