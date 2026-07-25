#!/usr/bin/env bash
#
# Build the bundled poncho ARM64 Docker image (electricbrain + packheavy
# in one BEAM), push to ECR, then roll the EC2 host onto the new tag WITHOUT
# a `pulumi up`.
#
# The deploy is: overwrite the `/poncho/image-tag` SSM parameter with the
# new tag, keep Pulumi config in sync so a future `pulumi up` doesn't
# revert it, then fire an SSM Run Command that restarts poncho.service on
# the host. run.sh on the box re-reads the SSM tag, `docker pull`s it, and
# the container self-migrates on boot before serving. Whole thing ~30s.
#
# Build context is the poncho repo itself. `electricbrain/` and
# `packheavy/` are git submodules whose SHAs are pinned by the current
# poncho commit — the script syncs them with `git submodule update
# --init` before building so the on-disk state matches.
#
# Usage:
#   ./infra/scripts/build-and-push.sh           # tag = short git SHA
#   ./infra/scripts/build-and-push.sh v0.1.0    # explicit tag
#
# Env overrides:
#   AWS_REGION   (default: ap-southeast-2)
#   STACK        (default: prod)
#   PLATFORM     (default: linux/arm64 — matches the host's ARM64 arch)
#   SKIP_DEPLOY  (set to any value to skip the SSM tag update + restart)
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
#   PONCHO_REPO/{electricbrain,packheavy}         ← submodules
#   BUILD_CTX = PONCHO_REPO                       ← Dockerfile sees everything
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
INFRA_DIR=$(cd "${SCRIPT_DIR}/.." && pwd)
PONCHO_REPO=$(cd "${INFRA_DIR}/.." && pwd)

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
echo "→ Build ctx: ${PONCHO_REPO}"
echo

# Make sure submodule checkouts match the SHAs pinned in the parent
# commit. Without this a stale checkout (or a fresh clone with no
# --recursive) silently builds the wrong source.
echo "→ Syncing submodules"
git -C "${PONCHO_REPO}" submodule update --init --recursive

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
  "${PONCHO_REPO}"

echo "→ Pushing"
docker push "${REPO_URL}:${TAG}"

if [[ -n "${SKIP_DEPLOY:-}" ]]; then
  cat <<EOF

Done (deploy skipped). To roll out manually:

  aws ssm put-parameter --name /poncho/image-tag --type String --overwrite \\
    --value ${TAG} --region ${AWS_REGION}
  pulumi -C ${INFRA_DIR} config set packheavy:imageTag ${TAG}
  INSTANCE_ID=\$(pulumi -C ${INFRA_DIR} stack output hostInstanceId --stack ${STACK})
  aws ssm send-command --region ${AWS_REGION} --instance-ids \$INSTANCE_ID \\
    --document-name AWS-RunShellScript \\
    --parameters 'commands=["systemctl restart poncho.service"]'
EOF
  exit 0
fi

# Keep both the live SSM param (what the host reads) and Pulumi config
# (what a future `pulumi up` would reassert) pointing at the new tag.
echo "→ Updating /poncho/image-tag SSM parameter"
aws ssm put-parameter --name /poncho/image-tag --type String --overwrite \
  --value "${TAG}" --region "${AWS_REGION}" >/dev/null

echo "→ Syncing packheavy:imageTag=${TAG} in Pulumi config"
pulumi -C "${INFRA_DIR}" config set packheavy:imageTag "${TAG}" --stack "${STACK}"

INSTANCE_ID=$(pulumi -C "${INFRA_DIR}" stack output hostInstanceId --stack "${STACK}")
if [[ -z "${INSTANCE_ID}" || "${INSTANCE_ID}" == "null" ]]; then
  echo "✗ hostInstanceId is empty — is the stack running? Run \`pulumi up\` first." >&2
  exit 1
fi

echo "→ Restarting poncho.service on ${INSTANCE_ID} via SSM"
CMD_ID=$(aws ssm send-command --region "${AWS_REGION}" --instance-ids "${INSTANCE_ID}" \
  --document-name AWS-RunShellScript \
  --parameters 'commands=["systemctl restart poncho.service"]' \
  --query 'Command.CommandId' --output text)

echo "→ Waiting for restart (command ${CMD_ID})"
aws ssm wait command-executed --region "${AWS_REGION}" \
  --command-id "${CMD_ID}" --instance-id "${INSTANCE_ID}" || true
aws ssm get-command-invocation --region "${AWS_REGION}" \
  --command-id "${CMD_ID}" --instance-id "${INSTANCE_ID}" \
  --query '{Status:Status,Output:StandardOutputContent,Error:StandardErrorContent}'

echo "✓ Deployed ${TAG}. Tail app logs with:"
echo "    aws ssm start-session --target ${INSTANCE_ID}  # then: journalctl -u poncho -f"
