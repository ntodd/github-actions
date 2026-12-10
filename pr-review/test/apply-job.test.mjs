// start/index.mjs and apply/index.mjs end to end for a fix run, against a
// fake GitHub: the labeled event, the threads over GraphQL, a patch the
// way the fix job leaves it, and the App's token minted from its key.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMENT_MARKER } from "../lib/review.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

// Answers each request from `routes` ("METHOD /path" to a body or a
// function of the request), and keeps what was asked and with which token.
async function github(routes, fn) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = { method: req.method, url: req.url.split("?")[0], token: req.headers.authorization, body: body ? JSON.parse(body) : null };
      requests.push(r);
      const route = routes[`${r.method} ${r.url}`];
      const reply = typeof route === "function" ? route(r) : route;
      res.writeHead(reply === undefined ? 404 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply ?? { message: "no route" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    server.close();
  }
}

const node = (script, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, "..", script)], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });

const finding = `**Important:** Typo in two\n\nIt says twoo.\n\n- [x] Fix this\n\n${COMMENT_MARKER}`;

test("the fix label's start job reads the threads over the API and hands on the requests", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-review-fix-start-"));
  const event = join(root, "event.json");
  const output = join(root, "output");
  writeFileSync(output, "");
  // The payload names the pull request and nothing else that's used.
  writeFileSync(event, JSON.stringify({ action: "labeled", label: { name: "apply-fixes" }, sender: { login: "ntodd" }, pull_request: { number: 7, head: { repo: { full_name: "o/r" } }, body: "/fix everything" } }));
  const thread = { id: "T_1", isResolved: false, path: "a.txt", line: 2, comments: { nodes: [{ databaseId: 11, url: "https://github.com/o/r/pull/7#discussion_r11", body: finding, author: { __typename: "Bot", login: "github-actions" }, editor: { __typename: "User", login: "ntodd" } }] } };
  await github(
    {
      "DELETE /repos/o/r/issues/7/labels/apply-fixes": {},
      "GET /repos/o/r/pulls/7": { state: "open", title: "t", user: { login: "dana" }, head: { sha: "c".repeat(40), ref: "feature" }, base: { ref: "main", sha: "e".repeat(40), repo: { default_branch: "main" } } },
      "POST /graphql": { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [thread] } } } } },
    },
    async (url, requests) => {
      const r = await node("start/index.mjs", { GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "job-token", GITHUB_API_URL: url, GITHUB_GRAPHQL_URL: `${url}/graphql`, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, PR_REVIEW_TRUSTED_USERS: "ntodd", PR_REVIEW_HAS_TOKEN: "true", PR_REVIEW_HAS_APP: "true", PR_REVIEW_OUT: join(root, "context") });
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(requests.map((q) => `${q.method} ${q.url}`), ["DELETE /repos/o/r/issues/7/labels/apply-fixes", "GET /repos/o/r/pulls/7", "POST /graphql"]);
    },
  );
  assert.equal(readFileSync(output, "utf8"), `run=false\nfix=true\nhead-sha=${"c".repeat(40)}\nclaude=true\n`);
  const context = JSON.parse(readFileSync(join(root, "context", "requests.json"), "utf8"));
  assert.deepEqual(context.requests.map((q) => [q.key, q.threadId, q.title]), [["fix-c11", "T_1", "Typo in two"]]);
  assert.equal(context.pr.headRef, "feature");
});

