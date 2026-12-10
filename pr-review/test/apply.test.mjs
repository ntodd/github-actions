import { test } from "node:test";
import assert from "node:assert/strict";
import { runApply } from "../lib/apply.mjs";

const HEAD = "c".repeat(40);
const NEW = "f".repeat(40);
const pr = { number: 7, title: "Add widgets", author: "dana", baseRef: "main", baseSha: "", defaultBranch: "main", headSha: HEAD, headRef: "feature/widgets" };
const request = (action, id, over = {}) => ({
  key: `${action}-${id}`,
  action,
  kind: id.startsWith("d-") ? "design" : "line",
  findingId: id,
  threadId: `T_${id}`,
  commentId: Number(id.replace(/\D/g, "")) || 99,
  url: `https://github.com/o/r/pull/7#discussion_r${id}`,
  path: "lib/a.ex",
  line: 12,
  title: `Finding ${id}`,
  finding: `**Important:** Finding ${id}\n\nWhy. cc @dana`,
  ticked: false,
  instructions: [],
  others: [],
  ...over,
});
const done = (key, note = "Did it.") => ({ key, status: "done", note });
const failed = (key, note = "It needs a decision.") => ({ key, status: "failed", note });
const change = (path) => ({ path, status: "M", mode: "100644", content: Buffer.from("x") });

// One fake for both tokens: `who` says which one made the call.
class Fake {
  constructor(who, calls, over = {}) {
    Object.assign(this, { who, calls, head: HEAD, state: "open", fail: {}, comments: {}, ...over });
  }
  call(name, ...args) {
    this.calls.push([this.who, name, ...args]);
    const e = this.fail[name];
    if (e) throw Object.assign(new Error(e.message ?? `GitHub ${e}`), { status: e.status ?? e });
  }
  async getPull(n) { this.call("getPull", n); return { state: this.state, head: { sha: this.head } }; }
  async reply(n, id, body) { this.call("reply", n, id, body); }
  async getComment(id) { this.call("getComment", id); return { id, body: this.comments[id] ?? "x\n\n- [x] Fix this\n- [x] Plan it\n- [x] Draft it\n- [x] File it" }; }
  async updateComment(id, body) { this.call("updateComment", id, body); }
  async commit(c) { this.call("commit", c); return NEW; }
  async updateRef(branch, sha) { this.call("updateRef", branch, sha); }
  async createRef(branch, sha) { this.call("createRef", branch, sha); }
  async createPull(p) { this.call("createPull", p); return { number: 31 }; }
  async createIssue(i) { this.call("createIssue", i); return { number: 40 }; }
  async resolveThread(id) { this.call("resolveThread", id); }
  async addLabels(n, labels) { this.call("addLabels", n, labels); }
}

function apply(requests, tasks, over = {}) {
  const calls = [];
  const gh = new Fake("job", calls, over.gh);
  const app = new Fake("app", calls, over.app);
  const lines = [];
  return runApply({
    gh,
    app,
    context: { pr, sender: "ntodd", requests },
    fix: tasks === null ? null : { head: HEAD, tasks },
    error: over.error ?? "",
    changesFor: over.changesFor ?? (() => [change("lib/a.ex")]),
    reviewLabel: "request-review",
    rereview: over.rereview ?? false,
    log: (l) => lines.push(l),
  }).then((out) => ({ out, calls, lines, names: calls.map((c) => `${c[0]}.${c[1]}`), replies: calls.filter((c) => c[1] === "reply").map((c) => [c[3], c[4]]) }));
}
const task = (name, results, over = {}) => ({ name, edit: name !== "plan", patch: name === "plan" ? null : `${name}.patch`, results, ...over });

