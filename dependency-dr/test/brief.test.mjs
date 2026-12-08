import { test } from "node:test";
import assert from "node:assert/strict";
import { brief } from "../lib/brief.mjs";
import { verdict } from "../lib/verdict.mjs";

const side = (version, more = {}) => ({ version, checksum: "aa", publishedAt: "2026-10-23T09:48:03.934659Z", publisher: "josevalim", trusted: false, provenance: false, ...more });
const update = {
  id: "plug",
  name: "plug",
  ecosystem: "mix",
  directory: "apps/web",
  from: "1.14.2",
  to: "1.20.4",
  requirement: { file: "mix.exs", from: "~> 1.14.0", to: "~> 1.20.4" },
  units: [
    { name: "plug", sourceUrl: "https://github.com/elixir-plug/plug", from: side("1.14.2"), to: side("1.20.4") },
    { name: "mime", sourceUrl: "javascript:alert(1)", from: null, to: side("2.0.7", { trusted: true, provenance: true }) },
  ],
  signals: [{ level: "warn", code: "new-package", package: "mime", text: "mime 2.0.7 is new to the lockfile, so all of it is new code." }],
};
const prepared = {
  readable: true,
  signals: [{ level: "warn", code: "links", package: "plug", text: "plug 1.20.4's archive has 1 entry that wasn't unpacked." }],
  packages: [
    { name: "plug", dir: "packages/plug@1.20.4", from: { version: "1.14.2" }, to: { version: "1.20.4" }, stats: { changed: 12, added: 3, removed: 1, binary: 1, minified: 0 }, diffBytes: 34_567, changelog: "" },
    { name: "mime", dir: "packages/mime@2.0.7", from: null, to: { version: "2.0.7" }, stats: { changed: 0, added: 9, removed: 0, binary: 0, minified: 0 }, diffBytes: 0, changelog: "" },
  ],
};

test("the prompt says what's being updated, where each package is and what the registry shows", () => {
  const text = brief({ update, prepared, repo: "ntodd/app", repoDir: "/work/repo" });
  assert.match(text, /^Vet the update of `plug` from 1\.14\.2 to 1\.20\.4 \(mix\), proposed for `ntodd\/app`\./);
  assert.match(text, /It changes 2 packages in the lockfile/);
  assert.match(text, /- `plug` 1\.14\.2 → 1\.20\.4 in `packages\/plug@1\.20\.4\/`: 12 changed, 3 added, 1 deleted \(1 binary\), a 34 KB diff\. Published 2026-10-23 by `josevalim`\. Source: github\.com\/elixir-plug\/plug\./);
  assert.match(text, /- `mime` 2\.0\.7, new to the lockfile, in `packages\/mime@2\.0\.7\/`: 9 files\. Published 2026-10-23 by `josevalim` from CI with a trusted publisher, with a provenance attestation\./);
  assert.ok(!text.includes("javascript:"));
  assert.match(text, /- warn: mime 2\.0\.7 is new to the lockfile/);
  assert.match(text, /- warn: plug 1\.20\.4's archive has 1 entry/);
  assert.match(text, /The repository is at `\/work\/repo`\. The project that uses these packages is in `\/work\/repo\/apps\/web`\./);
  assert.match(text, /changes the requirement for `plug` in `mix\.exs` from `~> 1\.14\.0` to `~> 1\.20\.4`/);
  assert.ok(!/\{\{/.test(text));
});

test("with no signals and no requirement change, it says so and leaves the rest out", () => {
  const text = brief({ update: { ...update, directory: ".", requirement: null, signals: [], units: [update.units[0]] }, prepared: { ...prepared, signals: [], packages: [prepared.packages[0]] }, repo: "ntodd/app", repoDir: "/work/repo" });
  assert.match(text, /It changes 1 package in the lockfile/);
  assert.match(text, /Nothing stands out\./);
  assert.match(text, /is in `\/work\/repo`\./);
  assert.ok(!text.includes("requirement"));
});

const review = (over = {}) => ({ verdict: "pass", summary: "", findings: [], unread: [], compatibility: { impact: "none", notes: "" }, ...over });

test("passes only when Claude passed it, found nothing suspicious, and no signal blocks", () => {
  assert.equal(verdict({ review: review(), signals: [{ level: "warn" }] }), "pass");
  assert.equal(verdict({ review: review({ findings: [{ severity: "note" }] }), signals: [] }), "pass");
  assert.equal(verdict({ review: review({ verdict: "flag" }), signals: [] }), "flag");
  assert.equal(verdict({ review: review({ findings: [{ severity: "suspicious" }] }), signals: [] }), "flag");
  assert.equal(verdict({ review: review({ findings: [{ severity: "malicious" }] }), signals: [] }), "flag");
  assert.equal(verdict({ review: review(), signals: [{ level: "block" }] }), "flag");
});

test("no review, or one that isn't the shape asked for, is a flag", () => {
  assert.equal(verdict({ review: null, signals: [] }), "flag");
  assert.equal(verdict({ review: { verdict: "pass" }, signals: [] }), "flag");
  assert.equal(verdict({ review: review({ verdict: "PASS" }), signals: [] }), "flag");
  assert.equal(verdict({ review: review({ findings: [{ severity: "??" }] }), signals: [] }), "flag");
});
