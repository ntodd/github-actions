import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../../.github/workflows/dependency-dr.yml", import.meta.url), "utf8");

// Each job's text, keyed by name: the lines from "  name:" to the next job.
function jobs(text) {
  const body = text.slice(text.indexOf("\njobs:\n"));
  const parts = body.split(/^ {2}([\w-]+):\s*$/m).slice(1);
  const out = {};
  for (let i = 0; i < parts.length; i += 2) out[parts[i]] = parts[i + 1];
  return out;
}
const all = jobs(workflow);
const permissions = (text) => /^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(text)[1].trim().split(/\n\s*/);

test("every job that runs node sets it up first, since Crew's image has none", () => {
  assert.deepEqual(Object.keys(all), ["resolve", "triage", "review", "publish"]);
  for (const [name, text] of Object.entries(all)) {
    const runs = text.search(/run: node /);
    const setup = text.search(/uses: actions\/setup-node@[0-9a-f]{40}/);
    assert.ok(runs >= 0 && setup >= 0 && setup < runs, `${name} runs node without actions/setup-node before it`);
  }
});

test("only publish can write, and it never sees the Claude credential", () => {
  assert.deepEqual(permissions(all.resolve), ["contents: read"]);
  assert.deepEqual(permissions(all.triage), ["contents: read", "pull-requests: read", "issues: read"]);
  assert.deepEqual(permissions(all.review), ["contents: read"]);
  assert.deepEqual(permissions(all.publish), ["contents: write", "pull-requests: write", "issues: write"]);
  assert.ok(!/CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY/.test(all.publish));
});

test("the job that runs a package manager has no token, no Claude credential and no App key", () => {
  assert.ok(!/github\.token|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|APP_PRIVATE_KEY/.test(all.resolve));
  // And the review job is the only one with the Claude credential, in the one step that runs Claude.
  for (const name of ["resolve", "triage", "publish"]) assert.ok(!/secrets\.CLAUDE_CODE_OAUTH_TOKEN }}\n/.test(all[name]), name);
  const steps = all.review.split(/\n {6}- /);
  const withCredential = steps.filter((s) => /secrets\.(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)/.test(s));
  assert.equal(withCredential.length, 1);
  assert.match(withCredential[0], /review\/index\.mjs/);
  assert.ok(!/github\.token/.test(withCredential[0]));
});

test("no checkout keeps its credentials", () => {
  const checkouts = workflow.split(/\n\s+- uses: actions\/checkout@/).slice(1);
  assert.ok(checkouts.length >= 7);
  for (const c of checkouts) assert.match(c.split(/\n\s+- /)[0], /persist-credentials: false/);
});

// download-artifact puts a lone match straight into its path and each of
// several into a directory named after the artifact, so publish can only
// find results by artifact name when there are at least two.
test("each review's result lands in results/<id>/ however many reviews ran", () => {
  const outs = [...all.review.matchAll(/DEPENDENCY_DR_OUT: (.*)/g)].map((m) => m[1]);
  assert.deepEqual(outs, ["${{ runner.temp }}/dependency-dr/result/${{ matrix.id }}", "${{ runner.temp }}/dependency-dr/result/${{ matrix.id }}"]);
  assert.match(all.review, /path: \$\{\{ runner\.temp \}\}\/dependency-dr\/result\/\n/);
  const download = all.publish.split(/\n {6}- /).find((s) => /pattern: dependency-dr-.*-result-/.test(s));
  assert.match(download, /merge-multiple: true/);
  assert.match(download, /path: \$\{\{ runner\.temp \}\}\/dependency-dr\/results\n/);
});

test("the artifacts after triage carry its key, which the resolve job never sees", () => {
  assert.ok(!/outputs\.key/.test(all.resolve));
  for (const name of workflow.match(/dependency-dr-\$\{\{ [\w.]+ \}\}-(plan|result)-.*/g)) assert.match(name, /triage\.outputs\.key/);
});

test("reviewers and auto-merge are inputs that reach the publish step and no other job", () => {
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  assert.match(inputs, /\n {6}reviewers:\n {8}description: .*\n {8}type: string\n {8}default: ""\n/);
  assert.match(inputs, /\n {6}auto-merge:\n {8}description: .*\n {8}type: string\n {8}default: ""\n/);
  assert.match(all.publish, /DEPENDENCY_DR_REVIEWERS: \$\{\{ inputs\.reviewers \}\}\n/);
  assert.match(all.publish, /DEPENDENCY_DR_AUTO_MERGE: \$\{\{ inputs\.auto-merge \}\}\n/);
  for (const name of ["triage", "review"]) assert.ok(!/inputs\.(reviewers|auto-merge)/.test(all[name]), name);
});

test("an auto-merge that isn't a merge method stops the run before anything is resolved", () => {
  const check = all.resolve.split(/\n {6}- /).find((s) => s.startsWith("name: Check the inputs"));
  assert.match(check, /AUTO_MERGE: \$\{\{ inputs\.auto-merge \}\}\n/);
  assert.match(check, /case "\$AUTO_MERGE" in "" \| merge \| squash \| rebase\) ;; \*\) echo "::error::auto-merge must be merge, squash or rebase, or empty"; exit 1 ;; esac/);
  assert.ok(check.indexOf("AUTO_MERGE\" in") < check.indexOf("GITHUB_OUTPUT"));
});

test("anthropic-base-url is an input that reaches the step that runs Claude and nothing else", () => {
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  assert.match(inputs, /\n {6}anthropic-base-url:\n {8}description: .*\n {8}type: string\n {8}default: ""\n/);
  for (const name of ["resolve", "triage", "publish"]) assert.ok(!/ANTHROPIC_BASE_URL|inputs\.anthropic-base-url/.test(all[name]), name);
  const steps = all.review.split(/\n {6}- /);
  const withUrl = steps.filter((s) => /ANTHROPIC_BASE_URL|inputs\.anthropic-base-url/.test(s));
  assert.equal(withUrl.length, 1);
  assert.match(withUrl[0], /^name: Review\n/);
  assert.match(withUrl[0], /\n {10}ANTHROPIC_BASE_URL: \$\{\{ inputs\.anthropic-base-url \}\}\n/);
});

test("the model alias inputs reach the step that runs Claude and nothing else", () => {
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  for (const name of ["resolve", "triage", "publish"]) assert.ok(!/ANTHROPIC_DEFAULT_|inputs\.anthropic-\w+-model/.test(all[name]), name);
  const withNames = all.review.split(/\n {6}- /).filter((s) => /ANTHROPIC_DEFAULT_|inputs\.anthropic-\w+-model/.test(s));
  assert.equal(withNames.length, 1);
  assert.match(withNames[0], /^name: Review\n/);
  for (const alias of ["opus", "sonnet", "haiku"]) {
    assert.match(inputs, new RegExp(`\\n {6}anthropic-${alias}-model:\\n {8}description: .*\\n {8}type: string\\n {8}default: ""\\n`));
    assert.ok(withNames[0].includes(`\n          ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL: \${{ inputs.anthropic-${alias}-model }}\n`), alias);
  }
});
