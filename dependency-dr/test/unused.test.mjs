import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseMixLock } from "../lib/mixlock.mjs";
import { dropFromLock, mixManifests, orphans } from "../lib/unused.mjs";

const dep = (app, optional = false) => `{:${app}, "~> 1.0", [hex: :${app}, repo: "hexpm", optional: ${optional}]}`;
const line = (name, version, deps = []) => `  "${name}": {:hex, :${name}, "${version}", "aa", [:mix], [${deps.join(", ")}], "hexpm", "bb${version.replace(/\D/g, "")}"},\n`;
const lock = (...lines) => `%{\n${lines.join("")}}\n`;
const EXS = `defp deps do\n  [{:bcrypt_elixir, "~> 3.0"}, {:plug, "~> 1.14"}]\nend\n`;

const OLD = line("bcrypt_elixir", "3.3.2", [dep("comeonin"), dep("elixir_make")]);
const NEW = line("bcrypt_elixir", "4.0.0", [dep("elixir_make")]);
const REST = [line("comeonin", "5.4.0"), line("elixir_make", "0.9.0"), line("mime", "2.0.7"), line("plug", "1.20.4", [dep("mime")])];
const found = (base, next, manifests = EXS) => orphans({ base: parseMixLock(base), next: parseMixLock(next), manifests });

test("a package only the old version required is an orphan", () => {
  assert.deepEqual(found(lock(OLD, ...REST), lock(NEW, ...REST)), ["comeonin"]);
});

test("a package something else still requires stays", () => {
  const other = line("argon2_elixir", "4.1.0", [dep("comeonin")]);
  assert.deepEqual(found(lock(OLD, ...REST, other), lock(NEW, ...REST, other)), []);
  // The new version of something the update moved counts too.
  const moved = [line("plug", "1.14.0", [dep("mime")]), line("plug", "1.20.4", [dep("mime"), dep("comeonin")])];
  assert.deepEqual(found(lock(OLD, ...REST.slice(0, 3), moved[0]), lock(NEW, ...REST.slice(0, 3), moved[1])), []);
});

// Mix doesn't fetch a package for an optional requirement alone.
test("an optional requirement doesn't keep a package", () => {
  const other = line("argon2_elixir", "4.1.0", [dep("comeonin", true)]);
  assert.deepEqual(found(lock(OLD, ...REST, other), lock(NEW, ...REST, other)), ["comeonin"]);
});

test("a package a mix.exs names stays", () => {
  assert.deepEqual(found(lock(OLD, ...REST), lock(NEW, ...REST), EXS.replace("[{", '[{:comeonin, "~> 5.3"}, {')), []);
  assert.deepEqual(found(lock(OLD, ...REST), lock(NEW, ...REST), EXS.replace("[{", '[{:comeonin_extras, "~> 5.3"}, {')), ["comeonin"]);
});

test("what an orphan required goes with it, unless something else requires that", () => {
  const chained = [line("comeonin", "5.4.0", [dep("only_comeonin"), dep("mime")]), ...REST.slice(1), line("only_comeonin", "1.0.0")];
  assert.deepEqual(found(lock(OLD, ...chained), lock(NEW, ...chained)), ["comeonin", "only_comeonin"]);
});

// Something put it there that this can't see: a git dependency, say.
test("a package nothing required before the update is left alone", () => {
  const stray = line("stray", "1.0.0");
  assert.deepEqual(found(lock(OLD, ...REST, stray), lock(NEW, ...REST, stray)), ["comeonin"]);
});

test("an entry that isn't from Hex is never an orphan", () => {
  const git = `  "comeonin": {:git, "https://github.com/x/comeonin.git", "0123456789abcdef0123456789abcdef01234567", []},\n`;
  const rest = [git, ...REST.slice(1)];
  assert.deepEqual(found(lock(OLD, ...rest), lock(NEW, ...rest)), []);
});

test("an update that changes no requirements orphans nothing", () => {
  assert.deepEqual(found(lock(OLD, ...REST), lock(OLD.replace("3.3.2", "3.3.3"), ...REST)), []);
});

test("dropping keys from a lock removes their lines and nothing else", () => {
  const text = lock(OLD, ...REST);
  assert.equal(dropFromLock(text, ["comeonin", "mime"]), lock(OLD, REST[1], REST[3]));
  assert.equal(dropFromLock(text, []), text);
});

test("the project's mix.exs files are found, not the ones its dependencies or builds bring", () => {
  const dir = mkdtempSync(join(tmpdir(), "dependency-dr-unused-"));
  const files = { "mix.exs": "ROOT", "apps/web/mix.exs": "WEB", "deps/plug/mix.exs": "DEP", "_build/dev/lib/x/mix.exs": "BUILD", "node_modules/x/mix.exs": "NODE", ".git/mix.exs": "GIT", "apps/web/lib/mix.ex": "OTHER" };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  symlinkSync(join(dir, "deps"), join(dir, "linked"));
  assert.equal(mixManifests(dir), "WEB\nROOT");
});
