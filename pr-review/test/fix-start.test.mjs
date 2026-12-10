import { test } from "node:test";
import assert from "node:assert/strict";
import { runFixStart } from "../lib/fix-start.mjs";
import { COMMENT_MARKER } from "../lib/review.mjs";

const REPO = "ntodd/crew";
const HEAD = "c".repeat(40);

const event = (over = {}) => ({ action: "labeled", label: { name: "apply-fixes" }, sender: { login: "ntodd" }, pull_request: { number: 7, head: { repo: { full_name: REPO } } }, ...over });
const pull = (over = {}) => ({
  number: 7,
  state: "open",
  title: "Add widgets",
  user: { login: "dana" },
  head: { sha: HEAD, ref: "feature/widgets", repo: { full_name: REPO } },
  base: { ref: "main", sha: "e".repeat(40), repo: { default_branch: "main" } },
  ...over,
});
const finding = (boxes) => `**Important:** Crashes on nil\n\nIt does.\n\n${boxes}\n\n${COMMENT_MARKER}`;
const bot = (body, over = {}) => ({ id: 11, url: "https://github.com/o/r/pull/7#discussion_r11", author: "github-actions", bot: true, body, editor: null, ...over });
const reply = (author, body) => ({ id: 12, url: "", author, bot: false, body, editor: null });
const ticked = (editor = "ntodd") => [{ id: "T_1", resolved: false, path: "lib/a.ex", line: 3, comments: [bot(finding("- [x] Fix this"), { editor })] }];

class FakeGitHub {
  constructor({ pr = pull(), threads = ticked(), labelGone = false } = {}) {
    Object.assign(this, { pr, threads, labelGone });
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
  async reviewThreads(n) {
    this.calls.push(["reviewThreads", n]);
    return this.threads;
  }
}

const start = (gh, over = {}) => runFixStart({ gh, repo: REPO, event: event(), label: "apply-fixes", trustedUsers: ["ntodd"], hasToken: true, hasApp: true, log: () => {}, ...over });
const names = (gh) => gh.calls.map((c) => c[0]);
const comments = (gh) => gh.calls.filter((c) => c[0] === "comment").map((c) => c[2]);

test("another label, a fork, an untrusted sender or a bot does nothing at all", async () => {
  for (const over of [
    { event: event({ label: { name: "request-review" } }) },
    { event: event({ action: "unlabeled" }) },
    { event: event({ pull_request: { number: 7, head: { repo: { full_name: "mallory/crew" } } } }) },
    { event: event({ sender: { login: "mallory" } }) },
    // A bot is never trusted to ask for fixes, even when it's listed so it can ask for reviews.
    { event: event({ sender: { login: "my-app[bot]" } }), trustedUsers: ["ntodd", "my-app[bot]"] },
    { event: event({ sender: { login: "my-app[bot]" } }), trustedUsers: [] },
  ]) {
    const gh = new FakeGitHub();
    const out = await start(gh, over);
    assert.equal(out.run, false);
    assert.deepEqual(gh.calls, []);
  }
});

test("a trusted request takes the label off, then reads the threads from the API", async () => {
  const gh = new FakeGitHub();
  const out = await start(gh);
  assert.deepEqual(names(gh), ["removeLabel", "getPull", "reviewThreads"]);
  assert.equal(out.run, true);
  assert.deepEqual(out.context.pr, { number: 7, title: "Add widgets", author: "dana", baseRef: "main", baseSha: "e".repeat(40), defaultBranch: "main", headSha: HEAD, headRef: "feature/widgets" });
  assert.equal(out.context.sender, "ntodd");
  assert.deepEqual(out.context.requests.map((r) => [r.key, r.threadId, r.commentId]), [["fix-c11", "T_1", 11]]);
});

test("a label that's already gone, or a closed pull request, runs nothing", async () => {
  const gone = new FakeGitHub({ labelGone: true });
  assert.equal((await start(gone)).run, false);
  assert.deepEqual(names(gone), ["removeLabel"]);
  assert.equal((await start(new FakeGitHub({ pr: pull({ state: "closed" }) }))).run, false);
});

test("without the Claude credential or the App it says what's missing and fails", async () => {
  const noToken = new FakeGitHub();
  const a = await start(noToken, { hasToken: false });
  assert.deepEqual([a.run, Boolean(a.error)], [false, true]);
  assert.match(comments(noToken)[0], /CLAUDE_CODE_OAUTH_TOKEN/);

  const noApp = new FakeGitHub();
  const b = await start(noApp, { hasApp: false });
  assert.deepEqual([b.run, Boolean(b.error)], [false, true]);
  assert.match(comments(noApp)[0], /`app-id`.*`APP_PRIVATE_KEY`/);
  assert.ok(!names(noApp).includes("reviewThreads"));
});

test("with nothing asked for it says how to ask", async () => {
  const gh = new FakeGitHub({ threads: ticked("mallory") });
  const out = await start(gh);
  assert.equal(out.run, false);
  assert.match(comments(gh)[0], /Nothing to do/);
  assert.match(comments(gh)[0], /`\/fix`, `\/plan`, `\/draft` or `\/file`/);
});

test("with no trusted-users list, only the person who added the label is trusted", async () => {
  const threads = [{ id: "T_1", resolved: false, path: "lib/a.ex", line: 3, comments: [bot(finding("- [ ] Fix this")), reply("dana", "/fix"), reply("mallory", "/plan")] }];
  const out = await start(new FakeGitHub({ threads }), { trustedUsers: [], event: event({ sender: { login: "dana" } }) });
  assert.deepEqual(out.context.requests.map((r) => r.key), ["fix-c11"]);
});

test("a bot in trusted-users can't give instructions", async () => {
  const threads = [{ id: "T_1", resolved: false, path: "lib/a.ex", line: 3, comments: [bot(finding("- [x] Fix this"), { editor: "my-app[bot]" }), { ...reply("my-app[bot]", "/plan"), bot: true }, reply("my-app[bot]", "/file")] }];
  const gh = new FakeGitHub({ threads });
  const out = await start(gh, { trustedUsers: ["ntodd", "my-app[bot]", "my-app"] });
  assert.equal(out.run, false);
});

test("at most twenty requests are taken in one run", async () => {
  const threads = Array.from({ length: 25 }, (_, i) => ({ id: `T_${i}`, resolved: false, path: "lib/a.ex", line: 3, comments: [bot(finding("- [x] Fix this"), { id: 100 + i, editor: "ntodd" })] }));
  const out = await start(new FakeGitHub({ threads }));
  assert.equal(out.context.requests.length, 20);
});
