import Config

# Both apps' prod.exs files are pulled in transitively via config.exs's
# import of each app's config.exs (which itself imports prod.exs via
# `import_config "#{config_env()}.exs"`). This file is intentionally
# empty — runtime config lives in runtime.exs.
