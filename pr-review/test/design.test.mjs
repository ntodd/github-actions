import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDesign, designId, designMarker, designPlan, designSchema, designStatus, designedSha, findingId, statusMarker } from "../lib/design.mjs";

const SINCE = "b".repeat(40);

test("the design pass runs on the first review, and on a re-review only past the threshold", () => {
  const plan = (over) => designPlan({ since: SINCE, designed: true, sinceLines: 10, threshold: 300, threads: [], ...over });
  assert.deepEqual(plan({ since: "", designed: false }), { mode: "full", scope: "whole" });
  // A force push dropped the last reviewed commit, so the whole pull request is reviewed again.
  assert.deepEqual(plan({ since: "" }), { mode: "full", scope: "whole" });
  assert.deepEqual(plan({ sinceLines: 300 }), { mode: "full", scope: "since" });
  assert.deepEqual(plan({ sinceLines: 299 }), { mode: "none", scope: null });
  assert.deepEqual(plan({ sinceLines: 299, threads: [{ id: "d-000000000001" }] }), { mode: "follow-up", scope: null });
  // No design pass has finished on this pull request yet: an earlier one failed, or the reviews predate it.
  assert.deepEqual(plan({ designed: false }), { mode: "full", scope: "whole" });
});

test("a follow-up's schema has no findings to return", () => {
  const full = designSchema("full");
  assert.deepEqual(full.required, ["summary", "findings", "threads"]);
  const finding = full.properties.findings.items;
  assert.deepEqual(finding.required, ["severity", "path", "line", "title", "body", "evidence", "alternative", "size"]);
  assert.deepEqual(finding.properties.evidence.properties.kind.enum, ["cost", "precedent"]);
  assert.deepEqual(finding.properties.size.enum, ["small", "medium", "large"]);
  assert.deepEqual(full.properties.threads.items.properties.status.enum, ["fixed", "accepted", "open"]);

  const followUp = designSchema("follow-up");
  assert.deepEqual(followUp.required, ["threads"]);
  assert.equal(followUp.properties.findings, undefined);
});

const finding = (over = {}) => ({
  severity: "important",
  path: "lib/retry.ex",
  line: 12,
  title: "A second retry loop",
  body: "This hand-rolls backoff.",
  evidence: { kind: "precedent", path: "lib/http/backoff.ex", detail: "Backoff.run/2 already does this." },
  alternative: "Call `Backoff.run(fn -> fetch(url) end, max: 3)`.",
  size: "small",
  ...over,
});

const files = new Set(["lib/retry.ex", "lib/http/backoff.ex", "lib/http/client.ex", "test/retry_test.exs"]);
const changed = new Set(["lib/retry.ex", "test/retry_test.exs"]);
const check = (findings, over = {}) => checkDesign({ output: { summary: "s", findings, threads: [] }, mode: "full", files, changed, lineFindings: [], threads: [], ...over });

test("a finding with evidence is kept and gets a stable id", () => {
  const out = check([finding()]);
  assert.equal(out.findings.length, 1);
  assert.match(out.findings[0].id, /^d-[0-9a-f]{12}$/);
  assert.equal(out.findings[0].id, check([finding({ body: "Worded another way.", line: 14 })]).findings[0].id);
  assert.notEqual(out.findings[0].id, check([finding({ title: "Something else entirely" })]).findings[0].id);
  assert.equal(findingId(finding()), out.findings[0].id);
  assert.deepEqual(out.dropped, { evidence: 0, precedent: 0, anchor: 0, duplicate: 0, repeat: 0, over: 0 });
});

test("a finding with no evidence is dropped", () => {
  for (const evidence of [undefined, null, {}, { kind: "cost" }, { kind: "cost", detail: "   " }, { kind: "hunch", detail: "It feels heavy." }, { kind: "precedent", detail: "Somewhere." }]) {
    const out = check([finding({ evidence })]);
    assert.deepEqual([out.findings.length, out.dropped.evidence], [0, 1], JSON.stringify(evidence));
  }
  const cost = check([finding({ evidence: { kind: "cost", detail: "One query per row, so a 10,000-row import makes 10,000 round trips." } })]);
  assert.equal(cost.findings.length, 1);
  assert.equal(cost.findings[0].evidence.path, null);
});

