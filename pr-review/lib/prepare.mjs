// Gets the review job's checkout ready for Claude, and writes what it's
// given: the system prompt with the review rules, the prompt, and the
// diffs and commits as files, since Claude has no shell.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { designPlan } from "./design.mjs";
import { numberLines } from "./diff.mjs";
import { fill } from "./prompt.mjs";

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts");

export function git(cwd, args, { allowFail = false } = {}) {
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

const oneLine = (s) => String(s ?? "").replace(/\n+/g, " ");
const at = (p) => `\`${p.path}${p.line == null ? "" : `:${p.line}`}\`${p.outdated ? " (on an older version of the line)" : ""}`;
const replyLines = (p) => p.replies.map((r) => `  - ${r.ours ? "Your reply" : `Reply from ${r.author}`}: ${oneLine(r.body)}`);

function previousBlock(previous) {
  if (!previous?.length) return "None.";
  return previous.map((p) => [`- ${at(p)}: ${oneLine(p.body)}`, ...replyLines(p)].join("\n")).join("\n");
}

const threadsBlock = (threads) => threads.map((t) => [`- \`${t.id}\` on ${at(t)}: ${oneLine(t.body)}`, ...replyLines(t)].join("\n")).join("\n");
const findingsBlock = (findings) => (findings.length ? findings.map((f) => `- \`${f.path}:${f.line}\`: ${oneLine(f.title)}`).join("\n") : "None.");

// The design run's prompt. It's written once the line review is back,
// since a full pass is told what that already found.
export function designPrompt(design, lineFindings) {
  const prompt = fill(readFileSync(join(PROMPTS, "design.md"), "utf8"), {
    ...design.vars,
    full: design.mode === "full",
    whole: design.scope === "whole",
    since_scope: design.scope === "since",
    has_threads: design.threads.length > 0,
    threads: threadsBlock(design.threads),
    line_findings: findingsBlock((Array.isArray(lineFindings) ? lineFindings : []).filter((f) => f && typeof f === "object")),
  });
  writeFileSync(design.promptFile, prompt);
  return prompt;
}

function numstat(cwd, from, to, paths = []) {
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const line of git(cwd, ["diff", "--numstat", from, to, ...(paths.length ? ["--", ...paths] : [])]).split("\n").filter(Boolean)) {
    const [a, r] = line.split("\t");
    files++;
    added += Number(a) || 0;
    removed += Number(r) || 0;
  }
  return { files, added, removed };
}

function stat(cwd, from, to) {
  const { files, added, removed } = numstat(cwd, from, to);
  return `${files} file${files === 1 ? "" : "s"}, +${added} -${removed}`;
}

export const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];

// The rules a run works under, after pr-review's own prompt: the review
// rules for every repository, then this repository's CLAUDE.md and
// REVIEW.md. Call it while the checkout still has its git data.
export function rules({ cwd, pr, configDir, configName }) {
  // Branch tips as they are now, by exact ref, so no tag can stand in for
  // one: rev-parse would fall back to tags named like the ref.
  const tip = (branch) => git(cwd, ["show-ref", "--verify", "--hash", `refs/remotes/origin/${branch}`], { allowFail: true })?.trim();
  // The repository's rules come from its default branch: a pull request's
  // author picks its base, and could pick a branch with rules of their own.
  // No default branch to read, no rules.
  const from = pr.defaultBranch ? tip(pr.defaultBranch) : null;
  const layers = [];
  const general = readIf(join(configDir, "REVIEW.md"));
  if (general) layers.push(`# Review rules for every repository\n\nFrom \`${configName}\`.\n\n${general}`);
  const claudeMd = from ? atBase(cwd, from, "CLAUDE.md") : "";
  if (claudeMd) layers.push(`# This repository's CLAUDE.md\n\nFrom \`${pr.defaultBranch}\`. Background on the codebase and how it's built.\n\n${claudeMd}`);
  const repoRules = from ? atBase(cwd, from, "REVIEW.md") : "";
  if (repoRules) layers.push(`# This repository's review rules\n\nFrom REVIEW.md on \`${pr.defaultBranch}\`.\n\n${repoRules}`);
  return layers;
}

