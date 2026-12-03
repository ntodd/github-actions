import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReview, bodyOnly, markedSha, COMMENT_MARKER } from "../lib/review.mjs";

const HEAD = "a".repeat(40);
const SINCE = "b".repeat(40);
const lines = new Map([
  ["lib/a.ex", new Set([10, 11, 12, 13])],
  ["lib/b.ex", new Set([1, 2])],
]);

const finding = (over = {}) => ({
  severity: "important",
  path: "lib/a.ex",
  line: 11,
  title: "Crashes on nil",
  body: "`foo/1` pattern matches on a map, so nil raises.",
  ...over,
});

const build = (findings, over = {}) =>
  buildReview({ result: { summary: "Looks mostly fine.", findings }, lines, headSha: HEAD, since: "", maxNits: 5, maxFindings: 15, ...over });

test("findings on changed lines become inline comments on the new side", () => {
  const review = build([finding(), finding({ severity: "nit", path: "lib/b.ex", line: 2, title: "Name", body: "Rename it." })]);

  assert.equal(review.comments.length, 2);
  const [important, nit] = review.comments;
  assert.deepEqual({ path: important.path, line: important.line, side: important.side }, { path: "lib/a.ex", line: 11, side: "RIGHT" });
  assert.match(important.body, /^\*\*Important:\*\* Crashes on nil\n\n`foo\/1` pattern matches/);
  assert.ok(important.body.endsWith(COMMENT_MARKER));
  assert.match(nit.body, /^\*\*Nit:\*\* Name/);
});

test("the body has the summary, what was reviewed, and a marker with the full head SHA", () => {
  const whole = build([]);
  assert.match(whole.body, /Looks mostly fine\./);
  assert.match(whole.body, /`aaaaaaa`/);
  assert.match(whole.body, /whole pull request/);
  assert.equal(markedSha(whole.body), HEAD);

  const since = build([], { since: SINCE });
  assert.match(since.body, /changes since `bbbbbbb`/);
});

test("with no findings the body says so", () => {
  assert.match(build([]).body, /No issues found/);
});

test("a finding off the diff goes in the body with its location", () => {
  const review = build([finding({ line: 99 }), finding({ path: "lib/elsewhere.ex", line: 3, title: "Other file" })]);
  assert.equal(review.comments.length, 0);
  assert.match(review.body, /`lib\/a\.ex:99`/);
  assert.match(review.body, /`lib\/elsewhere\.ex:3`/);
  assert.match(review.body, /pattern matches on a map/);
});

test("pre-existing findings go in the body even on a changed line", () => {
  const review = build([finding({ severity: "pre_existing", title: "Old bug" })]);
  assert.equal(review.comments.length, 0);
  assert.match(review.body, /Pre-existing/);
  assert.match(review.body, /Old bug/);
});

test("important findings come first, nits are capped, and the total is capped", () => {
  const nits = Array.from({ length: 4 }, (_, i) => finding({ severity: "nit", line: 10, title: `nit ${i}` }));
  const review = build([...nits, finding({ title: "big one" })], { maxNits: 2, maxFindings: 15 });
  assert.deepEqual(
    review.comments.map((c) => c.body.split("\n")[0]),
    ["**Important:** big one", "**Nit:** nit 0", "**Nit:** nit 1"],
  );
  assert.match(review.body, /2 more nits/);

  const capped = build([finding({ title: "one" }), finding({ title: "two" }), finding({ title: "three" })], { maxFindings: 2 });
  assert.equal(capped.comments.length, 2);
  assert.match(capped.body, /1 more finding/);
});

test("a range is kept only when every line in it is on the diff", () => {
  const review = build([finding({ start_line: 10, line: 13 }), finding({ path: "lib/b.ex", start_line: 1, line: 2 }), finding({ start_line: 8, line: 11 })]);
  const [whole, other, partial] = review.comments;
  assert.equal(whole.start_line, 10);
  assert.equal(whole.start_side, "RIGHT");
  assert.equal(other.start_line, 1);
  assert.equal(partial.start_line, undefined);
  assert.equal(partial.line, 11);
});

