// Runs the review with the Claude Code CLI: read-only tools, no web, no
// MCP servers, no hooks, and an answer that has to match the schema.

import { spawn as nodeSpawn } from "node:child_process";

// The only tools Claude gets. No shell: Claude Code runs "read-only"
// commands like cat and echo without asking, in every mode, so the
// workflow hands over the diffs as files. Read, Grep and Glob need no
// approval inside the working directories (the checkout and --add-dir)
// and get denied outside them, so they aren't pre-approved: a bare allow
// would approve reads anywhere on disk.
const TOOLS = ["Read", "Grep", "Glob", "Agent", "Skill"];
const ALLOWED = ["Agent", "Skill"];
const SETTINGS = { disableAllHooks: true, permissions: { blockReadsOutsideWorkingDirectories: true } };

// Variables Claude's environment never gets.
const WITHHELD = [/^GITHUB_TOKEN$/, /^GH_TOKEN$/, /^ACTIONS_/, /^INPUT_/];

export function leaks(output, secrets) {
  const text = JSON.stringify(output);
  return secrets.some((s) => typeof s === "string" && s.length >= 8 && text.includes(s));
}

// A run that fixes findings edits the checkout. acceptEdits lets Edit and
// Write reach the working directories and nothing else. They aren't
// pre-approved either: a bare allow reaches anywhere on disk.
export const EDIT = { tools: ["Read", "Grep", "Glob", "Edit", "Write"], allowed: [], permissionMode: "acceptEdits" };
export const READ = { tools: ["Read", "Grep", "Glob"], allowed: [], permissionMode: "dontAsk" };

export function runClaude({ bin = "claude", cwd, inputDir, systemFile, prompt, schema, model, effort, maxTurns, maxBudget, timeoutMs, env, what = "the review", tools = TOOLS, allowed = ALLOWED, permissionMode = "dontAsk", spawn = nodeSpawn, log = console.log }) {
  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(schema),
    "--append-system-prompt-file", systemFile,
    "--permission-mode", permissionMode,
    "--tools", tools.join(","),
    ...(allowed.length ? ["--allowedTools", ...allowed] : []),
    "--add-dir", inputDir,
    "--strict-mcp-config",
    "--settings", JSON.stringify(SETTINGS),
    "--max-turns", String(maxTurns),
    "--max-budget-usd", String(maxBudget),
    "--no-session-persistence",
  ];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);

  // An unset secret or input arrives as an empty variable. Don't hand
  // Claude an empty key, an empty URL to call or an empty model name.
  const childEnv = Object.fromEntries(Object.entries(env).filter(([k, v]) => !WITHHELD.some((re) => re.test(k)) && !(/^(ANTHROPIC_API_KEY|ANTHROPIC_BASE_URL|ANTHROPIC_DEFAULT_(OPUS|SONNET|HAIKU)_MODEL|CLAUDE_CODE_OAUTH_TOKEN)$/.test(k) && !v)));
  // The checkout has no .git, but a pull request can add files git takes
  // for a bare repository, and a repository's config can run commands.
  // Git started by Claude Code or a subagent refuses one it wasn't pointed at.
  const n = Number(childEnv.GIT_CONFIG_COUNT) || 0;
  Object.assign(childEnv, { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "safe.bareRepository", [`GIT_CONFIG_VALUE_${n}`]: "explicit" });

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: childEnv, stdio: ["pipe", "pipe", "inherit"] });
    let stdout = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`${what} timed out after ${Math.round(timeoutMs / 60_000)} minutes`));
      let result;
      try {
        result = JSON.parse(stdout);
      } catch {
        // Not echoed: a public job log masks only exact secrets.
        log(`claude printed ${stdout.length} characters that aren't JSON.`);
        return reject(new Error(`claude's output isn't JSON (exit ${code})`));
      }
      const cost = Number(result.total_cost_usd ?? 0);
      const turns = Number(result.num_turns ?? 0);
      if (!result.structured_output) {
        return reject(new Error(`${what} ended without an answer (${result.subtype ?? "no subtype"}, exit ${code}, ${turns} turns, $${cost.toFixed(2)})`));
      }
      resolve({ output: result.structured_output, cost, turns });
    });
    child.stdin.end(prompt);
  });
}