export function prepare({ cwd, context, configDir, configName, outDir, maxNits = 5, designLines = 300 }) {
  const { pr, since, previous, designed = false, designThreads = [] } = context;
  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  if (head !== pr.headSha) throw new Error(`the checkout is at ${head}, not the head to review, ${pr.headSha}`);
  // Branch tips as they are now, by exact ref, so no tag can stand in for
  // one: rev-parse would fall back to tags named like the ref.
  const tip = (branch) => git(cwd, ["show-ref", "--verify", "--hash", `refs/remotes/origin/${branch}`], { allowFail: true })?.trim();
  const base = tip(pr.baseRef) ?? pr.baseSha;
  const mergeBase = git(cwd, ["merge-base", base, head]).trim();
  const rulesLayers = rules({ cwd, pr, configDir, configName });

  const tracked = git(cwd, ["ls-files", "-z"]).split("\0").filter(Boolean);
  const sanitized = sanitize({ cwd });

  const inputDir = join(outDir, "input");
  mkdirSync(inputDir, { recursive: true });
  // Claude's copy has the head file's line numbers in it. The post job
  // reads the plain one to see which lines take an inline comment.
  const diff = git(cwd, [...DIFF, mergeBase, head]);
  writeFileSync(join(outDir, "pr.diff"), diff);
  writeFileSync(join(inputDir, "pr.diff"), numberLines(diff));
  writeFileSync(join(inputDir, "commits.txt"), git(cwd, ["log", "--no-merges", "--format=commit %H%n%n%B", `${mergeBase}..${head}`]));
  // The files a thread can go on: the pull request's, as the head has them.
  const prFiles = git(cwd, ["diff", "--name-only", "-z", "--diff-filter=d", mergeBase, head]).split("\0").filter(Boolean);
  let sinceLines = 0;
  let sinceFiles = [];
  if (since) {
    const files = git(cwd, ["diff", "--name-only", "-z", mergeBase, head]).split("\0").filter(Boolean);
    const literal = files.map((f) => `:(literal)${f}`);
    const sinceDiff = files.length ? git(cwd, [...DIFF, since, head, "--", ...literal]) : "";
    writeFileSync(join(inputDir, "since.diff"), numberLines(sinceDiff));
    const changed = files.length ? numstat(cwd, since, head, literal) : { added: 0, removed: 0 };
    sinceLines = changed.added + changed.removed;
    sinceFiles = files.length ? git(cwd, ["diff", "--name-only", "-z", "--diff-filter=d", since, head, "--", ...literal]).split("\0").filter(Boolean) : [];
  }
  const plan = designPlan({ since, designed, sinceLines, threshold: designLines, threads: designThreads });

  const system = (name, vars) => {
    const file = join(outDir, name);
    writeFileSync(file, [fill(readFileSync(join(PROMPTS, name), "utf8"), vars), ...rulesLayers].join("\n\n") + "\n");
    return file;
  };
  // With a full design pass on the run, the line review leaves the approach to it.
  const systemFile = system("system.md", { max_nits: maxNits, design: plan.mode === "full" });

  const changes = stat(cwd, mergeBase, head);
  // Last, once everything that needs git has it: without a repository, a
  // subagent can't make a worktree and check the deleted files out again.
  rmSync(join(cwd, ".git"), { recursive: true, force: true });

  const vars = {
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
  };
  const promptFile = join(outDir, "prompt.md");
  // The design threads too, so the line review doesn't raise one again.
  writeFileSync(promptFile, fill(readFileSync(join(PROMPTS, "review.md"), "utf8"), { ...vars, previous: previousBlock([...(previous ?? []), ...designThreads]) }));

  const gone = new Set(sanitized);
  const design = {
    ...plan,
    sinceLines,
    threads: designThreads,
    // What a precedent can name: the files Claude could read.
    files: new Set(tracked.filter((f) => !gone.has(f))),
    // Where a new finding's thread can go. On a re-review that's only
    // the files that changed since: the rest was reviewed already.
    changed: new Set(plan.scope === "since" ? prFiles.filter((f) => sinceFiles.includes(f)) : prFiles),
    systemFile: plan.mode === "none" ? null : system("design-system.md", {}),
    promptFile: join(outDir, "design-prompt.md"),
    vars,
  };

  return { base, head, mergeBase, sanitized, inputDir, systemFile, promptFile, design };
}
