// What an update changes in a lockfile. The delta is the list of entries
// that differ, its digest is the update's identity across runs, and its
// units are the packages someone has to read.

import { createHash } from "node:crypto";
import { compare, parse } from "./semver.mjs";

const side = (e) => (e ? { version: e.version, checksum: e.checksum, source: e.source, ...(e.resolved ? { resolved: e.resolved } : {}) } : null);
const same = (a, b) => a.name === b.name && a.version === b.version && a.checksum === b.checksum && a.source === b.source;

// Entries from parseMixLock or parseNpmLock, old and new.
export function delta(base, next) {
  const before = new Map(base.map((e) => [e.key, e]));
  const after = new Map(next.map((e) => [e.key, e]));
  const out = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(key);
    const b = after.get(key);
    if (a && b && same(a, b)) continue;
    out.push({ key, name: (b ?? a).name, kind: !a ? "added" : !b ? "removed" : "changed", from: side(a), to: side(b) });
  }
  return out;
}

// Covers every field a download depends on, so two deltas with one digest
// install the same bytes.
export function digest(changes) {
  const rows = changes.map((c) => [c.key, c.name, c.kind, c.from?.version ?? "", c.from?.checksum ?? "", c.to?.version ?? "", c.to?.checksum ?? "", c.to?.source ?? ""]);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

const ordered = (a, b) => (parse(a) && parse(b) ? compare(a, b) : a < b ? -1 : a > b ? 1 : 0);

// One unit per new name and version, with the version it replaces to diff
// against. npm locks hold several copies of a package: copies that move
// together make one unit, and a copy of a version the lock already had
// makes none.
export function units(changes, base) {
  const had = new Map();
  for (const e of base) had.set(e.name, [...(had.get(e.name) ?? []), e]);
  const out = new Map();
  for (const c of changes) {
    if (!c.to) continue;
    const earlier = had.get(c.name) ?? [];
    if (earlier.some((e) => e.version === c.to.version && e.checksum === c.to.checksum && e.source === c.to.source)) continue;
    const id = `${c.name}@${c.to.version}`;
    if (out.has(id)) continue;
    // The version at this path, or else the nearest one below the new
    // version that the lock had anywhere.
    let from = c.from;
    if (!from && earlier.length) {
      const below = earlier.filter((e) => ordered(e.version, c.to.version) < 0).sort((a, b) => ordered(b.version, a.version));
      from = side(below[0] ?? earlier.sort((a, b) => ordered(a.version, b.version))[0]);
    }
    out.set(id, { name: c.name, from, to: c.to });
  }
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : ordered(a.to.version, b.to.version)));
}
