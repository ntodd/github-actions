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

// The design run is the one with the design pass's system prompt. Its
// arguments, stdin and reply are kept apart from the line review's.
const STUB = `#!/usr/bin/env bash
case "$*" in
  *design-system.md*)
    printf '%s\\n' "$@" > "$STUB_ARGS.design"
    cat > "$STUB_STDIN.design"
    printf '%s' "\${STUB_DESIGN_REPLY:-$STUB_REPLY}"
    exit 0 ;;
esac
printf '%s\\n' "$@" > "$STUB_ARGS"
cat > "$STUB_STDIN"
cp "$HOME/.claude/settings.json" "$STUB_SETTINGS"
printf '%s' "$STUB_REPLY"
`;

function setup(reply, { context: extra = {}, env: vars = {} } = {}) {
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
    JSON.stringify({ pr: { number: 3, title: "t", body: "", author: "ntodd", draft: false, baseRef: "main", baseSha: "", headSha: head }, since: "", previous: [], ...(typeof extra === "function" ? extra({ origin, head }) : extra) }),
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
    ...vars,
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

// The design pass.

const designArgs = (s) => readFileSync(join(s.root, "args.design"), "utf8").split("\n");
const flag = (args, name) => args[args.indexOf(name) + 1];
const design = (s) => JSON.parse(readFileSync(join(s.out, "design.json"), "utf8"));
const finding = (over = {}) => ({
  severity: "important",
  path: "a.txt",
  line: 2,
  title: "A second list",
  body: "There's one already.",
  evidence: { kind: "precedent", path: "a.txt", detail: "The list is here." },
  alternative: "Add to it.",
  size: "small",
  ...over,
});

test("a first review runs the design pass after the line review, with its own model, effort and budget, and checks what comes back", () => {
  const line = { summary: "ok", findings: [{ severity: "nit", path: "a.txt", line: 2, title: "Typo in two", body: "b" }] };
  const s = setup(answer(line), {
    env: {
      PR_REVIEW_MODEL: "sonnet",
      PR_REVIEW_MAX_BUDGET: "4",
      PR_REVIEW_DESIGN_MODEL: "opus",
      PR_REVIEW_DESIGN_EFFORT: "high",
      PR_REVIEW_DESIGN_MAX_BUDGET: "7",
      STUB_DESIGN_REPLY: JSON.stringify(
        answer({
          summary: "Fits.",
          findings: [finding(), finding({ title: "No evidence at all", evidence: { kind: "cost", detail: "" } }), finding({ title: "Made-up precedent", evidence: { kind: "precedent", path: "lib/nope.ex", detail: "" } })],
          threads: [],
        }),
      ),
    },
  });
  const r = run(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);

  assert.deepEqual(JSON.parse(readFileSync(join(s.out, "result.json"), "utf8")), line);
  const d = design(s);
  assert.deepEqual([d.mode, d.scope, d.summary], ["full", "whole", "Fits."]);
  assert.deepEqual(d.findings.map((f) => f.title), ["A second list"]);
  assert.match(d.findings[0].id, /^d-[0-9a-f]{12}$/);
  assert.deepEqual([d.dropped.evidence, d.dropped.precedent], [1, 1]);

  const [lineArgs, args] = [readFileSync(join(s.root, "args"), "utf8").split("\n"), designArgs(s)];
  assert.deepEqual([flag(lineArgs, "--model"), flag(lineArgs, "--effort"), flag(lineArgs, "--max-budget-usd")], ["sonnet", "medium", "4"]);
  assert.deepEqual([flag(args, "--model"), flag(args, "--effort"), flag(args, "--max-budget-usd")], ["opus", "high", "7"]);
  assert.equal(flag(args, "--append-system-prompt-file"), join(s.out, "design-system.md"));
  assert.ok(JSON.parse(flag(args, "--json-schema")).properties.findings);
  // It's told what the line review found.
  assert.match(readFileSync(join(s.root, "stdin.design"), "utf8"), /`a\.txt:2`: Typo in two/);
});

test("the design pass uses the line review's model and effort when it has none of its own", () => {
  const s = setup(answer({ summary: "ok", findings: [] }), { env: { PR_REVIEW_MODEL: "sonnet", PR_REVIEW_EFFORT: "low", STUB_DESIGN_REPLY: JSON.stringify(answer({ summary: "", findings: [], threads: [] })) } });
  assert.equal(run(s).status, 0);
  const args = designArgs(s);
  assert.deepEqual([flag(args, "--model"), flag(args, "--effort"), flag(args, "--max-budget-usd")], ["sonnet", "low", "10"]);
});

test("a design pass that fails leaves its error next to the line review's result, and the step passes", () => {
  const s = setup(answer({ summary: "ok", findings: [] }), { env: { STUB_DESIGN_REPLY: JSON.stringify({ type: "result", subtype: "error_max_budget_usd", num_turns: 12 }) } });
  const r = run(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(existsSync(join(s.out, "result.json")));
  const d = design(s);
  assert.equal(d.mode, "full");
  assert.match(d.error, /design pass ended without an answer \(error_max_budget_usd/);
  assert.equal(d.findings, undefined);
});

test("a design answer holding the credential isn't written", () => {
  const s = setup(answer({ summary: "ok", findings: [] }), { env: { STUB_DESIGN_REPLY: JSON.stringify(answer({ summary: "token sk-ant-oat-0123456789", findings: [], threads: [] })) } });
  assert.equal(run(s).status, 0);
  assert.match(design(s).error, /credential/);
  assert.doesNotMatch(readFileSync(join(s.out, "design.json"), "utf8"), /sk-ant-oat/);
});

test("a failed line review runs no design pass", () => {
  const s = setup({ type: "result", subtype: "error_max_turns", num_turns: 80 });
  assert.notEqual(run(s).status, 0);
  assert.equal(existsSync(join(s.root, "args.design")), false);
  assert.equal(existsSync(join(s.out, "design.json")), false);
});

const D1 = "d-000000000001";
const thread = { id: D1, commentId: 11, path: "a.txt", line: 2, outdated: false, body: "**Design:** A second list", replies: [] };
// A second commit on the pull request, so there's something since the last review.
const later = ({ extra = {}, lines = 1 }) =>
  setup(answer({ summary: "ok", findings: [] }), {
    env: { STUB_DESIGN_REPLY: JSON.stringify(answer({ findings: [finding()], threads: [{ id: D1, status: "fixed", note: "Uses the list now." }] })), ...extra },
    context: ({ origin, head }) => {
      writeFileSync(join(origin, "a.txt"), `one\ntwo\n${"more\n".repeat(lines)}`);
      git(origin, "commit", "-qam", "more");
      return { since: head, designed: true, designThreads: [thread], pr: { number: 3, title: "t", body: "", author: "ntodd", draft: false, baseRef: "main", baseSha: "", headSha: git(origin, "rev-parse", "HEAD") } };
    },
  });

test("a small re-review only asks where the design threads stand, and can't raise a finding", () => {
  const s = later({});
  git(s.work, "fetch", "-q", "origin");
  git(s.work, "checkout", "-q", "origin/feature");
  const r = run(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const d = design(s);
  assert.deepEqual([d.mode, d.findings, d.threads], ["follow-up", [], [{ id: D1, status: "fixed", note: "Uses the list now." }]]);
  assert.equal(JSON.parse(flag(designArgs(s), "--json-schema")).properties.findings, undefined);
});

test("a small re-review with no open design threads runs no design pass", () => {
  const s = later({});
  git(s.work, "fetch", "-q", "origin");
  git(s.work, "checkout", "-q", "origin/feature");
  const context = join(s.root, "context", "context.json");
  writeFileSync(context, JSON.stringify({ ...JSON.parse(readFileSync(context, "utf8")), designThreads: [] }));
  assert.equal(run(s).status, 0);
  assert.equal(existsSync(join(s.root, "args.design")), false);
  assert.equal(existsSync(join(s.out, "design.json")), false);
});

test("a re-review past design-rereview-lines runs the full design pass again", () => {
  const s = later({ extra: { PR_REVIEW_DESIGN_LINES: "3" }, lines: 3 });
  git(s.work, "fetch", "-q", "origin");
  git(s.work, "checkout", "-q", "origin/feature");
  assert.equal(run(s).status, 0);
  const d = design(s);
  assert.deepEqual([d.mode, d.scope, d.findings.length], ["full", "since", 1]);
});
