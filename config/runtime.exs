import Config

# Single source of truth for runtime config in the bundled release.
# The release boot only runs THIS file — neither electricbrain's nor
# packheavy's own runtime.exs is executed when bundled. Every env var
# read by either app's standalone runtime.exs must be re-read here, in
# per-app-namespaced form (PACKHEAVY_*, ELECTRICBRAIN_*) so the two
# apps' configs can't shadow each other.

# Enable both endpoints' HTTP servers when PHX_SERVER is set (release
# script bin/server sets this).
if System.get_env("PHX_SERVER") do
  config :packheavy, PackheavyWeb.Endpoint, server: true
  config :electricbrain, ElectricbrainWeb.Endpoint, server: true
end

if config_env() == :prod do
  # ── Shared DB connection (one RDS instance, two logical databases) ──

  database_host =
    System.get_env("DATABASE_HOST") ||
      raise "environment variable DATABASE_HOST is missing"

  database_user =
    System.get_env("DATABASE_USER") ||
      raise "environment variable DATABASE_USER is missing"

  database_password =
    System.get_env("DATABASE_PASSWORD") ||
      raise "environment variable DATABASE_PASSWORD is missing"

  database_port = String.to_integer(System.get_env("DATABASE_PORT", "5432"))

  pool_size = String.to_integer(System.get_env("POOL_SIZE") || "10")

  maybe_ipv6 = if System.get_env("ECTO_IPV6") in ~w(true 1), do: [:inet6], else: []

  # RDS rejects unencrypted connections. The runtime Dockerfile stage
  # bakes the AWS global CA bundle into the image; verify against it and
  # pin SNI to the RDS endpoint hostname. Same TLS posture as packheavy
  # standalone.
  #
  # `DATABASE_SSL=false` opts out — only meaningful for local docker
  # smoke testing against a plain Postgres container that has no TLS.
  # Prod never sets this, so SSL stays on by default.
  ssl_opts =
    if System.get_env("DATABASE_SSL", "true") == "false" do
      false
    else
      [
        cacertfile: "/etc/ssl/certs/rds-global-bundle.pem",
        verify: :verify_peer,
        server_name_indication: String.to_charlist(database_host),
        customize_hostname_check: [
          match_fun: :public_key.pkix_verify_hostname_match_fun(:https)
        ]
      ]
    end

  build_repo_config = fn database_name ->
    [
      hostname: database_host,
      username: database_user,
      password: database_password,
      database: database_name,
      port: database_port,
      pool_size: pool_size,
      socket_options: maybe_ipv6,
      ssl: ssl_opts
    ]
  end

  # ── Packheavy ─────────────────────────────────────────────────────────

  packheavy_database_name =
    System.get_env("PACKHEAVY_DATABASE_NAME") ||
      raise "environment variable PACKHEAVY_DATABASE_NAME is missing"

  config :packheavy, Packheavy.Repo, build_repo_config.(packheavy_database_name)

  packheavy_host =
    System.get_env("PACKHEAVY_HOST") ||
      raise "environment variable PACKHEAVY_HOST is missing"

  packheavy_port = String.to_integer(System.get_env("PACKHEAVY_PORT") || "4000")

  packheavy_secret_key_base =
    System.get_env("PACKHEAVY_SECRET_KEY_BASE") ||
      raise "environment variable PACKHEAVY_SECRET_KEY_BASE is missing"

  config :packheavy, PackheavyWeb.Endpoint,
    url: [host: packheavy_host, port: 443, scheme: "https"],
    http: [ip: {0, 0, 0, 0, 0, 0, 0, 0}, port: packheavy_port],
    check_origin: ["https://#{packheavy_host}"],
    secret_key_base: packheavy_secret_key_base

  config :packheavy,
    token_signing_secret:
      System.get_env("PACKHEAVY_TOKEN_SIGNING_SECRET") ||
        raise("Missing environment variable `PACKHEAVY_TOKEN_SIGNING_SECRET`!")

  # Auth0 — two separate applications in the same tenant (or different
  # tenants — env vars don't constrain that). Each app gets its own
  # client_id/secret so a credential rotation on one doesn't disrupt
  # the other; both share access to the same tenant's allowlist Action.
  config :packheavy,
    auth0_base_url:
      System.get_env("PACKHEAVY_AUTH0_DOMAIN") ||
        raise("Missing environment variable `PACKHEAVY_AUTH0_DOMAIN`!"),
    auth0_client_id:
      System.get_env("PACKHEAVY_AUTH0_CLIENT_ID") ||
        raise("Missing environment variable `PACKHEAVY_AUTH0_CLIENT_ID`!"),
    auth0_client_secret:
      System.get_env("PACKHEAVY_AUTH0_CLIENT_SECRET") ||
        raise("Missing environment variable `PACKHEAVY_AUTH0_CLIENT_SECRET`!"),
    auth0_redirect_uri: "https://#{packheavy_host}/auth"

  config :packheavy, :dns_cluster_query, System.get_env("PACKHEAVY_DNS_CLUSTER_QUERY")

  # ── Electricbrain ─────────────────────────────────────────────────────

  electricbrain_database_name =
    System.get_env("ELECTRICBRAIN_DATABASE_NAME") ||
      raise "environment variable ELECTRICBRAIN_DATABASE_NAME is missing"

  config :electricbrain, Electricbrain.Repo, build_repo_config.(electricbrain_database_name)

  electricbrain_host =
    System.get_env("ELECTRICBRAIN_HOST") ||
      raise "environment variable ELECTRICBRAIN_HOST is missing"

  electricbrain_port = String.to_integer(System.get_env("ELECTRICBRAIN_PORT") || "4001")

  electricbrain_secret_key_base =
    System.get_env("ELECTRICBRAIN_SECRET_KEY_BASE") ||
      raise "environment variable ELECTRICBRAIN_SECRET_KEY_BASE is missing"

  config :electricbrain, ElectricbrainWeb.Endpoint,
    url: [host: electricbrain_host, port: 443, scheme: "https"],
    http: [ip: {0, 0, 0, 0, 0, 0, 0, 0}, port: electricbrain_port],
    check_origin: ["https://#{electricbrain_host}"],
    secret_key_base: electricbrain_secret_key_base

  config :electricbrain,
    token_signing_secret:
      System.get_env("ELECTRICBRAIN_TOKEN_SIGNING_SECRET") ||
        raise("Missing environment variable `ELECTRICBRAIN_TOKEN_SIGNING_SECRET`!")

  # Electricbrain's own Auth0 application — separate client from
  # packheavy's. Tenant may be the same (typical) or different (allowed).
  config :electricbrain,
    auth0_base_url:
      System.get_env("ELECTRICBRAIN_AUTH0_DOMAIN") ||
        raise("Missing environment variable `ELECTRICBRAIN_AUTH0_DOMAIN`!"),
    auth0_client_id:
      System.get_env("ELECTRICBRAIN_AUTH0_CLIENT_ID") ||
        raise("Missing environment variable `ELECTRICBRAIN_AUTH0_CLIENT_ID`!"),
    auth0_client_secret:
      System.get_env("ELECTRICBRAIN_AUTH0_CLIENT_SECRET") ||
        raise("Missing environment variable `ELECTRICBRAIN_AUTH0_CLIENT_SECRET`!"),
    auth0_redirect_uri: "https://#{electricbrain_host}/auth"

  # Google Calendar (electricbrain only — packheavy has no calendar
  # integration). Optional: if unset, the Settings page reports a
  # config error when the user tries to connect. These are a SEPARATE
  # Google OAuth client from any Auth0-managed Google sign-in
  # connection — they need Calendar API scopes, provisioned manually
  # in Google Cloud Console.
  if google_client_id = System.get_env("GOOGLE_CLIENT_ID") do
    config :electricbrain,
      google_client_id: google_client_id,
      google_client_secret:
        System.get_env("GOOGLE_CLIENT_SECRET") ||
          raise("Missing environment variable `GOOGLE_CLIENT_SECRET`!")
  end

  # Oura ring OAuth (electricbrain only — feeds the meals adaptive
  # TDEE and daily calorie-burn metrics). Optional: the meal settings
  # card hides itself when unset. Register the app at
  # https://cloud.ouraring.com/oauth/applications with redirect URI
  # https://<electricbrain host>/oauth/oura/callback.
  if oura_client_id = System.get_env("OURA_CLIENT_ID") do
    config :electricbrain,
      oura_client_id: oura_client_id,
      oura_client_secret:
        System.get_env("OURA_CLIENT_SECRET") ||
          raise("Missing environment variable `OURA_CLIENT_SECRET`!")
  end

  # Electricbrain note image uploads — S3 adapter is wired when
  # NOTES_BUCKET is present (set by infra/src/compute.ts). Without it,
  # the app falls back to the in-process Memory adapter, which only
  # makes sense in dev/test. AWS credentials come from the default
  # chain (ECS task role in prod).
  if notes_bucket = System.get_env("NOTES_BUCKET") do
    config :electricbrain,
      notes_image_store_adapter: Electricbrain.Notes.ImageStore.S3,
      notes_image_store: [
        bucket: notes_bucket,
        region: System.get_env("AWS_REGION") || "ap-southeast-2",
        presign_ttl: String.to_integer(System.get_env("NOTES_PRESIGN_TTL", "3600"))
      ]
  end

  # Web push (VAPID) — electricbrain-only. Generated once via
  # `mix generate.vapid.keys` and stored in Pulumi config. If
  # ELECTRICBRAIN_VAPID_PUBLIC_KEY is unset, the Settings page shows a
  # "not configured" warning and the notification scheduler still
  # runs but sends to zero subscriptions.
  if vapid_public_key = System.get_env("ELECTRICBRAIN_VAPID_PUBLIC_KEY") do
    config :web_push_elixir,
      vapid_public_key: vapid_public_key,
      vapid_private_key:
        System.get_env("ELECTRICBRAIN_VAPID_PRIVATE_KEY") ||
          raise("Missing environment variable `ELECTRICBRAIN_VAPID_PRIVATE_KEY`!"),
      vapid_subject:
        System.get_env("ELECTRICBRAIN_VAPID_SUBJECT") || "mailto:admin@example.com"
  end

  config :electricbrain, :dns_cluster_query, System.get_env("ELECTRICBRAIN_DNS_CLUSTER_QUERY")
end
