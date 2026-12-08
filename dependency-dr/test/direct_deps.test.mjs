// run/direct_deps.exs against a real Mix project. Needs elixir on the PATH.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { directDeps } from "../lib/resolve-mix.mjs";
import { run } from "../lib/resolve.mjs";

const hasElixir = spawnSync("elixir", ["--version"]).status === 0;

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "dependency-dr-direct-deps-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const mixExs = `defmodule A.MixProject do
  use Mix.Project

  def project, do: [app: :a, version: "0.1.0", deps: deps()]

  defp deps do
    [
      {:jason, "~> 1.2"},
      {:oban_pro, "~> 1.8", repo: "oban"},
      {:idml, "~> 0.5", organization: "acme"},
      {:local, path: "../local"}
    ]
  end
end
`;

test("lists the direct deps without loading the project's config, which can need secrets CI doesn't have", { skip: !hasElixir && "no elixir" }, () => {
  const dir = project({
    "mix.exs": mixExs,
    "config/config.exs": 'import Config\nraise "config.exs needs a secret"\n',
    "config/runtime.exs": 'import Config\nraise "runtime.exs needs a secret"\n',
  });
  assert.deepEqual(Object.fromEntries(directDeps({ dir, run })), {
    jason: [{ package: "jason", kind: "hex", repo: "hexpm", file: "mix.exs", requirement: "~> 1.2" }],
    oban_pro: [{ package: "oban_pro", kind: "hex", repo: "oban", file: "mix.exs", requirement: "~> 1.8" }],
    idml: [{ package: "idml", kind: "hex", repo: "hexpm:acme", file: "mix.exs", requirement: "~> 0.5" }],
    local: [{ package: "local", kind: "other", repo: "hexpm", file: "mix.exs", requirement: "" }],
  });
});

const appExs = (app, deps) => `defmodule ${app.toUpperCase()}.MixProject do
  use Mix.Project

  def project, do: [app: :${app}, version: "0.1.0", build_path: "../../_build", deps_path: "../../deps", lockfile: "../../mix.lock", deps: [${deps}]]
end
`;

test("lists an umbrella's deps from each app's mix.exs", { skip: !hasElixir && "no elixir" }, () => {
  const dir = project({
    "mix.exs": 'defmodule U.MixProject do\n  use Mix.Project\n\n  def project, do: [apps_path: "apps", version: "0.1.0", deps: [{:credo, "~> 1.7", only: :dev}]]\nend\n',
    "apps/a/mix.exs": appExs("a", '{:jason, "~> 1.2"}'),
    "apps/b/mix.exs": appExs("b", '{:jason, "~> 1.4"}, {:a, in_umbrella: true}'),
  });
  const deps = Object.fromEntries(directDeps({ dir, run }));
  assert.deepEqual(deps.credo, [{ package: "credo", kind: "hex", repo: "hexpm", file: "mix.exs", requirement: "~> 1.7" }]);
  assert.deepEqual(deps.jason.map((d) => [d.file, d.requirement]).sort(), [["apps/a/mix.exs", "~> 1.2"], ["apps/b/mix.exs", "~> 1.4"]]);
  assert.equal(deps.a[0].kind, "other");
});

test("a mix.exs that raises fails with the exception, not a stack frame", { skip: !hasElixir && "no elixir" }, () => {
  const dir = project({ "mix.exs": 'defmodule A.MixProject do\n  use Mix.Project\n\n  def project, do: [app: :a, version: System.fetch_env!("NO_SUCH_VERSION_VAR")]\nend\n' });
  assert.throws(() => directDeps({ dir, run }), /couldn't list the project's dependencies: \*\* \(System\.EnvError\).*NO_SUCH_VERSION_VAR/);
});
