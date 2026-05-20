import Config

# Pull in both apps' compile-time config trees. Each app's config.exs ends
# with `import_config "#{config_env()}.exs"`, so this also picks up each
# app's env-specific config (prod.exs in releases). __DIR__ resolves to the
# importing app's config/ directory, so all the Path.expand("../assets",
# __DIR__) inside esbuild/tailwind config still points at the right tree.
#
# Keys these imports overlap on (`:ash`, `:spark`, `:logger`, `:phoenix`,
# `:elixir, :time_zone_database`, `:esbuild, :version`, `:tailwind, :version`)
# are set to identical values in both apps today. The keyword-merge
# semantics of `Config.config/2` keep both `:esbuild, :electricbrain` and
# `:esbuild, :packheavy` entries (and same for tailwind) — they live under
# different sub-keys.
import_config "../../electricbrain/config/config.exs"
import_config "../../packheavy/config/config.exs"
