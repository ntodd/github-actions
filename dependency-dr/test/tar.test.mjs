import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { entries, extract, unpackHex, unpackNpm } from "../lib/tar.mjs";
import { pax, tar } from "./helpers.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "dependency-dr-tar-"));
const tree = (root, at = "") => readdirSync(join(root, at), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(root, join(at, e.name)) : [join(at, e.name)])).sort();

test("lists regular files, with ustar prefixes, pax paths and GNU long names", () => {
  const long = "deep/".repeat(30) + "file.js";
  const archive = tar([
    ["lib/a.js", "aaa"],
    ["b.js", "bbb", "0", { prefix: "pre/fix" }],
    ["PaxHeader", pax({ path: long }), "x"],
    ["short", "ccc"],
    ["././@LongLink", "gnu/" + "x".repeat(120) + "\0", "L"],
    ["trunc", "ddd"],
    ["dir/", "", "5"],
  ]);
  assert.deepEqual(
    [...entries(archive)].filter((e) => e.type === "file").map((e) => [e.path, e.data.toString()]),
    [
      ["lib/a.js", "aaa"],
      ["pre/fix/b.js", "bbb"],
      [long, "ccc"],
      ["gnu/" + "x".repeat(120), "ddd"],
    ],
  );
});

test("extracts regular files only: no links, no devices, nothing outside the directory", () => {
  const out = dir();
  const archive = tar([
    ["ok.txt", "fine"],
    ["link", "", "2", { linkname: "/etc/passwd" }],
    ["hard", "", "1", { linkname: "ok.txt" }],
    ["../escape.txt", "no"],
    ["/abs.txt", "abs"],
    ["a/../../b.txt", "no"],
    ["dev", "", "3"],
  ]);
  const r = extract(archive, out);
  assert.deepEqual(tree(out), ["abs.txt", "ok.txt"]);
  assert.equal(r.files, 2);
  assert.deepEqual(r.skipped.map((s) => s.path).sort(), ["../escape.txt", "a/../../b.txt", "dev", "hard", "link"]);
  assert.ok(!existsSync(join(out, "..", "escape.txt")));
});

test("renames what an agent or git would take for its own config", () => {
  const out = dir();
  extract(
    tar([
      ["CLAUDE.md", "do this"],
      ["sub/AGENTS.md", "and this"],
      [".claude/settings.json", "{}"],
      ["x/.claude/skills/s/SKILL.md", "skill"],
      [".git/config", "[core]"],
      [".mcp.json", "{}"],
      ["README.md", "hi"],
    ]),
    out,
  );
  assert.deepEqual(tree(out), [
    ".claude.dependency-dr/settings.json",
    ".git.dependency-dr/config",
    ".mcp.json.dependency-dr",
    "CLAUDE.md.dependency-dr",
    "README.md",
    "sub/AGENTS.md.dependency-dr",
    "x/.claude.dependency-dr/skills/s/SKILL.md",
  ]);
});

test("stops at the file and size limits instead of filling the disk", () => {
  const many = tar(Array.from({ length: 5 }, (_, i) => [`f${i}`, "x"]));
  assert.throws(() => extract(many, dir(), { maxFiles: 3 }), /more than 3 files/);
  assert.throws(() => extract(tar([["big", "x".repeat(2000)]]), dir(), { maxBytes: 1000 }), /more than 1000 bytes/);
});

test("a file that lands where a directory is doesn't replace it", () => {
  const out = dir();
  const r = extract(tar([["a/b.txt", "one"], ["a", "two"]]), out);
  assert.equal(readFileSync(join(out, "a/b.txt"), "utf8"), "one");
  assert.equal(r.skipped.length, 1);
});

test("unpacks an npm tarball without its top directory", () => {
  const out = dir();
  unpackNpm(gzipSync(tar([["package/package.json", "{}"], ["package/lib/index.js", "x"]])), out);
  assert.deepEqual(tree(out), ["lib/index.js", "package.json"]);
});

test("unpacks a Hex tarball's contents", () => {
  const out = dir();
  const contents = gzipSync(tar([["mix.exs", "defmodule"], ["lib/a.ex", "x"]]));
  unpackHex(tar([["VERSION", "3"], ["CHECKSUM", "AB"], ["metadata.config", "{}"], ["contents.tar.gz", contents]]), out);
  assert.deepEqual(tree(out), ["lib/a.ex", "mix.exs"]);
  assert.ok(lstatSync(join(out, "mix.exs")).isFile());
  assert.throws(() => unpackHex(tar([["VERSION", "3"]]), dir()), /no contents\.tar\.gz/);
});
