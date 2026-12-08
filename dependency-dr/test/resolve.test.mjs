// lib/resolve-mix.mjs and lib/resolve-npm.mjs against a directory of real
// files, with a stub in place of mix and npm that edits them the way
// those do.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseIgnore } from "../lib/resolve.mjs";
import { resolveMix } from "../lib/resolve-mix.mjs";
import { resolveNpm } from "../lib/resolve-npm.mjs";
import { npmTarball } from "../lib/npmlock.mjs";

const cutoff = new Date("2026-06-01T00:00:00Z");
const old = "2026-01-01T00:00:00Z";
const fresh = "2026-06-10T00:00:00Z";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "dependency-dr-resolve-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}
const read = (dir, path) => readFileSync(join(dir, path), "utf8");

const hexLine = (name, version) => `  "${name}": {:hex, :${name}, "${version}", "aa${version.replace(/\D/g, "")}", [:mix], [], "hexpm", "bb${version.replace(/\D/g, "")}"},\n`;
const mixLock = (versions) => `%{\n${Object.entries(versions).map(([n, v]) => hexLine(n, v)).join("")}}\n`;
const mixExs = (deps) => `defmodule A.MixProject do\n  defp deps do\n    [\n${deps.map((d) => `      ${d}`).join(",\n")}\n    ]\n  end\nend\n`;
const dep = (name, requirement, file = "mix.exs", kind = "hex", repo = "hexpm") => ["dependency-dr", name, name, kind, repo, file, requirement].join("\t");

// Stands in for elixir and mix. `deps.update name` reads the requirement
// out of the mix.exs files and locks the newest of `available` that
// satisfies it, or fails like Hex does.
function fakeMix({ deps, available, calls = [] }) {
  return (cmd, args, { cwd }) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "elixir") return { status: 0, stdout: `Compiling...\n${deps.join("\n")}\n`, stderr: "" };
    const name = args[1];
    const requirement = /\{:(\w+), "([^"]+)"/g;
    const declared = [...read(cwd, "mix.exs").matchAll(requirement)].find((m) => m[1] === name)?.[2] ?? "";
    calls.push(`requirement ${declared}`);
    const exact = /^== (.*)$/.exec(declared)?.[1];
    const prefix = /^~> (\d+)\./.exec(declared)?.[1];
    const pick = available[name].filter((v) => (exact ? v === exact : prefix ? v.startsWith(`${prefix}.`) : true)).at(-1);
    if (!pick) return { status: 1, stdout: "", stderr: "Resolving Hex dependencies...\n** (Mix) Hex dependency resolution failed\n" };
    const lock = read(cwd, "mix.lock").replace(new RegExp(`  "${name}": .*\\n`), hexLine(name, pick));
    writeFileSync(join(cwd, "mix.lock"), lock);
    return { status: 0, stdout: "", stderr: "" };
  };
}

const hex = (packages) => ({ package: async (name) => (packages[name] ? { name, sourceUrl: "", releases: packages[name].map(([version, publishedAt, retired = false]) => ({ version, publishedAt, retired })) } : null) });

