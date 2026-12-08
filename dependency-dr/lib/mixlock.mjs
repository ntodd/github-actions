// Reads mix.lock. Mix writes one entry per line:
//
//   "plug": {:hex, :plug, "1.14.2", "<inner>", [:mix], [<deps>], "hexpm", "<outer>"},
//
// The outer checksum is the SHA-256 of the tarball the repository serves.
//
// Mix reads this file by evaluating it, so a lockfile is code: a call in
// an entry's dependency list runs on the next `mix` command. A Hex entry
// is accepted only when every part of it is a literal, with no calls and
// no interpolation. Any other entry is carried with a hash of its text,
// so a change to it shows up as a change.

import { createHash } from "node:crypto";

const ATOM = String.raw`:[A-Za-z_][A-Za-z0-9_]*`;
// No quote, backslash or # inside: nothing to escape or interpolate.
const STRING = String.raw`"[^"\\#\n]*"`;
const SUM = String.raw`"([0-9a-fA-F]+)"`;
const OPTION = String.raw`[a-z_]+:\s*(?:${ATOM}|${STRING}|true|false)`;
const DEP = String.raw`\{${ATOM},\s*(?:${STRING}|nil),\s*\[${OPTION}(?:,\s*${OPTION})*\]\}`;
const LIST = (item) => String.raw`\[(?:${item}(?:,\s*${item})*)?\]`;

const ENTRY = /^"([A-Za-z_][A-Za-z0-9_]*)":\s*\{:([a-z_]+),\s*(.*)\},?$/;
const HEX = new RegExp(String.raw`^:([a-z][a-z0-9_]*),\s*"([0-9A-Za-z.+-]+)",\s*${SUM},\s*${LIST(ATOM)},\s*${LIST(DEP)}(?:,\s*"([A-Za-z0-9_:.-]+)")?(?:,\s*${SUM})?$`);
const GIT = /^"[^"]+",\s*"([0-9a-f]+)"/;

// Entries sorted by key. `source` is "hexpm" for hex.pm, "hex:<repo>" for
// another Hex repository, and the SCM's name for anything else.
export function parseMixLock(text) {
  const lines = String(text).split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== "%{" || lines.at(-1) !== "}") throw new Error("mix.lock isn't the map Mix writes");
  const out = [];
  const seen = new Set();
  for (const line of lines.slice(1, -1)) {
    const m = ENTRY.exec(line);
    if (!m) throw new Error(`mix.lock has a line that isn't an entry: ${line.slice(0, 80)}`);
    const [, key, scm, rest] = m;
    if (seen.has(key)) throw new Error(`mix.lock lists "${key}" twice`);
    seen.add(key);
    if (scm === "hex") {
      const h = HEX.exec(rest);
      if (!h) throw new Error(`mix.lock's entry for "${key}" isn't a plain Hex entry`);
      const repo = h[4] ?? "hexpm";
      out.push({ key, name: h[1], version: h[2], source: repo === "hexpm" ? "hexpm" : `hex:${repo}`, checksum: (h[5] ?? "").toLowerCase(), inner: h[3].toLowerCase() });
    } else {
      out.push({ key, name: key, version: GIT.exec(rest)?.[1] ?? "", source: scm, checksum: createHash("sha256").update(line.replace(/,$/, "")).digest("hex"), inner: "" });
    }
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
