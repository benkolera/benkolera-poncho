# benkolera-poncho

Deployment shell that bundles [electric-brain] and [pack-heavy] into one
BEAM release, running in one container on a single small EC2 host behind
Caddy. Each app keeps its own repo, its own CI, and its own standalone
dev workflow — this repo only exists to ship them together.

Both apps live here as git submodules; the parent commit pins the
exact SHA of each. Whatever this repo is checked out at IS what's
deployed — `git checkout <old-sha> && git submodule update --recursive`
reproduces any past release.

[electric-brain]: https://github.com/benkolera/electric-brain
[pack-heavy]: https://github.com/benkolera/pack-heavy

## Architecture

```mermaid
flowchart LR
    user([User])

    user -->|"packheavy.benkolera.com"| caddy
    user -->|"electricbrain.benkolera.com"| caddy

    subgraph aws["AWS · ap-southeast-2"]
      subgraph host["EC2 t4g.small · public subnet · EIP"]
        direction TB
        caddy["Caddy :443<br/>TLS + host routing"]
        subgraph ctr["poncho container (--network host)"]
          beam["BEAM<br/>benkolera_poncho release"]
          beam --- pk["PackheavyWeb<br/>Endpoint :4000"]
          beam --- eb["ElectricbrainWeb<br/>Endpoint :4001"]
        end
        caddy -->|host: packheavy| pk
        caddy -->|host: electricbrain| eb
      end

      subgraph rds["RDS db.t4g.micro · Postgres 16 · private"]
        direction TB
        pkdb[("packheavy")]
        ebdb[("electricbrain")]
      end

      pk --> pkdb
      eb --> ebdb
    end

    pk -.->|OAuth sign-in| auth0[Auth0 Tenant<br/>2 client apps]
    eb -.->|OAuth sign-in| auth0
    eb -.->|push events| gcal[Google<br/>Calendar API]
```

One host, one container, one RDS instance — both apps share every
piece of infrastructure. The boundaries that *do* exist
(separate logical DBs, separate Auth0 client apps, separate session
cookies + signing secrets) protect data and credentials without
duplicating runtime.

## Why one BEAM, not two

The obvious alternative is two separate containers/hosts (or an
umbrella with clustered nodes). For a couple of personal apps with
near-zero traffic, that's strictly more cost and operational surface
for no benefit — one BEAM on one host serves both apps, all users,
all background jobs, and all LiveView sockets on a ~$46/mo footprint
(see `infra/README.md` for the line-item breakdown).

The two-container shape buys nothing at this scale:

- Both apps run *all the time* — there's no autoscaling decision to
  make. A single steady process is the right shape.
