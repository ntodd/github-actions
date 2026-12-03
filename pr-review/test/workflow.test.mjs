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
