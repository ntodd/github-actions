import { test } from "node:test";
import assert from "node:assert/strict";
import { runPost } from "../lib/post.mjs";
import { markedSha } from "../lib/review.mjs";

const HEAD = "f".repeat(40);
const DIFF = `diff --git a/lib/a.ex b/lib/a.ex
--- a/lib/a.ex
+++ b/lib/a.ex
@@ -1,2 +1,3 @@
 one
-two
+TWO
+three
`;

class FakeGitHub {
  constructor({ reject = [], rejectLine = [], rejectFile = [], rejectReply = false } = {}) {
    Object.assign(this, { rejectLine, rejectFile, rejectReply });
    this.reject = reject;
    this.calls = [];
  }
  async createReview(n, review) {
    this.calls.push(["createReview", n, review]);
    const status = this.reject.shift();
    if (status) {
      const e = new Error(`GitHub ${status}`);
      e.status = status;
      throw e;
    }
    return { id: 1 };
  }
  async comment(n, body) {
    this.calls.push(["comment", n, body]);
  }
  async createComment(n, comment) {
    this.calls.push(["createComment", n, comment]);
    const status = comment.line == null ? this.rejectFile.shift() : this.rejectLine.shift();
    if (status) {
      const e = new Error(`GitHub ${status}`);
      e.status = status;
      throw e;
    }
    return { id: 2 };
  }
  async reply(n, commentId, body) {
    this.calls.push(["reply", n, commentId, body]);
    if (this.rejectReply) throw new Error("GitHub 404");
  }
}

const result = {
  summary: "Adds three.",
  findings: [
    { severity: "important", path: "lib/a.ex", line: 3, title: "Off by one", body: "It counts from zero." },
    { severity: "nit", path: "lib/a.ex", line: 1, title: "Unchanged line", body: "Context lines take comments too." },
  ],
};

const post = (gh, over = {}) => runPost({ gh, number: 7, headSha: HEAD, since: "", result, diff: DIFF, maxNits: 5, maxFindings: 15, runUrl: "https://run", ...over });

test("posts one review on the reviewed commit, with inline comments", async () => {
  const gh = new FakeGitHub();
  const out = await post(gh);
  assert.equal(out.posted, true);
  assert.equal(gh.calls.length, 1);
  const [, n, review] = gh.calls[0];
  assert.equal(n, 7);
  assert.equal(review.commitId, HEAD);
  assert.equal(review.comments.length, 2);
  assert.equal(markedSha(review.body), HEAD);
});

test("when GitHub refuses an inline comment, it posts the findings in the body instead", async () => {
  const gh = new FakeGitHub({ reject: [422] });
  const out = await post(gh);
  assert.equal(out.posted, true);
  assert.equal(gh.calls.length, 2);
  const [, , retry] = gh.calls[1];
  assert.equal(retry.comments.length, 0);
  assert.match(retry.body, /Off by one/);
  assert.equal(markedSha(retry.body), HEAD);
});

test("other errors aren't retried", async () => {
  const gh = new FakeGitHub({ reject: [500] });
  await assert.rejects(post(gh), /500/);
  assert.equal(gh.calls.length, 1);
});

test("with no result, it says the review failed, links the run, and leaves no marker", async () => {
  const gh = new FakeGitHub();
  const out = await post(gh, { result: null, error: "the review ended without an answer (error_max_budget_usd)" });
  assert.equal(out.posted, false);
  const [kind, n, body] = gh.calls[0];
  assert.equal(kind, "comment");
  assert.equal(n, 7);
  assert.match(body, /error_max_budget_usd/);
  assert.match(body, /https:\/\/run/);
  assert.match(body, /label/);
  assert.equal(markedSha(body), null);
});

// Design findings.

