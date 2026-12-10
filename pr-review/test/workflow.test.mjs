import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../../.github/workflows/pr-review.yml", import.meta.url), "utf8");

// Each job's text, keyed by name: the lines from "  name:" to the next job.
function jobs(text) {
  const body = text.slice(text.indexOf("\njobs:\n"));
  const parts = body.split(/^ {2}([\w-]+):\s*$/m).slice(1);
  const out = {};
  for (let i = 0; i < parts.length; i += 2) out[parts[i]] = parts[i + 1];
  return out;
}

test("every job that runs node sets it up first, since Crew's image has none", () => {
  const all = jobs(workflow);
  assert.deepEqual(Object.keys(all), ["start", "review", "post"]);
  for (const [name, text] of Object.entries(all)) {
    const runs = text.search(/run: node /);
    if (runs < 0) continue;
    const setup = text.search(/uses: actions\/setup-node@[0-9a-f]{40}/);
    assert.ok(setup >= 0 && setup < runs, `${name} runs node without actions/setup-node before it`);
  }
});

test("anthropic-base-url is an input that reaches the step that runs Claude and nothing else", () => {
  const all = jobs(workflow);
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  assert.match(inputs, /\n {6}anthropic-base-url:\n {8}description: .*\n {8}type: string\n {8}default: ""\n/);
  for (const name of ["start", "post"]) assert.ok(!/ANTHROPIC_BASE_URL|inputs\.anthropic-base-url/.test(all[name]), name);
  const withUrl = all.review.split(/\n {6}- /).filter((s) => /ANTHROPIC_BASE_URL|inputs\.anthropic-base-url/.test(s));
  assert.equal(withUrl.length, 1);
  assert.match(withUrl[0], /^name: Review\n/);
  assert.match(withUrl[0], /\n {10}ANTHROPIC_BASE_URL: \$\{\{ inputs\.anthropic-base-url \}\}\n/);
});

test("the model alias inputs reach the step that runs Claude and nothing else", () => {
  const all = jobs(workflow);
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  for (const name of ["start", "post"]) assert.ok(!/ANTHROPIC_DEFAULT_|inputs\.anthropic-\w+-model/.test(all[name]), name);
  const withNames = all.review.split(/\n {6}- /).filter((s) => /ANTHROPIC_DEFAULT_|inputs\.anthropic-\w+-model/.test(s));
  assert.equal(withNames.length, 1);
  assert.match(withNames[0], /^name: Review\n/);
  for (const alias of ["opus", "sonnet", "haiku"]) {
    assert.match(inputs, new RegExp(`\\n {6}anthropic-${alias}-model:\\n {8}description: .*\\n {8}type: string\\n {8}default: ""\\n`));
    assert.ok(withNames[0].includes(`\n          ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL: \${{ inputs.anthropic-${alias}-model }}\n`), alias);
  }
});

test("the design pass has its own model, effort, budget and re-review threshold, and they reach only the step that runs Claude", () => {
  const all = jobs(workflow);
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  assert.match(inputs, /\n {6}design-model:\n {8}description: .*\n {8}type: string\n {8}default: ""\n/);
  assert.match(inputs, /\n {6}design-effort:\n {8}description: .*\n {8}type: string\n {8}default: ""\n/);
  assert.match(inputs, /\n {6}design-max-budget-usd:\n {8}description: .*\n {8}type: number\n {8}default: 10\n/);
  assert.match(inputs, /\n {6}design-rereview-lines:\n {8}description: .*\n {8}type: number\n {8}default: 300\n/);
  for (const name of ["start", "post"]) assert.ok(!/inputs\.design-/.test(all[name]), name);
  const step = all.review.split(/\n {6}- /).filter((s) => /inputs\.design-/.test(s));
  assert.equal(step.length, 1);
  assert.match(step[0], /^name: Review\n/);
  for (const [name, input] of [["MODEL", "model"], ["EFFORT", "effort"], ["MAX_BUDGET", "max-budget-usd"], ["LINES", "rereview-lines"]]) {
    assert.ok(step[0].includes(`\n          PR_REVIEW_DESIGN_${name}: \${{ inputs.design-${input} }}\n`), name);
  }
  // The same step has the proxy and the model names, so the design run shares them.
  assert.match(step[0], /ANTHROPIC_BASE_URL: /);
  assert.match(step[0], /ANTHROPIC_DEFAULT_HAIKU_MODEL: /);
});

test("the review job has time for two runs", () => {
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  assert.match(inputs, /\n {6}timeout-minutes:\n {8}description: .*\n {8}type: number\n {8}default: 45\n/);
});
