// Turns Claude's findings into one GitHub review: inline comments where
// GitHub takes them, the rest in the body, and a marker with the head SHA
// so the next request reviews only what's new.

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
const clean = (s) =>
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
  };
}

function inline(f, lines) {
  const on = lines.get(f.path);
  if (f.severity === "pre_existing" || !on?.has(f.line)) return null;
  const comment = { path: f.path, line: f.line, side: "RIGHT", body: `**${LABELS[f.severity]}:** ${f.title}\n\n${f.body}\n\n${COMMENT_MARKER}` };
  if (f.start !== null && f.start < f.line) {
    let whole = true;
    for (let n = f.start; n < f.line; n++) whole &&= on.has(n);
    if (whole) Object.assign(comment, { start_line: f.start, start_side: "RIGHT" });
  }
  return comment;
}

const located = (f) => `**${LABELS[f.severity]}** \`${f.path}:${f.line}\`: ${f.title}\n\n${f.body}`;

function body({ summary, headSha, since, counts, offDiff, preExisting, dropped }) {
  const scope = since ? `changes since \`${short(since)}\`` : "the whole pull request";
  const parts = [`**Claude review** of \`${short(headSha)}\`, ${scope}.`];
  if (summary) parts.push(summary);
  const total = counts.important + counts.nit + counts.pre_existing;
  if (total === 0) {
    parts.push("No issues found.");
  } else {
    const tally = ORDER.filter((s) => counts[s]).map((s) => (s === "nit" ? plural(counts[s], "nit") : `${counts[s]} ${LABELS[s].toLowerCase()}`));
    parts.push(`${tally.join(", ")}.`);
  }
  if (offDiff.length) parts.push("### Not on a changed line", ...offDiff.map(located));
  if (preExisting.length) parts.push("### Pre-existing", "Not from this pull request.", ...preExisting.map(located));
  const more = [dropped.nits && plural(dropped.nits, "more nit"), dropped.other && plural(dropped.other, "more finding")].filter(Boolean);
  if (more.length) parts.push(`${more.join(" and ")} weren't posted.`);
  parts.push(`<!-- pr-review sha=${headSha} -->`);
  return parts.join("\n\n");
}

export function buildReview({ result, lines, headSha, since, maxNits, maxFindings }) {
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
    const c = inline(f, lines);
    if (c) comments.push(c);
    else offDiff.push(f);
  }
  const preExisting = posted.filter((f) => f.severity === "pre_existing");
  const common = { summary, headSha, since, counts, preExisting, dropped };

  return {
    body: body({ ...common, offDiff }),
    comments,
    fallback: { body: body({ ...common, offDiff: posted.filter((f) => f.severity !== "pre_existing") }), comments: [] },
  };
}

// For when GitHub refuses an inline comment and with it the whole review.
export function bodyOnly(review) {
  return review.fallback;
}