const D1 = "d-0123456789ab";
const D2 = "d-ba9876543210";
const dfinding = (over = {}) => ({
  id: D1,
  severity: "important",
  path: "lib/a.ex",
  line: 2,
  start_line: null,
  title: "A second retry loop",
  body: "This hand-rolls backoff.",
  evidence: { kind: "cost", detail: "One query per row.", path: null },
  alternative: "Batch it.",
  size: "small",
  ...over,
});
const design = (findings, over = {}) => ({ mode: "full", scope: "whole", summary: "Fits.", findings, threads: [], dropped: { evidence: 0, precedent: 0, anchor: 0, duplicate: 0, repeat: 0, over: 0 }, ...over });
const kinds = (gh) => gh.calls.map((c) => c[0]);

test("design findings on changed lines go in the review, and one with no changed line is posted on its file afterwards", async () => {
  const gh = new FakeGitHub();
  const out = await post(gh, { design: design([dfinding(), dfinding({ id: D2, line: 40 })]) });
  assert.deepEqual(kinds(gh), ["createReview", "createComment"]);
  const [, , review] = gh.calls[0];
  assert.equal(review.comments.length, 3);
  assert.ok(review.comments[2].body.includes(`design id=${D1}`));
  const [, n, comment] = gh.calls[1];
  assert.deepEqual([n, comment.commitId, comment.path, comment.line], [7, HEAD, "lib/a.ex", null]);
  assert.ok(comment.body.includes(`design id=${D2}`));
  assert.deepEqual([out.posted, out.design], [true, { posted: 2, failed: 0, replies: 0 }]);
});

test("when GitHub refuses the review's inline comments, each design finding still gets a thread of its own", async () => {
  const gh = new FakeGitHub({ reject: [422], rejectLine: [422] });
  const out = await post(gh, { design: design([dfinding(), dfinding({ id: D2, line: 3 })]), log: () => {} });
  // The review again with the line findings in its body, then each design
  // finding by itself: on its line, or on the file when the line is refused.
  assert.deepEqual(kinds(gh), ["createReview", "createReview", "createComment", "createComment", "createComment"]);
  assert.doesNotMatch(gh.calls[1][2].body, /A second retry loop/);
  assert.deepEqual(gh.calls.slice(2).map((c) => c[2].line), [2, null, 3]);
  assert.deepEqual(out.design, { posted: 2, failed: 0, replies: 0 });
});

test("a design finding GitHub won't take anywhere is logged, and the review stands", async () => {
  const gh = new FakeGitHub({ rejectFile: [422] });
  const lines = [];
  const out = await post(gh, { design: design([dfinding({ line: 40 })]), log: (l) => lines.push(l) });
  assert.deepEqual([out.posted, out.design], [true, { posted: 0, failed: 1, replies: 0 }]);
  assert.match(lines.join("\n"), /::warning::.*A second retry loop/);
});

test("thread replies go out after the review, and one that fails doesn't fail the job", async () => {
  const threads = [{ id: D1, commentId: 11, path: "lib/a.ex", line: 2, outdated: false, body: "**Design:** x", replies: [] }];
  const followUp = { mode: "follow-up", scope: null, summary: "", findings: [], dropped: {}, threads: [{ id: D1, status: "fixed", note: "Batched now." }] };
  const gh = new FakeGitHub();
  const out = await post(gh, { since: "e".repeat(40), threads, design: followUp });
  assert.deepEqual(kinds(gh), ["createReview", "reply"]);
  assert.deepEqual(gh.calls[1].slice(1, 3), [7, 11]);
  assert.match(gh.calls[1][3], /addressed as of `fffffff`\. Batched now\./);
  assert.equal(out.design.replies, 1);

  const failing = new FakeGitHub({ rejectReply: true });
  const lines = [];
  const again = await post(failing, { since: "e".repeat(40), threads, design: followUp, log: (l) => lines.push(l) });
  assert.deepEqual([again.posted, again.design.replies], [true, 0]);
  assert.match(lines.join("\n"), /::warning::/);
});

test("a review that failed posts no design findings", async () => {
  const gh = new FakeGitHub();
  await post(gh, { result: null, error: "boom", design: design([dfinding()]) });
  assert.deepEqual(kinds(gh), ["comment"]);
});
