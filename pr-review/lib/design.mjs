// The design pass: a second Claude run on approach and idiom, next to the
// line review. This decides when it runs, and checks what it returns
// before any of it is posted: a finding needs evidence that code can
// verify, a changed file to hang its thread on, and nobody having said
// it already.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = join(dirname(fileURLToPath(import.meta.url)), "..", "design-schema.json");
const MAX_FINDINGS = 5;
const SEVERITIES = ["important", "nit"];
const STATUSES = ["fixed", "accepted", "open"];
const SIZES = ["small", "medium", "large"];

const ID = "d-[0-9a-f]{12}";
const ID_MARKER = new RegExp(`<!-- pr-review design id=(${ID}) -->`);
const STATUS_MARKER = new RegExp(`<!-- pr-review design-status=(${STATUSES.join("|")}) id=(${ID}) -->`);
const DESIGNED_MARKER = /<!-- pr-review design=([0-9a-f]{40}) -->/g;

// On a design finding's comment. A later change can add to the comment
// and still find the finding by this.
export const designMarker = (id) => `<!-- pr-review design id=${id} -->`;
export const designId = (body) => ID_MARKER.exec(String(body ?? ""))?.[1] ?? null;

// On a reply in a design thread, saying where the thread stands.
export const statusMarker = (status, id) => `<!-- pr-review design-status=${status} id=${id} -->`;
export function designStatus(body) {
  const m = STATUS_MARKER.exec(String(body ?? ""));
  return m ? { status: m[1], id: m[2] } : null;
}

// In a review's body, when a full design pass finished on that commit.
export const designedMarker = (sha) => `<!-- pr-review design=${sha} -->`;
export const designedSha = (body) => [...String(body ?? "").matchAll(DESIGNED_MARKER)].at(-1)?.[1] ?? null;

// A full pass looks for new findings: over the whole pull request the
// first time, and on a re-review only over a since-diff big enough to
// have a design of its own. Under that, a re-review asks only where the
// open design threads stand.
export function designPlan({ since, designed, sinceLines, threshold, threads }) {
  if (!since || !designed) return { mode: "full", scope: "whole" };
  if (sinceLines >= threshold) return { mode: "full", scope: "since" };
  return threads.length ? { mode: "follow-up", scope: null } : { mode: "none", scope: null };
}

export function designSchema(mode) {
  const schema = JSON.parse(readFileSync(SCHEMA, "utf8"));
  if (mode !== "follow-up") return schema;
  delete schema.properties.summary;
  delete schema.properties.findings;
  schema.required = ["threads"];
  return schema;
}

const text = (v) => (typeof v === "string" ? v.trim() : "");
const cleanPath = (p) => text(p).replace(/[`\r\n]/g, "").replace(/^\.\//, "").replace(/\/+$/, "");

// The same finding gets the same id however it's worded below its title.
export function findingId(f) {
  const key = `${cleanPath(f.path)}\n${text(f.title).toLowerCase().replace(/\s+/g, " ")}`;
  return `d-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

// `cost` names what it costs, in a sentence. `precedent` points at the
// pattern the codebase already has, and that path has to be there.
function evidence(e, files) {
  if (!e || typeof e !== "object") return { drop: "evidence" };
  const detail = text(e.detail);
  if (e.kind === "cost") return detail ? { kind: "cost", detail, path: null } : { drop: "evidence" };
  if (e.kind !== "precedent" || !text(e.path)) return { drop: "evidence" };
  const path = cleanPath(text(e.path).replace(/:\d+(-\d+)?$/, ""));
  const there = files.has(path) || [...files].some((f) => f.startsWith(`${path}/`));
  return path && there ? { kind: "precedent", detail, path } : { drop: "precedent" };
}

const words = (title) => new Set(text(title).toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
function alike(a, b) {
  const [x, y] = [words(a), words(b)];
  const both = [...x].filter((w) => y.has(w)).length;
  return both > 0 && both / (x.size + y.size - both) >= 0.6;
}
const span = (f) => {
  const line = Number(f.line);
  const start = f.start_line == null ? line : Math.min(Number(f.start_line), line);
  return [start, line];
};
const overlap = (a, b) => a[0] <= b[1] && b[0] <= a[1];

export function checkDesign({ output, mode, files, changed, lineFindings, threads }) {
  const dropped = { evidence: 0, precedent: 0, anchor: 0, duplicate: 0, repeat: 0, over: 0 };
  const out = { summary: text(output?.summary), findings: [], threads: [], dropped };

  const known = new Set(threads.map((t) => t.id));
  const answered = new Set();
  for (const t of Array.isArray(output?.threads) ? output.threads : []) {
    if (!t || !known.has(t.id) || answered.has(t.id) || !STATUSES.includes(t.status)) continue;
    answered.add(t.id);
    out.threads.push({ id: t.id, status: t.status, note: text(t.note) });
  }

  // A follow-up only asks about the threads.
  if (mode !== "full") return out;

  const seen = new Set(known);
  const kept = [];
  for (const f of Array.isArray(output?.findings) ? output.findings : []) {
    if (!f || typeof f !== "object") continue;
    const path = cleanPath(f.path);
    const ev = evidence(f.evidence, files);
    if (ev.drop) {
      dropped[ev.drop]++;
    } else if (!changed.has(path)) {
      dropped.anchor++;
    } else if (lineFindings.some((l) => cleanPath(l.path) === path && overlap(span(l), span(f)) && alike(l.title, f.title))) {
      dropped.duplicate++;
    } else if (seen.has(findingId(f))) {
      dropped.repeat++;
    } else {
      seen.add(findingId(f));
      kept.push({
        id: findingId(f),
        severity: SEVERITIES.includes(f.severity) ? f.severity : "nit",
        path,
        line: Number(f.line),
        start_line: f.start_line == null ? null : Number(f.start_line),
        title: text(f.title),
        body: text(f.body),
        evidence: ev,
        alternative: text(f.alternative),
        size: SIZES.includes(f.size) ? f.size : "medium",
      });
    }
  }
  const sorted = SEVERITIES.flatMap((s) => kept.filter((f) => f.severity === s));
  out.findings = sorted.slice(0, MAX_FINDINGS);
  dropped.over = sorted.length - out.findings.length;
  return out;
}