test("mix: an update inside the requirement changes only mix.lock, pinned to the target", async () => {
  const lock = mixLock({ jason: "1.2.2", plug: "1.14.0" });
  const exs = mixExs(['{:jason, "~> 1.2"}', '{:plug, "~> 1.14"}']);
  const dir = project({ "mix.lock": lock, "mix.exs": exs });
  const calls = [];
  const run = fakeMix({ deps: [dep("jason", "~> 1.2"), dep("plug", "~> 1.14")], available: { jason: ["1.2.2", "1.4.4", "1.5.0"] }, calls });
  const out = await resolveMix({ dir, run, hex: hex({ jason: [["1.4.4", old], ["1.5.0", fresh]], plug: [["1.14.0", old]] }), cutoff });

  assert.equal(out.updates.length, 1);
  const [u] = out.updates;
  assert.deepEqual([u.name, u.from, u.to, u.requirement], ["jason", "1.2.2", "1.4.4", null]);
  assert.deepEqual(Object.keys(u.files), ["mix.lock"]);
  assert.match(u.files["mix.lock"], /"jason": \{:hex, :jason, "1\.4\.4"/);
  // 1.5.0 is too new, so mix resolved against an exact pin and not the range.
  assert.ok(calls.includes("requirement == 1.4.4"));
  assert.deepEqual([read(dir, "mix.lock"), read(dir, "mix.exs")], [lock, exs]);
});

// `mix deps.update` leaves the line of a package nothing requires any
// more, and `mix deps.unlock --check-unused` fails on it.
test("mix: a package the update leaves with nothing requiring it is dropped from the lock", async () => {
  const requiring = (name, version, apps) => hexLine(name, version).replace("[:mix], []", `[:mix], [${apps.map((a) => `{:${a}, "~> 1.0", [hex: :${a}, repo: "hexpm", optional: false]}`).join(", ")}]`);
  const rest = hexLine("comeonin", "5.4.0") + hexLine("elixir_make", "0.9.0") + hexLine("mime", "2.0.7") + requiring("plug", "1.20.4", ["mime"]);
  const lock = `%{\n${requiring("bcrypt_elixir", "3.3.2", ["comeonin", "elixir_make"])}${rest}}\n`;
  const dir = project({ "mix.lock": lock, "mix.exs": mixExs(['{:bcrypt_elixir, "~> 3.0"}', '{:plug, "~> 1.14"}']), "deps/comeonin/mix.exs": "{:comeonin, path: \".\"}" });
  const calls = [];
  const run = (cmd, args, { cwd }) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "elixir") return { status: 0, stdout: [dep("bcrypt_elixir", "~> 3.0"), dep("plug", "~> 1.14")].join("\n"), stderr: "" };
    writeFileSync(join(cwd, "mix.lock"), `%{\n${requiring("bcrypt_elixir", "4.0.0", ["elixir_make"])}${rest}}\n`);
    return { status: 0, stdout: "", stderr: "" };
  };
  const { updates } = await resolveMix({ dir, run, hex: hex({ bcrypt_elixir: [["4.0.0", old]], plug: [["1.20.4", old]] }), cutoff });
  assert.equal(updates[0].files["mix.lock"], `%{\n${requiring("bcrypt_elixir", "4.0.0", ["elixir_make"])}${rest.replace(hexLine("comeonin", "5.4.0"), "")}}\n`);
  // Mix isn't asked: with the deps not fetched, it would unlock far more.
  assert.deepEqual(calls, ["elixir " + calls[0].slice(7), "mix deps.update bcrypt_elixir"]);
  assert.equal(read(dir, "mix.lock"), lock);
});

test("mix: an update past the requirement rewrites it in mix.exs", async () => {
  const exs = mixExs(['{:jason, "~> 1.2.0"}']);
  const dir = project({ "mix.lock": mixLock({ jason: "1.2.2" }), "mix.exs": exs });
  const run = fakeMix({ deps: [dep("jason", "~> 1.2.0")], available: { jason: ["1.2.2", "1.4.4"] } });
  const { updates } = await resolveMix({ dir, run, hex: hex({ jason: [["1.4.4", old]] }), cutoff });
  assert.deepEqual(updates[0].requirement, { file: "mix.exs", from: "~> 1.2.0", to: "~> 1.4.4" });
  assert.equal(updates[0].files["mix.exs"], exs.replace("~> 1.2.0", "~> 1.4.4"));
  assert.equal(read(dir, "mix.exs"), exs);
});

