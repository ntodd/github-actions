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
  constructor({ reject = [] } = {}) {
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