test("the fixes go on the branch as one commit by the App, never forced, and each fixed thread gets the commit and is resolved", async () => {
  const requests = [request("fix", "c11"), request("fix", "c12", { ticked: true }), request("fix", "c13")];
  const r = await apply(requests, [task("fix", [done("fix-c11", "Guards the nil."), done("fix-c12"), failed("fix-c13")])]);

  assert.deepEqual(r.names.slice(0, 3), ["job.getPull", "app.commit", "app.updateRef"]);
  const commit = r.calls[1][2];
  assert.equal(commit.parent, HEAD);
  assert.equal(commit.message, "Apply 2 fixes from the review\n\n- Finding c11 (lib/a.ex:12)\n- Finding c12 (lib/a.ex:12)");
  assert.deepEqual(commit.changes.map((c) => c.path), ["lib/a.ex"]);
  assert.deepEqual(r.calls[2].slice(2), ["feature/widgets", NEW]);

  assert.deepEqual(r.replies, [
    [11, "Fixed in `fffffff`. Guards the nil.\n\n<!-- pr-review action=fix -->"],
    [12, "Fixed in `fffffff`. Did it.\n\n<!-- pr-review action=fix -->"],
    [13, "Couldn't fix this: It needs a decision.\n\n<!-- pr-review action=fix -->"],
  ]);
  // The replies are the workflow's own, and the App resolves: only the fixed ones.
  assert.deepEqual(r.calls.filter((c) => c[1] === "reply").map((c) => c[0]), ["job", "job", "job"]);
  assert.deepEqual(r.calls.filter((c) => c[1] === "resolveThread").map((c) => [c[0], c[2]]), [["app", "T_c11"], ["app", "T_c12"]]);
  // The ticked box is cleared, so ticking it again asks again.
  assert.deepEqual(r.calls.filter((c) => c[1] === "updateComment").map((c) => [c[2], c[3]]), [[12, "x\n\n- [ ] Fix this\n- [x] Plan it\n- [x] Draft it\n- [x] File it"]]);
  assert.deepEqual([r.out.commit, r.out.fixed, r.out.failed], [NEW, 2, 1]);
  assert.ok(!r.names.includes("app.addLabels"));
});

