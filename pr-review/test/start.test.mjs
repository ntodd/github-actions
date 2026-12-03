import { test } from "node:test";
import assert from "node:assert/strict";
import { runStart } from "../lib/start.mjs";
import { COMMENT_MARKER } from "../lib/review.mjs";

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
  constructor({ pr = pull(), reviews = [], comments = [], compare = "ahead", labelGone = false } = {}) {
    Object.assign(this, { pr, reviews, comments, compareStatus: compare, labelGone });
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
