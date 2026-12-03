// review/index.mjs end to end, the way the review job runs it: a checkout
// at the pull request's head, the context from the start job, the config
// repo, and a stub claude on the PATH.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "review", "index.mjs");

function git(cwd, ...args) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$STUB_ARGS"
cat > "$STUB_STDIN"
cp "$HOME/.claude/settings.json" "$STUB_SETTINGS"
printf '%s' "$STUB_REPLY"
`;

function setup(reply) {
  const root = mkdtempSync(join(tmpdir(), "pr-review-job-"));
  const origin = join(root, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(join(origin, "a.txt"), "one\n");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "base");
  git(origin, "switch", "-qc", "feature");
  writeFileSync(join(origin, "a.txt"), "one\ntwo\n");
  writeFileSync(join(origin, "CLAUDE.md"), "added by the pull request\n");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "feature");
  const head = git(origin, "rev-parse", "HEAD");
  const work = join(root, "work");
  git(root, "clone", "-q", origin, work);
  git(work, "checkout", "-q", head);

  const context = join(root, "context");
  mkdirSync(context);
  writeFileSync(
    join(context, "context.json"),
    JSON.stringify({ pr: { number: 3, title: "t", body: "", author: "ntodd", draft: false, baseRef: "main", baseSha: "", headSha: head }, since: "", previous: [] }),
  );

  const config = join(root, "config", "claude");
  mkdirSync(join(config, "skills", "code-review"), { recursive: true });
  writeFileSync(join(config, "CLAUDE.md"), "my rules\n");
  writeFileSync(join(config, "REVIEW.md"), "my review rules\n");
  writeFileSync(join(config, "skills", "code-review", "SKILL.md"), "review well\n");

  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), STUB);
  chmodSync(join(bin, "claude"), 0o755);
  const home = join(root, "home");
  mkdirSync(home);

  const out = join(root, "out");
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    GITHUB_WORKSPACE: work,
    PR_REVIEW_CONTEXT: context,
    PR_REVIEW_CONFIG: config,
    PR_REVIEW_CONFIG_NAME: "ntodd/dotfiles",
    PR_REVIEW_SKILLS: "code-review",
    PR_REVIEW_EFFORT: "medium",
    PR_REVIEW_OUT: out,
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-0123456789",
    STUB_ARGS: join(root, "args"),
    STUB_STDIN: join(root, "stdin"),
    STUB_SETTINGS: join(root, "settings"),
    STUB_REPLY: JSON.stringify(reply),
  };
  return { root, work, head, out, env };
}

const run = (s) => spawnSync(process.execPath, [script], { cwd: s.work, env: s.env, encoding: "utf8" });
const answer = (output) => ({ type: "result", subtype: "success", structured_output: output, total_cost_usd: 0.5, num_turns: 3 });

test("writes result.json and the pull request's diff, numbered for Claude and plain for post, with Claude set up from the config", () => {
  const s = setup(answer({ summary: "ok", findings: [] }));
  const r = run(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);

  assert.deepEqual(JSON.parse(readFileSync(join(s.out, "result.json"), "utf8")), { summary: "ok", findings: [] });
  assert.match(readFileSync(join(s.out, "input", "pr.diff"), "utf8"), /^ +\d+ \+two$/m);
  assert.match(readFileSync(join(s.out, "pr.diff"), "utf8"), /^\+two$/m);
  const args = readFileSync(join(s.root, "args"), "utf8").split("\n");
  assert.equal(args[args.indexOf("--add-dir") + 1], join(s.out, "input"));
  assert.match(readFileSync(join(s.root, "stdin"), "utf8"), /pull request #3/);
  assert.match(readFileSync(join(s.out, "system.md"), "utf8"), /my review rules/);
  assert.ok(existsSync(join(s.env.HOME, ".claude", "skills", "code-review", "SKILL.md")));
  assert.equal(JSON.parse(readFileSync(join(s.root, "settings"), "utf8")).disableAllHooks, true);
  // The pull request's own CLAUDE.md is gone before Claude starts.
  assert.equal(existsSync(join(s.work, "CLAUDE.md")), false);
});

test("a failed review leaves error.txt and fails the step", () => {
  const s = setup({ type: "result", subtype: "error_max_turns", num_turns: 80 });
  const r = run(s);
  assert.notEqual(r.status, 0);
  assert.match(readFileSync(join(s.out, "error.txt"), "utf8"), /error_max_turns/);
  assert.equal(existsSync(join(s.out, "result.json")), false);
});

test("an answer holding the credential isn't written", () => {
  const s = setup(answer({ summary: "token sk-ant-oat-0123456789", findings: [] }));
  const r = run(s);
  assert.notEqual(r.status, 0);
  assert.match(readFileSync(join(s.out, "error.txt"), "utf8"), /credential/);
  assert.equal(existsSync(join(s.out, "result.json")), false);
});
