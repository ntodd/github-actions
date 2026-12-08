import { test } from "node:test";
import assert from "node:assert/strict";
import { fromFile, fromReleases, githubRepo } from "../lib/changelog.mjs";

const CHANGELOG = `# Changelog

## v1.4.4 (2024-07-26)

  * Fix a warning on Elixir 1.17

## 1.4.3

### Bug fixes

  * Fix \`Jason.encode!/2\`

## [1.4.2] - 2024-01-01

  * Older

## 1.2.2

  * Oldest
`;

test("takes the sections for the versions after the old one, up to the new one", () => {
  const out = fromFile(CHANGELOG, "1.4.2", "1.4.4");
  assert.match(out, /^## v1\.4\.4 \(2024-07-26\)/);
  assert.match(out, /### Bug fixes/);
  assert.match(out, /Jason\.encode!/);
  assert.ok(!out.includes("Older"));
  assert.ok(!out.includes("# Changelog"));
});

test("a new package's changelog is the new version's section", () => {
  assert.equal(fromFile(CHANGELOG, null, "1.4.3").trim(), "## 1.4.3\n\n### Bug fixes\n\n  * Fix `Jason.encode!/2`");
});

test("no section for those versions is no changelog", () => {
  assert.equal(fromFile(CHANGELOG, "1.4.4", "1.5.0"), "");
  assert.equal(fromFile("Just some notes.", "1.0.0", "1.1.0"), "");
});

test("takes GitHub releases whose tags name those versions, newest first", () => {
  const releases = [
    { tag_name: "v7.5.3", body: "three" },
    { tag_name: "semver@7.5.4", body: "four" },
    { tag_name: "v7.3.2", body: "old" },
    { tag_name: "v8.0.0", body: "too new" },
    { tag_name: "nightly", body: "not a version" },
    { tag_name: "v7.5.0", body: "", draft: false },
    { tag_name: "v7.5.1", body: "draft", draft: true },
  ];
  assert.equal(fromReleases(releases, "7.3.2", "7.5.4"), "## semver@7.5.4\n\nfour\n\n## v7.5.3\n\nthree");
});

test("finds the GitHub repo in a registry's source URL, and nothing else", () => {
  assert.equal(githubRepo("git+https://github.com/npm/node-semver.git"), "npm/node-semver");
  assert.equal(githubRepo("https://github.com/elixir-plug/plug_crypto"), "elixir-plug/plug_crypto");
  assert.equal(githubRepo("git@github.com:a/b.git"), "a/b");
  assert.equal(githubRepo("https://github.com/a/b/tree/main/packages/c"), "a/b");
  assert.equal(githubRepo("https://gitlab.com/a/b"), null);
  assert.equal(githubRepo("https://github.com/a/b?x=/../../user"), "a/b");
  assert.equal(githubRepo("https://evil.example/github.com/a/b"), null);
  assert.equal(githubRepo(undefined), null);
});
