// How much of an update Claude read, measured from the Read calls in its
// run and not from its answer. For every changed file in a package's
// files.txt, a line counts as read when a Read returned it: from the file
// itself, or from that file's part of changes.diff. Searching a file
// isn't reading it.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

// What Read returns when it isn't given a limit.
const DEFAULT_LIMIT = 2000;

const lineCount = (text) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

// How many of the lines from lo to hi (1-based, inclusive) the ranges cover.
function covered(ranges, lo, hi) {
  let count = 0;
  let next = lo;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const from = Math.max(start, next);
    const to = Math.min(end, hi);
    if (to >= from) {
      count += to - from + 1;
      next = to + 1;
    }
  }
  return count;
}

// `packages` is prepareReview's list and `reads` is runClaude's. Returns
// one entry per package, sorted by name:
// { name, from, version, counts: { total, full, part, none, unreadable },
//   files: [{ path, status, kind, read }] }
// with `read` one of "full", "part", "none" or "unreadable".
export function coverage({ workDir, packages, reads }) {
  const root = realpathSync(workDir);
  // Claude Code reports paths with symlinks resolved, or relative to
  // where it ran.
  const ranges = new Map();
  for (const r of reads) {
    const path = isAbsolute(r.path) ? resolve(r.path) : join(root, r.path);
    const rel = [relative(root, path), relative(resolve(workDir), path)].find((p) => !p.startsWith("..") && !isAbsolute(p));
    if (rel === undefined) continue;
    const start = r.offset ?? 1;
    ranges.set(rel, [...(ranges.get(rel) ?? []), [start, start + (r.limit ?? DEFAULT_LIMIT) - 1]]);
  }
  const fraction = (rel, lo, hi) => (hi < lo ? (ranges.has(rel) ? 1 : 0) : covered(ranges.get(rel) ?? [], lo, hi) / (hi - lo + 1));

  const out = [];
  for (const pkg of packages) {
    const dir = join(root, pkg.dir);
    const rows = readFileSync(join(dir, "files.txt"), "utf8").split("\n").filter(Boolean).map((l) => l.split("\t"));
    const diffPath = join(dir, "changes.diff");
    const diff = existsSync(diffPath) ? readFileSync(diffPath, "utf8").split("\n") : [];
    // Where each file's part of the diff starts, by its header line.
    const headers = new Map();
    diff.forEach((line, i) => line.startsWith("diff --git ") && headers.set(line, i));
    const starts = [...headers.values()].sort((a, b) => a - b);

    const files = rows.map(([status, path, , , kind]) => {
      if (kind === "binary") return { path, status, kind, read: "unreadable" };
      // A deleted file is only in the old tree.
      const target = join(pkg.dir, status === "D" ? "old" : "new", path);
      const own = existsSync(join(root, target)) ? fraction(target, 1, lineCount(readFileSync(join(root, target), "utf8"))) : 0;
      const header = { M: `diff --git old/${path} new/${path}`, A: `diff --git new/${path} new/${path}`, D: `diff --git old/${path} old/${path}` }[status];
      let inDiff = 0;
      if (headers.has(header)) {
        const start = headers.get(header);
        const end = starts.find((s) => s > start) ?? lineCount(diff.join("\n"));
        inDiff = fraction(join(pkg.dir, "changes.diff"), start + 1, end);
      }
      const best = Math.max(own, inDiff);
      return { path, status, kind, read: best >= 1 ? "full" : best > 0 ? "part" : "none" };
    });
    const counts = { total: files.length, full: 0, part: 0, none: 0, unreadable: 0 };
    for (const f of files) counts[f.read]++;
    out.push({ name: pkg.name, from: pkg.from?.version ?? null, version: pkg.to.version, counts, files });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
}

const LABELS = { part: "partly read", none: "not opened", unreadable: "can't be read" };
const cell = (s) => String(s).replace(/[`|\r\n]/g, "");

// One line for a log or a summary.
export function coverageSummary(list) {
  const sum = (key) => list.reduce((n, p) => n + p.counts[key], 0);
  const rest = [sum("part") && `${sum("part")} partly`, sum("none") && `${sum("none")} not opened`, sum("unreadable") && `${sum("unreadable")} that can't be read`].filter(Boolean);
  return [`${sum("full")} of ${sum("total")} changed files read in full`, ...rest].join(", ");
}

// A markdown table with a row per package, then the files that weren't
// read in full, `max` of them at most.
export function coverageTable(list, { max = 30 } = {}) {
  const rows = list.map((p) => `| \`${cell(p.name)}\` ${p.from ? `${cell(p.from)} → ${cell(p.version)}` : `${cell(p.version)} (new)`} | ${p.counts.total} | ${p.counts.full} | ${p.counts.part} | ${p.counts.none} | ${p.counts.unreadable} |`);
  const short = list.flatMap((p) => p.files.filter((f) => f.read !== "full").map((f) => `- \`${cell(p.name)}\` \`${cell(f.path)}\`: ${f.read === "unreadable" && f.kind === "binary" ? "binary" : LABELS[f.read]}`));
  const parts = [["| Package | Changed files | Read in full | Partly | Not opened | Can't be read |", "|---|---|---|---|---|---|", ...rows].join("\n")];
  if (short.length) parts.push([...short.slice(0, max), ...(short.length > max ? [`- and ${short.length - max} more`] : [])].join("\n"));
  return parts.join("\n\n");
}
