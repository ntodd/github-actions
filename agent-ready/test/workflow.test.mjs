import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../../.github/workflows/agent-ready.yml", import.meta.url), "utf8");

// Each step of the workflow, from its "- " to the next one or the next job.
const steps = workflow.slice(workflow.indexOf("\njobs:\n")).split(/\n {6}- |\n {2}[\w-]+:\n/);

test("anthropic-base-url is an input that reaches the step that runs Claude and nothing else", () => {
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  assert.match(inputs, /\n {6}anthropic-base-url:\n {8}description: .*\n {8}type: string\n {8}default: ""\n/);
  const withUrl = steps.filter((s) => /ANTHROPIC_BASE_URL|inputs\.anthropic-base-url/.test(s));
  assert.equal(withUrl.length, 1);
  assert.match(withUrl[0], /^name: Work the issue\n/);
  assert.match(withUrl[0], /\n {10}ANTHROPIC_BASE_URL: \$\{\{ inputs\.anthropic-base-url \}\}\n/);
  assert.match(withUrl[0], /\n {10}ANTHROPIC_API_KEY: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}\n/);
});

test("the model alias inputs reach the step that runs Claude and nothing else", () => {
  const inputs = workflow.slice(workflow.indexOf("    inputs:\n"), workflow.indexOf("    secrets:\n"));
  const withNames = steps.filter((s) => /ANTHROPIC_DEFAULT_|inputs\.anthropic-\w+-model/.test(s));
  assert.equal(withNames.length, 1);
  assert.match(withNames[0], /^name: Work the issue\n/);
  for (const alias of ["opus", "sonnet", "haiku"]) {
    assert.match(inputs, new RegExp(`\\n {6}anthropic-${alias}-model:\\n {8}description: .*\\n {8}type: string\\n {8}default: ""\\n`));
    assert.ok(withNames[0].includes(`\n          ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL: \${{ inputs.anthropic-${alias}-model }}\n`), alias);
  }
});