test("mix: when the newest version doesn't resolve, it takes the newest inside the requirement", async () => {
  const dir = project({ "mix.lock": mixLock({ plug: "1.14.0" }), "mix.exs": mixExs(['{:plug, "~> 1.14"}']) });
  const calls = [];
  // Hex can't resolve 2.0.0: something else needs plug 1.x.
  const run = fakeMix({ deps: [dep("plug", "~> 1.14")], available: { plug: ["1.14.0", "1.20.4"] }, calls });
  const { updates, notes } = await resolveMix({ dir, run, hex: hex({ plug: [["1.20.4", old], ["2.0.0", old]] }), cutoff });
  assert.deepEqual([updates[0].to, updates[0].requirement], ["1.20.4", null]);
  assert.deepEqual(calls.filter((c) => c.startsWith("requirement")), ["requirement == 2.0.0", "requirement == 1.20.4"]);
  assert.match(notes.join("\n"), /plug: 2\.0\.0 doesn't resolve/);
});

test("mix: a requirement it can't rewrite is left to mix, and a result that's too new is dropped", async () => {
  const exs = mixExs(['{:a, ">= 1.0.0 and < 3.0.0"}', '{:b, ">= 1.0"}']);
  const dir = project({ "mix.lock": mixLock({ a: "1.0.0", b: "1.0.0" }), "mix.exs": exs });
  const run = fakeMix({ deps: [dep("a", ">= 1.0.0 and < 3.0.0"), dep("b", ">= 1.0")], available: { a: ["1.0.0", "2.0.0"], b: ["1.0.0", "1.1.0", "1.2.0"] } });
  const { updates, notes } = await resolveMix({ dir, run, hex: hex({ a: [["2.0.0", old]], b: [["1.1.0", old], ["1.2.0", fresh]] }), cutoff });
  // a's range is readable, so it's pinned. b's isn't, mix picks 1.2.0, and that's inside min-age-days.
  assert.deepEqual(updates.map((u) => [u.name, u.to]), [["a", "2.0.0"]]);
  assert.match(notes.join("\n"), /b: mix picked 1\.2\.0, which is newer than min-age-days allows/);
});

test("mix: skips git and path deps, private repositories, ignored names and versions, and deps with nothing newer", async () => {
  const lock = mixLock({ a: "1.0.0", b: "1.0.0", c: "1.0.0", d: "1.0.0", e: "1.0.0" }).replace('"hexpm", "bb100"},\n  "c"', '"oban", "bb100"},\n  "c"');
  const dir = project({ "mix.lock": lock, "mix.exs": mixExs(['{:c, "~> 1.0"}', '{:d, "~> 1.0"}', '{:e, "~> 1.0"}']) });
  const calls = [];
  const run = fakeMix({
    deps: [dep("a", "", "mix.exs", "other"), dep("b", "~> 1.0", "mix.exs", "hex", "oban"), dep("c", "~> 1.0"), dep("d", "~> 1.0"), dep("e", "~> 1.0")],
    available: { e: ["1.0.0", "1.9.0", "2.0.0"] },
    calls,
  });
  const packages = hex({ c: [["1.1.0", old]], d: [["1.0.0", old], ["1.1.0", fresh]], e: [["1.9.0", old], ["2.0.0", old], ["2.1.0", old]] });
  const { updates, notes } = await resolveMix({ dir, run, hex: packages, cutoff, ignore: parseIgnore("c, e@2") });
  assert.deepEqual(updates.map((u) => [u.name, u.to]), [["e", "1.9.0"]]);
  assert.deepEqual(calls.filter((c) => c.startsWith("mix deps.update")), ["mix deps.update e"]);
  assert.match(notes.join("\n"), /b: comes from the `oban` repository/);
  assert.match(notes.join("\n"), /d: 1\.1\.0 is newer than min-age-days allows/);
});

test("mix: a dep declared in two mix.exs files isn't pinned or rewritten", async () => {
  const dir = project({ "mix.lock": mixLock({ jason: "1.2.2" }), "mix.exs": mixExs([]), "apps/a/mix.exs": mixExs(['{:jason, "~> 1.2"}']), "apps/b/mix.exs": mixExs(['{:jason, "~> 1.2"}']) });
  const calls = [];
  const run = fakeMix({ deps: [dep("jason", "~> 1.2", "apps/a/mix.exs"), dep("jason", "~> 1.2", "apps/b/mix.exs")], available: { jason: ["1.2.2", "1.4.4"] }, calls });
  const { updates } = await resolveMix({ dir, run, hex: hex({ jason: [["1.4.4", old]] }), cutoff });
  assert.deepEqual([updates[0].to, Object.keys(updates[0].files)], ["1.4.4", ["mix.lock"]]);
  assert.ok(calls.includes("requirement "));
});

test("mix: the files are put back even when mix throws", async () => {
  const lock = mixLock({ jason: "1.2.2" });
  const exs = mixExs(['{:jason, "~> 1.2"}']);
  const dir = project({ "mix.lock": lock, "mix.exs": exs });
  const run = (cmd, args, { cwd }) => {
    if (cmd === "elixir") return { status: 0, stdout: dep("jason", "~> 1.2"), stderr: "" };
    writeFileSync(join(cwd, "mix.lock"), "garbage");
    throw new Error("mix timed out");
  };
  await assert.rejects(resolveMix({ dir, run, hex: hex({ jason: [["1.4.4", old]] }), cutoff }), /timed out/);
  assert.deepEqual([read(dir, "mix.lock"), read(dir, "mix.exs")], [lock, exs]);
});

test("mix: fails when the project's deps can't be listed", async () => {
  const dir = project({ "mix.lock": mixLock({}), "mix.exs": "" });
  const run = () => ({ status: 1, stdout: "", stderr: "** (Mix) Could not find a Mix.Project\n" });
  await assert.rejects(resolveMix({ dir, run, hex: hex({}), cutoff }), /Could not find a Mix\.Project/);
  await assert.rejects(resolveMix({ dir: project({}), run, hex: hex({}), cutoff }), /no mix\.lock/);
});

const lockEntry = (name, version) => ({ version, resolved: npmTarball(name, version), integrity: `sha512-${name}-${version}` });
const npmLock = (versions) => JSON.stringify({ name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, ...Object.fromEntries(Object.entries(versions).map(([n, v]) => [`node_modules/${n}`, lockEntry(n, v)])) } }, null, 2) + "\n";
const pkgJson = (sections) => JSON.stringify({ name: "app", ...sections }, null, 2) + "\n";

