// Gets the review job's checkout ready for Claude, and writes what it's
// given: the system prompt with the review rules, the prompt, and the
// diffs and commits as files, since Claude has no shell.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { numberLines } from "./diff.mjs";
import { fill } from "./prompt.mjs";

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts");

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  }
  return r.stdout;
}

// Files Claude Code reads as instructions or settings. Under `claude -p`
// it uses a checkout's hooks and MCP servers without asking, so they all
// go, the pull request's and the base branch's alike. The base branch's
// CLAUDE.md and REVIEW.md go in the system prompt as text instead, where
// their @imports don't pull in files the pull request changed.
const AGENT_FILES = new Set(["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "REVIEW.md", ".mcp.json"]);

export function sanitize({ cwd }) {
  const removed = [];
  for (const path of git(cwd, ["ls-files", "-z"]).split("\0").filter(Boolean)) {
    const parts = path.split("/");
    const claude = parts.indexOf(".claude");
    if (claude >= 0) {
      // .claude itself, whether a directory or a symlink to one.
      rmSync(join(cwd, ...parts.slice(0, claude + 1)), { recursive: true, force: true });
      removed.push(path);
    } else if (AGENT_FILES.has(parts.at(-1))) {
      rmSync(join(cwd, path), { force: true });
      removed.push(path);
    }
  }
  return removed;
}

const readIf = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");
const atBase = (cwd, sha, path) => (git(cwd, ["show", `${sha}:${path}`], { allowFail: true }) ?? "").trim();

function previousBlock(previous) {
  if (!previous?.length) return "None.";
  return previous
    .map((p) => {
      const head = `- \`${p.path}:${p.line}\`${p.outdated ? " (on an older version of the line)" : ""}: ${p.body.replace(/\n+/g, " ")}`;
      const replies = p.replies.map((r) => `  - Reply from ${r.author}: ${r.body.replace(/\n+/g, " ")}`);
      return [head, ...replies].join("\n");
    })
    .join("\n");
}

function stat(cwd, from, to) {
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const line of git(cwd, ["diff", "--numstat", from, to]).split("\n").filter(Boolean)) {
    const [a, r] = line.split("\t");
    files++;
    added += Number(a) || 0;
    removed += Number(r) || 0;
  }
  return `${files} file${files === 1 ? "" : "s"}, +${added} -${removed}`;
}

const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];

export function prepare({ cwd, context, configDir, configName, outDir, maxNits = 5 }) {
  const { pr, since, previous } = context;
  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  if (head !== pr.headSha) throw new Error(`the checkout is at ${head}, not the head to review, ${pr.headSha}`);
  // Branch tips as they are now, by exact ref, so no tag can stand in for
  // one: rev-parse would fall back to tags named like the ref.
  const tip = (branch) => git(cwd, ["show-ref", "--verify", "--hash", `refs/remotes/origin/${branch}`], { allowFail: true })?.trim();
  const base = tip(pr.baseRef) ?? pr.baseSha;
  const mergeBase = git(cwd, ["merge-base", base, head]).trim();
  // The repository's rules come from its default branch: a pull request's
  // author picks its base, and could pick a branch with rules of their own.
  // No default branch to read, no rules.
  const rules = pr.defaultBranch ? tip(pr.defaultBranch) : null;

  const sanitized = sanitize({ cwd });

  const inputDir = join(outDir, "input");
  mkdirSync(inputDir, { recursive: true });
  // Claude's copy has the head file's line numbers in it. The post job
  // reads the plain one to see which lines take an inline comment.
  const diff = git(cwd, [...DIFF, mergeBase, head]);
  writeFileSync(join(outDir, "pr.diff"), diff);
  writeFileSync(join(inputDir, "pr.diff"), numberLines(diff));
  writeFileSync(join(inputDir, "commits.txt"), git(cwd, ["log", "--no-merges", "--format=commit %H%n%n%B", `${mergeBase}..${head}`]));
  if (since) {
    const files = git(cwd, ["diff", "--name-only", "-z", mergeBase, head]).split("\0").filter(Boolean);
    const sinceDiff = files.length ? git(cwd, [...DIFF, since, head, "--", ...files.map((f) => `:(literal)${f}`)]) : "";
    writeFileSync(join(inputDir, "since.diff"), numberLines(sinceDiff));
  }

  const layers = [fill(readFileSync(join(PROMPTS, "system.md"), "utf8"), { max_nits: maxNits })];
  const general = readIf(join(configDir, "REVIEW.md"));
  if (general) layers.push(`# Review rules for every repository\n\nFrom \`${configName}\`.\n\n${general}`);
  const claudeMd = rules ? atBase(cwd, rules, "CLAUDE.md") : "";
  if (claudeMd) layers.push(`# This repository's CLAUDE.md\n\nFrom \`${pr.defaultBranch}\`. Background on the codebase and how it's built.\n\n${claudeMd}`);
  const repoRules = rules ? atBase(cwd, rules, "REVIEW.md") : "";
  if (repoRules) layers.push(`# This repository's review rules\n\nFrom REVIEW.md on \`${pr.defaultBranch}\`.\n\n${repoRules}`);
  const systemFile = join(outDir, "system.md");
  writeFileSync(systemFile, layers.join("\n\n") + "\n");

  const changes = stat(cwd, mergeBase, head);
  // Last, once everything that needs git has it: without a repository, a
  // subagent can't make a worktree and check the deleted files out again.
  rmSync(join(cwd, ".git"), { recursive: true, force: true });

  const promptFile = join(outDir, "prompt.md");
  writeFileSync(
    promptFile,
    fill(readFileSync(join(PROMPTS, "review.md"), "utf8"), {
      number: pr.number,
      draft: pr.draft,
      author: pr.author,
      base_ref: pr.baseRef,
      head,
      merge_base: mergeBase,
      input: inputDir,
      stat: changes,
      since,
      title: pr.title.trim(),
      body: pr.body.trim() || "(empty)",
      previous: previousBlock(previous),
    }),
  );

  return { base, head, mergeBase, sanitized, inputDir, systemFile, promptFile };
}
