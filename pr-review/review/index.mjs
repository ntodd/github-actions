// The review job: readies the checkout, sets up ~/.claude from the config
// repo, runs Claude, and writes result.json (or error.txt) and
// input/pr.diff for the post job. Its environment holds the Claude credential and no
// GitHub token.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { env, list, main, number, summary } from "../lib/action.mjs";
import { leaks, runClaude } from "../lib/claude.mjs";
import { configure } from "../lib/configure.mjs";
import { prepare } from "../lib/prepare.mjs";

const here = dirname(fileURLToPath(import.meta.url));

main(async () => {
  const out = env("PR_REVIEW_OUT");
  mkdirSync(out, { recursive: true });
  try {
    const context = JSON.parse(readFileSync(join(env("PR_REVIEW_CONTEXT"), "context.json"), "utf8"));
    const configDir = env("PR_REVIEW_CONFIG", "/nonexistent");

    const p = prepare({
      cwd: env("GITHUB_WORKSPACE", process.cwd()),
      context,
      configDir,
      configName: env("PR_REVIEW_CONFIG_NAME", "the config repo"),
      outDir: out,
      maxNits: number("PR_REVIEW_MAX_NITS", 5),
    });
    console.log(`Base ${p.base}, merge base ${p.mergeBase}, head ${p.head}.`);
    if (p.sanitized.length) console.log(`Removed the agent config: ${p.sanitized.join(", ")}`);

    const c = configure({ home: env("HOME"), configDir, skills: list(env("PR_REVIEW_SKILLS")) });
    console.log(`Config: ${c.claudeMd ? "CLAUDE.md" : "no CLAUDE.md"}; skills: ${c.skills.join(", ") || "none"}.`);

    // Leave the job a few minutes to hand the failure to the post job.
    const minutes = Math.max(5, number("PR_REVIEW_TIMEOUT_MINUTES", 30) - 5);
    const r = await runClaude({
      cwd: env("GITHUB_WORKSPACE", process.cwd()),
      inputDir: p.inputDir,
      systemFile: p.systemFile,
      prompt: readFileSync(p.promptFile, "utf8"),
      schema: JSON.parse(readFileSync(join(here, "..", "schema.json"), "utf8")),
      model: env("PR_REVIEW_MODEL"),
      effort: env("PR_REVIEW_EFFORT"),
      maxTurns: number("PR_REVIEW_MAX_TURNS", 80),
      maxBudget: number("PR_REVIEW_MAX_BUDGET", 10),
      timeoutMs: minutes * 60_000,
      env: process.env,
    });
    console.log(`Review done: ${r.output.findings.length} findings, ${r.turns} turns, $${r.cost.toFixed(2)}.`);
    summary(`Reviewed \`${p.head.slice(0, 7)}\`: ${r.output.findings.length} findings, ${r.turns} turns, $${r.cost.toFixed(2)}.`);

    if (leaks(r.output, [process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.ANTHROPIC_API_KEY])) {
      throw new Error("the review's answer contains a credential, so it isn't posted");
    }
    writeFileSync(join(out, "result.json"), JSON.stringify(r.output, null, 2) + "\n");
  } catch (e) {
    writeFileSync(join(out, "error.txt"), e.message);
    throw e;
  }
});