// Stands in for `npm install name@version --package-lock-only`.
function fakeNpm({ calls = [], fail = [] } = {}) {
  return (cmd, args, { cwd }) => {
    calls.push([cmd, ...args].join(" "));
    const spec = args[1];
    const at = spec.lastIndexOf("@");
    const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
    if (fail.includes(spec)) return { status: 1, stdout: "", stderr: "npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree\n" };
    const manifest = JSON.parse(read(cwd, "package.json"));
    const prefix = args.includes("--save-exact") ? "" : args.find((a) => a.startsWith("--save-prefix="))?.slice(14) ?? "^";
    for (const s of ["dependencies", "devDependencies", "optionalDependencies"]) if (manifest[s]?.[name]) manifest[s][name] = prefix + version;
    writeFileSync(join(cwd, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    const lock = JSON.parse(read(cwd, "package-lock.json"));
    lock.packages[`node_modules/${name}`] = lockEntry(name, version);
    writeFileSync(join(cwd, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
    return { status: 0, stdout: "", stderr: "" };
  };
}

const npm = (packages) => ({
  packument: async (name) => (packages[name] ? { name, latest: packages[name].latest, sourceUrl: "", releases: packages[name].releases.map(([version, publishedAt, retired = false]) => ({ version, publishedAt, retired })) } : null),
});

test("npm: updates each direct dep with a lockfile-only install that runs no scripts", async () => {
  const manifest = pkgJson({ dependencies: { semver: "^7.3.2", exact: "1.0.0", tilde: "~1.0.0" }, devDependencies: { esbuild: "^0.19.2" } });
  const lock = npmLock({ semver: "7.3.2", exact: "1.0.0", tilde: "1.0.0", esbuild: "0.19.2" });
  const dir = project({ "package.json": manifest, "package-lock.json": lock });
  const calls = [];
  const packages = npm({
    semver: { latest: "7.5.4", releases: [["7.5.4", old], ["8.0.0-beta.1", old]] },
    exact: { latest: "1.1.0", releases: [["1.1.0", old]] },
    tilde: { latest: "1.0.5", releases: [["1.0.5", old]] },
    esbuild: { latest: "0.19.2", releases: [["0.19.2", old]] },
  });
  const { updates } = await resolveNpm({ dir, run: fakeNpm({ calls }), npm: packages, cutoff });

  assert.deepEqual(
    updates.map((u) => [u.name, u.from, u.to, u.requirement]),
    [
      ["semver", "7.3.2", "7.5.4", { file: "package.json", from: "^7.3.2", to: "^7.5.4" }],
      ["exact", "1.0.0", "1.1.0", { file: "package.json", from: "1.0.0", to: "1.1.0" }],
      ["tilde", "1.0.0", "1.0.5", { file: "package.json", from: "~1.0.0", to: "~1.0.5" }],
    ],
  );
  assert.deepEqual(Object.keys(updates[0].files).sort(), ["package-lock.json", "package.json"]);
  assert.equal(JSON.parse(updates[0].files["package-lock.json"]).packages["node_modules/semver"].version, "7.5.4");
  assert.equal(calls[0], "npm install semver@7.5.4 --package-lock-only --ignore-scripts --no-audit --no-fund --before=2026-06-01T00:00:00.000Z");
  assert.ok(calls[1].includes("--save-exact") && calls[2].includes("--save-prefix=~"));
  // Each update starts from the same files.
  assert.deepEqual([read(dir, "package.json"), read(dir, "package-lock.json")], [manifest, lock]);
});

test("npm: when the newest version doesn't install, it tries the newest in the same major", async () => {
  const dir = project({ "package.json": pkgJson({ dependencies: { react: "^18.2.0", zero: "^0.4.0" } }), "package-lock.json": npmLock({ react: "18.2.0", zero: "0.4.0" }) });
  const packages = npm({ react: { latest: "19.1.0", releases: [["18.3.1", old], ["19.1.0", old]] }, zero: { latest: "0.5.0", releases: [["0.4.2", old], ["0.5.0", old]] } });
  const { updates, notes } = await resolveNpm({ dir, run: fakeNpm({ fail: ["react@19.1.0", "zero@0.5.0"] }), npm: packages, cutoff });
  assert.deepEqual(updates.map((u) => [u.name, u.to]), [["react", "18.3.1"], ["zero", "0.4.2"]]);
  assert.match(notes.join("\n"), /react: 19\.1\.0 doesn't install: npm error ERESOLVE unable to resolve dependency tree/);
});

test("npm: skips what isn't a plain registry version, what's ignored, and what isn't in the lock", async () => {
  const manifest = pkgJson({
    dependencies: { git: "github:a/b", range: ">=1.0.0 <2.0.0", local: "file:../local", ws: "workspace:*", gone: "^1.0.0", skip: "^1.0.0", elsewhere: "^1.0.0" },
  });
  const lock = JSON.parse(npmLock({ skip: "1.0.0", range: "1.0.0" }));
  lock.packages["node_modules/elsewhere"] = { version: "1.0.0", resolved: "https://npm.example.com/elsewhere-1.0.0.tgz", integrity: "sha512-x" };
  const dir = project({ "package.json": manifest, "package-lock.json": JSON.stringify(lock) });
  const calls = [];
  const { updates, notes } = await resolveNpm({ dir, run: fakeNpm({ calls }), npm: npm({ skip: { latest: "2.0.0", releases: [["2.0.0", old]] } }), cutoff, ignore: parseIgnore("skip") });
  assert.deepEqual([updates, calls], [[], []]);
  assert.match(notes.join("\n"), /range: `>=1\.0\.0 <2\.0\.0` isn't a plain version/);
  assert.match(notes.join("\n"), /elsewhere: doesn't come from registry\.npmjs\.org/);
});

test("npm: no cutoff, no --before", async () => {
  const dir = project({ "package.json": pkgJson({ dependencies: { semver: "^7.3.2" } }), "package-lock.json": npmLock({ semver: "7.3.2" }) });
  const calls = [];
  await resolveNpm({ dir, run: fakeNpm({ calls }), npm: npm({ semver: { latest: "7.5.4", releases: [["7.5.4", fresh]] } }), cutoff: null });
  assert.equal(calls[0], "npm install semver@7.5.4 --package-lock-only --ignore-scripts --no-audit --no-fund");
});

test("an ignore entry is a name, or a name and the start of the versions to skip", () => {
  const ignore = parseIgnore("jason, @scope/pkg@2 tailwindcss@4.1");
  assert.equal(ignore("jason", "1.0.0"), true);
  assert.equal(ignore("@scope/pkg", "2.3.0"), true);
  assert.equal(ignore("@scope/pkg", "20.0.0"), false);
  assert.equal(ignore("tailwindcss", "4.1.9"), true);
  assert.equal(ignore("tailwindcss", "4.2.0"), false);
  assert.equal(ignore("other", "1.0.0"), false);
});
