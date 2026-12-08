// Finds the changelog for an update: the sections of the package's own
// CHANGELOG between the two versions, or else the source repo's GitHub
// releases for them. It's cut out, never summarized, so the pull request
// shows what the maintainers wrote.

import { compare, parse } from "./semver.mjs";

const VERSION = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/;
export const CHANGELOG_FILE = /^(changelog|changes|history|news|release[-_ ]?notes)(\.(md|markdown|txt))?$/i;

// (from, to], or just `to` for a package with no earlier version.
const wanted = (version, from, to) => {
  if (!parse(version) || !parse(to)) return false;
  if (!from || !parse(from)) return compare(version, to) === 0;
  return compare(version, from) > 0 && compare(version, to) <= 0;
};

// The file's sections whose headings name a wanted version, as written.
export function fromFile(markdown, from, to) {
  const lines = String(markdown).split(/\r?\n/);
  const out = [];
  let level = 0;
  let keep = false;
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,4})\s+(.*)$/.exec(line);
    const version = heading ? VERSION.exec(heading[2])?.[1] : null;
    if (version && (!level || heading[1].length <= level)) {
      // The first version heading sets the level the rest are read at.
      level ||= heading[1].length;
      keep = wanted(version, from, to);
    } else if (heading && level && heading[1].length < level) {
      keep = false;
    }
    if (keep) out.push(line);
  }
  return out.join("\n").trim();
}

// GitHub releases (the API's objects) for the wanted versions, newest
// first. A tag like other-package@1.2.3 belongs to another package.
export function fromReleases(releases, from, to, name = "") {
  const picked = [];
  for (const r of releases) {
    const tag = String(r.tag_name ?? "");
    const m = /^(.*?)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/.exec(tag);
    const body = String(r.body ?? "").trim();
    if (!m || r.draft || !body || !wanted(m[2], from, to)) continue;
    const prefix = m[1].replace(/[@/_-]$/, "");
    if (name && prefix && prefix !== name && prefix !== name.split("/").pop()) continue;
    picked.push({ tag, version: m[2], body });
  }
  picked.sort((a, b) => compare(b.version, a.version));
  return picked.map((r) => `## ${r.tag}\n\n${r.body}`).join("\n\n");
}

// "owner/repo" from a registry's source URL, when it's on github.com.
export function githubRepo(url) {
  const m = /^(?:git\+)?(?:https?:\/\/(?:www\.)?|git:\/\/|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/.exec(String(url ?? "").trim());
  if (!m || /^\.+$/.test(m[1]) || /^\.+$/.test(m[2])) return null;
  return `${m[1]}/${m[2]}`;
}
