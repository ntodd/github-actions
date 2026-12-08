// lib/coverage.mjs against the files lib/fetch.mjs writes for a package.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { coverage, coverageSummary, coverageTable } from "../lib/coverage.mjs";
import { prepareReview } from "../lib/fetch.mjs";
import { tar } from "./helpers.mjs";

const hexTarball = (files) => tar([["VERSION", "3"], ["CHECKSUM", "x"], ["metadata.config", "{}"], ["contents.tar.gz", gzipSync(tar(files))]]);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const lines = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n") + "\n";

const OLD = hexTarball([["lib/a.ex", lines(10, "a")], ["lib/b.ex", lines(10, "b")], ["lib/gone.ex", "gone\n"], ["README.md", "old\n"]]);
const NEW = hexTarball([["lib/a.ex", lines(12, "a")], ["lib/b.ex", lines(10, "bee")], ["lib/zbig.ex", lines(3000, "big")], ["priv/nif.so", Buffer.from([0, 1, 2, 0])], ["README.md", "new\n"]]);
const BRAND = hexTarball([["lib/x.ex", lines(5, "x")], ["mix.exs", "defmodule X do\nend\n"]]);

async function workspace() {
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "dependency-dr-coverage-")));
  const urls = { "https://repo.hex.pm/tarballs/pkg-1.0.0.tar": OLD, "https://repo.hex.pm/tarballs/pkg-1.1.0.tar": NEW, "https://repo.hex.pm/tarballs/brand-0.1.0.tar": BRAND };
  const update = {
    id: "pkg",
    name: "pkg",
    ecosystem: "mix",
    signals: [],
    units: [
      { name: "pkg", sourceUrl: "", from: { version: "1.0.0", checksum: sha256(OLD) }, to: { version: "1.1.0", checksum: sha256(NEW) } },
      { name: "brand", sourceUrl: "", from: null, to: { version: "0.1.0", checksum: sha256(BRAND) } },
    ],
  };
  const prepared = await prepareReview({ update, workDir, http: { bytes: async (url) => urls[url] } });
  return { workDir, packages: prepared.packages };
}

const read = (path, offset = null, limit = null) => ({ path, offset, limit });
const state = (pkg) => Object.fromEntries(pkg.files.map((f) => [f.path, f.read]));

test("with nothing read, every changed file is unopened, and a binary is unreadable", async () => {
  const w = await workspace();
  const [brand, pkg] = coverage({ ...w, reads: [] });
  assert.deepEqual([brand.name, brand.from, brand.version, pkg.name, pkg.from, pkg.version], ["brand", null, "0.1.0", "pkg", "1.0.0", "1.1.0"]);
  assert.deepEqual(state(pkg), { "README.md": "none", "lib/a.ex": "none", "lib/b.ex": "none", "lib/zbig.ex": "none", "lib/gone.ex": "none", "priv/nif.so": "unreadable" });
  assert.deepEqual(pkg.counts, { total: 6, full: 0, part: 0, none: 5, unreadable: 1 });
  assert.deepEqual(state(brand), { "lib/x.ex": "none", "mix.exs": "none" });
});

test("reading the whole diff covers every changed file it holds", async () => {
  const w = await workspace();
  // The diff is longer than one Read returns, so it takes two.
  const diff = join(w.workDir, "packages/pkg@1.1.0/changes.diff");
  const total = readFileSync(diff, "utf8").split("\n").length;
  assert.ok(total > 2000);
  const [, first] = coverage({ ...w, reads: [read(diff)] });
  assert.equal(state(first)["lib/a.ex"], "full");
  assert.equal(state(first)["lib/gone.ex"], "full");
  assert.equal(state(first)["lib/zbig.ex"], "part");
  const [, both] = coverage({ ...w, reads: [read(diff), read(diff, 2001, 2000)] });
  assert.deepEqual(both.counts, { total: 6, full: 5, part: 0, none: 0, unreadable: 1 });
});

test("reading a file itself counts, by the lines read, and relative paths resolve against the work directory", async () => {
  const w = await workspace();
  const [brand, pkg] = coverage({
    ...w,
    reads: [
      read("packages/pkg@1.1.0/new/lib/a.ex"),
      read(join(w.workDir, "packages/pkg@1.1.0/new/lib/b.ex"), 1, 4),
      read(join(w.workDir, "packages/pkg@1.1.0/new/lib/b.ex"), 5, 100),
      read(join(w.workDir, "packages/pkg@1.1.0/new/lib/zbig.ex"), 100, 50),
      // The old copy of a deleted file is all there is of it.
      read(join(w.workDir, "packages/pkg@1.1.0/old/lib/gone.ex")),
      read(join(w.workDir, "packages/brand@0.1.0/new/mix.exs")),
      // Somewhere else entirely.
      read("/etc/hosts"),
    ],
  });
  assert.deepEqual(state(pkg), { "README.md": "none", "lib/a.ex": "full", "lib/b.ex": "full", "lib/zbig.ex": "part", "lib/gone.ex": "full", "priv/nif.so": "unreadable" });
  assert.deepEqual(state(brand), { "lib/x.ex": "none", "mix.exs": "full" });
});

test("reading only the old copy of a changed file isn't reading the change", async () => {
  const w = await workspace();
  const [, pkg] = coverage({ ...w, reads: [read(join(w.workDir, "packages/pkg@1.1.0/old/lib/a.ex"))] });
  assert.equal(state(pkg)["lib/a.ex"], "none");
});

test("the table has a row per package and the list names what wasn't read in full", async () => {
  const w = await workspace();
  const diff = join(w.workDir, "packages/pkg@1.1.0/changes.diff");
  const c = coverage({ ...w, reads: [read(diff)] });
  const table = coverageTable(c);
  assert.match(table, /\| Package \| Changed files \| Read in full \| Partly \| Not opened \| Can't be read \|/);
  assert.match(table, /\| `brand` 0\.1\.0 \(new\) \| 2 \| 0 \| 0 \| 2 \| 0 \|/);
  assert.match(table, /\| `pkg` 1\.0\.0 → 1\.1\.0 \| 6 \| 4 \| 1 \| 0 \| 1 \|/);
  assert.match(table, /- `brand` `lib\/x\.ex`: not opened/);
  assert.match(table, /- `pkg` `lib\/zbig\.ex`: partly read/);
  assert.match(table, /- `pkg` `priv\/nif\.so`: binary/);
  assert.equal(coverageSummary(c), "4 of 8 changed files read in full, 1 partly, 2 not opened, 1 that can't be read");
});

test("a long list of unread files is cut, with a count of the rest", async () => {
  const many = [{ name: "big", version: "1.0.0", counts: { total: 60, full: 0, part: 0, none: 60, unreadable: 0 }, files: Array.from({ length: 60 }, (_, i) => ({ path: `lib/f${i}.ex`, status: "A", kind: "text", read: "none" })) }];
  const table = coverageTable(many, { max: 10 });
  assert.equal(table.match(/not opened/g).length, 10);
  assert.match(table, /and 50 more/);
  assert.equal(coverageSummary([{ name: "x", version: "1", counts: { total: 3, full: 3, part: 0, none: 0, unreadable: 0 }, files: [] }]), "3 of 3 changed files read in full");
});
