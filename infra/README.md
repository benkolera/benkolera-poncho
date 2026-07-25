# packheavy infrastructure

Pulumi (TypeScript) project that provisions the benkolera-poncho bundle
(packheavy + electricbrain in one BEAM) on AWS in ap-southeast-2.

**Tier 3 topology (cost-optimised):** one small EC2 host in a public
subnet runs the app container behind **Caddy** (TLS via Let's Encrypt,
host-based routing), talking to a private **RDS** Postgres. There is **no
ALB, no NAT gateway, and no interface VPC endpoints** — the host reaches
ECR / Secrets Manager / Auth0 / Google directly over the (free) Internet
Gateway. That trio used to cost ~US$126/mo between them.

```
User ──(packheavy.benkolera.com)──┐
User ──(electricbrain.benkolera.com)──┐
                                   ▼
                         EC2 t4g.small (public subnet, EIP)
                           ├─ Caddy :80/:443  ── TLS + host routing
                           │     ├─ packheavy.*     → 127.0.0.1:4000
                           │     └─ electricbrain.* → 127.0.0.1:4001
                           └─ poncho container (--network host)
                                 └─ BEAM :4000 + :4001
                                       │
                                       ▼
                         RDS db.t4g.micro (private subnets)
                           ├─ packheavy DB
                           └─ electricbrain DB
```

## Layout

```
infra/
├── Pulumi.yaml
├── Pulumi.prod.yaml          ← edit this with your values
├── index.ts                  ← composes the components
└── src/
    ├── network.ts            ← VPC, subnets, host SG + db SG (no NAT/endpoints)
    ├── secrets.ts            ← random app secrets (SECRET_KEY_BASE etc)
    ├── database.ts           ← RDS db.t4g.micro Postgres (private)
    ├── registry.ts           ← ECR repository
    ├── identity.ts           ← Auth0 application + Google connection + allowlist Action
    └── host.ts               ← EC2 host, IAM, EIP, Caddy + poncho via cloud-init, DNS
```

## How the host boots

`host.ts` renders a cloud-init `user-data` script that, on first boot:

1. installs Docker + `jq`;
2. writes `/opt/poncho/run.sh` and a `poncho.service` systemd unit;
3. writes `/etc/caddy/Caddyfile` and starts Caddy as an always-restart
   container (host network, cert volume);
4. starts `poncho.service`.

