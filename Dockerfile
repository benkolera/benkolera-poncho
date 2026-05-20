# syntax=docker/dockerfile:1.7
#
# Multi-stage build for the benkolera-poncho bundle (electricbrain +
# packheavy in one BEAM release).
#
# IMPORTANT: the build context is the PARENT directory of this repo
# (~/src/gh/benkolera/), so that electricbrain/, packheavy/, and
# benkolera-poncho/ are all visible to COPY. Invoke as:
#
#   docker buildx build --platform linux/arm64 \
#     -f benkolera-poncho/Dockerfile \
#     -t <ecr-url>:<tag> .
#
# from ~/src/gh/benkolera/. The build-and-push.sh script handles this.

ARG ELIXIR_VERSION=1.19.5
ARG OTP_VERSION=28.0.2
ARG BUILDER_DEBIAN=bookworm-20260421-slim
ARG RUNNER_DEBIAN=bookworm-slim
ARG BUILDER_IMAGE="hexpm/elixir:${ELIXIR_VERSION}-erlang-${OTP_VERSION}-debian-${BUILDER_DEBIAN}"
ARG RUNNER_IMAGE="debian:${RUNNER_DEBIAN}"

# ---------- builder ----------
FROM ${BUILDER_IMAGE} AS builder

RUN apt-get update -y && apt-get install -y --no-install-recommends \
      build-essential git curl ca-certificates gnupg \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# Node.js 22 LTS for esbuild's JS bundling (electricbrain's assets pull
# in Schedule-X + temporal-polyfill as NPM deps). Debian Bookworm's apt
# nodejs is too old for the modern esbuild plugin ecosystem; Nodesource
# tracks current LTS. Packheavy has no NPM deps so this is electricbrain-
# driven, but it's cheap to have available for both.
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# RDS Postgres TLS bundle, baked into the runtime image below.
RUN curl -fsSL -o /tmp/rds-global-bundle.pem \
      https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem

WORKDIR /workspace

RUN mix local.hex --force && mix local.rebar --force

ENV MIX_ENV=prod

# Each app's assets pipeline runs from its own directory using its own
# mix.exs alias (`tailwind <app> --minify`, `esbuild <app> --minify`,
# `phx.digest`). That means each app needs its own deps installed.
# Layered to maximize cache reuse: mix.exs/lock first, then deps, then
# sources.

# ── electricbrain: deps ──
COPY electricbrain/mix.exs electricbrain/mix.lock electricbrain/
COPY electricbrain/config electricbrain/config
RUN cd electricbrain && mix deps.get --only prod && mix deps.compile

# ── electricbrain: npm deps (cached unless package*.json changes) ──
# Install BEFORE copying the rest of assets so the cache key for this
# layer is just the lockfile + manifest.
COPY electricbrain/assets/package.json electricbrain/assets/package-lock.json electricbrain/assets/
RUN cd electricbrain/assets && npm ci --prefer-offline --no-progress

# ── electricbrain: assets ──
# The subsequent COPY merges into the existing assets/ — node_modules
# from the npm ci step above is preserved (nothing in the build context
# overwrites it; .dockerignore excludes **/node_modules).
COPY electricbrain/assets electricbrain/assets
COPY electricbrain/priv electricbrain/priv
COPY electricbrain/lib electricbrain/lib
RUN cd electricbrain && mix assets.deploy

# ── packheavy: deps ──
COPY packheavy/mix.exs packheavy/mix.lock packheavy/
COPY packheavy/config packheavy/config
RUN cd packheavy && mix deps.get --only prod && mix deps.compile

# ── packheavy: assets ──
COPY packheavy/assets packheavy/assets
COPY packheavy/priv packheavy/priv
COPY packheavy/lib packheavy/lib
RUN cd packheavy && mix assets.deploy

# ── poncho: deps + release ──
# Path deps to ../electricbrain and ../packheavy resolve correctly inside
# the build context. Poncho's mix.exs has no top-level Phoenix/Ash deps;
# they come transitively. Mix will reuse the already-compiled bytecode
# from the dep directories' own _build trees where possible.
COPY benkolera-poncho/mix.exs benkolera-poncho/
COPY benkolera-poncho/mix.lock* benkolera-poncho/
COPY benkolera-poncho/config benkolera-poncho/config
RUN cd benkolera-poncho && mix deps.get --only prod && mix deps.compile

COPY benkolera-poncho/lib benkolera-poncho/lib
COPY benkolera-poncho/rel benkolera-poncho/rel

RUN cd benkolera-poncho && mix release benkolera_poncho

# ---------- runtime ----------
FROM ${RUNNER_IMAGE} AS runtime

RUN apt-get update -y && apt-get install -y --no-install-recommends \
      libstdc++6 openssl libncurses6 locales ca-certificates \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

COPY --from=builder /tmp/rds-global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem

RUN sed -i '/en_US.UTF-8/s/^# //g' /etc/locale.gen && locale-gen
ENV LANG=en_US.UTF-8 LANGUAGE=en_US:en LC_ALL=en_US.UTF-8

WORKDIR /app

RUN groupadd --system --gid 1000 app && \
    useradd  --system --uid 1000 --gid 1000 --home /app app && \
    chown app:app /app
USER app:app

COPY --from=builder --chown=app:app /workspace/benkolera-poncho/_build/prod/rel/benkolera_poncho ./

# Endpoints' ports come from PACKHEAVY_PORT and ELECTRICBRAIN_PORT
# (set in the ECS task definition). EXPOSE both so the local docker
# inspect / docker run output is accurate; ECS uses portMappings, not
# EXPOSE, for routing.
ENV HOME=/app PHX_SERVER=true
EXPOSE 4000 4001

CMD ["/app/bin/server"]
