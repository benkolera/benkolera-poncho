defmodule BenkoleraPoncho.Release do
  @moduledoc """
  Release-time entrypoint for the bundled deploy. Delegates to each app's
  own Release.migrate/0 so per-app fix-ups (e.g. Packheavy's
  recompute_trip_leg_elevation_gain, Electricbrain's storage_up for its
  logical database on the shared RDS) stay owned by the app that knows
  about them.
  """

  def migrate do
    Electricbrain.Release.migrate()
    Packheavy.Release.migrate()
  end
end
