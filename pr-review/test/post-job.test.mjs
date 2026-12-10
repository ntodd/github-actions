// post/index.mjs end to end against a fake GitHub API: the result
// artifact as the review job leaves it, and the review it posts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "post", "index.mjs");

async function github(fn) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    server.close();
  }
}

test("a finding on a line the pull request added goes inline, from the plain diff next to result.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-review-post-"));
  const context = join(root, "context");
  const result = join(root, "result");
  mkdirSync(context);
  mkdirSync(result);
  writeFileSync(join(context, "context.json"), JSON.stringify({ pr: { number: 7, headSha: "a".repeat(40) }, since: null }));
  writeFileSync(
    join(result, "pr.diff"),
    "diff --git a/new.yml b/new.yml\nnew file mode 100644\n--- /dev/null\n+++ b/new.yml\n@@ -0,0 +1,3 @@\n+one\n+two\n+three\n",
  );
  writeFileSync(
    join(result, "result.json"),
    JSON.stringify({ summary: "s", findings: [{ severity: "important", path: "new.yml", line: 2, title: "t", body: "b" }] }),
  );

  await github(async (url, requests) => {
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [script], {
        env: {
          PATH: process.env.PATH,
          GITHUB_REPOSITORY: "o/r",
          GITHUB_TOKEN: "t",
          GITHUB_API_URL: url,
          PR_REVIEW_CONTEXT: context,
          PR_REVIEW_RESULT: result,
          PR_REVIEW_RUN_URL: "https://example.com/run",
        },
        stdio: "ignore",
      });
      child.on("close", resolve);
    });
    assert.equal(code, 0);
    const review = requests.find((r) => r.method === "POST" && r.url === "/repos/o/r/pulls/7/reviews");
    assert.deepEqual(
      review.body.comments.map((c) => [c.path, c.line]),
      [["new.yml", 2]],
    );
  });
});

test("design.json's findings get threads of their own, and the open threads their replies", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-review-post-"));
  const context = join(root, "context");
  const result = join(root, "result");
  mkdirSync(context);
  mkdirSync(result);
  const D1 = "d-000000000001";
  const D2 = "d-000000000002";
  const thread = { id: D2, commentId: 31, path: "new.yml", line: 1, outdated: false, body: "**Design:** Old one", replies: [] };
  writeFileSync(join(context, "context.json"), JSON.stringify({ pr: { number: 7, headSha: "a".repeat(40) }, since: "b".repeat(40), designThreads: [thread] }));
  writeFileSync(join(result, "pr.diff"), "diff --git a/new.yml b/new.yml\nnew file mode 100644\n--- /dev/null\n+++ b/new.yml\n@@ -0,0 +1,3 @@\n+one\n+two\n+three\n");
  writeFileSync(join(result, "result.json"), JSON.stringify({ summary: "s", findings: [] }));
  const finding = (line) => ({ id: D1, severity: "important", path: "new.yml", line, start_line: null, title: "t", body: "b", evidence: { kind: "cost", detail: "One call per key.", path: null }, alternative: "a", size: "small" });
  writeFileSync(
    join(result, "design.json"),
    JSON.stringify({ mode: "full", scope: "since", summary: "Fits.", findings: [finding(2), { ...finding(90), id: "d-000000000003" }], threads: [{ id: D2, status: "fixed", note: "Gone." }], dropped: {} }),
  );

  await github(async (url, requests) => {
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [script], {
        env: { PATH: process.env.PATH, GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t", GITHUB_API_URL: url, PR_REVIEW_CONTEXT: context, PR_REVIEW_RESULT: result, PR_REVIEW_RUN_URL: "https://example.com/run" },
        stdio: "ignore",
      });
      child.on("close", resolve);
    });
    assert.equal(code, 0);
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      ["POST /repos/o/r/pulls/7/reviews", "POST /repos/o/r/pulls/7/comments", "POST /repos/o/r/pulls/7/comments/31/replies"],
    );
    const [review, onFile, reply] = requests.map((r) => r.body);
    assert.deepEqual(review.comments.map((c) => [c.path, c.line]), [["new.yml", 2]]);
    assert.match(review.comments[0].body, new RegExp(`design id=${D1}`));
    assert.match(review.body, /pr-review design=a{40}/);
    assert.deepEqual([onFile.path, onFile.subject_type, onFile.line], ["new.yml", "file", undefined]);
    assert.match(reply.body, /addressed as of `aaaaaaa`\. Gone\./);
  });
});