- Crash isolation is theoretical: a panic in either supervision tree
  is just as recoverable inside one BEAM (the offending app
  restarts; OTP doesn't take down siblings). Worst case both
  endpoints reboot, ~5s downtime.
- Cross-deploy concerns are nil: deploys are manual, infrequent, and
  serialized through the same host either way.
- Independent versioning is preserved by the submodule pins, not by
  separate runtime processes.

The setup is also a poncho, not an umbrella, so neither app's
`mix.exs` knows about the other. Each app can be developed, tested,
and even deployed standalone (`mix phx.server` from
`~/src/gh/benkolera/electricbrain`) without touching this repo.

If/when one app's traffic justifies horizontal scaling, libcluster
(via DNSCluster, already in both apps' deps) can fan a single image
across multiple hosts/tasks without any of this needing to
change — the per-app PubSub names + cookie keys are already
collision-free.

## Layout

```
benkolera-poncho/
├── .gitmodules              # pins electric-brain + pack-heavy SHAs
├── electricbrain/           # submodule (electric-brain repo)
├── packheavy/               # submodule (pack-heavy repo)
├── mix.exs                  # path deps to ./electricbrain + ./packheavy,
│                            #   releases block bundles both as :permanent
├── config/
│   ├── config.exs           # imports both submodules' compile-time configs
│   ├── runtime.exs          # SOLE runtime config — the apps' own
│   │                        #   runtime.exs files are NOT executed by
│   │                        #   this release; per-app env vars are
│   │                        #   namespaced (PACKHEAVY_*, ELECTRICBRAIN_*)
│   └── prod.exs / dev.exs / test.exs   # mostly empty markers
├── lib/benkolera_poncho/
│   └── release.ex           # delegates migrate to each app's own
│                            #   Release module (preserves per-app
│                            #   fixups like electricbrain's storage_up
│                            #   and packheavy's TripLeg recompute)
├── rel/overlays/bin/
│   ├── migrate              # release-eval: BenkoleraPoncho.Release.migrate
│   └── server               # bin/server: ./migrate, then ./benkolera_poncho start
├── Dockerfile               # multi-stage ARM64 → Debian slim, ~99 MB
├── .dockerignore
└── infra/                   # Pulumi (TypeScript) — see "Infrastructure"
```

## Local development

Day-to-day app work happens in the standalone clones, not in the
submodule checkouts inside this repo:

```
cd ~/src/gh/benkolera/electricbrain   # or packheavy
mix phx.server
```

Each app has its own dev DB, its own port (both default 4000 — only
run one at a time, or set `PORT` to avoid clash), its own auth setup,
its own everything. This repo never enters the picture until you want
to deploy.

Locally testing the *bundled* release (rare — usually you trust the
prod build):

```
cd ~/src/gh/benkolera/benkolera-poncho
MIX_ENV=prod mix deps.get
MIX_ENV=prod mix assets.deploy
MIX_ENV=prod mix release benkolera_poncho
# … then run _build/prod/rel/benkolera_poncho/bin/server with the
# env vars listed in config/runtime.exs
```

For full Docker smoke testing, see `Dockerfile` header — it runs
against a throwaway containerized Postgres on a separate docker
network.

## Release workflow

```mermaid
flowchart LR
    dev[Develop in<br/>standalone clone]
    dev -->|"git push"| github[(GitHub<br/>electric-brain<br/>pack-heavy)]

    github -->|"submodule update<br/>--remote"| bump[Bump submodule<br/>pointers in poncho]

    bump -->|"git commit"| sha[New poncho<br/>SHA]

    sha -->|"docker buildx"| image[ARM64 image<br/>~99 MB]

    image -->|"docker push"| ecr[(ECR<br/>packheavy:&lt;sha&gt;)]

    ecr -->|"SSM param bump<br/>+ SSM restart"| roll[host: docker pull<br/>+ restart poncho.service]

    roll --> migrate[bin/server:<br/>migrate, then start]
```

`release.sh` runs the whole chain end-to-end; `build-and-push.sh`
picks up from the SHA step (use it when you've manually bumped a
submodule to a specific commit). Either way the poncho commit is
what gets tagged and shipped — there's no "what was in the working
dir at build time" ambiguity.

The release.sh script wraps the typical "ship the latest of
everything" flow:

```
cd ~/src/gh/benkolera/benkolera-poncho
./infra/scripts/release.sh
```

That does:

1. `git submodule update --init --remote --recursive` — fast-forwards
   both submodules to their `origin/main` tips.
2. If either submodule pointer moved, commits a `Bump submodules:
   electricbrain → X, packheavy → Y` and continues. If neither moved,
   builds whatever the current poncho commit pins.
3. Calls `./infra/scripts/build-and-push.sh`:
   - `docker buildx build` ARM64 image from this repo (build context
     is the repo root; the Dockerfile sees `electricbrain/` and
     `packheavy/` as ordinary subdirs because they're submodule
     checkouts).
   - Pushes to the existing `packheavy` ECR repo with the poncho's
     short git SHA as the tag.
   - Overwrites the `/poncho/image-tag` SSM parameter (and Pulumi
     config, to keep them in sync) with the new SHA, then fires an SSM
     Run Command that restarts `poncho.service` on the host — which
     `docker pull`s the new tag and self-migrates on boot. No `pulumi
     up` needed for app deploys.

For an explicit electricbrain SHA (not the tip):

```
cd electricbrain
git fetch ; git checkout <sha>
cd ..
git add electricbrain
git commit -m "Pin electricbrain to <sha> for X"
./infra/scripts/build-and-push.sh
```

`SKIP_DEPLOY=1` on `build-and-push.sh` builds + pushes the image to
ECR but skips the SSM tag bump + restart, useful for verifying the
build before rolling the host.

AWS access: both scripts need `AWS_PROFILE` in the env (typically
`AdministratorAccess-…`) and a valid SSO session (`aws sso login`).
Pulumi reads the same creds chain.

## Routing

Caddy on the host reverse-proxies by host header to the two BEAM
endpoints on localhost (the container runs `--network host`):

| Host                            | Proxied to     | App           |
| ------------------------------- | -------------- | ------------- |
| `packheavy.benkolera.com`       | 127.0.0.1:4000 | packheavy     |
| `electricbrain.benkolera.com`   | 127.0.0.1:4001 | electricbrain |

Caddy terminates TLS with free Let's Encrypt certs (auto-renewed;
no ACM). Two Route53 A-records point both subdomains at the host's
Elastic IP.

## Database

One RDS `db.t4g.micro` (Postgres 16), two logical databases on it:
`packheavy` (provisioned by Pulumi as the instance's primary
database) and `electricbrain` (created lazily on first boot by
`Electricbrain.Release.migrate/0` via `storage_up`, which is
idempotent on subsequent boots). The database boundary prevents
table-name collisions — both apps have a `users` table from
`ash_authentication`, for example.

## Infrastructure

Pulumi project (TypeScript) under `infra/`. The state lives in an
S3 backend with KMS-encrypted secrets; the project name and S3
state path remain `packheavy-infra` (cosmetic — they predate the
poncho and renaming would orphan the state).

Modules in `infra/src/`:

- `network.ts` — VPC across 2 AZs, public + private subnets, host SG
  (80/443 from the world) + DB SG. **No NAT gateway and no interface
  VPC endpoints** — the public-subnet host reaches AWS + Auth0 +
  Google directly over the Internet Gateway.
- `database.ts` — RDS db.t4g.micro (private subnets) with managed
  master password (auto-rotated into SecretsManager).
- `registry.ts` — ECR repo `packheavy`, 10-image lifecycle limit.
- `secrets.ts` — random SecretsManager secrets for each app's
  `SECRET_KEY_BASE` and `TOKEN_SIGNING_SECRET`, plus SecretsManager
  wrappers around the user-provided electricbrain Google Calendar
  client secret and VAPID private key.
- `identity.ts` — Auth0 tenant + two separate `auth0.Client`
  resources (one per app, both with their subdomain as callback +
  logout URL), shared Google connection + email-allowlist Action.
- `host.ts` — the whole compute + edge layer: one `t4g.small` EC2
  host (public subnet, EIP), its IAM instance profile (ECR pull,
  SecretsManager read, S3 notes, SSM), a cloud-init `user-data` that
  installs Docker + Caddy and runs the poncho container, the
  `/poncho/image-tag` SSM parameter, the private `electricbrain-notes-*`
  S3 bucket (SSE-AES256, versioned, public access blocked), and the
  two Route53 A-records → the EIP.
- `scripts/bootstrap-state.sh` — one-shot creator for the S3 state
  bucket + KMS key (historical; safe to ignore unless re-bootstrapping
  the AWS account).

Park/unpark to save EC2 + RDS costs when not in use:
`npm run park` / `npm run unpark` (sets `packheavy:running=false/true`
and runs `pulumi up`). Park ~$7/mo, running ~$46/mo — see
`infra/README.md`.

## Environment variables

The bundled `config/runtime.exs` reads (all required in prod unless
noted):

- **DB (shared instance)**: `DATABASE_HOST`, `DATABASE_USER`,
  `DATABASE_PASSWORD`, `DATABASE_PORT` (default 5432),
  `POOL_SIZE` (default 10), `DATABASE_SSL` (set `false` to disable
  TLS — for local docker testing against a plain Postgres; defaults
  to RDS-style TLS with `/etc/ssl/certs/rds-global-bundle.pem`).
- **Per app**:
  `{PACKHEAVY|ELECTRICBRAIN}_DATABASE_NAME`,
  `{PACKHEAVY|ELECTRICBRAIN}_HOST`,
  `{PACKHEAVY|ELECTRICBRAIN}_PORT` (default 4000 / 4001),
  `{PACKHEAVY|ELECTRICBRAIN}_SECRET_KEY_BASE`,
  `{PACKHEAVY|ELECTRICBRAIN}_TOKEN_SIGNING_SECRET`,
  `{PACKHEAVY|ELECTRICBRAIN}_AUTH0_DOMAIN`,
  `{PACKHEAVY|ELECTRICBRAIN}_AUTH0_CLIENT_ID`,
  `{PACKHEAVY|ELECTRICBRAIN}_AUTH0_CLIENT_SECRET`.
- **Electricbrain only (optional)**:
  `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (Google Calendar push
  — if absent, the Settings page reports "not configured" when a
  user tries to connect).
- **Electricbrain note image uploads**: `NOTES_BUCKET`, `AWS_REGION`.
  When `NOTES_BUCKET` is set, electricbrain stores note image bytes
  in the private `electricbrain-notes-*` bucket via presigned GETs
  at render time. Credentials come from the host's IAM instance role
  (`poncho-host-app` inline policy grants Get/Put/Delete on
  `/notes/*`).

All materialised into the container's env file by the host's `run.sh`
(`infra/src/host.ts`); secret-shaped ones are fetched from
SecretsManager at container start via the instance role.