test("the apply job commits the patch as the App, answers as the workflow, and resolves the thread", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-review-apply-"));
  const work = join(root, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "feature");
  writeFileSync(join(work, "a.txt"), "one\ntwoo\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "head");
  const head = git(work, "rev-parse", "HEAD");
  writeFileSync(join(work, "a.txt"), "one\ntwo\n");
  const fix = join(root, "fix");
  mkdirSync(fix);
  writeFileSync(join(fix, "fix.patch"), git(work, "diff", "--binary", "HEAD") + "\n");
  git(work, "checkout", "-q", "--", ".");
  writeFileSync(join(fix, "fix.json"), JSON.stringify({ head, tasks: [{ name: "fix", edit: true, patch: "fix.patch", results: [{ key: "fix-c11", status: "done", note: "Spelled it two." }] }] }));

  const context = join(root, "context");
  mkdirSync(context);
  const request = { key: "fix-c11", action: "fix", kind: "line", findingId: "c11", threadId: "T_1", commentId: 11, url: "https://github.com/o/r/pull/7#discussion_r11", path: "a.txt", line: 2, title: "Typo in two", finding: "**Important:** Typo in two\n\nIt says twoo.", ticked: true, instructions: [], others: [] };
  writeFileSync(join(context, "requests.json"), JSON.stringify({ pr: { number: 7, title: "t", author: "dana", baseRef: "main", baseSha: "", defaultBranch: "main", headSha: head, headRef: "feature" }, sender: "ntodd", requests: [request] }));

  await github(
    {
      "GET /repos/o/r/installation": { id: 5 },
      "POST /app/installations/5/access_tokens": { token: "app-token", expires_at: "2099-01-01T00:00:00Z" },
      "GET /repos/o/r/pulls/7": { state: "open", head: { sha: head } },
      [`GET /repos/o/r/git/commits/${head}`]: { tree: { sha: "t0" } },
      "POST /repos/o/r/git/blobs": { sha: "b1" },
      "POST /repos/o/r/git/trees": { sha: "t1" },
      "POST /repos/o/r/git/commits": { sha: "f".repeat(40) },
      "PATCH /repos/o/r/git/refs/heads/feature": {},
      "POST /repos/o/r/pulls/7/comments/11/replies": { id: 12 },
      "GET /repos/o/r/pulls/comments/11": { id: 11, body: finding },
      "PATCH /repos/o/r/pulls/comments/11": {},
      "POST /graphql": { data: { resolveReviewThread: { thread: { isResolved: true } } } },
      "POST /repos/o/r/issues/7/labels": [],
    },
    async (url, requests) => {
      const r = await node("apply/index.mjs", { GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "job-token", GITHUB_API_URL: url, GITHUB_GRAPHQL_URL: `${url}/graphql`, GITHUB_WORKSPACE: work, PR_REVIEW_APP_ID: "123", PR_REVIEW_APP_KEY: KEY, PR_REVIEW_CONTEXT: context, PR_REVIEW_RESULT: fix, PR_REVIEW_REREVIEW: "true" });
      assert.equal(r.code, 0, r.out);
      const by = (method, url) => requests.find((q) => q.method === method && q.url === url);
      const who = (q) => q.token.replace("Bearer ", "");

      assert.deepEqual(by("POST", "/app/installations/5/access_tokens").body, { repositories: ["r"], permissions: { metadata: "read", contents: "write", pull_requests: "write", issues: "write" } });
      assert.equal(Buffer.from(by("POST", "/repos/o/r/git/blobs").body.content, "base64").toString(), "one\ntwo\n");
      assert.deepEqual(by("POST", "/repos/o/r/git/trees").body, { base_tree: "t0", tree: [{ path: "a.txt", mode: "100644", type: "blob", sha: "b1" }] });
      assert.deepEqual(by("POST", "/repos/o/r/git/commits").body.parents, [head]);
      assert.deepEqual(by("PATCH", "/repos/o/r/git/refs/heads/feature").body, { sha: "f".repeat(40), force: false });
      assert.match(by("POST", "/repos/o/r/pulls/7/comments/11/replies").body.body, /^Fixed in `fffffff`\. Spelled it two\./);
      assert.match(by("PATCH", "/repos/o/r/pulls/comments/11").body.body, /- \[ \] Fix this/);
      assert.deepEqual(by("POST", "/graphql").body.variables, { id: "T_1" });
      assert.deepEqual(by("POST", "/repos/o/r/issues/7/labels").body, { labels: ["request-review"] });

      // The App's token for what has to start CI or resolve, the workflow's for the thread.
      for (const [m, u] of [["POST", "/repos/o/r/git/commits"], ["PATCH", "/repos/o/r/git/refs/heads/feature"], ["POST", "/graphql"], ["POST", "/repos/o/r/issues/7/labels"]]) assert.equal(who(by(m, u)), "app-token", u);
      for (const [m, u] of [["GET", "/repos/o/r/pulls/7"], ["POST", "/repos/o/r/pulls/7/comments/11/replies"], ["PATCH", "/repos/o/r/pulls/comments/11"]]) assert.equal(who(by(m, u)), "job-token", u);
      assert.match(r.out, /Pushed `fffffff` with 1 fix\./);
    },
  );
  // The checkout is as it was: nothing from the patch is left in it.
  assert.equal(git(work, "status", "--porcelain"), "");
});