`run.sh` (the service's `ExecStart`) logs in to ECR, `docker pull`s the
tag named in the `/poncho/image-tag` SSM parameter, materialises
`/run/poncho.env` by fetching secret **values** from Secrets Manager at
runtime (only ARNs live in user-data / Pulumi state), then execs the
container in the foreground so systemd supervises it. The container still
self-migrates on boot (`rel/overlays/bin/server` runs `./migrate` first).

Shell access is via **SSM Session Manager** — there is no open SSH port:

```sh
aws ssm start-session --target $(pulumi stack output hostInstanceId)
# then e.g. journalctl -u poncho -f    /    docker logs -f caddy
```

## State backend

Pulumi state lives in S3 + KMS in your own AWS account — no Pulumi Cloud.
Bootstrap once:

```sh
./scripts/bootstrap-state.sh
```

Idempotent. It prints the `pulumi login` + `pulumi stack init` commands.

## First-time setup

1. **AWS credentials** — `aws sso login` (or equivalent).
2. **Edit `Pulumi.prod.yaml`**: `packheavy:domain`, `packheavy:hostedZoneId`,
   keep `packheavy:running: "true"`.
3. `cd infra && npm install`
4. `./scripts/bootstrap-state.sh` (once per account)
5. `pulumi login "s3://packheavy-pulumi-state-<account-id>-ap-southeast-2?region=ap-southeast-2"`
6. `pulumi stack init prod --secrets-provider="awskms://alias/packheavy-pulumi?region=ap-southeast-2"`
7. `pulumi preview` — eyeball every resource.
8. `pulumi up` — first run ~10 min (RDS provision). Caddy issues certs on
   first boot once the A-records resolve to the EIP, so give DNS + ACME a
   minute after the instance is up before the sites go green.

## Build + push + deploy the app image

The ECR repo is created by `pulumi up`. Then:

```sh
./scripts/build-and-push.sh              # tag = short git SHA
./scripts/build-and-push.sh v0.1.0       # explicit tag
```

This builds the ARM64 image, pushes to ECR, updates the
`/poncho/image-tag` SSM parameter (and Pulumi config, to keep them in
sync), and fires an SSM Run Command that restarts `poncho.service` on the
host. **No `pulumi up` needed for app deploys** — only infra changes need
that. The whole rollout is ~30s. Set `SKIP_DEPLOY=1` to build/push only.

To bump submodules and deploy in one step: `./scripts/release.sh`.

## Seed the user account (one-time)

In prod the password strategy is gated to dev/test, so prod users are
created on **first Auth0 sign-in** — the post-login allowlist Action
(`packheavy:allowedEmails`, comma-separated) gates which addresses can
complete login, so first-sign-in upsert is the seed.

## Hibernate (park the app)

```sh
pulumi config set packheavy:running false
pulumi up
```

Destroys the EC2 host + EIP + RDS instance (final snapshot taken as
`packheavy-final`) + the A-records. Keeps: VPC + subnets + IGW (free),
Route53 zone (~$0.50/mo), ECR repo + images (~$0.30/mo), final RDS
snapshot (~$2/mo), Secrets Manager secrets (~$3.60/mo), S3 notes bucket,
the `/poncho/image-tag` SSM param.

**Park cost: ~$7/mo. Running cost: ~$46/mo (~$70 AUD).**

## Unpark

```sh
pulumi config set packheavy:running true
pulumi up
```

RDS restores from `packheavy-final`; the EC2 host recreates and
re-bootstraps from cloud-init (fresh ECR pull of the current tag, fresh
Caddy certs). ~10 min, dominated by the RDS restore. The EIP is new, so
the A-records update automatically.

## Cost breakdown (running, USD/mo, approx)

| Item | ~USD/mo |
|---|---:|
| EC2 t4g.small (on-demand) | 15 |
| EBS gp3 root 30 GB | 2.4 |
| Public IPv4 (EIP, in use) | 4 |
| RDS db.t4g.micro + 20 GB gp3 + backups | 21 |
| Secrets Manager (9 secrets) | 3.6 |
| Route53 / KMS / ECR / S3 | ~2 |
| **Total** | **~$46** |

Further trims if needed: drop to `t4g.micro` (−$8, if 1 GB holds both
BEAMs), a Compute Savings Plan on the instance (−~35%), or fold the 8
static secrets into free SSM Parameter Store (−$3).

## Auth0 SSO (Google federation)

Flipping `packheavy:enableAuth0: "true"` provisions an Auth0 application,
a Google connection, and a post-login allowlist Action. **No NAT gateway
is needed** — the host reaches Auth0's tenant endpoints directly over the
Internet Gateway.

Order of operations (chicken-and-egg with Google OAuth's redirect URI):

1. **First `pulumi up` with `enableAuth0: false`** to provision the host,
   RDS, DNS, etc.
2. **Create the Auth0 tenant manually** at [auth0.com](https://auth0.com)
   — Auth0 doesn't expose tenant creation via API. Then create a
   Machine-to-Machine app authorised for the Management API with
   read/create/update/delete on clients, connections, actions, and
   `update:trigger_bindings`. Note its Domain / Client ID / Client Secret.
3. Create a Google OAuth client at
   [console.cloud.google.com → Credentials](https://console.cloud.google.com/apis/credentials).
   Authorised JS origin: `https://packheavy.benkolera.com`.
4. **Set the six secrets** (`allowedEmails`, `googleClientId`,
   `googleClientSecret`, `auth0Domain`, `auth0MgmtClientId`,
   `auth0MgmtClientSecret`) then `packheavy:enableAuth0 true`.
5. **`pulumi up`** — provisions the Auth0 app, Google connection, and
   allowlist Action, and prints `auth0GoogleRedirectUri`.
6. **Add that exact URL** as an Authorised redirect URI on the Google
   OAuth client.
7. Redeploy so the new `AUTH0_*` env take effect:
   `./scripts/build-and-push.sh`.
8. Open `https://packheavy.benkolera.com`, sign in — first sign-in
   upserts the user.

## Useful commands

```sh
# Stack outputs (host IP, instance id, ECR URL, RDS endpoint, …)
pulumi stack output

# Shell into the host (no SSH port; uses SSM)
aws ssm start-session --target $(pulumi stack output hostInstanceId)

# Tail app logs (from inside the SSM session)
journalctl -u poncho -f

# Resource count
pulumi stack export | jq '.deployment.resources | length'
```
