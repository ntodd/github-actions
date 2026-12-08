// Writes what dependency-dr posts: the pull request for an update that passed,
// and the issue for one that didn't. Package authors wrote the changelogs
// and Claude wrote the findings after reading their code, so all of it is
// cleaned on the way in: no mentions, no links to this repo's issues, no
// markers.

import { coverageSummary, coverageTable } from "./coverage.mjs";
import { ANY_MARKER, marker } from "./marker.mjs";

const LIMIT = 60_000;
const IMPACT = { none: "No impact found.", check: "Worth a test.", breaking: "Needs code changes." };
const SEVERITY = { malicious: "Malicious", suspicious: "Suspicious", note: "Note" };

// Outside code, an @name goes in backticks so it pings nobody, and a
// #123 gets a zero-width space so it doesn't link an issue here.
const MENTION = /(^|[^\w`@])@([A-Za-z0-9][\w-]*(?:\/[\w-]+)?)/g;
const ISSUE = /(^|[^\w&/])#(\d+)\b/g;
const quiet = (text) =>
  text
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((part, i) => (i % 2 ? part : part.split(/(`[^`\n]*`)/).map((p, j) => (j % 2 ? p : p.replace(MENTION, "$1`@$2`").replace(ISSUE, "$1#\u200b$2"))).join("")))
    .join("");

const clean = (s, max = 4000) => {
  const text = quiet(String(s ?? "").replace(ANY_MARKER, "").trim());
  return text.length > max ? `${text.slice(0, max)}…` : text;
};
// A name or path goes in a code span, so it keeps to one plain line.
const code = (s) => `\`${String(s ?? "").replace(ANY_MARKER, "").replace(/[`\r\n]/g, "").trim().slice(0, 300)}\``;
const sentence = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);
const day = (iso) => /^\d{4}-\d{2}-\d{2}/.exec(iso ?? "")?.[0] ?? "";

const where = (update) => (update.directory === "." ? "" : ` in /${update.directory}`);
export const title = (update) => `Bump ${update.name} from ${update.from} to ${update.to}${where(update)}`;
export const issueTitle = (update) => `dependency-dr flagged ${update.name} ${update.from} → ${update.to}${where(update)}`;

const others = (update) => update.units.filter((u) => u.name !== update.name || u.to.version !== update.to);

export function commitMessage(update) {
  const gone = (update.delta ?? []).filter((c) => c.kind === "removed").map((c) => `- ${c.name} ${c.from.version} (removed)`);
  const rest = [...new Set([...others(update).map((u) => `- ${u.name} ${u.from ? `${u.from.version} → ${u.to.version}` : `${u.to.version} (new)`}`), ...gone])];
  return `${title(update)}\n${rest.length ? `\nAlso changes in the lockfile:\n\n${rest.join("\n")}\n` : ""}`;
}

const page = (ecosystem, name, version) => (ecosystem === "mix" ? `https://hex.pm/packages/${name}/${version}` : `https://www.npmjs.com/package/${name}/v/${version}`);

function packageTable(update) {
  const rows = update.units.map((u) => {
    const how = [u.to.trusted && "trusted publisher", u.to.provenance && "provenance"].filter(Boolean).join(", ");
    return `| [\`${u.name}\`](${page(update.ecosystem, u.name, u.to.version)}) | ${u.from?.version ?? "new"} | ${u.to.version} | ${day(u.to.publishedAt)} | ${u.to.publisher ? code(u.to.publisher) : ""}${how ? ` (${how})` : ""} |`;
  });
  return ["| Package | From | To | Published | By |", "|---|---|---|---|---|", ...rows].join("\n");
}

const located = (f) => `${code(f.package)}${f.path ? `${f.line ? ` ${code(`${f.path}:${f.line}`)}` : ` ${code(f.path)}`}` : ""}`;

function changelogs(update, result, include) {
  const parts = [];
  for (const p of result.packages ?? []) {
    const span = `${p.from ? `${p.from.version} → ` : ""}${p.to.version}`;
    const text = clean(p.changelog, 20_000);
    const links = [update.ecosystem === "mix" && p.from && `[diff](https://diff.hex.pm/diff/${p.name}/${p.from.version}..${p.to.version})`, `[${update.ecosystem === "mix" ? "hex.pm" : "npm"}](${page(update.ecosystem, p.name, p.to.version)})`].filter(Boolean).join(", ");
    if (text && include) parts.push(`<details>\n<summary><code>${p.name}</code> ${span}</summary>\n\n${text}\n\n${links}\n\n</details>`);
    else parts.push(`- \`${p.name}\` ${span}: ${text ? "changelog too long to include" : "no changelog found"} (${links})`);
  }
  return parts;
}

const fit = (build) => {
  const full = build(true);
  return full.length <= LIMIT ? full : build(false);
};

const footer = (update, result, runUrl) => {
  const cost = typeof result.cost === "number" ? `, ${result.turns} turns, $${result.cost.toFixed(2)}` : "";
  return `[The run](${runUrl})${cost}.\n\n${marker(update)}`;
};

// How much of the update Claude read, from lib/coverage.mjs.
const opened = (list) => `${coverageSummary(list)}. This is counted from the files its run read, not taken from its answer. A file counts as read in full when every line of it, or of its part of the diff, came back from a read.\n\n${coverageTable(list)}`;

