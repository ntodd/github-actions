import { test } from "node:test";
import assert from "node:assert/strict";
import { runStart } from "../lib/start.mjs";
import { COMMENT_MARKER } from "../lib/review.mjs";
import { designMarker, designedMarker, statusMarker } from "../lib/design.mjs";

const REPO = "ntodd/crew";
const HEAD = "c".repeat(40);
const OLD = "d".repeat(40);
const BOT = "github-actions[bot]";

const event = (over = {}) => ({
  action: "labeled",
  label: { name: "request-review" },
  sender: { login: "ntodd" },
  pull_request: { number: 7, head: { repo: { full_name: REPO } } },
  ...over,
});

const pull = (over = {}) => ({
  number: 7,
  state: "open",
  draft: false,
  title: "Add widgets",
  body: "Adds the widgets.",
  user: { login: "ntodd" },
  head: { sha: HEAD, repo: { full_name: REPO } },
  base: { ref: "main", sha: "e".repeat(40), repo: { default_branch: "main" } },
  additions: 40,
  deletions: 10,
  ...over,
});

class FakeGitHub {
  constructor({ pr = pull(), reviews = [], comments = [], compare = "ahead", labelGone = false, resolved = [] } = {}) {
    Object.assign(this, { pr, reviews, comments, compareStatus: compare, labelGone, resolved });
    this.calls = [];
  }
  async removeLabel(n, name) {
    this.calls.push(["removeLabel", n, name]);
    return !this.labelGone;
  }
  async getPull(n) {
    this.calls.push(["getPull", n]);
    return this.pr;
  }
  async comment(n, body) {
    this.calls.push(["comment", n, body]);
  }
  async listReviews(n) {
    this.calls.push(["listReviews", n]);
    return this.reviews;
  }
  async listReviewComments(n) {
    this.calls.push(["listReviewComments", n]);
    return this.comments;
  }
  async compare(a, b) {
    this.calls.push(["compare", a, b]);
    return this.compareStatus;
  }
  async resolvedThreads(n) {
    this.calls.push(["resolvedThreads", n]);
    if (this.resolved instanceof Error) throw this.resolved;
    return new Set(this.resolved);
  }
}

const start = (gh, over = {}) => runStart({ gh, repo: REPO, event: event(), label: "request-review", trustedUsers: [], maxLines: 2000, hasToken: true, ...over });
const names = (gh) => gh.calls.map((c) => c[0]);
const comments = (gh) => gh.calls.filter((c) => c[0] === "comment").map((c) => c[2]);

test("another label, a fork or an untrusted sender does nothing at all", async () => {
  for (const ev of [
    event({ label: { name: "bug" } }),
    event({ action: "unlabeled" }),
    event({ pull_request: { number: 7, head: { repo: { full_name: "someone/fork" } } } }),
  ]) {
    const gh = new FakeGitHub();
    assert.equal((await start(gh, { event: ev })).run, false);
    assert.deepEqual(gh.calls, []);
  }
  const gh = new FakeGitHub();
  assert.equal((await start(gh, { trustedUsers: ["someone-else"] })).run, false);
  assert.deepEqual(gh.calls, []);
});

test("a trusted request removes the label before anything else", async () => {
  const gh = new FakeGitHub();
  const out = await start(gh, { trustedUsers: ["ntodd"] });
  assert.equal(out.run, true);
  assert.deepEqual(gh.calls[0], ["removeLabel", 7, "request-review"]);
});

test("the first review covers the whole pull request, read fresh", async () => {
  const gh = new FakeGitHub({ pr: pull({ draft: true }) });
  const out = await start(gh);
  assert.equal(out.run, true);
  assert.equal(out.context.since, "");
  assert.deepEqual(out.context.pr, {
    number: 7,
    title: "Add widgets",
    body: "Adds the widgets.",
    author: "ntodd",
    draft: true,
    baseRef: "main",
    baseSha: "e".repeat(40),
    defaultBranch: "main",
    headSha: HEAD,
  });
  assert.deepEqual(out.context.previous, []);
  assert.ok(names(gh).includes("getPull"));
  assert.deepEqual(comments(gh), []);
});

