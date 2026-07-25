import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

import type { AllAppSecrets } from "./secrets.ts";
import type { DatabaseResult } from "./database.ts";
import type { IdentityResult } from "./identity.ts";

interface Args {
    running: boolean;
    packheavyFqdn: string;
    electricbrainFqdn: string;
    packheavyDatabaseName: string;
    electricbrainDatabaseName: string;
    electricbrainGoogleClientId?: pulumi.Output<string>;
    electricbrainVapidPublicKey?: pulumi.Output<string>;
    electricbrainVapidSubject?: pulumi.Output<string>;
    electricbrainOuraClientId?: pulumi.Output<string>;
    imageTag: string;
    domain: string;
    hostedZoneId: string;
    publicSubnetIds: pulumi.Output<string[]>;
    hostSecurityGroupId: pulumi.Output<string>;
    repository: aws.ecr.Repository;
    appSecrets: AllAppSecrets;
    database: DatabaseResult;
    identity: IdentityResult;
}

export interface HostResult {
    publicIp: pulumi.Output<string | undefined>;
    instanceId: pulumi.Output<string | undefined>;
}

// Tier 3 compute: ONE t4g.small EC2 host in a public subnet running the
// bundled poncho container (both BEAM endpoints) behind Caddy, which
// terminates TLS with free Let's Encrypt certs and host-routes the two
// subdomains. Replaces the ECS/Fargate service + ALB + target groups.
//
// The container is byte-for-byte the same image that Fargate ran; it
// still self-migrates on boot (rel/overlays/bin/server runs ./migrate
// then starts). Secrets are pulled from Secrets Manager at container
// start by run.sh (baked into user-data), so nothing sensitive lives in
// the Pulumi state or the instance's user-data.
export function buildHost(args: Args): HostResult {
    const region = aws.config.region!;
    const accountId = aws.getCallerIdentity().then((id) => id.accountId);

    // Private bucket for electricbrain note image uploads (unchanged from
    // the Fargate setup — Trellis writes via ImageStore.S3 and serves
    // presigned GETs). Kept even when parked so uploads survive hibernate.
    // These use the modern (non-V2) S3 resource types. The `aliases` point
    // at the old *V2 type tokens so a stack that was created with BucketV2
    // et al. adopts the existing physical resources in place — a type swap
    // alone would otherwise replace them and destroy the note images. Both
    // the V2 and non-V2 Pulumi types map to the same underlying
    // aws_s3_bucket* resources, so the adoption is an in-place same/update.
    const notesBucket = new aws.s3.Bucket(
        "electricbrain-notes",
        {
            bucket: pulumi.interpolate`electricbrain-notes-${accountId}-${region}`,
            forceDestroy: false,
        },
        { aliases: [{ type: "aws:s3/bucketV2:BucketV2" }] },
    );

    new aws.s3.BucketPublicAccessBlock("electricbrain-notes-pab", {
        bucket: notesBucket.id,
        blockPublicAcls: true,
        blockPublicPolicy: true,
        ignorePublicAcls: true,
        restrictPublicBuckets: true,
    });

    new aws.s3.BucketServerSideEncryptionConfiguration(
        "electricbrain-notes-sse",
        {
            bucket: notesBucket.id,
            rules: [{ applyServerSideEncryptionByDefault: { sseAlgorithm: "AES256" } }],
        },
        {
            aliases: [
                {
                    type: "aws:s3/bucketServerSideEncryptionConfigurationV2:BucketServerSideEncryptionConfigurationV2",
                },
            ],
        },
    );

    new aws.s3.BucketVersioning(
        "electricbrain-notes-versioning",
        {
            bucket: notesBucket.id,
            versioningConfiguration: { status: "Enabled" },
        },
        { aliases: [{ type: "aws:s3/bucketVersioningV2:BucketVersioningV2" }] },
    );

    // The desired image tag lives in SSM Parameter Store (free, standard
    // tier) rather than in user-data. That way an app deploy is just
    // "overwrite this param + SSM-restart the service" — it never touches
    // the instance and never triggers a Pulumi replace. Pulumi seeds it
    // from config; build-and-push.sh overwrites it on each deploy.
    const imageTagParam = new aws.ssm.Parameter("poncho-image-tag", {
        name: "/poncho/image-tag",
        type: "String",
        value: args.imageTag,
    });

    if (!args.running) {
        // Parked: no instance, no EIP, no DNS. Bucket + SSM param + IAM
        // stay (cheap/free) so unparking is a clean recreate.
        return {
            publicIp: pulumi.output(undefined),
            instanceId: pulumi.output(undefined),
        };
    }

    // ── IAM: instance role + profile ──
    const role = new aws.iam.Role("poncho-host", {
        assumeRolePolicy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
                {
                    Effect: "Allow",
                    Principal: { Service: "ec2.amazonaws.com" },
                    Action: "sts:AssumeRole",
                },
            ],
        }),
        // SSM Session Manager (shell access, no SSH port) + Run Command
        // (deploys). Free.
        managedPolicyArns: ["arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"],
    });

    // ECR: token is account-wide; pulls are scoped to our repo.
    new aws.iam.RolePolicy("poncho-host-ecr", {
        role: role.id,
        policy: args.repository.arn.apply((repoArn) =>
            JSON.stringify({
                Version: "2012-10-17",
                Statement: [
                    {
                        Effect: "Allow",
                        Action: ["ecr:GetAuthorizationToken"],
                        Resource: "*",
                    },
                    {
                        Effect: "Allow",
                        Action: [
                            "ecr:BatchGetImage",
                            "ecr:GetDownloadUrlForLayer",
                            "ecr:BatchCheckLayerAvailability",
                        ],
                        Resource: repoArn,
                    },
                ],
            }),
        ),
    });

    // Secrets Manager: exactly the ARNs run.sh reads at container start.
    new aws.iam.RolePolicy("poncho-host-secrets", {
        role: role.id,
        policy: pulumi
            .all([
                args.appSecrets.packheavy.secretKeyBase.arn,
                args.appSecrets.packheavy.tokenSigningSecret.arn,
                args.appSecrets.electricbrain.secretKeyBase.arn,
                args.appSecrets.electricbrain.tokenSigningSecret.arn,
                args.appSecrets.electricbrainGoogleClientSecret.arn,
                args.appSecrets.electricbrainVapidPrivateKey.arn,
                args.appSecrets.electricbrainOuraClientSecret.arn,
                args.database.masterUserSecretArn,
                args.identity.packheavy.clientSecretArn,
                args.identity.electricbrain.clientSecretArn,
            ])
            .apply((arns) =>
                JSON.stringify({
                    Version: "2012-10-17",
                    Statement: [
                        {
                            Effect: "Allow",
                            Action: ["secretsmanager:GetSecretValue"],
                            Resource: arns.filter(Boolean),
                        },
                    ],
                }),
            ),
    });

    // S3 notes bucket (Trellis uploads) + read the image-tag SSM param.
    new aws.iam.RolePolicy("poncho-host-app", {
        role: role.id,
        policy: pulumi
            .all([notesBucket.arn, imageTagParam.arn])
            .apply(([bucketArn, paramArn]) =>
                JSON.stringify({
                    Version: "2012-10-17",
                    Statement: [
                        {
                            Effect: "Allow",
                            Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
                            Resource: `${bucketArn}/notes/*`,
                        },
                        {
                            Effect: "Allow",
                            Action: ["ssm:GetParameter"],
                            Resource: paramArn,
                        },
                    ],
                }),
            ),
    });

    const instanceProfile = new aws.iam.InstanceProfile("poncho-host", {
        role: role.name,
    });

    // Latest Amazon Linux 2023 for ARM64 (matches the image's arm64 build).
    const ami = aws.ec2.getAmiOutput({
        owners: ["amazon"],
        mostRecent: true,
        filters: [
            // Anchor on "al2023-ami-2023" so the minimal variant
            // ("al2023-ami-minimal-*") is excluded — minimal AMIs don't
            // ship amazon-ssm-agent, which breaks the SSM-driven deploy.
            { name: "name", values: ["al2023-ami-2023*-arm64"] },
            { name: "architecture", values: ["arm64"] },
            { name: "virtualization-type", values: ["hvm"] },
        ],
    });

    const repoUrl = args.repository.repositoryUrl;

    // Build the cloud-init user-data. Everything the container needs that
    // is NON-secret is interpolated here; the secret VALUES are fetched at
    // boot by run.sh from Secrets Manager (only their ARNs appear below).
    const userData = pulumi
        .all([
            repoUrl,
            args.database.host,
            args.database.user,
            args.database.masterUserSecretArn,
            args.appSecrets.packheavy.secretKeyBase.arn,
            args.appSecrets.packheavy.tokenSigningSecret.arn,
            args.appSecrets.electricbrain.secretKeyBase.arn,
            args.appSecrets.electricbrain.tokenSigningSecret.arn,
            args.appSecrets.electricbrainGoogleClientSecret.arn,
            args.appSecrets.electricbrainVapidPrivateKey.arn,
            args.appSecrets.electricbrainOuraClientSecret.arn,
            args.identity.packheavy.clientId,
            args.identity.packheavy.clientSecretArn,
            args.identity.electricbrain.clientId,
            args.identity.electricbrain.clientSecretArn,
            args.identity.domain,
            args.electricbrainGoogleClientId ?? pulumi.output(""),
            args.electricbrainVapidPublicKey ?? pulumi.output(""),
            args.electricbrainVapidSubject ?? pulumi.output(""),
            args.electricbrainOuraClientId ?? pulumi.output(""),
            notesBucket.bucket,
        ])
        .apply(([
            repo,
            dbHost,
            dbUser,
            masterArn,
            phSkbArn,
            phTssArn,
            ebSkbArn,
            ebTssArn,
            ebGoogleArn,
            ebVapidArn,
            ebOuraArn,
            phAuthClientId,
            phAuthSecretArn,
            ebAuthClientId,
            ebAuthSecretArn,
            authDomain,
            ebGoogleId,
            ebVapidPub,
            ebVapidSub,
            ebOuraId,
            notes,
        ]) => {
            const registry = (repo ?? "").split("/")[0];

            // Optional (Auth0 / Google Calendar / VAPID) env blocks —
            // emitted only when the corresponding value is configured, so
            // runtime.exs's presence guards behave exactly as on Fargate.
            const phAuthEnv = phAuthClientId
                ? `PACKHEAVY_AUTH0_CLIENT_ID=${phAuthClientId}
PACKHEAVY_AUTH0_DOMAIN=${authDomain ?? ""}`
                : "";
            const ebAuthEnv = ebAuthClientId
                ? `ELECTRICBRAIN_AUTH0_CLIENT_ID=${ebAuthClientId}
ELECTRICBRAIN_AUTH0_DOMAIN=${authDomain ?? ""}`
                : "";
            const ebGoogleEnv = ebGoogleId ? `GOOGLE_CLIENT_ID=${ebGoogleId}` : "";
            const ebOuraEnv = ebOuraId ? `OURA_CLIENT_ID=${ebOuraId}` : "";
            const ebVapidEnv = ebVapidPub
                ? `ELECTRICBRAIN_VAPID_PUBLIC_KEY=${ebVapidPub}
ELECTRICBRAIN_VAPID_SUBJECT=${ebVapidSub || "mailto:admin@example.com"}`
                : "";

            // Secret-valued optional vars → appended to the env file after
            // the heredoc (below) so an unconfigured one leaves no line at
            // all. Guarded on the same presence conditions as the plain
            // blocks above, mirroring compute.ts / runtime.exs.
            const appendSecret = (present: unknown, name: string, arn: string) =>
                present
                    ? `printf '${name}=%s\\n' "$(fetch '${arn}')" >> /run/poncho.env`
                    : "";
            const optionalSecretLines = [
                appendSecret(phAuthClientId, "PACKHEAVY_AUTH0_CLIENT_SECRET", phAuthSecretArn ?? ""),
                appendSecret(
                    ebAuthClientId,
                    "ELECTRICBRAIN_AUTH0_CLIENT_SECRET",
                    ebAuthSecretArn ?? "",
                ),
                appendSecret(ebGoogleId, "GOOGLE_CLIENT_SECRET", ebGoogleArn ?? ""),
                appendSecret(ebVapidPub, "ELECTRICBRAIN_VAPID_PRIVATE_KEY", ebVapidArn ?? ""),
                appendSecret(ebOuraId, "OURA_CLIENT_SECRET", ebOuraArn ?? ""),
            ]
                .filter(Boolean)
                .join("\n");

            const caddyfile = `${args.packheavyFqdn} {
	reverse_proxy 127.0.0.1:4000
}
${args.electricbrainFqdn} {
	reverse_proxy 127.0.0.1:4001
}
`;

            // run.sh: ExecStart of poncho.service. Logs in to ECR, pulls
            // the tag named in SSM, materialises /run/poncho.env from
            // Secrets Manager, then execs the container in the foreground
            // (so systemd supervises + restarts it).
            const runSh = `#!/bin/bash
set -euo pipefail
REGION="${region}"
REGISTRY="${registry}"
REPO="${repo}"

TAG="$(aws ssm get-parameter --name /poncho/image-tag --region "$REGION" --query 'Parameter.Value' --output text)"

aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"
docker pull "$REPO:$TAG"

fetch() { aws secretsmanager get-secret-value --secret-id "$1" --region "$REGION" --query SecretString --output text; }

DB_PASSWORD="$(fetch '${masterArn ?? ""}' | jq -r .password)"
PACKHEAVY_SECRET_KEY_BASE="$(fetch '${phSkbArn}')"
PACKHEAVY_TOKEN_SIGNING_SECRET="$(fetch '${phTssArn}')"
ELECTRICBRAIN_SECRET_KEY_BASE="$(fetch '${ebSkbArn}')"
ELECTRICBRAIN_TOKEN_SIGNING_SECRET="$(fetch '${ebTssArn}')"

umask 077
cat > /run/poncho.env <<ENVEOF
PHX_SERVER=true
DATABASE_HOST=${dbHost ?? ""}
DATABASE_PORT=5432
DATABASE_USER=${dbUser ?? ""}
DATABASE_PASSWORD=$DB_PASSWORD
POOL_SIZE=10
PACKHEAVY_HOST=${args.packheavyFqdn}
PACKHEAVY_PORT=4000
PACKHEAVY_DATABASE_NAME=${args.packheavyDatabaseName}
PACKHEAVY_SECRET_KEY_BASE=$PACKHEAVY_SECRET_KEY_BASE
PACKHEAVY_TOKEN_SIGNING_SECRET=$PACKHEAVY_TOKEN_SIGNING_SECRET
ELECTRICBRAIN_HOST=${args.electricbrainFqdn}
ELECTRICBRAIN_PORT=4001
ELECTRICBRAIN_DATABASE_NAME=${args.electricbrainDatabaseName}
ELECTRICBRAIN_SECRET_KEY_BASE=$ELECTRICBRAIN_SECRET_KEY_BASE
ELECTRICBRAIN_TOKEN_SIGNING_SECRET=$ELECTRICBRAIN_TOKEN_SIGNING_SECRET
NOTES_BUCKET=${notes}
AWS_REGION=${region}
${phAuthEnv}
${ebAuthEnv}
${ebGoogleEnv}
${ebVapidEnv}
${ebOuraEnv}
ENVEOF

# Append the secret-valued optional vars (kept out of the heredoc so an
# unconfigured one leaves no line at all).
${optionalSecretLines}

docker rm -f poncho 2>/dev/null || true
exec docker run --rm --name poncho --network host --env-file /run/poncho.env "$REPO:$TAG"
`;

            // Cloud-init runs this once on first boot. It installs docker +
            // caddy, writes run.sh + the systemd unit + the Caddyfile, and
            // starts both. Caddy runs as its own always-restart container
            // (no secrets — just the Caddyfile + a cert volume).
            return `#!/bin/bash
set -euxo pipefail

dnf install -y docker jq
systemctl enable --now docker

install -d -m 0755 /opt/poncho /etc/caddy

cat > /opt/poncho/run.sh <<'RUNEOF'
${runSh}RUNEOF
chmod 0755 /opt/poncho/run.sh

cat > /etc/caddy/Caddyfile <<'CADDYEOF'
${caddyfile}CADDYEOF

cat > /etc/systemd/system/poncho.service <<'UNITEOF'
[Unit]
Description=benkolera-poncho (packheavy + electricbrain)
After=docker.service
Requires=docker.service

[Service]
Restart=always
RestartSec=5
TimeoutStartSec=300
ExecStart=/opt/poncho/run.sh
ExecStop=/usr/bin/docker stop poncho

[Install]
WantedBy=multi-user.target
UNITEOF

systemctl daemon-reload
systemctl enable --now poncho.service

# Caddy: official image, host network so it can reach the BEAM on
# localhost:4000/4001; named volume persists issued certs across reboots.
docker run -d --name caddy --restart always --network host \\
  -v /etc/caddy/Caddyfile:/etc/caddy/Caddyfile:ro \\
  -v caddy_data:/data \\
  -v caddy_config:/config \\
  caddy:2 caddy run --config /etc/caddy/Caddyfile
`;
        });

    const instance = new aws.ec2.Instance("poncho-host", {
        // t4g.small = 2 vCPU / 2 GB ARM. Comfortably runs both small BEAMs
        // + Caddy. Drop to t4g.micro (1 GB) later if memory headroom allows.
        instanceType: "t4g.small",
        ami: ami.id,
        subnetId: args.publicSubnetIds.apply((ids) => ids[0]),
        vpcSecurityGroupIds: [args.hostSecurityGroupId],
        iamInstanceProfile: instanceProfile.name,
        associatePublicIpAddress: true,
        userData,
        // Replace (not update-in-place) the instance if user-data changes,
        // so config edits actually take effect. Routine app deploys go via
        // SSM and never change user-data, so this rarely fires.
        userDataReplaceOnChange: true,
        rootBlockDevice: {
            // AL2023 AMIs ship a 30 GB root snapshot — the volume can't be
            // smaller than that. gp3 30 GB is ~$2.4/mo.
            volumeSize: 30,
            volumeType: "gp3",
            encrypted: true,
        },
        tags: { Name: "poncho-host" },
    });

    // Stable IP so the Route53 records don't move when the instance is
    // replaced. An EIP attached to a running instance carries only the
    // standard in-use IPv4 charge (~US$3.6/mo) — no idle-address premium.
    const eip = new aws.ec2.Eip("poncho-host", { domain: "vpc" });
    new aws.ec2.EipAssociation("poncho-host", {
        instanceId: instance.id,
        allocationId: eip.id,
    });

    // A-records → the EIP. Caddy answers on it and serves the right app by
    // host header. (Replaces the ALB alias records that edge.ts used to own.)
    new aws.route53.Record("packheavy-a", {
        zoneId: args.hostedZoneId,
        name: args.packheavyFqdn,
        type: "A",
        ttl: 300,
        records: [eip.publicIp],
    });

    new aws.route53.Record("electricbrain-a", {
        zoneId: args.hostedZoneId,
        name: args.electricbrainFqdn,
        type: "A",
        ttl: 300,
        records: [eip.publicIp],
    });

    return {
        publicIp: eip.publicIp,
        instanceId: instance.id,
    };
}
