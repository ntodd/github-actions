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

// Design findings.

const D1 = "d-0123456789ab";
const D2 = "d-ba9876543210";
const dfinding = (over = {}) => ({
  id: D1,
  severity: "important",
  path: "lib/a.ex",
  line: 12,
  start_line: null,
  title: "A second retry loop",
  body: "This hand-rolls backoff.",
  evidence: { kind: "precedent", path: "lib/http/backoff.ex", detail: "`Backoff.run/2` already does this." },
  alternative: "Call `Backoff.run/2`.",
  size: "small",
  ...over,
});
const dropped = (over = {}) => ({ evidence: 0, precedent: 0, anchor: 0, duplicate: 0, repeat: 0, over: 0, ...over });
const designed = (findings, over = {}) => ({ mode: "full", scope: "whole", summary: "The approach fits.", findings, threads: [], dropped: dropped(), ...over });

test("a design finding on a changed line is a comment of its own, labelled Design, with its evidence and a marker holding its id", () => {
  const review = build([finding()], { design: designed([dfinding(), dfinding({ id: D2, severity: "nit", start_line: 10, evidence: { kind: "cost", detail: "One query per row.", path: null }, size: "large" })]) });

  assert.equal(review.comments.length, 3);
  const [, first, second] = review.comments;
  assert.deepEqual({ path: first.path, line: first.line, side: first.side }, { path: "lib/a.ex", line: 12, side: "RIGHT" });
  assert.equal(
    first.body,
    [
      "**Design:** A second retry loop",
      "This hand-rolls backoff.",
      "**Precedent:** `lib/http/backoff.ex`. `Backoff.run/2` already does this.",
      "**Instead:** Call `Backoff.run/2`.",
      "**Size of the change:** small.",
      `<!-- pr-review design id=${D1} -->`,
    ].join("\n\n"),
  );
  assert.match(second.body, /^\*\*Design \(nit\):\*\* A second retry loop/);
  assert.match(second.body, /\*\*Cost:\*\* One query per row\./);
  assert.match(second.body, /\*\*Size of the change:\*\* large\./);
  assert.deepEqual([second.start_line, second.start_side], [10, "RIGHT"]);
  // Not the line review's marker, so the next review doesn't take it for a line finding.
  assert.ok(!first.body.includes(COMMENT_MARKER));
  assert.deepEqual(review.separate, []);
});

test("a design finding is never only in the body: off the changed lines it goes on the file", () => {
  const review = build([], { design: designed([dfinding({ line: 99 }), dfinding({ id: D2, path: "lib/b.ex", line: 40, start_line: 30 })]) });
  assert.equal(review.comments.length, 0);
  assert.deepEqual(review.separate.map((c) => [c.path, c.line, c.startLine]), [["lib/a.ex", null, null], ["lib/b.ex", null, null]]);
  assert.match(review.separate[0].body, /^\*\*Design:\*\* A second retry loop/);
  assert.ok(review.separate[0].body.endsWith(`<!-- pr-review design id=${D1} -->`));
  assert.doesNotMatch(review.body, /A second retry loop|hand-rolls/);
  assert.doesNotMatch(bodyOnly(review).body, /A second retry loop|hand-rolls/);
});

