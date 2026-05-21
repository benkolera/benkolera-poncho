import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

import type { AllAppSecrets } from "./secrets.ts";
import type { DatabaseResult } from "./database.ts";
import type { IdentityResult } from "./identity.ts";

interface Args {
    running: boolean;
    packheavyFqdn: string;
    electricbrainFqdn: string;
    // Per-app database names (logical DBs on the shared RDS instance).
    packheavyDatabaseName: string;
    electricbrainDatabaseName: string;
    // electricbrain Google Calendar OAuth client_id (non-secret — public
    // identifier visible in OAuth request URLs; injected as plain env).
    electricbrainGoogleClientId?: pulumi.Output<string>;
    // electricbrain VAPID web-push keys. Public key is non-secret (the
    // browser receives it to subscribe). Subject is a contact mailto:.
    // Private key flows through SecretsManager — see appSecrets.
    electricbrainVapidPublicKey?: pulumi.Output<string>;
    electricbrainVapidSubject?: pulumi.Output<string>;
    imageTag: string;
    privateSubnetIds: pulumi.Output<string[]>;
    appSecurityGroupId: pulumi.Output<string>;
    repository: aws.ecr.Repository;
    appSecrets: AllAppSecrets;
    database: DatabaseResult;
    identity: IdentityResult;
}

export interface ComputeResult {
    cluster: aws.ecs.Cluster;
    serviceName: pulumi.Output<string | undefined>;
    attachToTargetGroups: (args: {
        packheavyTgArn: pulumi.Output<string>;
        electricbrainTgArn: pulumi.Output<string>;
    }) => void;
}

