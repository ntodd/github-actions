// Turns Claude's findings into one GitHub review: inline comments where
// GitHub takes them, the rest in the body, and a marker with the head SHA
// so the next request reviews only what's new. A design finding is
// always a thread of its own, on a changed line or on its file, so it
// can be answered and resolved.

import { checkboxes, offLimits } from "./actions.mjs";
import { designMarker, designedMarker, statusMarker } from "./design.mjs";

export const COMMENT_MARKER = "<!-- pr-review -->";
const MARKER = /<!--\s*pr-review(?:\s[^>]*)?-->/g;
const SHA_MARKER = /<!-- pr-review sha=([0-9a-f]{40}) -->/g;

const LABELS = { important: "Important", nit: "Nit", pre_existing: "Pre-existing" };
const ORDER = ["important", "nit", "pre_existing"];

// The last one: ours always ends the body.
export function markedSha(body) {
  return [...String(body ?? "").matchAll(SHA_MARKER)].at(-1)?.[1] ?? null;
}

// An @name outside code goes in backticks, so a review that mentions
// Elixir's @spec, or anyone, pings nobody.
const MENTION = /(^|[^\w`@])@([A-Za-z0-9][\w-]*(?:\/[\w-]+)?)/g;
const quiet = (text) =>
  text
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((part, i) => (i % 2 ? part : part.split(/(`[^`\n]*`)/).map((p, j) => (j % 2 ? p : p.replace(MENTION, "$1`@$2`"))).join("")))
    .join("");