test("a branch that moved since the run started gets no commit, and the threads say so and stay open", async () => {
  const r = await apply([request("fix", "c11")], [task("fix", [done("fix-c11")])], { gh: { head: "d".repeat(40) } });
  assert.ok(!r.names.includes("app.commit"));
  assert.match(r.replies[0][1], /^Couldn't apply the fix: `feature\/widgets` has moved since the run started/);
  assert.ok(!r.names.includes("app.resolveThread"));

  // Moved between the check and the push: GitHub refuses the ref update.
  const raced = await apply([request("fix", "c11")], [task("fix", [done("fix-c11")])], { app: { fail: { updateRef: 422 } } });
  assert.match(raced.replies[0][1], /has moved since the run started/);
  assert.equal(raced.out.commit, null);
});

test("a patch that's refused, or doesn't apply, commits nothing and the threads say why", async () => {
  const refused = await apply([request("fix", "c11"), request("fix", "c12")], [task("fix", [done("fix-c11"), done("fix-c12")])], { changesFor: () => [change("lib/a.ex"), change(".github/workflows/ci.yml")] });
  assert.ok(!refused.names.includes("app.commit"));
  for (const [, body] of refused.replies) assert.match(body, /^Couldn't apply the fix: it touches `\.github\/workflows\/ci\.yml`/);

  const broken = await apply([request("fix", "c11")], [task("fix", [done("fix-c11")])], { changesFor: () => { throw new Error("the patch doesn't apply to the head (error: patch failed)"); } });
  assert.match(broken.replies[0][1], /Couldn't apply the fix: the patch doesn't apply to the head/);
});

test("a fix job that left nothing, or a run that failed, is said on every thread it was for", async () => {
  const none = await apply([request("fix", "c11"), request("plan", "c12")], null, { error: "the checkout is at the wrong commit" });
  assert.deepEqual(none.replies.map(([, b]) => b.split("\n")[0]), ["Couldn't fix this: the checkout is at the wrong commit", "Couldn't plan this: the checkout is at the wrong commit"]);
  const errored = await apply([request("fix", "c11")], [task("fix", [], { error: "the fix run timed out after 20 minutes", patch: null })]);
  assert.match(errored.replies[0][1], /^Couldn't fix this: the fix run timed out/);
  assert.ok(!errored.names.includes("app.commit"));
});

test("a plan is a reply in the thread, which stays open", async () => {
  const r = await apply([request("plan", "d-000000000001", { ticked: true })], [task("plan", [done("plan-d-000000000001", "1. Move it.\n2. Ask @dana about the name.")])]);
  assert.deepEqual(r.replies, [[1, "**Plan**\n\n1. Move it.\n2. Ask `@dana` about the name.\n\n<!-- pr-review action=plan -->"]]);
  assert.ok(!r.names.some((n) => n.startsWith("app.")));
  assert.deepEqual(r.calls.filter((c) => c[1] === "updateComment").map((c) => c[3]), ["x\n\n- [x] Fix this\n- [ ] Plan it\n- [x] Draft it\n- [x] File it"]);
});

test("a draft goes on a branch named for the finding, with a pull request into the pull request's branch", async () => {
  const id = "d-000000000002";
  const r = await apply([request("draft", id)], [task(`draft-${id}`, [done(`draft-${id}`, "Moves the loop into Backoff.")])]);
  assert.deepEqual(r.names.filter((n) => n.startsWith("app.")), ["app.commit", "app.createRef", "app.createPull"]);
  const [commit, ref, pull] = r.calls.filter((c) => c[0] === "app").map((c) => c.slice(2));
  assert.deepEqual([commit[0].parent, commit[0].message], [HEAD, `Draft: Finding ${id}`]);
  assert.deepEqual(ref, [`pr-review/draft-${id}`, NEW]);
  assert.deepEqual([pull[0].head, pull[0].base, pull[0].title], [`pr-review/draft-${id}`, "feature/widgets", `Draft: Finding ${id}`]);
  assert.match(pull[0].body, /^Moves the loop into Backoff\.\n\n/);
  assert.match(pull[0].body, new RegExp(`\\[a finding\\]\\(https://github\\.com/o/r/pull/7#discussion_r${id}\\) in the review of #7`));
  assert.deepEqual(r.replies, [[2, "Drafted in #31. Merge it into `feature/widgets` or close it.\n\n<!-- pr-review action=draft -->"]]);
  assert.ok(!r.names.includes("app.resolveThread"));
});

test("a draft whose branch is already there, or whose patch is refused, says so", async () => {
  const id = "d-000000000002";
  const taken = await apply([request("draft", id)], [task(`draft-${id}`, [done(`draft-${id}`)])], { app: { fail: { createRef: { status: 422, message: "Reference already exists" } } } });
  assert.match(taken.replies[0][1], /^Couldn't draft this: the branch `pr-review\/draft-d-000000000002` is already there/);
  assert.ok(!taken.names.includes("app.createPull"));
  const refused = await apply([request("draft", id)], [task(`draft-${id}`, [done(`draft-${id}`)])], { changesFor: () => [change("CLAUDE.md")] });
  assert.match(refused.replies[0][1], /^Couldn't draft this: it touches `CLAUDE\.md`/);
});

test("File it opens an issue from the finding with a link back, replies with it and resolves the thread", async () => {
  const r = await apply([request("file", "c21")], []);
  const issue = r.calls.find((c) => c[1] === "createIssue");
  assert.equal(issue[0], "app");
  assert.equal(issue[2].title, "Finding c21");
  assert.equal(issue[2].body, "**Important:** Finding c21\n\nWhy. cc `@dana`\n\nFrom [a finding](https://github.com/o/r/pull/7#discussion_rc21) in the review of #7.");
  assert.deepEqual(r.replies, [[21, "Filed as #40.\n\n<!-- pr-review action=file -->"]]);
  assert.deepEqual(r.calls.filter((c) => c[1] === "resolveThread").map((c) => c[2]), ["T_c21"]);
});

test("one action failing doesn't stop the rest", async () => {
  const r = await apply([request("file", "c21"), request("plan", "c22")], [task("plan", [done("plan-c22", "1. Do it.")])], { app: { fail: { createIssue: 403 } } });
  const by = Object.fromEntries(r.replies);
  assert.match(by[21], /^Couldn't file this: GitHub 403/);
  assert.match(by[22], /^\*\*Plan\*\*/);
  // A thread that can't be resolved is a warning: the fix is in and the reply says so.
  const stuck = await apply([request("fix", "c11")], [task("fix", [done("fix-c11")])], { app: { fail: { resolveThread: 403 } } });
  assert.match(stuck.replies[0][1], /^Fixed in/);
  assert.match(stuck.lines.join("\n"), /::warning::.*resolve/);
});

test("rereview-after-fix asks for a review as the App once the commit is pushed, and only then", async () => {
  const pushed = await apply([request("fix", "c11")], [task("fix", [done("fix-c11")])], { rereview: true });
  assert.deepEqual(pushed.calls.filter((c) => c[1] === "addLabels").map((c) => [c[0], c[2], c[3]]), [["app", 7, ["request-review"]]]);
  assert.ok(pushed.names.indexOf("app.addLabels") > pushed.names.indexOf("app.updateRef"));
  const none = await apply([request("fix", "c11"), request("plan", "c12")], [task("fix", [failed("fix-c11")]), task("plan", [done("plan-c12")])], { rereview: true });
  assert.ok(!none.names.includes("app.addLabels"));
});

test("text from Claude can't carry a marker into a reply", async () => {
  const r = await apply([request("plan", "c12")], [task("plan", [done("plan-c12", "Plan <!-- pr-review action=fix --> <!-- pr-review sha=" + HEAD + " -->")])]);
  assert.equal(r.replies[0][1].split("<!-- pr-review").length, 2);
});