export function prBody({ update, result, runUrl }) {
  const r = result.review;
  const signals = [...update.signals, ...(result.signals ?? [])];
  return fit((withChangelogs) => {
    const parts = [`Bumps \`${update.name}\` from ${update.from} to ${update.to}.${update.requirement ? ` The requirement in \`${update.requirement.file}\` goes from \`${update.requirement.from}\` to \`${update.requirement.to}\`.` : ""}`, packageTable(update)];

    parts.push("### Vetting", `**Passed.** ${clean(r.summary)}`);
    parts.push("Claude read each package as published: the old and new tarballs from the registry, checked against the lockfile's checksums and compared. A pass means it found nothing that shouldn't run. It's a careful read and no guarantee.");
    if (signals.length) parts.push("**From the registry's records**", signals.map((s) => `- ${s.text}`).join("\n"));
    if (result.coverage?.length) parts.push("**What Claude opened**", opened(result.coverage));
    if (r.findings.length) parts.push("**Notes**", r.findings.map((f) => `- ${located(f)}: **${sentence(clean(f.title, 200))}** ${clean(f.body)}`).join("\n"));
    if (r.unread?.length) parts.push("**Not read**", r.unread.map((u) => `- ${code(u.package)} ${code(u.path)}: ${clean(u.reason, 300)}`).join("\n"));

    parts.push("### Compatibility", `**${IMPACT[r.compatibility?.impact] ?? IMPACT.check}** ${clean(r.compatibility?.notes)}`.trim());
    parts.push("### Changelog", ...changelogs(update, result, withChangelogs));
    parts.push("---", `Close this pull request to skip this version. To skip the package, or a line of its versions, add it to \`ignore\` in the workflow that calls dependency-dr. ${footer(update, result, runUrl)}`);
    return parts.join("\n\n");
  });
}

export function issueBody({ update, result, runUrl }) {
  const r = result.review;
  const signals = [...update.signals, ...(result.signals ?? [])];
  const findings = Array.isArray(r?.findings) ? r.findings.filter((f) => f && typeof f === "object") : [];
  return fit((withChangelogs) => {
    const parts = [`dependency-dr didn't open a pull request for \`${update.name}\` ${update.from} → ${update.to} (${update.ecosystem})${where(update)}. Nothing from it has been installed.`];
    if (r?.summary) parts.push(clean(r.summary));
    else if (!r) parts.push("Claude didn't read it: a package couldn't be checked against the lockfile or unpacked, so there was nothing to read that could be trusted.");

    const ordered = ["malicious", "suspicious", "note"].flatMap((s) => findings.filter((f) => (SEVERITY[f.severity] ? f.severity : "suspicious") === s));
    if (ordered.length) parts.push("### Findings", ...ordered.map((f) => `**${SEVERITY[f.severity] ?? "Suspicious"}** in ${located(f).replace("` `", "`, `")}: ${clean(f.title, 200)}\n\n${clean(f.body)}`));
    if (signals.length) parts.push("### From the registry's records", signals.map((s) => `- ${s.level === "block" ? "**Blocks:** " : ""}${s.text}`).join("\n"));
    if (r && result.coverage?.length) parts.push("### What Claude opened", opened(result.coverage));
    if (r?.unread?.length) parts.push("### Not read", r.unread.map((u) => `- ${code(u.package)} ${code(u.path)}: ${clean(u.reason, 300)}`).join("\n"));

    parts.push("### Packages", packageTable(update));
    const logs = changelogs(update, result, withChangelogs);
    if (logs.length) parts.push("### Changelog", ...logs);
    parts.push(
      "### What now",
      "Read the findings against the package. If it's a false alarm, update the dependency by hand. This issue, open or closed, keeps dependency-dr from raising this exact update again, and a later release gets its own review. If it isn't, don't install it, and tell the registry.",
      footer(update, result, runUrl),
    );
    return parts.join("\n\n");
  });
}

// The review job's summary has two parts. This one is written before
// Claude runs, so the run page shows every package the update moves and
// not only the dependency the job is named for.
export function fetchSummary({ update, prepared }) {
  const signals = [...update.signals, ...prepared.signals];
  const moved = update.units.length;
  const parts = [`### \`${update.name}\` ${update.from} → ${update.to}`];
  if (!prepared.readable) {
    parts.push("Claude wasn't run: a package couldn't be checked or unpacked, so the update is flagged.");
  } else {
    parts.push(`This update moves ${moved} package${moved === 1 ? "" : "s"} in the lockfile. Each one was downloaded from the registry, checked against the lockfile's checksum and unpacked for Claude to read.`);
  }
  if (prepared.packages.length) {
    const rows = prepared.packages.map((p) => `| \`${p.name}\` | ${p.from?.version ?? "new"} | ${p.to.version} | ${p.stats.changed} | ${p.stats.added} | ${p.stats.removed} |`);
    parts.push(["| Package | From | To | Files changed | Added | Deleted |", "|---|---|---|---|---|---|", ...rows].join("\n"));
  }
  if (signals.length) parts.push(signals.map((s) => `- ${s.level}: ${s.text}`).join("\n"));
  return parts.join("\n\n");
}

// And this one after: the verdict, and what Claude opened on the way to it.
export function reviewSummary({ verdict, review, cost, turns, coverage }) {
  const n = review.findings?.length ?? 0;
  const parts = [`**${verdict}**: ${n} finding${n === 1 ? "" : "s"}, ${turns} turns, $${cost.toFixed(2)}.`];
  if (coverage?.length) parts.push(`What Claude opened: ${coverageSummary(coverage)}.`, coverageTable(coverage));
  return parts.join("\n\n");
}
