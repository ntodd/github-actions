import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReviewers, publishToken, runPublish } from "../lib/publish.mjs";
import { commitMessage, fetchSummary, issueBody, prBody, reviewSummary, title } from "../lib/report.mjs";
import { marker, parseMarker } from "../lib/marker.mjs";

const DIGEST = "d".repeat(64);
const side = (version, more = {}) => ({ version, checksum: "aa", publishedAt: "2026-10-23T09:48:03Z", publisher: "josevalim", trusted: false, provenance: false, ...more });

const update = (over = {}) => ({
  id: "plug",
  name: "plug",
  ecosystem: "mix",
  directory: ".",
  action: "review",
  reason: "",
  from: "1.14.2",
  to: "1.20.4",
  requirement: null,
  branch: "dependency-dr/mix/plug",
  digest: DIGEST,
  pr: null,
  units: [
    { name: "plug", sourceUrl: "https://github.com/elixir-plug/plug", from: side("1.14.2"), to: side("1.20.4") },
    { name: "plug_crypto", sourceUrl: "", from: side("1.2.5"), to: side("2.2.1") },
    { name: "mime", sourceUrl: "", from: null, to: side("2.0.7") },
  ],
  signals: [{ level: "warn", code: "new-package", package: "mime", text: "mime 2.0.7 is new to the lockfile, so all of it is new code." }],
  files: { "mix.lock": "NEW LOCK" },
  ...over,
});

const review = (over = {}) => ({
  verdict: "pass",
  summary: "Routine release. Thanks @josevalim, see #123.",
  findings: [{ severity: "note", package: "plug", path: "lib/plug/conn.ex", line: 40, title: "New telemetry event", body: "Emits `[:plug, :stop]`." }],
  unread: [{ package: "plug", path: "priv/static/app.min.js", reason: "minified" }],
  compatibility: { impact: "check", notes: "`Plug.Conn.put_resp_header/3` now downcases keys. `lib/app_web/endpoint.ex:12` relies on case." },
  ...over,
});

const result = (over = {}) => ({
  id: "plug",
  digest: DIGEST,
  review: review(),
  signals: [],
  packages: [
    { name: "plug", from: { version: "1.14.2" }, to: { version: "1.20.4" }, stats: { changed: 3, added: 1, removed: 0, binary: 0, minified: 1 }, changelog: "## v1.20.4\n\n* Fix a thing <!-- dependency-dr ecosystem=mix dir=. name=x digest=" + "0".repeat(64) + " -->" },
    { name: "plug_crypto", from: { version: "1.2.5" }, to: { version: "2.2.1" }, stats: { changed: 2, added: 0, removed: 0, binary: 0, minified: 0 }, changelog: "" },
    { name: "mime", from: null, to: { version: "2.0.7" }, stats: { changed: 0, added: 9, removed: 0, binary: 0, minified: 0 }, changelog: "" },
  ],
  cost: 1.5,
  turns: 30,
  ...over,
});

const RUN = "https://github.com/ntodd/app/actions/runs/1";

test("the pull request's title and commit say what moves", () => {
  assert.equal(title(update()), "Bump plug from 1.14.2 to 1.20.4");
  assert.equal(title(update({ directory: "assets" })), "Bump plug from 1.14.2 to 1.20.4 in /assets");
  assert.equal(commitMessage(update()), "Bump plug from 1.14.2 to 1.20.4\n\nAlso changes in the lockfile:\n\n- plug_crypto 1.2.5 → 2.2.1\n- mime 2.0.7 (new)\n");
  assert.equal(commitMessage(update({ units: [update().units[0]] })), "Bump plug from 1.14.2 to 1.20.4\n");
});

test("the commit says which packages left the lockfile", () => {
  const gone = { key: "comeonin", name: "comeonin", kind: "removed", from: { version: "5.4.0" }, to: null };
  const moved = { key: "plug", name: "plug", kind: "changed", from: { version: "1.14.2" }, to: { version: "1.20.4" } };
  assert.equal(commitMessage(update({ units: [update().units[0]], delta: [gone, moved] })), "Bump plug from 1.14.2 to 1.20.4\n\nAlso changes in the lockfile:\n\n- comeonin 5.4.0 (removed)\n");
  assert.match(commitMessage(update({ delta: [gone, { ...gone, key: "x/comeonin" }] })), /- mime 2\.0\.7 \(new\)\n- comeonin 5\.4\.0 \(removed\)\n$/);
});