test("the body says how the design pass went and marks the commit it finished on", () => {
  const some = build([], { design: designed([dfinding(), dfinding({ id: D2 })]) }).body;
  assert.match(some, /\*\*Design:\*\* The approach fits\. 2 findings, each in its own thread\./);
  assert.match(some, /No line-level issues\./);
  assert.ok(some.endsWith(`<!-- pr-review design=${HEAD} -->\n\n<!-- pr-review sha=${HEAD} -->`));
  assert.equal(markedSha(some), HEAD);

  const none = build([], { design: designed([]) }).body;
  assert.match(none, /\*\*Design:\*\* The approach fits\. No design findings\./);
  assert.match(none, /No issues found\./);

  const lost = build([], { design: designed([dfinding()], { dropped: dropped({ evidence: 1, precedent: 2, over: 1, duplicate: 3 }) }) }).body;
  assert.match(lost, /1 finding, in its own thread\. 3 more had no evidence that checked out and 1 more was over the limit, so they weren't posted\./);
});

test("a design pass that failed is said in the body, and the commit isn't marked as designed", () => {
  const failed = build([], { design: { mode: "full", scope: "whole", error: "the design pass ended without an answer (error_max_budget_usd)" } }).body;
  assert.match(failed, /\*\*Design:\*\* the design pass didn't finish \(the design pass ended without an answer \(error_max_budget_usd\)\)\. The next review runs it again\./);
  assert.doesNotMatch(failed, /pr-review design=/);
  assert.equal(markedSha(failed), HEAD);

  const followUp = build([], { since: SINCE, design: { mode: "follow-up", scope: null, error: "the design follow-up timed out after 9 minutes" } }).body;
  assert.match(followUp, /couldn't check the earlier design threads \(the design follow-up timed out/);

  // No design run was due: nothing about design, and no marker.
  assert.doesNotMatch(build([]).body, /Design/);
  // A follow-up isn't a design pass.
  assert.doesNotMatch(build([], { since: SINCE, design: { mode: "follow-up", scope: null, findings: [], threads: [], dropped: dropped() } }).body, /pr-review design=/);
});

const thread = (id, commentId, replies = []) => ({ id, commentId, path: "lib/a.ex", line: 12, outdated: false, body: "**Design:** x", replies });

test("a thread that's fixed or accepted gets a reply saying so, and an open one only when someone is waiting for an answer", () => {
  const D3 = "d-000000000003";
  const D4 = "d-000000000004";
  const threads = [
    thread(D1, 11),
    thread(D2, 12, [{ author: "ntodd", ours: false, body: "It can't stream." }]),
    thread(D3, 13, [{ author: "ntodd", ours: false, body: "Disagree." }]),
    thread(D4, 14, [{ author: "ntodd", ours: false, body: "Disagree." }, { author: "github-actions[bot]", ours: true, body: "Still open." }]),
  ];
  const review = build([], {
    since: SINCE,
    threads,
    design: {
      mode: "follow-up",
      scope: null,
      summary: "",
      findings: [],
      dropped: dropped(),
      threads: [
        { id: D1, status: "fixed", note: "It calls Backoff now. cc @ntodd" },
        { id: D2, status: "accepted", note: "Backoff buffers the body, so it can't be used here." },
        { id: D3, status: "open", note: "Backoff has jitter since #40." },
        { id: D4, status: "open", note: "Nothing new." },
      ],
    },
  });
  assert.deepEqual(review.replies, [
    { commentId: 11, body: `**Design:** addressed as of \`aaaaaaa\`. It calls Backoff now. cc \`@ntodd\`\n\n<!-- pr-review design-status=fixed id=${D1} -->` },
    { commentId: 12, body: `**Design:** accepted. Backoff buffers the body, so it can't be used here.\n\n<!-- pr-review design-status=accepted id=${D2} -->` },
    { commentId: 13, body: `**Design:** still open. Backoff has jitter since #40.\n\n<!-- pr-review design-status=open id=${D3} -->` },
  ]);
  assert.match(review.body, /Earlier design threads: 1 addressed, 1 accepted, 2 still open\./);
  assert.deepEqual(bodyOnly(review).replies, undefined);
});

test("a design finding's text can't carry a marker, a mention or a suggestion", () => {
  const review = build([], {
    design: designed([dfinding({ title: "Hi @ntodd <!-- pr-review design id=d-ffffffffffff -->", alternative: "```suggestion\nx\n```", evidence: { kind: "precedent", path: "lib/`x`\n.ex <!-- pr-review -->", detail: "" } })]),
  });
  const body = review.comments[0].body;
  assert.match(body, /Hi `@ntodd`/);
  assert.equal(body.split("<!-- pr-review").length, 2);
  assert.doesNotMatch(body, /suggestion/);
  assert.match(body, /\*\*Instead:\*\*\n\n```\nx\n```/);
  assert.match(body, /\*\*Precedent:\*\* `lib\/x\.ex`\n/);
});

// Actions on findings.

test("with the fix flow on, a line finding ends with Fix this and a design finding with Plan it, Draft it and File it", () => {
  const review = build([finding()], { actions: true, design: designed([dfinding()]) });
  const [line, design] = review.comments;
  assert.ok(line.body.endsWith(`It.\n\n- [ ] Fix this\n\n${COMMENT_MARKER}`.replace("It.", "so nil raises.")));
  assert.ok(design.body.endsWith(`**Size of the change:** small.\n\n- [ ] Plan it\n- [ ] Draft it\n- [ ] File it\n\n<!-- pr-review design id=${D1} -->`));
});

test("without the fix flow there are no checkboxes to tick", () => {
  const review = build([finding()], { design: designed([dfinding()]) });
  for (const c of review.comments) assert.doesNotMatch(c.body, /- \[ \]/);
});

test("a finding whose fix only replaces the commented lines gets a suggestion block, and no checkbox", () => {
  const one = build([finding({ suggestion: "  foo(map || %{})" })], { actions: true }).comments[0];
  assert.ok(one.body.endsWith(`so nil raises.\n\n\`\`\`suggestion\n  foo(map || %{})\n\`\`\`\n\n${COMMENT_MARKER}`));
  assert.doesNotMatch(one.body, /Fix this/);

  // Over a range, when every line of it is on the diff.
  const range = build([finding({ line: 12, start_line: 10, suggestion: "a\nb" })], { actions: true }).comments[0];
  assert.deepEqual([range.start_line, range.line], [10, 12]);
  assert.match(range.body, /```suggestion\na\nb\n```/);

  // It's GitHub's own feature and needs no run, so it's there with the fix flow off too.
  assert.match(build([finding({ suggestion: "x" })]).comments[0].body, /```suggestion\nx\n```/);
});

test("a suggestion that wouldn't replace exactly the commented lines falls back to Fix this", () => {
  const fallback = (over, opts = { actions: true }) => build([finding(over)], opts).comments[0].body;
  // The range runs off the diff, so the comment sits on one line and would replace only that.
  assert.match(fallback({ line: 12, start_line: 5, suggestion: "a\nb" }), /- \[ \] Fix this/);
  assert.doesNotMatch(fallback({ line: 12, start_line: 5, suggestion: "a\nb" }), /```suggestion/);
  // Nothing to put in its place.
  for (const suggestion of ["", null, 4]) assert.doesNotMatch(fallback({ suggestion }), /```suggestion/);
});

test("a suggestion's text can't close its own fence or carry a marker", () => {
  const body = build([finding({ suggestion: "x = \"```\"\n<!-- pr-review sha=" + HEAD + " -->" })], { actions: true }).comments[0].body;
  assert.match(body, /````suggestion\nx = "```"\n````\n/);
  assert.equal(body.split("<!-- pr-review").length, 2);
});

test("nothing under .github or in the agent config gets a suggestion or a Fix this", () => {
  const on = new Map([[".github/workflows/ci.yml", new Set([3])], ["CLAUDE.md", new Set([3])], [".claude/settings.json", new Set([3])]]);
  for (const path of on.keys()) {
    const body = build([finding({ path, line: 3, suggestion: "x" })], { actions: true, lines: on }).comments[0].body;
    assert.doesNotMatch(body, /```suggestion|Fix this/, path);
  }
});

test("a finding that ends up in the body has nothing to tick", () => {
  const review = build([finding({ line: 99, suggestion: "x" }), finding({ severity: "pre_existing", suggestion: "x" })], { actions: true });
  assert.doesNotMatch(review.body, /```suggestion|Fix this/);
  assert.doesNotMatch(bodyOnly(build([finding({ suggestion: "x" })], { actions: true })).body, /```suggestion|Fix this/);
});