test("without a Claude token it says so and fails", async () => {
  const gh = new FakeGitHub();
  const out = await start(gh, { hasToken: false });
  assert.equal(out.run, false);
  assert.match(out.error, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.match(comments(gh)[0], /CLAUDE_CODE_OAUTH_TOKEN/);
});

test("a closed pull request is skipped quietly", async () => {
  const gh = new FakeGitHub({ pr: pull({ state: "closed" }) });
  assert.equal((await start(gh)).run, false);
  assert.deepEqual(comments(gh), []);
});

test("a pull request over the size limit gets a note instead of a review", async () => {
  const gh = new FakeGitHub({ pr: pull({ additions: 1900, deletions: 200 }) });
  assert.equal((await start(gh)).run, false);
  assert.match(comments(gh)[0], /2,100 lines/);
  assert.match(comments(gh)[0], /2,000/);

  const unlimited = new FakeGitHub({ pr: pull({ additions: 1900, deletions: 200 }) });
  assert.equal((await start(unlimited, { maxLines: 0 })).run, true);
});

const review = (sha, over = {}) => ({ user: { login: BOT }, commit_id: sha, body: `Review\n\n<!-- pr-review sha=${sha} -->`, submitted_at: "2026-12-01T00:00:00Z", ...over });

test("nothing new since the last review gets a note and no review", async () => {
  const gh = new FakeGitHub({ reviews: [review(HEAD)] });
  assert.equal((await start(gh)).run, false);
  assert.match(comments(gh)[0], /Nothing new/);
  assert.match(comments(gh)[0], /cccccc/);
});

test("a re-request reviews from the last reviewed SHA when it's still in the branch", async () => {
  const gh = new FakeGitHub({ reviews: [review("1".repeat(40), { submitted_at: "2026-11-01T00:00:00Z" }), review(OLD)] });
  const out = await start(gh);
  assert.equal(out.context.since, OLD);
  assert.deepEqual(gh.calls.find((c) => c[0] === "compare"), ["compare", OLD, HEAD]);
});

test("after a force push that dropped the last reviewed SHA, it reviews everything", async () => {
  for (const status of ["diverged", "behind", null]) {
    const gh = new FakeGitHub({ reviews: [review(OLD)], compare: status });
    assert.equal((await start(gh)).context.since, "");
  }
});

test("only the bot's own markers count", async () => {
  const gh = new FakeGitHub({ reviews: [review(HEAD, { user: { login: "mallory" } })] });
  const out = await start(gh);
  assert.equal(out.run, true);
  assert.equal(out.context.since, "");
});

test("previous findings come with their replies, and other comments are left out", async () => {
  const gh = new FakeGitHub({
    comments: [
      { id: 1, user: { login: BOT }, path: "lib/a.ex", line: 12, body: `**Important:** Crash\n\nIt crashes.\n\n${COMMENT_MARKER}` },
      { id: 2, user: { login: "ntodd" }, in_reply_to_id: 1, body: "Fixed in the next push." },
      { id: 3, user: { login: BOT }, path: "lib/b.ex", line: null, original_line: 4, body: `**Nit:** Name\n\nRename.\n\n${COMMENT_MARKER}` },
      { id: 4, user: { login: "ntodd" }, path: "lib/c.ex", line: 1, body: "My own note" },
      { id: 5, user: { login: BOT }, path: "lib/d.ex", line: 1, body: "Not ours, no marker" },
    ],
  });
  const out = await start(gh);
  assert.deepEqual(out.context.previous, [
    { path: "lib/a.ex", line: 12, outdated: false, body: "**Important:** Crash\n\nIt crashes.", replies: [{ author: "ntodd", body: "Fixed in the next push." }] },
    { path: "lib/b.ex", line: 4, outdated: true, body: "**Nit:** Name\n\nRename.", replies: [] },
  ]);
});

test("a label that's already gone means the request was withdrawn or already taken", async () => {
  const gh = new FakeGitHub({ labelGone: true });
  const out = await start(gh);
  assert.equal(out.run, false);
  assert.deepEqual(names(gh), ["removeLabel"]);
});

test("a marker only counts on a review of the commit it names", async () => {
  const gh = new FakeGitHub({ reviews: [review(HEAD, { commit_id: OLD })] });
  const out = await start(gh);
  assert.equal(out.run, true);
  assert.equal(out.context.since, "");
});

const D1 = "d-000000000001";
const D2 = "d-000000000002";
const design = (id, n, over = {}) => ({ id: n, user: { login: BOT }, path: "lib/a.ex", line: 12, body: `**Design:** Finding ${n}\n\nWhy.\n\n${designMarker(id)}`, ...over });

test("a pull request counts as designed once a review says a design pass finished on its commit", async () => {
  const designed = (reviews) => start(new FakeGitHub({ pr: pull({ head: { sha: "f".repeat(40), repo: { full_name: REPO } } }), reviews })).then((out) => out.context.designed);
  const body = `Review\n\n${designedMarker(OLD)}\n\n<!-- pr-review sha=${OLD} -->`;
  assert.equal(await designed([]), false);
  assert.equal(await designed([review(OLD)]), false);
  assert.equal(await designed([review(OLD, { body })]), true);
  // Someone else quoting the marker, or the marker on another commit's review, doesn't count.
  assert.equal(await designed([review(OLD, { body, user: { login: "mallory" } })]), false);
  assert.equal(await designed([review(OLD, { body: `Review\n\n${designedMarker(HEAD)}\n\n<!-- pr-review sha=${OLD} -->` })]), false);
});

test("open design threads come with their ids, comment ids and replies, and stay out of the line review's findings", async () => {
  const gh = new FakeGitHub({
    comments: [
      design(D1, 1),
      { id: 2, user: { login: "ntodd" }, in_reply_to_id: 1, body: "We need the jitter here." },
      { id: 3, user: { login: BOT }, in_reply_to_id: 1, body: `**Design:** still open. Backoff has jitter.\n\n${statusMarker("open", D1)}` },
      design(D2, 4, { path: "lib/b.ex", line: null, original_line: null, subject_type: "file" }),
      { id: 5, user: { login: "mallory" }, path: "lib/c.ex", line: 1, body: `Mine\n\n${designMarker("d-000000000003")}` },
      { id: 6, user: { login: BOT }, path: "lib/d.ex", line: null, original_line: 9, body: `**Important:** Crash\n\nIt crashes.\n\n${COMMENT_MARKER}` },
    ],
  });
  const out = await start(gh);
  assert.deepEqual(out.context.designThreads, [
    {
      id: D1,
      commentId: 1,
      path: "lib/a.ex",
      line: 12,
      outdated: false,
      body: "**Design:** Finding 1\n\nWhy.",
      replies: [
        { author: "ntodd", ours: false, body: "We need the jitter here." },
        { author: BOT, ours: true, body: "**Design:** still open. Backoff has jitter." },
      ],
    },
    { id: D2, commentId: 4, path: "lib/b.ex", line: null, outdated: false, body: "**Design:** Finding 4\n\nWhy.", replies: [] },
  ]);
  assert.deepEqual(out.context.previous.map((p) => p.path), ["lib/d.ex"]);
});

test("a design thread that's resolved, or that the bot already called fixed or accepted, isn't asked about again", async () => {
  const D3 = "d-000000000003";
  const gh = new FakeGitHub({
    resolved: [1],
    comments: [
      design(D1, 1),
      design(D2, 2),
      { id: 3, user: { login: BOT }, in_reply_to_id: 2, body: `**Design:** addressed.\n\n${statusMarker("fixed", D2)}` },
      design(D3, 4),
      // Only the bot's own status counts.
      { id: 5, user: { login: "mallory" }, in_reply_to_id: 4, body: statusMarker("accepted", D3) },
    ],
  });
  const out = await start(gh);
  assert.deepEqual(out.context.designThreads.map((t) => t.id), [D3]);
});

test("when the resolved threads can't be read, every open design thread is asked about", async () => {
  const gh = new FakeGitHub({ resolved: new Error("GraphQL 502"), comments: [design(D1, 1)] });
  const lines = [];
  const out = await start(gh, { log: (l) => lines.push(l) });
  assert.deepEqual(out.context.designThreads.map((t) => t.id), [D1]);
  assert.match(lines.join("\n"), /GraphQL 502/);
});

test("a pull request with no design threads doesn't ask GitHub which are resolved", async () => {
  const gh = new FakeGitHub();
  const out = await start(gh);
  assert.deepEqual(out.context.designThreads, []);
  assert.ok(!names(gh).includes("resolvedThreads"));
});

test("earlier findings reach the next review as they were written, without their checkboxes", async () => {
  const gh = new FakeGitHub({
    comments: [
      { id: 1, user: { login: BOT }, path: "lib/a.ex", line: 12, body: `**Important:** Crash\n\nIt crashes.\n\n- [x] Fix this\n\n${COMMENT_MARKER}` },
      { id: 2, user: { login: BOT }, path: "lib/b.ex", line: 3, body: `**Design:** Loop\n\nWhy.\n\n- [ ] Plan it\n- [x] Draft it\n- [ ] File it\n\n${designMarker(D1)}` },
      { id: 3, user: { login: BOT }, in_reply_to_id: 2, body: "**Plan**\n\n1. Do it.\n\n<!-- pr-review action=plan -->" },
    ],
  });
  const out = await start(gh);
  assert.equal(out.context.previous[0].body, "**Important:** Crash\n\nIt crashes.");
  assert.equal(out.context.designThreads[0].body, "**Design:** Loop\n\nWhy.");
  assert.deepEqual(out.context.designThreads[0].replies, [{ author: BOT, ours: true, body: "**Plan**\n\n1. Do it." }]);
});