test("the pull request's body has the packages, the vetting, compatibility and the changelog", () => {
  const body = prBody({ update: update(), result: result(), runUrl: RUN });
  assert.match(body, /^Bumps `plug` from 1\.14\.2 to 1\.20\.4\./);
  assert.match(body, /\| \[`plug`\]\(https:\/\/hex\.pm\/packages\/plug\/1\.20\.4\) \| 1\.14\.2 \| 1\.20\.4 \| 2026-10-23 \| `josevalim` \|/);
  assert.match(body, /\| \[`mime`\]\(https:\/\/hex\.pm\/packages\/mime\/2\.0\.7\) \| new \| 2\.0\.7 \|/);
  assert.match(body, /### Vetting\n\n\*\*Passed\.\*\* Routine release\./);
  assert.match(body, /- mime 2\.0\.7 is new to the lockfile/);
  assert.match(body, /- `plug` `lib\/plug\/conn\.ex:40`: \*\*New telemetry event\.\*\* Emits `\[:plug, :stop\]`\./);
  assert.match(body, /- `plug` `priv\/static\/app\.min\.js`: minified/);
  assert.match(body, /### Compatibility\n\n\*\*Worth a test\.\*\* `Plug\.Conn\.put_resp_header\/3`/);
  assert.match(body, /<details>\n<summary><code>plug<\/code> 1\.14\.2 → 1\.20\.4<\/summary>\n\n## v1\.20\.4\n\n\* Fix a thing/);
  assert.match(body, /\[diff\]\(https:\/\/diff\.hex\.pm\/diff\/plug_crypto\/1\.2\.5\.\.2\.2\.1\)/);
  assert.ok(body.includes(RUN));
});

test("nothing a package or Claude wrote pings anyone, links an issue here, or passes for the marker", () => {
  const body = prBody({ update: update(), result: result(), runUrl: RUN });
  assert.match(body, /Thanks `@josevalim`, see #\u200b123\./);
  assert.deepEqual(parseMarker(body), { ecosystem: "mix", directory: ".", name: "plug", digest: DIGEST });
  assert.equal(body.match(/<!-- dependency-dr/g).length, 1);
  assert.ok(body.trimEnd().endsWith(marker({ ecosystem: "mix", directory: ".", name: "plug", digest: DIGEST })));
});

test("a body past GitHub's limit loses its changelogs, not its vetting", () => {
  const r = result();
  for (const p of r.packages) p.changelog = "x".repeat(30_000);
  const body = prBody({ update: update(), result: r, runUrl: RUN });
  assert.ok(body.length < 65_000);
  assert.match(body, /### Vetting/);
  assert.match(body, /too long to include/);
  assert.ok(parseMarker(body));
});

test("the issue says why there's no pull request and what was found", () => {
  const r = result({ review: review({ verdict: "flag", findings: [{ severity: "malicious", package: "plug", path: "mix.exs", line: 3, title: "Posts the environment to a webhook", body: "`System.get_env()` is sent to `https://evil.example`." }] }), signals: [{ level: "block", code: "provenance-dropped", package: "plug", text: "plug 1.14.2 had a provenance attestation. 1.20.4 has none." }] });
  const body = issueBody({ update: update(), result: r, runUrl: RUN });
  assert.match(body, /^dependency-dr didn't open a pull request for `plug` 1\.14\.2 → 1\.20\.4 \(mix\)\./);
  assert.match(body, /\*\*Malicious\*\* in `plug`, `mix\.exs:3`: Posts the environment to a webhook\n\n`System\.get_env\(\)` is sent/);
  assert.match(body, /- \*\*Blocks:\*\* plug 1\.14\.2 had a provenance attestation/);
  assert.match(body, /- mime 2\.0\.7 is new to the lockfile/);
  assert.deepEqual(parseMarker(body)?.digest, DIGEST);
});

test("an update whose packages couldn't be read gets an issue without a review", () => {
  const r = result({ review: null, signals: [{ level: "block", code: "tarball-mismatch", package: "plug", text: "The tarball the registry serves for plug 1.20.4 isn't the one the lockfile names." }], packages: [] });
  const body = issueBody({ update: update(), result: r, runUrl: RUN });
  assert.match(body, /Claude didn't read it/);
  assert.match(body, /isn't the one the lockfile names/);
});

// Records every call. Reads answer from the fixtures given.
function ghStub({ issues = [], reviews = [], fail = {} } = {}) {
  const calls = [];
  const call = (name, value) => async (...args) => {
    calls.push([name, ...args]);
    if (fail[name]) throw Object.assign(new Error(`${name} failed`), { status: fail[name] });
    return typeof value === "function" ? value(...args) : value;
  };
  return {
    calls,
    commit: call("commit", "c0ffee"),
    setBranch: call("setBranch"),
    createPull: call("createPull", { number: 41, node_id: "PR_41", html_url: "https://github.com/ntodd/app/pull/41" }),
    updatePull: call("updatePull", (number) => ({ number, node_id: `PR_${number}`, html_url: `https://github.com/ntodd/app/pull/${number}` })),
    reviews: call("reviews", reviews),
    dismissReview: call("dismissReview"),
    requestReviewers: call("requestReviewers"),
    enableAutoMerge: call("enableAutoMerge"),
    ensureLabel: call("ensureLabel"),
    addLabels: call("addLabels"),
    issues: call("issues", issues),
    createIssue: call("createIssue", { number: 50, html_url: "https://github.com/ntodd/app/issues/50" }),
    closeIssue: call("closeIssue"),
    comment: call("comment"),
  };
}

const plan = (updates) => ({ ecosystem: "mix", directory: ".", repo: "ntodd/app", baseSha: "ba5e", updates });
const publish = (gh, updates, results, over = {}) =>
  runPublish({ gh, plan: plan(updates), results: new Map(Object.entries(results)), dryRun: false, defaultBranch: "main", prLabel: "dependencies", flagLabel: "dependency-dr", runUrl: RUN, log: () => {}, ...over });
const names = (gh) => gh.calls.map((c) => c[0]);

test("a pass commits the new files on top of the run's commit and opens a pull request", async () => {
  const gh = ghStub();
  const out = await publish(gh, [update()], { plug: { result: result() } });
  assert.deepEqual(names(gh), ["commit", "setBranch", "createPull", "ensureLabel", "addLabels", "issues"]);
  assert.deepEqual(gh.calls[0][1], { parent: "ba5e", message: commitMessage(update()), files: { "mix.lock": "NEW LOCK" } });
  assert.deepEqual(gh.calls[1].slice(1), ["dependency-dr/mix/plug", "c0ffee"]);
  const pr = gh.calls[2][1];
  assert.deepEqual([pr.title, pr.head, pr.base], ["Bump plug from 1.14.2 to 1.20.4", "dependency-dr/mix/plug", "main"]);
  assert.match(pr.body, /### Vetting/);
  assert.deepEqual(gh.calls[4].slice(1), [41, ["dependencies"]]);
  assert.deepEqual(out.opened, [{ id: "plug", number: 41 }]);
  assert.deepEqual([out.flagged, out.failed], [[], []]);
});

test("files in a project directory are committed under it", async () => {
  const gh = ghStub();
  await publish(gh, [update({ directory: "apps/web", files: { "mix.lock": "L", "mix.exs": "M" } })], { plug: { result: result() } });
  assert.deepEqual(gh.calls[0][1].files, { "apps/web/mix.lock": "L", "apps/web/mix.exs": "M" });
});

test("a pass for a dependency with an open pull request updates that one", async () => {
  const gh = ghStub();
  const out = await publish(gh, [update({ pr: 7 })], { plug: { result: result() } });
  assert.deepEqual(names(gh).slice(0, 4), ["reviews", "commit", "setBranch", "updatePull"]);
  assert.equal(gh.calls[3][1], 7);
  assert.deepEqual(out.updated, [{ id: "plug", number: 7 }]);
});

test("a flag opens an issue and no branch", async () => {
  const gh = ghStub();
  const out = await publish(gh, [update()], { plug: { result: result({ review: review({ verdict: "flag" }) }) } });
  assert.deepEqual(names(gh), ["ensureLabel", "createIssue", "issues"]);
  const issue = gh.calls[1][1];
  assert.equal(issue.title, "dependency-dr flagged plug 1.14.2 → 1.20.4");
  assert.deepEqual(issue.labels, ["dependency-dr"]);
  assert.deepEqual(out.flagged, [{ id: "plug", number: 50 }]);
});

test("a blocking signal flags the update even when Claude passed it", async () => {
  const gh = ghStub();
  const blocked = update({ signals: [{ level: "block", code: "install-script-added", package: "plug", text: "plug 1.20.4 adds a `postinstall` script." }] });
  const out = await publish(gh, [blocked], { plug: { result: result() } });
  assert.ok(!names(gh).includes("commit") && !names(gh).includes("createPull"));
  assert.deepEqual(out.flagged, [{ id: "plug", number: 50 }]);
});

test("a result for other changes than the plan's publishes nothing", async () => {
  for (const bad of [{ result: result({ digest: "e".repeat(64) }) }, { result: result({ id: "other" }) }, { error: "the vetting timed out after 25 minutes" }, undefined]) {
    const gh = ghStub();
    const out = await publish(gh, [update()], bad ? { plug: bad } : {});
    assert.deepEqual(names(gh), []);
    assert.equal(out.failed.length, 1);
  }
});

test("the older flag issues for the dependency are closed once a newer version has a verdict", async () => {
  const mine = (number, state, digest, login = "github-actions[bot]") => ({ number, state, user: { login }, body: marker({ ecosystem: "mix", directory: ".", name: "plug", digest }) });
  const issues = [
    mine(30, "open", "1".repeat(64)),
    mine(31, "closed", "2".repeat(64)),
    mine(32, "open", "3".repeat(64), "mallory"),
    { number: 33, state: "open", user: { login: "github-actions[bot]" }, body: marker({ ecosystem: "mix", directory: ".", name: "jason", digest: "4".repeat(64) }) },
    { ...mine(34, "open", "5".repeat(64)), pull_request: {} },
  ];
  const gh = ghStub({ issues });
  await publish(gh, [update()], { plug: { result: result() } });
  assert.deepEqual(gh.calls.filter((c) => c[0] === "closeIssue").map((c) => c[1]), [30]);
  assert.match(gh.calls.find((c) => c[0] === "comment")[2], /#41/);
});

test("a refresh moves the branch onto the new base and leaves the pull request's text alone", async () => {
  const gh = ghStub();
  const out = await publish(gh, [update({ action: "refresh", pr: 7 })], {});
  assert.deepEqual(names(gh), ["commit", "setBranch"]);
  assert.deepEqual(out.refreshed, [{ id: "plug", number: 7 }]);
});

test("skipped updates are left alone, and one failure doesn't stop the rest", async () => {
  const gh = ghStub({ fail: { createPull: 422 } });
  const other = update({ id: "jason", name: "jason", branch: "dependency-dr/mix/jason", digest: "a".repeat(64), units: [] });
  const out = await publish(gh, [update({ action: "skip" }), update({ id: "x", name: "x" }), other], { x: { result: result({ id: "x" }) }, jason: { result: result({ id: "jason", digest: "a".repeat(64), review: review({ verdict: "flag" }), packages: [] }) } });
  assert.deepEqual(out.failed.map((f) => f.id), ["x"]);
  assert.match(out.failed[0].error, /createPull failed/);
  assert.deepEqual(out.flagged, [{ id: "jason", number: 50 }]);
});

test("a dry run writes nothing and reports what it would have", async () => {
  const gh = ghStub();
  const out = await publish(gh, [update(), update({ id: "jason", name: "jason", digest: "a".repeat(64) })], { plug: { result: result() }, jason: { result: result({ id: "jason", digest: "a".repeat(64), review: review({ verdict: "flag" }) }) } }, { dryRun: true });
  assert.deepEqual(names(gh), []);
  assert.deepEqual([out.opened.length, out.flagged.length], [1, 1]);
  assert.match(out.report, /Would open a pull request: Bump plug from 1\.14\.2 to 1\.20\.4/);
  assert.match(out.report, /Would open an issue: dependency-dr flagged jason/);
  assert.match(out.report, /### Vetting/);
});

const TEAM = { users: ["alice"], teams: ["senior-devs"] };
const AUTO = { reviewers: TEAM, autoMerge: "squash" };
const REVIEWS = [
  { id: 900, state: "APPROVED", user: { login: "alice" } },
  { id: 901, state: "COMMENTED", user: { login: "bob" } },
  { id: 902, state: "DISMISSED", user: { login: "carol" } },
  { id: 903, state: "APPROVED", user: { login: "dave" } },
];

test("reviewers are users, and teams when they're written org/team", () => {
  assert.deepEqual(parseReviewers("alice, weigandconstruction/senior-devs\n @bob,@weigandconstruction/platform"), { users: ["alice", "bob"], teams: ["senior-devs", "platform"] });
  assert.deepEqual(parseReviewers(""), { users: [], teams: [] });
  assert.deepEqual(parseReviewers("alice alice org/t other/t"), { users: ["alice"], teams: ["t"] });
});

test("a new pull request gets its reviewers and then auto-merge, after the label", async () => {
  const gh = ghStub();
  const out = await publish(gh, [update()], { plug: { result: result() } }, AUTO);
  assert.deepEqual(names(gh), ["commit", "setBranch", "createPull", "ensureLabel", "addLabels", "requestReviewers", "enableAutoMerge", "issues"]);
  assert.deepEqual(gh.calls[5].slice(1), [41, TEAM]);
  assert.deepEqual(gh.calls[6].slice(1), ["PR_41", "squash"]);
  assert.deepEqual(out.opened, [{ id: "plug", number: 41 }]);
});

test("only what the caller asked for is requested or turned on", async () => {
  const reviewersOnly = ghStub();
  await publish(reviewersOnly, [update()], { plug: { result: result() } }, { reviewers: { users: ["alice"], teams: [] } });
  assert.ok(names(reviewersOnly).includes("requestReviewers") && !names(reviewersOnly).includes("enableAutoMerge"));
  const mergeOnly = ghStub();
  await publish(mergeOnly, [update()], { plug: { result: result() } }, { autoMerge: "rebase" });
  assert.ok(!names(mergeOnly).includes("requestReviewers"));
  assert.deepEqual(mergeOnly.calls.find((c) => c[0] === "enableAutoMerge").slice(1), ["PR_41", "rebase"]);
});

// The approvals were for the version the pull request had. They go before
// the new code is pushed, so auto-merge never sees both at once.
test("a pull request updated to another version loses its approvals before the push", async () => {
  const gh = ghStub({ reviews: REVIEWS });
  const out = await publish(gh, [update({ pr: 7 })], { plug: { result: result() } }, AUTO);
  assert.deepEqual(names(gh), ["reviews", "dismissReview", "dismissReview", "commit", "setBranch", "updatePull", "ensureLabel", "addLabels", "requestReviewers", "enableAutoMerge", "issues"]);
  assert.deepEqual(gh.calls[0].slice(1), [7]);
  assert.deepEqual(gh.calls.filter((c) => c[0] === "dismissReview").map((c) => [c[1], c[2]]), [[7, 900], [7, 903]]);
  assert.match(gh.calls[1][3], /now updates `plug` to 1\.20\.4.*approval was for a different version/);
  assert.deepEqual(gh.calls[8].slice(1), [7, TEAM]);
  assert.deepEqual(gh.calls[9].slice(1), ["PR_7", "squash"]);
  assert.deepEqual(out.updated, [{ id: "plug", number: 7 }]);
});

test("the approvals go even when the caller asked for no reviewers and no auto-merge", async () => {
  const gh = ghStub({ reviews: REVIEWS });
  await publish(gh, [update({ pr: 7 })], { plug: { result: result() } });
  assert.deepEqual(names(gh), ["reviews", "dismissReview", "dismissReview", "commit", "setBranch", "updatePull", "ensureLabel", "addLabels", "issues"]);
});

test("an approval that can't be dismissed keeps the new version off the branch", async () => {
  for (const fail of [{ dismissReview: 422 }, { reviews: 403 }]) {
    const gh = ghStub({ reviews: REVIEWS, fail });
    const out = await publish(gh, [update({ pr: 7 })], { plug: { result: result() } }, AUTO);
    assert.ok(!names(gh).includes("commit") && !names(gh).includes("setBranch") && !names(gh).includes("enableAutoMerge"));
    assert.deepEqual(out.updated, []);
    assert.match(out.failed[0].error, /approval.*wasn't pushed/);
  }
});

test("a refresh and a flag leave reviews and auto-merge alone", async () => {
  const refreshed = ghStub({ reviews: REVIEWS });
  await publish(refreshed, [update({ action: "refresh", pr: 7 })], {}, AUTO);
  assert.deepEqual(names(refreshed), ["commit", "setBranch"]);
  const flagged = ghStub({ reviews: REVIEWS });
  await publish(flagged, [update({ pr: 7 })], { plug: { result: result({ review: review({ verdict: "flag" }) }) } }, AUTO);
  assert.deepEqual(names(flagged), ["ensureLabel", "createIssue", "issues", "comment"]);
});

test("a reviewer request or auto-merge that fails is a warning, and the rest carries on", async () => {
  const logged = [];
  const gh = ghStub({ fail: { requestReviewers: 422, enableAutoMerge: 400 } });
  const out = await publish(gh, [update()], { plug: { result: result() } }, { ...AUTO, log: (line) => logged.push(line) });
  assert.deepEqual(names(gh), ["commit", "setBranch", "createPull", "ensureLabel", "addLabels", "requestReviewers", "enableAutoMerge", "issues"]);
  assert.deepEqual([out.opened, out.failed], [[{ id: "plug", number: 41 }], []]);
  assert.deepEqual(logged, ["::warning::Couldn't request a review of #41 from `alice` and the team `senior-devs`: requestReviewers failed", "::warning::Couldn't turn on auto-merge for #41: enableAutoMerge failed"]);
});

test("a dry run says who it would ask and what it would turn on", async () => {
  const gh = ghStub({ reviews: REVIEWS });
  const flag = { id: "jason", name: "jason", digest: "a".repeat(64) };
  const out = await publish(gh, [update(), update({ id: "mime", name: "mime", pr: 7 }), update(flag)], { plug: { result: result() }, mime: { result: result({ id: "mime" }) }, jason: { result: result({ ...flag, review: review({ verdict: "flag" }) }) } }, { ...AUTO, dryRun: true });
  assert.deepEqual(names(gh), []);
  assert.match(out.report, /Would open a pull request: Bump plug from 1\.14\.2 to 1\.20\.4\n\nWould request a review from `alice` and the team `senior-devs`, and turn on auto-merge \(squash\)\.\n\nBumps `plug`/);
  assert.match(out.report, /Would update #7: Bump mime from 1\.14\.2 to 1\.20\.4\n\nWould dismiss its approvals, request a review from `alice` and the team `senior-devs`, and turn on auto-merge \(squash\)\.\n\n/);
  assert.equal(out.report.match(/Would request|Would dismiss/g).length, 2);

  const plain = await publish(ghStub(), [update(), update({ id: "mime", name: "mime", pr: 7 })], { plug: { result: result() }, mime: { result: result({ id: "mime" }) } }, { dryRun: true });
  assert.match(plain.report, /Would open a pull request: Bump plug from 1\.14\.2 to 1\.20\.4\n\nBumps `plug`/);
  assert.match(plain.report, /Would update #7: Bump mime from 1\.14\.2 to 1\.20\.4\n\nWould dismiss its approvals\.\n\n/);
});

// Asking for a permission the App doesn't have makes GitHub refuse the
// whole token, so Members is asked for only when a team needs it.
test("the App's token asks for Members only when a team is to be asked for a review", async () => {
  const BASE = { metadata: "read", contents: "write", pull_requests: "write", issues: "write" };
  const asked = [];
  const mint = async (permissions) => (asked.push(permissions), { token: `t${asked.length}` });
  assert.equal(await publishToken({ mint, reviewers: { users: ["alice"], teams: [] } }), "t1");
  assert.equal(await publishToken({ mint, reviewers: TEAM }), "t2");
  assert.deepEqual(asked, [BASE, { ...BASE, members: "read" }]);
});

test("an App without Members still gets a token, and a warning that the team can't be asked", async () => {
  const logged = [];
  const asked = [];
  const mint = async (permissions) => {
    asked.push(permissions);
    if (permissions.members) throw new Error("minting a token for ntodd/app: 422 The permissions requested are not granted to this installation.");
    return { token: "plain" };
  };
  assert.equal(await publishToken({ mint, reviewers: TEAM, log: (line) => logged.push(line) }), "plain");
  assert.equal(asked.length, 2);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^::warning::The App's token couldn't include the organization permission Members: Read-only, which asking a team for a review needs\. .*422/);
});

const COVERAGE = [
  { name: "mime", from: null, version: "2.0.7", counts: { total: 9, full: 9, part: 0, none: 0, unreadable: 0 }, files: [] },
  { name: "plug", from: "1.14.2", version: "1.20.4", counts: { total: 4, full: 2, part: 1, none: 1, unreadable: 0 }, files: [{ path: "lib/plug/conn.ex", status: "M", kind: "text", read: "part" }, { path: "priv/static/app.min.js", status: "A", kind: "minified", read: "none" }] },
];

test("the pull request and the issue show what Claude opened, measured from its run", () => {
  const body = prBody({ update: update(), result: result({ coverage: COVERAGE }), runUrl: RUN });
  assert.match(body, /\*\*What Claude opened\*\*\n\n11 of 13 changed files read in full, 1 partly, 1 not opened\. This is counted from the files its run read, not taken from its answer\./);
  assert.match(body, /\| `plug` 1\.14\.2 → 1\.20\.4 \| 4 \| 2 \| 1 \| 1 \| 0 \|/);
  assert.match(body, /- `plug` `priv\/static\/app\.min\.js`: not opened/);
  // It comes before Claude's own account of what it left.
  assert.ok(body.indexOf("**What Claude opened**") < body.indexOf("**Not read**"));

  const flagged = issueBody({ update: update(), result: result({ coverage: COVERAGE, review: review({ verdict: "flag" }) }), runUrl: RUN });
  assert.match(flagged, /### What Claude opened\n\n11 of 13 changed files read in full/);
});

test("a result with no measurement says nothing about what was opened", () => {
  assert.ok(!prBody({ update: update(), result: result(), runUrl: RUN }).includes("What Claude opened"));
  assert.ok(!issueBody({ update: update(), result: result({ review: null, packages: [] }), runUrl: RUN }).includes("What Claude opened"));
});

test("the review job's summary names every package the update moves, before Claude runs", () => {
  const prepared = { readable: true, signals: [{ level: "warn", code: "links", package: "plug", text: "plug 1.20.4's archive has 1 entry that wasn't unpacked." }], packages: result().packages };
  const text = fetchSummary({ update: update(), prepared });
  assert.match(text, /^### `plug` 1\.14\.2 → 1\.20\.4\n\nThis update moves 3 packages in the lockfile\. Each one was downloaded from the registry, checked against the lockfile's checksum and unpacked for Claude to read\./);
  assert.match(text, /\| `plug` \| 1\.14\.2 \| 1\.20\.4 \| 3 \| 1 \| 0 \|/);
  assert.match(text, /\| `plug_crypto` \| 1\.2\.5 \| 2\.2\.1 \| 2 \| 0 \| 0 \|/);
  assert.match(text, /\| `mime` \| new \| 2\.0\.7 \| 0 \| 9 \| 0 \|/);
  assert.match(text, /- warn: mime 2\.0\.7 is new to the lockfile/);
  assert.match(text, /- warn: plug 1\.20\.4's archive has 1 entry/);
});

test("when a package couldn't be read, the summary says Claude didn't run", () => {
  const prepared = { readable: false, signals: [{ level: "block", code: "tarball-mismatch", package: "plug", text: "The tarball isn't the one the lockfile names." }], packages: [] };
  assert.match(fetchSummary({ update: update(), prepared }), /Claude wasn't run: a package couldn't be checked or unpacked, so the update is flagged\./);
});

test("the review job's summary ends with the verdict and what was opened", () => {
  const text = reviewSummary({ update: update(), verdict: "pass", review: review(), cost: 0.257, turns: 10, coverage: COVERAGE });
  assert.match(text, /^\*\*pass\*\*: 1 finding, 10 turns, \$0\.26\.\n\nWhat Claude opened: 11 of 13 changed files read in full, 1 partly, 1 not opened\./);
  assert.match(text, /\| `mime` 2\.0\.7 \(new\) \| 9 \| 9 \| 0 \| 0 \| 0 \|/);
});