test("a precedent has to be a path the head commit has", () => {
  for (const path of ["lib/http/missing.ex", "../../etc/passwd", "/etc/passwd", "lib/http/backoff.exs", "lib/ht"]) {
    const out = check([finding({ evidence: { kind: "precedent", path } })]);
    assert.deepEqual([out.findings.length, out.dropped.precedent], [0, 1], path);
  }
  // A directory of tracked files counts, and so does a path with a line on it.
  for (const path of ["lib/http", "lib/http/", "./lib/http/backoff.ex", "lib/http/backoff.ex:40", "lib/http/backoff.ex:40-52"]) {
    const out = check([finding({ evidence: { kind: "precedent", path } })]);
    assert.equal(out.findings.length, 1, path);
  }
  assert.equal(check([finding({ evidence: { kind: "precedent", path: "lib/http/backoff.ex:40" } })]).findings[0].evidence.path, "lib/http/backoff.ex");
});

test("a finding on a file the pull request doesn't change has no thread to go in", () => {
  const out = check([finding({ path: "lib/http/client.ex" })]);
  assert.deepEqual([out.findings.length, out.dropped.anchor], [0, 1]);
});

test("a finding the line review already made is dropped", () => {
  const line = { severity: "important", path: "lib/retry.ex", line: 14, start_line: 10, title: "A second retry loop next to Backoff", body: "b" };
  assert.deepEqual(check([finding()], { lineFindings: [line] }).dropped.duplicate, 1);
  // Another problem on the same lines stays.
  assert.equal(check([finding()], { lineFindings: [{ ...line, title: "Crashes on a nil url" }] }).findings.length, 1);
  // The same words somewhere else stay too.
  assert.equal(check([finding()], { lineFindings: [{ ...line, line: 80, start_line: 70 }] }).findings.length, 1);
  assert.equal(check([finding()], { lineFindings: [{ ...line, path: "lib/other.ex" }] }).findings.length, 1);
});

test("a finding that already has a thread, or comes twice, is dropped", () => {
  const id = findingId(finding());
  assert.deepEqual(check([finding()], { threads: [{ id, commentId: 1 }] }).dropped.repeat, 1);
  const twice = check([finding(), finding({ body: "Again." })]);
  assert.deepEqual([twice.findings.length, twice.dropped.repeat], [1, 1]);
});

test("important findings come first and at most five are kept", () => {
  const many = Array.from({ length: 7 }, (_, i) => finding({ severity: i === 6 ? "important" : "nit", title: `Finding number ${i} about module ${i}` }));
  const out = check(many);
  assert.equal(out.findings.length, 5);
  assert.equal(out.findings[0].severity, "important");
  assert.equal(out.dropped.over, 2);
  assert.equal(check([finding({ severity: "blocker" })]).findings[0].severity, "nit");
});

test("a follow-up raises nothing new, whatever comes back", () => {
  const out = checkDesign({ output: { findings: [finding()], threads: [] }, mode: "follow-up", files, changed, lineFindings: [], threads: [] });
  assert.deepEqual(out.findings, []);
});

test("thread statuses count only for the threads that were asked about", () => {
  const threads = [{ id: "d-000000000001", commentId: 11 }, { id: "d-000000000002", commentId: 12 }];
  const out = checkDesign({
    output: {
      threads: [
        { id: "d-000000000001", status: "fixed", note: "Uses Backoff now." },
        { id: "d-000000000009", status: "fixed", note: "Not one of ours." },
        { id: "d-000000000002", status: "resolved", note: "Not a status." },
        { id: "d-000000000001", status: "open", note: "A second answer for the same thread." },
      ],
    },
    mode: "follow-up",
    files,
    changed,
    lineFindings: [],
    threads,
  });
  assert.deepEqual(out.threads, [{ id: "d-000000000001", status: "fixed", note: "Uses Backoff now." }]);
});

test("a malformed answer checks to nothing", () => {
  for (const output of [null, {}, { findings: "none", threads: 4 }, { findings: [null, 3, "x"], threads: [null] }]) {
    const out = checkDesign({ output, mode: "full", files, changed, lineFindings: [], threads: [] });
    assert.deepEqual([out.findings, out.threads, out.summary], [[], [], ""]);
  }
});

test("the markers carry a finding's id, a thread's status and the commit a design pass finished on", () => {
  const id = "d-0123456789ab";
  assert.equal(designId(`**Design:** x\n\n${designMarker(id)}`), id);
  assert.equal(designId("**Design:** x\n\n<!-- pr-review -->"), null);
  assert.equal(designId("<!-- pr-review design id=d-xyz -->"), null);
  assert.deepEqual(designStatus(`Addressed.\n\n${statusMarker("fixed", id)}`), { status: "fixed", id });
  assert.equal(designStatus(designMarker(id)), null);
  assert.equal(designedSha(`body\n\n<!-- pr-review design=${SINCE} -->\n\n<!-- pr-review sha=${SINCE} -->`), SINCE);
  assert.equal(designedSha(`<!-- pr-review sha=${SINCE} -->`), null);
});
