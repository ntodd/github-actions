// The fix job: readies the checkout, runs Claude once per task (the
// fixes, each draft, the plans) and writes fix.json and a patch per
// editing task for the apply job. Its environment holds the Claude
// credential and no GitHub token, and nothing here writes to GitHub.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { env, main, number, summary } from "../lib/action.mjs";
import { EDIT, READ, leaks, runClaude } from "../lib/claude.mjs";
import { configure } from "../lib/configure.mjs";
import { prepareFix, taskResults, tasks } from "../lib/fix.mjs";

const here = dirname(fileURLToPath(import.meta.url));

main(async () => {
  const out = env("PR_REVIEW_OUT");
  mkdirSync(out, { recursive: true });
  try {
    const context = JSON.parse(readFileSync(join(env("PR_REVIEW_CONTEXT"), "requests.json"), "utf8"));
    const configDir = env("PR_REVIEW_CONFIG", "/nonexistent");
    const cwd = env("GITHUB_WORKSPACE", process.cwd());
    const temp = env("RUNNER_TEMP", tmpdir());
    mkdirSync(temp, { recursive: true });

    const p = prepareFix({ cwd, context, configDir, configName: env("PR_REVIEW_CONFIG_NAME", "the config repo"), outDir: out, gitDir: join(mkdtempSync(join(temp, "pr-review-git-")), "git") });
    // Their CLAUDE.md, for how they write code. No skills: the run has no Skill tool.
    configure({ home: env("HOME"), configDir, skills: [] });

    const schema = JSON.parse(readFileSync(join(here, "..", "fix-schema.json"), "utf8"));
    const secrets = [process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.ANTHROPIC_API_KEY];
    const todo = tasks(context.requests);
    // Leave the job a few minutes to hand its results on. Each run gets
    // an even share of what's left.
    const deadline = Date.now() + Math.max(5, number("PR_REVIEW_TIMEOUT_MINUTES", 45) - 5) * 60_000;
    const done = [];
    for (const [i, task] of todo.entries()) {
      const what = task.draft ? "the draft" : task.edit ? "the fix run" : "the plan run";
      const entry = { name: task.name, edit: task.edit, patch: null, results: [] };
      try {
        const r = await runClaude({
          cwd,
          inputDir: p.inputDir,
          systemFile: p.systemFile(task.edit),
          prompt: p.prompt(task),
          schema,
          model: env("PR_REVIEW_MODEL"),
          effort: env("PR_REVIEW_EFFORT"),
          maxTurns: number("PR_REVIEW_MAX_TURNS", 80),
          maxBudget: number("PR_REVIEW_MAX_BUDGET", 10),
          timeoutMs: Math.max(60_000, (deadline - Date.now()) / (todo.length - i)),
          env: process.env,
          what,
          ...(task.edit ? EDIT : READ),
        });
        const patch = task.edit ? p.patch() : "";
        if (leaks(r.output, secrets) || leaks(patch, secrets)) throw new Error(`${what}'s answer contains a credential, so none of it is passed on`);
        entry.results = taskResults(task, r.output, patch !== "");
        if (patch && entry.results.some((x) => x.status === "done")) {
          entry.patch = `${task.name}.patch`;
          writeFileSync(join(out, entry.patch), patch);
        }
        const ok = entry.results.filter((x) => x.status === "done").length;
        const line = `${what[0].toUpperCase()}${what.slice(1)}: ${ok} of ${entry.results.length} done, ${r.turns} turns, $${r.cost.toFixed(2)}.`;
        console.log(line);
        summary(line);
      } catch (e) {
        console.log(`::warning::${e.message}`);
        entry.error = e.message;
      } finally {
        if (task.edit) p.restore();
      }
      done.push(entry);
    }
    writeFileSync(join(out, "fix.json"), JSON.stringify({ head: p.head, tasks: done }, null, 2) + "\n");
  } catch (e) {
    writeFileSync(join(out, "error.txt"), e.message);
    throw e;
  }
});