// Claude's text is posted as is, less anything that looks like a marker,
// and with its mentions quieted.
// A suggestion block becomes plain code, so one click can't commit it.
export const clean = (s) =>
  quiet(
    String(s ?? "")
      .replace(MARKER, "")
      .replace(/^(\s*(?:`{3,}|~{3,}))\s*suggestion\b.*$/gm, "$1")
      .trim(),
  );
// A path goes in a code span, so it keeps to one plain line.
const cleanPath = (p) => String(p ?? "").replace(MARKER, "").replace(/[`\r\n]/g, "").trim().replace(/^\.\//, "");
const short = (sha) => sha.slice(0, 7);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function normalize(f) {
  const severity = ORDER.includes(f.severity) ? f.severity : "nit";
  return {
    severity,
    path: cleanPath(f.path),
    line: Number(f.line),
    start: f.start_line == null ? null : Number(f.start_line),
    title: clean(f.title),
    body: clean(f.body),
    // What the commented lines should become, when that's the whole fix.
    suggestion: typeof f.suggestion === "string" && f.suggestion.trim() ? f.suggestion.replace(MARKER, "").replace(/\n+$/, "") : null,
  };
}

// GitHub's own suggestion block: one click commits it, with no run. The
// fence is longer than any run of backticks in the text, so the text
// can't close it.
function suggestionBlock(text) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}suggestion\n${text}\n${fence}`;
}

function inline(f, lines, actions) {
  const on = lines.get(f.path);
  if (f.severity === "pre_existing" || !on?.has(f.line)) return null;
  const comment = { path: f.path, line: f.line, side: "RIGHT" };
  // A suggestion replaces exactly the lines the comment is on, so a
  // range that can't be commented on whole can't carry one.
  let exact = true;
  if (f.start !== null && f.start < f.line) {
    let whole = true;
    for (let n = f.start; n < f.line; n++) whole &&= on.has(n);
    if (whole) Object.assign(comment, { start_line: f.start, start_side: "RIGHT" });
    exact = whole;
  }
  const reach = !offLimits(f.path);
  const offer = reach && f.suggestion !== null && exact ? suggestionBlock(f.suggestion) : reach && actions ? checkboxes(["fix"]) : "";
  comment.body = [`**${LABELS[f.severity]}:** ${f.title}`, f.body, offer, COMMENT_MARKER].filter(Boolean).join("\n\n");
  return comment;
}

const located = (f) => `**${LABELS[f.severity]}** \`${f.path}:${f.line}\`: ${f.title}\n\n${f.body}`;

// One design finding as a comment: what's wrong, the evidence code has
// checked, the other way and how big it is. The marker's id is how a
// later change finds the finding again.
function designComment(f, lines, actions) {
  const path = cleanPath(f.path);
  const ev = f.evidence ?? {};
  const detail = clean(ev.detail);
  const proof = ev.kind === "precedent" ? `**Precedent:** \`${cleanPath(ev.path)}\`${detail ? `. ${detail}` : ""}` : `**Cost:** ${detail}`;
  const instead = clean(f.alternative);
  const parts = [
    `**Design${f.severity === "nit" ? " (nit)" : ""}:** ${clean(f.title)}`,
    clean(f.body),
    proof,
    instead && `**Instead:**${instead.includes("\n") ? "\n\n" : " "}${instead}`,
    `**Size of the change:** ${["small", "medium", "large"].includes(f.size) ? f.size : "medium"}.`,
    actions && checkboxes(["plan", "draft", "file"]),
    designMarker(f.id),
  ].filter(Boolean);
  const comment = { id: f.id, title: clean(f.title), path, line: null, startLine: null, body: parts.join("\n\n") };
  const on = lines.get(path);
  const line = Number(f.line);
  if (!on?.has(line)) return comment;
  comment.line = line;
  const start = f.start_line == null ? null : Number(f.start_line);
  if (start !== null && start < line) {
    let whole = true;
    for (let n = start; n < line; n++) whole &&= on.has(n);
    if (whole) comment.startLine = start;
  }
  return comment;
}

const series = (parts) => (parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? ""));

// What the body says about the design run. The findings themselves are
// never here: each has its thread.
function designLines({ design, threads, posted }) {
  if (!design) return [];
  if (design.error) {
    const error = clean(design.error);
    return [design.mode === "full" ? `**Design:** the design pass didn't finish (${error}). The next review runs it again.` : `**Design:** couldn't check the earlier design threads (${error}).`];
  }
  const out = [];
  if (design.mode === "full") {
    const d = design.dropped ?? {};
    const unproven = (d.evidence ?? 0) + (d.precedent ?? 0);
    const lost = [
      unproven && `${unproven} more had no evidence that checked out`,
      d.anchor && `${d.anchor} more ${d.anchor === 1 ? "wasn't" : "weren't"} on a file the pull request changes`,
      d.over && `${d.over} more ${d.over === 1 ? "was" : "were"} over the limit`,
    ].filter(Boolean);
    const total = unproven + (d.anchor ?? 0) + (d.over ?? 0);
    const said = posted === 0 ? "No design findings." : posted === 1 ? "1 finding, in its own thread." : `${posted} findings, each in its own thread.`;
    out.push(["**Design:**", clean(design.summary), said, lost.length && `${series(lost)}, so ${total === 1 ? "it wasn't" : "they weren't"} posted.`].filter(Boolean).join(" "));
  }
  if (threads.length) {
    const count = (status) => (design.threads ?? []).filter((t) => t.status === status).length;
    const [fixed, accepted] = [count("fixed"), count("accepted")];
    const tally = [fixed && `${fixed} addressed`, accepted && `${accepted} accepted`, threads.length - fixed - accepted && `${threads.length - fixed - accepted} still open`].filter(Boolean);
    out.push(`Earlier design threads: ${tally.join(", ")}.`);
  }
  return out;
}

// A reply for each thread whose standing changed. An open thread gets one
// only when the last word in it is someone else's.
function threadReplies({ design, threads, headSha }) {
  if (!design || design.error) return [];
  const replies = [];
  for (const s of design.threads ?? []) {
    const thread = threads.find((t) => t.id === s.id);
    if (!thread) continue;
    const waiting = thread.replies.length > 0 && !thread.replies.at(-1).ours;
    if (s.status === "open" && !waiting) continue;
    const lead = { fixed: `addressed as of \`${short(headSha)}\`.`, accepted: "accepted.", open: "still open." }[s.status];
    if (!lead) continue;
    replies.push({ commentId: thread.commentId, body: `${["**Design:**", lead, clean(s.note)].filter(Boolean).join(" ")}\n\n${statusMarker(s.status, s.id)}` });
  }
  return replies;
}

function body({ summary, headSha, since, counts, offDiff, preExisting, dropped, design = [], designed = false, designFindings = 0 }) {
  const scope = since ? `changes since \`${short(since)}\`` : "the whole pull request";
  const parts = [`**Claude review** of \`${short(headSha)}\`, ${scope}.`];
  if (summary) parts.push(summary);
  const total = counts.important + counts.nit + counts.pre_existing;
  if (total === 0) {
    parts.push(designFindings ? "No line-level issues." : "No issues found.");
  } else {
    const tally = ORDER.filter((s) => counts[s]).map((s) => (s === "nit" ? plural(counts[s], "nit") : `${counts[s]} ${LABELS[s].toLowerCase()}`));
    parts.push(`${tally.join(", ")}.`);
  }
  if (offDiff.length) parts.push("### Not on a changed line", ...offDiff.map(located));
  if (preExisting.length) parts.push("### Pre-existing", "Not from this pull request.", ...preExisting.map(located));
  const more = [dropped.nits && plural(dropped.nits, "more nit"), dropped.other && plural(dropped.other, "more finding")].filter(Boolean);
  if (more.length) parts.push(`${more.join(" and ")} weren't posted.`);
  parts.push(...design);
  // Before the SHA marker, which always ends the body.
  if (designed) parts.push(designedMarker(headSha));
  parts.push(`<!-- pr-review sha=${headSha} -->`);
  return parts.join("\n\n");
}

export function buildReview({ result, design = null, threads = [], actions = false, lines, headSha, since, maxNits, maxFindings }) {
  const all = (Array.isArray(result.findings) ? result.findings : []).filter((f) => f && typeof f === "object").map(normalize);
  const sorted = ORDER.flatMap((s) => all.filter((f) => f.severity === s));

  let nits = 0;
  const kept = sorted.filter((f) => f.severity !== "nit" || ++nits <= maxNits);
  const droppedNits = sorted.length - kept.length;
  const posted = maxFindings > 0 ? kept.slice(0, maxFindings) : kept;
  const dropped = { nits: droppedNits, other: kept.length - posted.length };

  const counts = Object.fromEntries(ORDER.map((s) => [s, posted.filter((f) => f.severity === s).length]));
  const summary = clean(result.summary);
  const comments = [];
  const offDiff = [];
  for (const f of posted.filter((f) => f.severity !== "pre_existing")) {
    const c = inline(f, lines, actions);
    if (c) comments.push(c);
    else offDiff.push(f);
  }
  const preExisting = posted.filter((f) => f.severity === "pre_existing");

  const ran = design && !design.error;
  const designComments = ran && design.mode === "full" ? (design.findings ?? []).filter((f) => f && typeof f === "object").map((f) => designComment(f, lines, actions)) : [];
  const anchored = designComments.filter((c) => c.line !== null);
  const common = {
    summary,
    headSha,
    since,
    counts,
    preExisting,
    dropped,
    design: designLines({ design, threads, posted: designComments.length }),
    designed: Boolean(ran && design.mode === "full"),
    designFindings: designComments.length,
  };

  return {
    body: body({ ...common, offDiff }),
    comments: [...comments, ...anchored.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: c.body, ...(c.startLine !== null ? { start_line: c.startLine, start_side: "RIGHT" } : {}) }))],
    // Design findings with no changed line to sit on. A review's own
    // comments can't be on a file, so these go out one by one.
    separate: designComments.filter((c) => c.line === null),
    designCount: designComments.length,
    replies: threadReplies({ design, threads, headSha }),
    // With the inline comments refused, the line findings move to the
    // body and every design finding goes out by itself.
    fallback: { body: body({ ...common, offDiff: posted.filter((f) => f.severity !== "pre_existing") }), comments: [], separate: designComments },
  };
}

// For when GitHub refuses an inline comment and with it the whole review.
export function bodyOnly(review) {
  return review.fallback;
}
