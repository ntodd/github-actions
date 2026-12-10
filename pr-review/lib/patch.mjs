// The apply job's side of a fix: what a patch from the fix job would
// change, worked out on a clean checkout of the head, and whether that's
// something this job will commit. The patch came from a job that ran
// Claude on the pull request's code, so nothing in it is taken on trust.

import { spawnSync } from "node:child_process";
import { offLimits } from "./actions.mjs";

function git(cwd, args, { buffer = false } = {}) {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: buffer ? "buffer" : "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${String(r.stderr).trim()}`);
  return r.stdout;
}

// Each file the patch changes: { path, status: "A" | "M" | "D", mode,
// content }. Contents and modes are read from git's index, not from the
// files, and the checkout is put back as it was.
export function patchChanges({ cwd, patchFile }) {
  try {
    try {
      git(cwd, ["apply", "--index", "--whitespace=nowarn", patchFile]);
    } catch (e) {
      throw new Error(`the patch doesn't apply to the head (${e.message.split("\n")[0]})`);
    }
    const fields = git(cwd, ["diff", "--cached", "--no-renames", "--name-status", "-z", "HEAD"]).split("\0").filter(Boolean);
    const changes = [];
    for (let i = 0; i < fields.length; i += 2) {
      const [status, path] = [fields[i], fields[i + 1]];
      if (status === "D") {
        changes.push({ path, status, mode: null, content: null });
        continue;
      }
      const [mode, sha] = git(cwd, ["ls-files", "-s", "-z", "--", `:(literal)${path}`]).split(/[ \t]/);
      // A link or a submodule has no file contents to commit, and is refused anyway.
      const content = mode.startsWith("100") ? git(cwd, ["cat-file", "blob", sha], { buffer: true }) : null;
      changes.push({ path, status: status === "A" ? "A" : "M", mode, content });
    }
    return changes;
  } finally {
    git(cwd, ["reset", "-q", "--hard", "HEAD"]);
    git(cwd, ["clean", "-ffdxq"]);
  }
}

// Why the patch won't be committed, or null when it will. One bad path
// refuses all of it: the fixes in a patch can't be told apart.
export function refusal(changes) {
  if (!changes.length) return "the patch has no changes in it";
  const closed = changes.filter((c) => offLimits(c.path)).map((c) => `\`${c.path}\``);
  if (closed.length) return `it touches ${closed.join(", ")}, and workflows and agent config can't be changed by a fix`;
  const link = changes.find((c) => c.mode === "120000");
  if (link) return `it adds a symbolic link, \`${link.path}\``;
  const sub = changes.find((c) => c.mode !== null && !["100644", "100755"].includes(c.mode));
  if (sub) return `it adds a submodule or something else that isn't a file, \`${sub.path}\``;
  return null;
}
