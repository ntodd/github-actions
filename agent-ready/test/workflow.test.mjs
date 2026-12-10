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
