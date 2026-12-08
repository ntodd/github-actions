# Prints the project's direct dependencies, for dependency-dr's resolve job.
# Run it with plain elixir from the project's directory:
#
#   elixir direct_deps.exs
#
# One tab-separated line per declaration, so a dep in two of an umbrella's
# apps has two:
#
#   dependency-dr <app> <hex package> <hex|other> <repo> <mix.exs> <requirement>
#
# It reads the deps as mix.exs declares them and needs none fetched. Mix
# tasks load config/config.exs, and mix run loads config/runtime.exs, which
# in many apps raises without the app's secrets. Compiling mix.exs with Mix
# started loads neither.
Mix.start()
Code.compile_file("mix.exs")

line = fn file, {app, req, opts} ->
  kind = if Enum.any?([:git, :github, :path, :in_umbrella], &Keyword.has_key?(opts, &1)), do: "other", else: "hex"
  repo = cond do
    opts[:organization] -> "hexpm:#{opts[:organization]}"
    opts[:repo] -> to_string(opts[:repo])
    true -> "hexpm"
  end
  IO.puts(Enum.join(["dependency-dr", app, opts[:hex] || app, kind, repo, file, req || ""], "\t"))
end
norm = fn
  {app, req} when is_binary(req) -> {app, req, []}
  {app, opts} when is_list(opts) -> {app, nil, opts}
  {app, req, opts} -> {app, req, opts}
end
for dep <- Mix.Project.config()[:deps] || [], do: line.("mix.exs", norm.(dep))
if Mix.Project.umbrella?() do
  for {app, path} <- Mix.Project.apps_paths() do
    deps = Mix.Project.in_project(app, path, fn _ -> Mix.Project.config()[:deps] || [] end)
    for dep <- deps, do: line.(Path.join(path, "mix.exs"), norm.(dep))
  end
end
