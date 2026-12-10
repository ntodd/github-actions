// Runs the vetting with the Claude Code CLI: read-only tools, no shell, no
// web, no MCP servers, no hooks, and an answer that has to match the
// schema. The run is streamed, so what Claude read is on record and
// doesn't rest on its own account of it.

import { spawn as nodeSpawn } from "node:child_process";

// The only tools Claude gets. No shell: nothing from a package is ever
// run, and Claude Code runs "read-only" commands like cat without asking,
// in every mode. Read, Grep and Glob need no approval inside the working
// directories (the unpacked packages and the repository) and get denied
// outside them, so they aren't pre-approved: a bare allow would approve
// reads anywhere on disk. No Skill tool either, so nothing a package or
// the repository ships as a skill can be invoked.
const TOOLS = ["Read", "Grep", "Glob", "Agent"];
const ALLOWED = ["Agent"];
const SETTINGS = { disableAllHooks: true, permissions: { blockReadsOutsideWorkingDirectories: true } };

// Variables Claude's environment never gets.
const WITHHELD = [/^GITHUB_TOKEN$/, /^GH_TOKEN$/, /^ACTIONS_/, /^INPUT_/];

export function leaks(output, secrets) {
  const text = JSON.stringify(output);
  return secrets.some((s) => typeof s === "string" && s.length >= 8 && text.includes(s));
}

// What `claude -p --output-format stream-json` prints: one JSON object a
// line, with tool calls inside assistant messages, their results inside
// user messages, and the result last. Subagents' calls are in the same
// stream. Returns the result and every Read that came back with content:
// [{ path, offset, limit }], offset and limit null when not given.
export function parseStream(stdout) {
  const asked = new Map();
  const answered = new Set();
  let result = null;
  for (const line of stdout.split("\n")) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (!m || typeof m !== "object") continue;
    if (m.type === "result") result = m;
    for (const c of Array.isArray(m.message?.content) ? m.message.content : []) {
      if (m.type === "assistant" && c?.type === "tool_use" && c.name === "Read" && typeof c.input?.file_path === "string") {
        asked.set(c.id, { path: c.input.file_path, offset: Number.isInteger(c.input.offset) ? c.input.offset : null, limit: Number.isInteger(c.input.limit) ? c.input.limit : null });
      } else if (m.type === "user" && c?.type === "tool_result" && !c.is_error) {
        answered.add(c.tool_use_id);
      }
    }
  }
  return { result, reads: [...asked].filter(([id]) => answered.has(id)).map(([, read]) => read) };
}

export function runClaude({ bin = "claude", cwd, repoDir, systemFile, prompt, schema, model, effort, maxTurns, maxBudget, timeoutMs, env, spawn = nodeSpawn, log = console.log }) {
  const args = [
    "-p",
    "--output-format", "stream-json",
    // Print mode only streams with --verbose.
    "--verbose",
    "--json-schema", JSON.stringify(schema),
    "--append-system-prompt-file", systemFile,
    "--permission-mode", "dontAsk",
    "--tools", TOOLS.join(","),
    "--allowedTools", ...ALLOWED,
    "--add-dir", repoDir,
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
  // A package can ship files git takes for a bare repository, and a
  // repository's config can run commands. Git started by Claude Code or a
  // subagent refuses one it wasn't pointed at.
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
      if (timedOut) return reject(new Error(`the vetting timed out after ${Math.round(timeoutMs / 60_000)} minutes`));
      const { result, reads } = parseStream(stdout);
      if (!result) {
        // Not echoed: a public job log masks only exact secrets.
        log(`claude printed ${stdout.length} characters with no result among them.`);
        return reject(new Error(`claude's output isn't JSON with a result in it (exit ${code})`));
      }
      const cost = Number(result.total_cost_usd ?? 0);
      const turns = Number(result.num_turns ?? 0);
      if (!result.structured_output) {
        return reject(new Error(`the vetting ended without an answer (${result.subtype ?? "no subtype"}, exit ${code}, ${turns} turns, $${cost.toFixed(2)})`));
      }
      resolve({ output: result.structured_output, cost, turns, reads });
    });
    child.stdin.end(prompt);
  });
}
