// The review job's second step: runs Claude over the unpacked packages
// and writes result.json (or error.txt) for the publish job. Its
// environment holds the Claude credential and no GitHub token.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { env, main, number, summary } from "../lib/action.mjs";
import { brief } from "../lib/brief.mjs";
import { leaks, runClaude } from "../lib/claude.mjs";
import { coverage, coverageSummary } from "../lib/coverage.mjs";
import { reviewSummary } from "../lib/report.mjs";
import { verdict } from "../lib/verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// Claude Code's own settings on the VM: no hooks, no telemetry.
function configure(home) {
  mkdirSync(join(home, ".claude"), { recursive: true });
  const settings = { disableAllHooks: true, includeCoAuthoredBy: false, env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" } };
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(settings, null, 2) + "\n");
}

main(async () => {
  const out = env("DEPENDENCY_DR_OUT");
  mkdirSync(out, { recursive: true });
  try {
    const plan = JSON.parse(readFileSync(join(env("DEPENDENCY_DR_PLAN"), "plan.json"), "utf8"));
    const update = plan.updates.find((u) => u.id === env("DEPENDENCY_DR_ID") && u.action === "review");
    if (!update) throw new Error(`the plan has no update to vet named ${env("DEPENDENCY_DR_ID")}`);
    const prepared = JSON.parse(readFileSync(join(out, "prepared.json"), "utf8"));
    const repoDir = env("GITHUB_WORKSPACE", process.cwd());
    configure(env("HOME"));

    // Leave the job a few minutes to hand a failure to the publish job.
    const minutes = Math.max(5, number("DEPENDENCY_DR_TIMEOUT_MINUTES", 30) - 5);
    const r = await runClaude({
      cwd: env("DEPENDENCY_DR_WORK"),
      repoDir,
      systemFile: join(here, "..", "prompts", "system.md"),
      prompt: brief({ update, prepared, repo: plan.repo, repoDir }),
      schema: JSON.parse(readFileSync(join(here, "..", "schema.json"), "utf8")),
      model: env("DEPENDENCY_DR_MODEL"),
      effort: env("DEPENDENCY_DR_EFFORT"),
      maxTurns: number("DEPENDENCY_DR_MAX_TURNS", 150),
      maxBudget: number("DEPENDENCY_DR_MAX_BUDGET", 10),
      timeoutMs: minutes * 60_000,
      env: process.env,
    });
    if (leaks(r.output, [process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.ANTHROPIC_API_KEY])) {
      throw new Error("the answer contains a credential, so it isn't published");
    }
    const signals = [...update.signals, ...prepared.signals];
    const outcome = verdict({ review: r.output, signals });
    // Measured from the run's Read calls, so the report doesn't rest on
    // Claude saying it read everything.
    const opened = coverage({ workDir: env("DEPENDENCY_DR_WORK"), packages: prepared.packages, reads: r.reads });
    console.log(`\`${update.name}\` ${update.from} → ${update.to}: ${outcome}, ${r.output.findings?.length ?? 0} findings, ${r.turns} turns, $${r.cost.toFixed(2)}.`);
    console.log(`Opened: ${coverageSummary(opened)}.`);
    summary(reviewSummary({ update, verdict: outcome, review: r.output, cost: r.cost, turns: r.turns, coverage: opened }));
    writeFileSync(join(out, "result.json"), JSON.stringify({ id: update.id, digest: update.digest, review: r.output, signals: prepared.signals, packages: prepared.packages, coverage: opened, cost: r.cost, turns: r.turns }, null, 2) + "\n");
  } catch (e) {
    writeFileSync(join(out, "error.txt"), e.message);
    throw e;
  }
});