// ECS Fargate cluster + service. Single task pinned to the first private
// subnet so VPC endpoints (single-AZ) cover its traffic. ECS Exec is on
// for ad-hoc shell access (mix release scripts, seeding users). The
// single task now runs the bundled poncho release: both packheavy
// (port 4000) and electricbrain (port 4001) endpoints in one BEAM.
export function buildCompute(args: Args): ComputeResult {
    const cluster = new aws.ecs.Cluster("packheavy", {
        name: "packheavy",
        settings: [{ name: "containerInsights", value: "enabled" }],
    });

    if (!args.running) {
        return {
            cluster,
            serviceName: pulumi.output(undefined),
            attachToTargetGroups: () => {
                /* no-op when parked */
            },
        };
    }

    const region = aws.config.region!;
    const accountId = aws.getCallerIdentity().then((id) => id.accountId);

    // Private bucket for electricbrain note image uploads. Trellis writes
    // through ImageStore.S3 (server-side resize + thumbnail) and serves via
    // presigned GETs at render time; nothing is ever public.
    const electricbrainNotesBucket = new aws.s3.BucketV2("electricbrain-notes", {
        bucket: pulumi.interpolate`electricbrain-notes-${accountId}-${region}`,
        forceDestroy: false,
    });

    new aws.s3.BucketPublicAccessBlock("electricbrain-notes-pab", {
        bucket: electricbrainNotesBucket.id,
        blockPublicAcls: true,
        blockPublicPolicy: true,
        ignorePublicAcls: true,
        restrictPublicBuckets: true,
    });

    new aws.s3.BucketServerSideEncryptionConfigurationV2("electricbrain-notes-sse", {
        bucket: electricbrainNotesBucket.id,
        rules: [{ applyServerSideEncryptionByDefault: { sseAlgorithm: "AES256" } }],
    });

    new aws.s3.BucketVersioningV2("electricbrain-notes-versioning", {
        bucket: electricbrainNotesBucket.id,
        versioningConfiguration: { status: "Enabled" },
    });

    const taskExecRole = new aws.iam.Role("packheavy-task-exec", {
        assumeRolePolicy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
                {
                    Effect: "Allow",
                    Principal: { Service: "ecs-tasks.amazonaws.com" },
                    Action: "sts:AssumeRole",
                },
            ],
        }),
        managedPolicyArns: ["arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"],
    });

    // Allow the execution role to read all SecretsManager secrets
    // referenced in the task definition's `secrets:` block. Both apps'
    // SKB+TSS+Auth0 secrets plus the RDS master secret plus electricbrain's
    // Google client secret plus electricbrain's VAPID private key.
    new aws.iam.RolePolicy("packheavy-task-exec-secrets", {
        role: taskExecRole.id,
        policy: pulumi
            .all([
                args.appSecrets.packheavy.secretKeyBase.arn,
                args.appSecrets.packheavy.tokenSigningSecret.arn,
                args.appSecrets.electricbrain.secretKeyBase.arn,
                args.appSecrets.electricbrain.tokenSigningSecret.arn,
                args.appSecrets.electricbrainGoogleClientSecret.arn,
                args.appSecrets.electricbrainVapidPrivateKey.arn,
                args.database.masterUserSecretArn,
                args.identity.packheavy.clientSecretArn,
                args.identity.electricbrain.clientSecretArn,
            ])
            .apply(([
                phSkb,
                phTss,
                ebSkb,
                ebTss,
                ebGoogle,
                ebVapid,
                master,
                phAuth,
                ebAuth,
            ]) =>
                JSON.stringify({
                    Version: "2012-10-17",
                    Statement: [
                        {
                            Effect: "Allow",
                            Action: ["secretsmanager:GetSecretValue"],
                            Resource: [
                                phSkb,
                                phTss,
                                ebSkb,
                                ebTss,
                                ebGoogle,
                                ebVapid,
                                master ?? "",
                                phAuth ?? "",
                                ebAuth ?? "",
                            ].filter(Boolean),
                        },
                    ],
                }),
            ),
    });

    const taskRole = new aws.iam.Role("packheavy-task", {
        assumeRolePolicy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
                {
                    Effect: "Allow",
                    Principal: { Service: "ecs-tasks.amazonaws.com" },
                    Action: "sts:AssumeRole",
                },
            ],
        }),
    });

    // ECS Exec — task role needs ssmmessages so `aws ecs execute-command`
    // can shell in.
    new aws.iam.RolePolicy("packheavy-task-exec-command", {
        role: taskRole.id,
        policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
                {
                    Effect: "Allow",
                    Action: [
                        "ssmmessages:CreateControlChannel",
                        "ssmmessages:CreateDataChannel",
                        "ssmmessages:OpenControlChannel",
                        "ssmmessages:OpenDataChannel",
                    ],
                    Resource: "*",
                },
            ],
        }),
    });

    // electricbrain note image uploads. Get/Put/Delete on the /notes/*
    // prefix only — no ListBucket needed (the app addresses by full key).
    new aws.iam.RolePolicy("packheavy-task-s3-notes", {
        role: taskRole.id,
        policy: electricbrainNotesBucket.arn.apply((arn) =>
            JSON.stringify({
                Version: "2012-10-17",
                Statement: [
                    {
                        Effect: "Allow",
                        Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
                        Resource: `${arn}/notes/*`,
                    },
                ],
            }),
        ),
    });

    const logGroup = new aws.cloudwatch.LogGroup("packheavy", {
        name: "/ecs/packheavy",
        retentionInDays: 14,
    });

    const image = pulumi.interpolate`${args.repository.repositoryUrl}:${args.imageTag}`;

    // Google client_id is optional in Pulumi config; pass an empty
    // string through to ECS env when absent so the poncho's runtime.exs
    // sees GOOGLE_CLIENT_ID unset and skips Google config.
    const ebGoogleClientId = args.electricbrainGoogleClientId ?? pulumi.output("");

    // VAPID public key + subject — both non-sensitive. Default to empty
    // strings so the env passthrough behaves like Google's: poncho's
    // runtime.exs only configures :web_push_elixir when the public key
    // is set; if absent, electricbrain's Settings page shows a warning.
    const ebVapidPublicKey = args.electricbrainVapidPublicKey ?? pulumi.output("");
    const ebVapidSubject = args.electricbrainVapidSubject ?? pulumi.output("");

    const taskDef = new aws.ecs.TaskDefinition("packheavy", {
        family: "packheavy",
        // Bumped from 512/1024 → 1024/2048 to host two BEAMs comfortably.
        cpu: "1024",
        memory: "2048",
        networkMode: "awsvpc",
        requiresCompatibilities: ["FARGATE"],
        executionRoleArn: taskExecRole.arn,
        taskRoleArn: taskRole.arn,
        runtimePlatform: { cpuArchitecture: "ARM64", operatingSystemFamily: "LINUX" },
        containerDefinitions: pulumi
            .all([
                image,
                args.appSecrets.packheavy.secretKeyBase.arn,
                args.appSecrets.packheavy.tokenSigningSecret.arn,
                args.appSecrets.electricbrain.secretKeyBase.arn,
                args.appSecrets.electricbrain.tokenSigningSecret.arn,
                args.appSecrets.electricbrainGoogleClientSecret.arn,
                args.appSecrets.electricbrainVapidPrivateKey.arn,
                args.database.masterUserSecretArn,
                args.database.host,
                args.database.port.apply((p) => (p === undefined ? "" : String(p))),
                args.database.user,
                logGroup.name,
                args.identity.packheavy.clientId,
                args.identity.packheavy.clientSecretArn,
                args.identity.electricbrain.clientId,
                args.identity.electricbrain.clientSecretArn,
                args.identity.domain,
                args.identity.issuer,
                ebGoogleClientId,
                ebVapidPublicKey,
                ebVapidSubject,
                electricbrainNotesBucket.bucket,
            ])
            .apply(([
                img,
                phSkbArn,
                phTssArn,
                ebSkbArn,
                ebTssArn,
                ebGoogleSecretArn,
                ebVapidPrivateSecretArn,
                masterArn,
                dbHost,
                dbPort,
                dbUser,
                lg,
                phAuthClientId,
                phAuthSecretArn,
                ebAuthClientId,
                ebAuthSecretArn,
                authDomain,
                authIssuer,
                ebGoogleId,
                ebVapidPub,
                ebVapidSub,
                notesBucket,
            ]) => {
                // Shared DB env vars consumed by the poncho's runtime.exs
                // (one RDS instance, two logical databases — names below
                // are per-app).
                const sharedDbEnv = [
                    { name: "DATABASE_HOST", value: dbHost ?? "" },
                    { name: "DATABASE_PORT", value: String(dbPort ?? 5432) },
                    { name: "DATABASE_USER", value: dbUser ?? "" },
                    { name: "POOL_SIZE", value: "10" },
                ];

                const packheavyEnv = [
                    { name: "PHX_SERVER", value: "true" },
                    { name: "PACKHEAVY_HOST", value: args.packheavyFqdn },
                    { name: "PACKHEAVY_PORT", value: "4000" },
                    { name: "PACKHEAVY_DATABASE_NAME", value: args.packheavyDatabaseName },
                ];

                const electricbrainEnv = [
                    { name: "ELECTRICBRAIN_HOST", value: args.electricbrainFqdn },
                    { name: "ELECTRICBRAIN_PORT", value: "4001" },
                    { name: "ELECTRICBRAIN_DATABASE_NAME", value: args.electricbrainDatabaseName },
                    // Note image uploads. ImageStore.S3 activates when
                    // NOTES_BUCKET is set; AWS_REGION is read by ex_aws's
                    // default credential chain.
                    { name: "NOTES_BUCKET", value: notesBucket },
                    { name: "AWS_REGION", value: region },
                ];

                const packheavyAuth0Env = phAuthClientId
                    ? [
                          { name: "PACKHEAVY_AUTH0_CLIENT_ID", value: phAuthClientId },
                          { name: "PACKHEAVY_AUTH0_DOMAIN", value: authDomain ?? "" },
                      ]
                    : [];

                const electricbrainAuth0Env = ebAuthClientId
                    ? [
                          { name: "ELECTRICBRAIN_AUTH0_CLIENT_ID", value: ebAuthClientId },
                          { name: "ELECTRICBRAIN_AUTH0_DOMAIN", value: authDomain ?? "" },
                      ]
                    : [];

                // GOOGLE_CLIENT_ID is non-sensitive; injected as plain
                // env. Omitted entirely (rather than empty) when the
                // user hasn't provisioned Google Calendar creds yet —
                // the poncho's runtime.exs guards on its presence.
                const electricbrainGoogleEnv = ebGoogleId
                    ? [{ name: "GOOGLE_CLIENT_ID", value: ebGoogleId }]
                    : [];

                // VAPID public key + subject. Both are non-sensitive
                // (the public key is given to browser clients to
                // subscribe). Omitted when the user hasn't configured
                // notifications — runtime.exs guards on the public key.
                const electricbrainVapidEnv = ebVapidPub
                    ? [
                          { name: "ELECTRICBRAIN_VAPID_PUBLIC_KEY", value: ebVapidPub },
                          {
                              name: "ELECTRICBRAIN_VAPID_SUBJECT",
                              value: ebVapidSub || "mailto:admin@example.com",
                          },
                      ]
                    : [];

                const packheavySecrets = [
                    { name: "PACKHEAVY_SECRET_KEY_BASE", valueFrom: phSkbArn },
                    { name: "PACKHEAVY_TOKEN_SIGNING_SECRET", valueFrom: phTssArn },
                ];

                const electricbrainSecrets = [
                    { name: "ELECTRICBRAIN_SECRET_KEY_BASE", valueFrom: ebSkbArn },
                    { name: "ELECTRICBRAIN_TOKEN_SIGNING_SECRET", valueFrom: ebTssArn },
                ];

                // RDS-managed master secret is JSON; we only want the
                // password key (user is already in plain env).
                const sharedDbSecrets = [
                    { name: "DATABASE_PASSWORD", valueFrom: `${masterArn}:password::` },
                ];

                const packheavyAuth0Secrets = phAuthSecretArn
                    ? [{ name: "PACKHEAVY_AUTH0_CLIENT_SECRET", valueFrom: phAuthSecretArn }]
                    : [];

                const electricbrainAuth0Secrets = ebAuthSecretArn
                    ? [
                          {
                              name: "ELECTRICBRAIN_AUTH0_CLIENT_SECRET",
                              valueFrom: ebAuthSecretArn,
                          },
                      ]
                    : [];

                // GOOGLE_CLIENT_SECRET injected only when the SM secret
                // has been populated (i.e. user provided the value via
                // Pulumi config). The SM secret resource always exists
                // but may be empty; we still inject — runtime.exs only
                // reads it when GOOGLE_CLIENT_ID is also set.
                const electricbrainGoogleSecrets = ebGoogleId
                    ? [{ name: "GOOGLE_CLIENT_SECRET", valueFrom: ebGoogleSecretArn }]
                    : [];

                // VAPID private key, paired with the public key. Only
                // wired when the public key is set.
                const electricbrainVapidSecrets = ebVapidPub
                    ? [
                          {
                              name: "ELECTRICBRAIN_VAPID_PRIVATE_KEY",
                              valueFrom: ebVapidPrivateSecretArn,
                          },
                      ]
                    : [];

                return JSON.stringify([
                    {
                        name: "app",
                        image: img,
                        essential: true,
                        portMappings: [
                            { containerPort: 4000, protocol: "tcp" },
                            { containerPort: 4001, protocol: "tcp" },
                        ],
                        environment: [
                            ...sharedDbEnv,
                            ...packheavyEnv,
                            ...electricbrainEnv,
                            ...packheavyAuth0Env,
                            ...electricbrainAuth0Env,
                            ...electricbrainGoogleEnv,
                            ...electricbrainVapidEnv,
                        ],
                        secrets: [
                            ...sharedDbSecrets,
                            ...packheavySecrets,
                            ...electricbrainSecrets,
                            ...packheavyAuth0Secrets,
                            ...electricbrainAuth0Secrets,
                            ...electricbrainGoogleSecrets,
                            ...electricbrainVapidSecrets,
                        ],
                        logConfiguration: {
                            logDriver: "awslogs",
                            options: {
                                "awslogs-group": lg,
                                "awslogs-region": region,
                                "awslogs-stream-prefix": "app",
                            },
                        },
                        // No container-level healthCheck — the ALB
                        // target groups' health checks on /health are
                        // the authoritative liveness signal for each
                        // endpoint. The runtime image is
                        // `apt-get install`'d without wget or curl, so
                        // a CMD-SHELL probe would have nothing to call.
                    },
                ]);
            }),
    });

    const result: ComputeResult = {
        cluster,
        serviceName: pulumi.output(undefined),
        attachToTargetGroups: ({ packheavyTgArn, electricbrainTgArn }) => {
            const service = new aws.ecs.Service("packheavy", {
                name: "packheavy",
                cluster: cluster.arn,
                desiredCount: 1,
                launchType: "FARGATE",
                taskDefinition: taskDef.arn,
                enableExecuteCommand: true,
                networkConfiguration: {
                    subnets: args.privateSubnetIds.apply((ids) => [ids[0]]),
                    securityGroups: [args.appSecurityGroupId],
                    assignPublicIp: false,
                },
                // Two loadBalancers entries — one task, two ports, each
                // registered with its own target group. ALB routes by
                // host header to the right TG.
                loadBalancers: [
                    {
                        targetGroupArn: packheavyTgArn,
                        containerName: "app",
                        containerPort: 4000,
                    },
                    {
                        targetGroupArn: electricbrainTgArn,
                        containerName: "app",
                        containerPort: 4001,
                    },
                ],
                // Rolling deploy: start the new task first and wait
                // for it to register healthy with both target groups
                // before draining the old one.
                deploymentMinimumHealthyPercent: 100,
                deploymentMaximumPercent: 200,
                waitForSteadyState: true,
            });
            (result as { serviceName: pulumi.Output<string | undefined> }).serviceName =
                service.name;
        },
    };

    return result;
}
