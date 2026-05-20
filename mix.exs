defmodule BenkoleraPoncho.MixProject do
  use Mix.Project

  def project do
    [
      app: :benkolera_poncho,
      version: "0.1.0",
      elixir: "~> 1.15",
      start_permanent: Mix.env() == :prod,
      aliases: aliases(),
      deps: deps(),
      releases: releases()
    ]
  end

  def application do
    [
      extra_applications: [:logger]
    ]
  end

  # Poncho deps: both Phoenix apps as path deps pointing at git
  # submodules under ./electricbrain/ and ./packheavy/. The submodule
  # SHAs in the parent commit pin exactly what's deployed — see
  # `git submodule status`. Transitive deps (phoenix, ash, ecto, …)
  # come along automatically; Mix resolves a single version per dep
  # across both. If a version conflict surfaces, bump the offending
  # app's mix.exs in its own repo, push, and bump the submodule here.
  defp deps do
    [
      {:electricbrain, path: "electricbrain"},
      {:packheavy, path: "packheavy"}
    ]
  end

  defp releases do
    [
      benkolera_poncho: [
        include_executables_for: [:unix],
        applications: [
          electricbrain: :permanent,
          packheavy: :permanent
        ],
        steps: [:assemble, :tar]
      ]
    ]
  end

  defp aliases do
    [
      # Run each app's assets.deploy from its own directory so the
      # tailwind/esbuild tasks find their app-scoped config keys and
      # output to the right priv/static. The release packages each app's
      # priv/ separately, so digests stay scoped per app.
      "assets.deploy": [
        "cmd --cd electricbrain mix assets.deploy",
        "cmd --cd packheavy mix assets.deploy"
      ]
    ]
  end
end
