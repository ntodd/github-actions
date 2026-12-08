import { test } from "node:test";
import assert from "node:assert/strict";
import { compare, parse, stable } from "../lib/semver.mjs";
import { bump, rewriteRequirement, satisfies } from "../lib/requirement.mjs";

test("parses a version, with its pre-release and without its build", () => {
  assert.deepEqual(parse("1.20.4"), { major: 1, minor: 20, patch: 4, pre: [] });
  assert.deepEqual(parse("2.0.0-rc.1+build.5"), { major: 2, minor: 0, patch: 0, pre: ["rc", "1"] });
  assert.equal(parse("1.2"), null);
  assert.equal(parse("latest"), null);
});

test("orders versions the way SemVer does", () => {
  const sorted = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-rc.1", "1.0.0-rc.10", "1.0.0", "1.0.1", "1.10.0", "2.0.0"];
  for (let i = 0; i < sorted.length - 1; i++) {
    assert.equal(compare(sorted[i], sorted[i + 1]), -1, `${sorted[i]} < ${sorted[i + 1]}`);
    assert.equal(compare(sorted[i + 1], sorted[i]), 1);
  }
  assert.equal(compare("1.0.0+a", "1.0.0+b"), 0);
});

test("a version with a pre-release part isn't stable", () => {
  assert.equal(stable("1.0.0"), true);
  assert.equal(stable("1.0.0-rc.1"), false);
  assert.equal(stable("nope"), false);
});

test("matches Hex requirements", () => {
  assert.equal(satisfies("1.4.4", "~> 1.2"), true);
  assert.equal(satisfies("2.0.0", "~> 1.2"), false);
  assert.equal(satisfies("1.2.9", "~> 1.2.0"), true);
  assert.equal(satisfies("1.3.0", "~> 1.2.0"), false);
  assert.equal(satisfies("1.5.0", ">= 1.0.0 and < 2.0.0"), true);
  assert.equal(satisfies("2.0.0", ">= 1.0.0 and < 2.0.0"), false);
  assert.equal(satisfies("1.1.0", "~> 0.4.3 or ~> 1.0"), true);
  assert.equal(satisfies("0.5.0", "~> 0.4.3 or ~> 1.0"), false);
  assert.equal(satisfies("1.2.3", "== 1.2.3"), true);
  assert.equal(satisfies("1.2.3", "1.2.3"), true);
  assert.equal(satisfies("1.2.4", "!= 1.2.3"), true);
});

test("a requirement it can't read is neither a match nor a miss", () => {
  assert.equal(satisfies("1.2.3", ">= 1.0"), null);
  assert.equal(satisfies("1.2.3", "~> 1"), null);
  assert.equal(satisfies("1.2.3", "something else"), null);
});

test("bumps a requirement to the target, keeping its shape", () => {
  assert.equal(bump("~> 1.2", "2.3.4"), "~> 2.3");
  assert.equal(bump("~> 1.2.0", "2.3.4"), "~> 2.3.4");
  assert.equal(bump("== 1.2.0", "2.3.4"), "== 2.3.4");
  assert.equal(bump("1.2.0", "2.3.4"), "2.3.4");
  assert.equal(bump(">= 1.0.0 and < 2.0.0", "2.3.4"), null);
});

const MIX = `defmodule App.MixProject do
  defp deps do
    [
      # {:jason, "~> 0.9"} was too old
      {:jason, "~> 1.2"},
      {:plug_cowboy,   "~> 2.5", only: :dev},
      {:plug, "~> 1.14.0"}
    ]
  end
end
`;

test("rewrites one dep's requirement in mix.exs and nothing else", () => {
  const out = rewriteRequirement(MIX, "plug", "~> 1.20.0");
  assert.equal(out, MIX.replace('{:plug, "~> 1.14.0"}', '{:plug, "~> 1.20.0"}'));
  assert.equal(rewriteRequirement(MIX, "plug_cowboy", "== 2.7.0"), MIX.replace('"~> 2.5"', '"== 2.7.0"'));
});

test("doesn't rewrite a dep it finds twice, or not at all", () => {
  assert.equal(rewriteRequirement(MIX, "jason", "~> 1.4"), null);
  assert.equal(rewriteRequirement(MIX, "ecto", "~> 3.0"), null);
});

test("refuses a requirement that would break out of the string", () => {
  assert.equal(rewriteRequirement(MIX, "plug", '~> 1.0"}, {:evil, "1.0'), null);
});
