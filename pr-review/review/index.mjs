// The review job: readies the checkout, sets up ~/.claude from the config
// repo, runs Claude, and writes result.json (or error.txt) and
// pr.diff for the post job. When a design pass is due it runs second,
// told what the line review found, and leaves design.json. Its
// environment holds the Claude credential and no GitHub token.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { env, list, main, number, summary } from "../lib/action.mjs";
import { leaks, runClaude } from "../lib/claude.mjs";
import { configure } from "../lib/configure.mjs";
import { checkDesign, designSchema } from "../lib/design.mjs";
import { designPrompt, prepare } from "../lib/prepare.mjs";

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
      designLines: number("PR_REVIEW_DESIGN_LINES", 300),
    });
    console.log(`Base ${p.base}, merge base ${p.mergeBase}, head ${p.head}.`);
    if (p.sanitized.length) console.log(`Removed the agent config: ${p.sanitized.join(", ")}`);

    const c = configure({ home: env("HOME"), configDir, skills: list(env("PR_REVIEW_SKILLS")) });
    console.log(`Config: ${c.claudeMd ? "CLAUDE.md" : "no CLAUDE.md"}; skills: ${c.skills.join(", ") || "none"}.`);

    // Leave the job a few minutes to hand the failure to the post job.
    // With a design run to come, the line review gets the larger share of
    // the time and the design run what's left when it's done.
    const design = p.design;
    const deadline = Date.now() + Math.max(5, number("PR_REVIEW_TIMEOUT_MINUTES", 45) - 5) * 60_000;
    const left = () => deadline - Date.now();
    const secrets = [process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.ANTHROPIC_API_KEY];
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
      timeoutMs: design.mode === "none" ? left() : left() * 0.6,
      env: process.env,
    });
    console.log(`Review done: ${r.output.findings.length} findings, ${r.turns} turns, $${r.cost.toFixed(2)}.`);
    summary(`Reviewed \`${p.head.slice(0, 7)}\`: ${r.output.findings.length} findings, ${r.turns} turns, $${r.cost.toFixed(2)}.`);

    if (leaks(r.output, secrets)) {
      throw new Error("the review's answer contains a credential, so it isn't posted");
    }
    writeFileSync(join(out, "result.json"), JSON.stringify(r.output, null, 2) + "\n");

    // The line review stands on its own: a design run that fails is a
    // line in the review, not a failed review.
    if (design.mode === "none") return;
    const what = design.mode === "full" ? "the design pass" : "the design follow-up";
    let designed;
    try {
      if (left() < 2 * 60_000) throw new Error(`the line review left no time for ${what}`);
      const d = await runClaude({
        cwd: env("GITHUB_WORKSPACE", process.cwd()),
        inputDir: p.inputDir,
        systemFile: design.systemFile,
        prompt: designPrompt(design, r.output.findings),
        schema: designSchema(design.mode),
        model: env("PR_REVIEW_DESIGN_MODEL", env("PR_REVIEW_MODEL")),
        effort: env("PR_REVIEW_DESIGN_EFFORT", env("PR_REVIEW_EFFORT")),
        maxTurns: number("PR_REVIEW_MAX_TURNS", 80),
        maxBudget: number("PR_REVIEW_DESIGN_MAX_BUDGET", 10),
        timeoutMs: left(),
        env: process.env,
        what,
      });
      if (leaks(d.output, secrets)) throw new Error(`${what}'s answer contains a credential, so it isn't posted`);
      const checked = checkDesign({ output: d.output, mode: design.mode, files: design.files, changed: design.changed, lineFindings: r.output.findings, threads: design.threads });
      designed = { mode: design.mode, scope: design.scope, ...checked };
      const lost = Object.entries(checked.dropped).filter(([, n]) => n).map(([why, n]) => `${n} ${why}`);
      const line = `${what[0].toUpperCase()}${what.slice(1)}: ${checked.findings.length} findings${lost.length ? ` (dropped: ${lost.join(", ")})` : ""}, ${checked.threads.length} threads checked, ${d.turns} turns, $${d.cost.toFixed(2)}.`;
      console.log(line);
      summary(line);
    } catch (e) {
      console.log(`::warning::${e.message}`);
      summary(`${what[0].toUpperCase()}${what.slice(1)} didn't finish: ${e.message}`);
      designed = { mode: design.mode, scope: design.scope, error: e.message };
    }
    writeFileSync(join(out, "design.json"), JSON.stringify(designed, null, 2) + "\n");
  } catch (e) {
    writeFileSync(join(out, "error.txt"), e.message);
    throw e;
  }
});
