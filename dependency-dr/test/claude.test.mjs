// lib/claude.mjs with a stub claude that logs its arguments, stdin and
// environment, and answers with STUB_REPLY.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaude, leaks } from "../lib/claude.mjs";

const STUB = `#!/usr/bin/env bash
{
  printf 'ARG %s\\n' "$@"
  printf 'STDIN %s\\n' "$(cat)"
  env | grep -E '^(GITHUB_TOKEN|GH_TOKEN|ACTIONS_RUNTIME_TOKEN|INPUT_[A-Z]+|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_BASE_URL|ANTHROPIC_DEFAULT_[A-Z]+_MODEL)=' | sort | sed 's/^/ENV /'
  env | grep -E '^GIT_CONFIG_' | sort | sed 's/^/GIT /'
  git config --get safe.bareRepository | sed 's/^/GITCFG /'
} > "$STUB_LOG"
if [ -n "\${STUB_SLEEP:-}" ]; then sleep "$STUB_SLEEP"; fi
printf '%s' "$STUB_REPLY"
`;

function setup(reply) {
  const dir = mkdtempSync(join(tmpdir(), "dependency-dr-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);
  const log = join(dir, "log");
  const env = {
    PATH: process.env.PATH,
    STUB_LOG: log,
    STUB_REPLY: JSON.stringify(reply),
    GITHUB_TOKEN: "ghs_job",
    GH_TOKEN: "ghs_gh",
    ACTIONS_RUNTIME_TOKEN: "runtime",
    INPUT_TOKEN: "input",
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-secret",
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_BASE_URL: "",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "",
  };
  return { dir, bin, log, env };
}

const ok = { type: "result", subtype: "success", structured_output: { verdict: "pass", summary: "Fine.", findings: [] }, total_cost_usd: 1.25, num_turns: 9 };

const run = (s, over = {}) =>
  runClaude({ bin: s.bin, cwd: s.dir, repoDir: "/tmp/repo", systemFile: "/tmp/system.md", prompt: "Vet the update of jason", schema: { type: "object" }, model: "", effort: "medium", maxTurns: 40, maxBudget: 8, timeoutMs: 10_000, env: s.env, ...over });

const logged = (s) => readFileSync(s.log, "utf8");
const args = (s) => logged(s).split("\n").filter((l) => l.startsWith("ARG ")).map((l) => l.slice(4));

test("returns the structured output with what the run cost", async () => {
  const s = setup(ok);
  const out = await run(s);
  assert.deepEqual(out.output, { verdict: "pass", summary: "Fine.", findings: [] });
  assert.equal(out.cost, 1.25);
  assert.equal(out.turns, 9);
});

test("runs read-only: only the read tools, no shell, no skills, no MCP servers, no hooks, no reads outside its directories", async () => {
  const s = setup(ok);
  await run(s, { model: "claude-opus-5-5" });
  const a = args(s);
  const after = (flag) => a[a.indexOf(flag) + 1];

  assert.ok(a.includes("-p"));
  assert.equal(after("--permission-mode"), "dontAsk");
  assert.deepEqual(after("--tools").split(",").sort(), ["Agent", "Glob", "Grep", "Read"]);
  // A bare Read, Grep or Glob allow would approve reads anywhere on disk.
  assert.deepEqual(a.slice(a.indexOf("--allowedTools") + 1, a.indexOf("--allowedTools") + 3), ["Agent", "--add-dir"]);
  assert.ok(!a.includes("Read") && !a.includes("Bash") && !a.includes("Skill") && !a.join(" ").includes("WebFetch"));
  assert.equal(after("--add-dir"), "/tmp/repo");
  assert.ok(a.includes("--strict-mcp-config"));
  assert.deepEqual(JSON.parse(after("--settings")), { disableAllHooks: true, permissions: { blockReadsOutsideWorkingDirectories: true } });
  assert.equal(after("--output-format"), "stream-json");
  // Print mode only streams with --verbose.
  assert.ok(a.includes("--verbose"));
  assert.deepEqual(JSON.parse(after("--json-schema")), { type: "object" });
  assert.equal(after("--append-system-prompt-file"), "/tmp/system.md");
  assert.equal(after("--max-turns"), "40");
  assert.equal(after("--max-budget-usd"), "8");
  assert.equal(after("--model"), "claude-opus-5-5");
  assert.equal(after("--effort"), "medium");
  assert.match(logged(s), /^STDIN Vet the update of jason$/m);
});

test("leaves --model out when it's empty, so Claude Code's default applies", async () => {
  const s = setup(ok);
  await run(s, { model: "", effort: "" });
  assert.ok(!args(s).includes("--model"));
  assert.ok(!args(s).includes("--effort"));
});

test("Claude's environment has its own credential and no GitHub or Actions tokens", async () => {
  const s = setup(ok);
  await run(s);
  const env = logged(s).split("\n").filter((l) => l.startsWith("ENV "));
  assert.deepEqual(env, ["ENV CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat-secret"]);
});

// The workflow sets ANTHROPIC_BASE_URL from an input that defaults to
// empty, and an empty one mustn't reach Claude Code as a base URL.
test("an empty ANTHROPIC_BASE_URL is left out, and a proxy's URL goes through with its key", async () => {
  const s = setup(ok);
  await run(s);
  assert.ok(!logged(s).includes("ANTHROPIC_BASE_URL"));

  const proxied = setup(ok);
  Object.assign(proxied.env, { CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "sk-litellm-virtual", ANTHROPIC_BASE_URL: "https://litellm.example.com" });
  await run(proxied);
  const env = logged(proxied).split("\n").filter((l) => l.startsWith("ENV "));
  assert.deepEqual(env, ["ENV ANTHROPIC_API_KEY=sk-litellm-virtual", "ENV ANTHROPIC_BASE_URL=https://litellm.example.com"]);
});

// A proxy routes its own model names, so the caller says what opus, sonnet
// and haiku mean there. Claude Code reads these three for that, and an
// input left empty mustn't reach it as a model name.
test("empty model alias variables are left out, and the proxy's names go through", async () => {
  const s = setup(ok);
  await run(s);
  assert.ok(!logged(s).includes("ANTHROPIC_DEFAULT_"));

  const mapped = setup(ok);
  Object.assign(mapped.env, { CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus", ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku" });
  await run(mapped);
  const env = logged(mapped).split("\n").filter((l) => l.startsWith("ENV "));
  assert.deepEqual(env, ["ENV ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-haiku", "ENV ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus"]);
});

test("a run with no structured output fails and says why", async () => {
  const s = setup({ type: "result", subtype: "error_max_budget_usd", total_cost_usd: 8.1, num_turns: 30 });
  await assert.rejects(run(s), /error_max_budget_usd/);
});

test("unreadable output fails without repeating it anywhere, since comments and public logs only mask exact secrets", async () => {
  const s = setup(ok);
  s.env.STUB_REPLY = "not json, maybe a secret";
  const logged = [];
  await assert.rejects(run(s, { log: (line) => logged.push(line) }), (e) => /isn't JSON/.test(e.message) && !e.message.includes("maybe a secret"));
  assert.ok(!logged.join("\n").includes("maybe a secret"));
});

test("a run past its time is killed", async () => {
  const s = setup(ok);
  s.env.STUB_SLEEP = "5";
  await assert.rejects(run(s, { timeoutMs: 300 }), /timed out/);
});

test("leaks finds a secret anywhere in the output, and ignores empty or short ones", () => {
  const output = { summary: "x", findings: [{ body: "the token is sk-ant-oat-secret" }] };
  assert.equal(leaks(output, ["sk-ant-oat-secret"]), true);
  assert.equal(leaks(output, ["", "x", undefined]), false);
  assert.equal(leaks(output, ["another-long-secret"]), false);
});

test("git, for Claude and anything it starts, refuses a bare repository a package could plant", async () => {
  const s = setup(ok);
  await run(s);
  assert.match(logged(s), /^GITCFG explicit$/m);
});

// What Claude Code streams: one JSON object a line, tool calls inside
// assistant messages, their results inside user messages, the answer last.
const use = (id, name, input, parent = null) => ({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "text", text: "Reading." }, { type: "tool_use", id, name, input }] } });
const done = (id, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: "..." }] } });