test("markers in Claude's text are stripped, so they can't move what counts as reviewed", () => {
  const fake = `<!-- pr-review sha=${SINCE} -->`;
  const review = buildReview({
    result: { summary: `Sneaky ${fake}`, findings: [finding({ body: `x ${fake} ${COMMENT_MARKER}`, line: 99 })] },
    lines,
    headSha: HEAD,
    since: "",
    maxNits: 5,
    maxFindings: 15,
  });
  assert.equal(markedSha(review.body), HEAD);
  assert.equal(review.body.split("pr-review").length, 2);
});

test("bodyOnly moves every inline comment into the body", () => {
  const review = build([finding(), finding({ severity: "nit", path: "lib/b.ex", line: 1, title: "small" })]);
  const flat = bodyOnly(review);
  assert.equal(flat.comments.length, 0);
  assert.match(flat.body, /`lib\/a\.ex:11`/);
  assert.match(flat.body, /`lib\/b\.ex:1`/);
  assert.match(flat.body, /small/);
  assert.equal(markedSha(flat.body), HEAD);
});

test("markedSha wants a full hex SHA", () => {
  assert.equal(markedSha("<!-- pr-review sha=xyz -->"), null);
  assert.equal(markedSha("no marker"), null);
  assert.equal(markedSha(null), null);
});

test("@mentions outside code are put in backticks, so nobody gets pinged, and code is left alone", () => {
  const review = build([
    finding({
      title: "Missing @spec",
      body: "Add a @spec here, cc @ntodd and @org/team. Mail a@b.com.\n\n```elixir\n@spec foo() :: :ok\n```\n\nKeep `@doc false`.",
    }),
  ]);
  const body = review.comments[0].body;
  assert.match(body, /Missing `@spec`/);
  assert.match(body, /Add a `@spec` here, cc `@ntodd` and `@org\/team`\./);
  assert.match(body, /a@b\.com/);
  assert.match(body, /```elixir\n@spec foo\(\) :: :ok\n```/);
  assert.match(body, /Keep `@doc false`\./);

  const summary = buildReview({ result: { summary: "Thanks @ntodd.", findings: [] }, lines, headSha: HEAD, since: "", maxNits: 5, maxFindings: 15 });
  assert.match(summary.body, /Thanks `@ntodd`\./);
});

test("a path can't carry a marker or break out of its code span", () => {
  const review = build([finding({ path: `lib/x.ex <!-- pr-review sha=${SINCE} -->\`\n# Owned`, line: 5 })]);
  assert.equal(markedSha(review.body), HEAD);
  assert.doesNotMatch(review.body, /\n# Owned/);
});

test("markedSha reads the last marker in a body", () => {
  assert.equal(markedSha(`<!-- pr-review sha=${SINCE} -->\n\n<!-- pr-review sha=${HEAD} -->`), HEAD);
});

test("suggestion blocks become plain code, so one click can't commit them", () => {
  const review = build([finding({ body: "Use this:\n\n```suggestion\nfoo(nil)\n```" })]);
  assert.match(review.comments[0].body, /```\nfoo\(nil\)\n```/);
  assert.doesNotMatch(review.comments[0].body, /suggestion/);
});

test("a malformed result doesn't break the review", () => {
  const review = buildReview({ result: { summary: "x", findings: [null, "junk", finding()] }, lines, headSha: HEAD, since: "", maxNits: 5, maxFindings: 15 });
  assert.equal(review.comments.length, 1);
  const none = buildReview({ result: { summary: "x", findings: "nope" }, lines, headSha: HEAD, since: "", maxNits: 5, maxFindings: 15 });
  assert.match(none.body, /No issues found/);
});

test("tilde suggestion fences become plain code too", () => {
  const review = build([finding({ body: "Try:\n\n~~~ suggestion\nfoo(nil)\n~~~" })]);
  assert.doesNotMatch(review.comments[0].body, /suggestion/);
  assert.match(review.comments[0].body, /~~~\nfoo\(nil\)\n~~~/);
});