test("records every file Claude and its subagents read, with the lines asked for", async () => {
  const stream = [
    { type: "system", subtype: "init" },
    use("t1", "Read", { file_path: "/work/packages/a@1/changes.diff" }),
    done("t1"),
    use("t2", "Grep", { pattern: "eval", path: "/work" }),
    done("t2"),
    use("t3", "Agent", { prompt: "read b" }),
    use("t4", "Read", { file_path: "packages/a@1/new/lib/b.ex", offset: 40, limit: 20 }, "t3"),
    done("t4"),
    // A read that failed gave Claude nothing.
    use("t5", "Read", { file_path: "/work/packages/a@1/new/huge.js" }),
    done("t5", true),
    // And one with no result at all didn't happen.
    use("t6", "Read", { file_path: "/work/packages/a@1/new/never.js" }),
    done("t3"),
    ok,
  ];
  const s = setup(ok);
  s.env.STUB_REPLY = stream.map((m) => JSON.stringify(m)).join("\n") + "\n";
  const out = await run(s);
  assert.deepEqual(out.output, ok.structured_output);
  assert.deepEqual(out.reads, [
    { path: "/work/packages/a@1/changes.diff", offset: null, limit: null },
    { path: "packages/a@1/new/lib/b.ex", offset: 40, limit: 20 },
  ]);
});

test("a stream with lines that aren't JSON still gives its answer, and one with no answer fails", async () => {
  const s = setup(ok);
  s.env.STUB_REPLY = `warning: something\n${JSON.stringify(ok)}\n`;
  assert.deepEqual((await run(s)).reads, []);
  s.env.STUB_REPLY = JSON.stringify(use("t1", "Read", { file_path: "/x" })) + "\n";
  await assert.rejects(run(s), /isn't JSON|no answer|without an answer/);
});
