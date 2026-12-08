// Finds the lock entries an update leaves with nothing requiring them.
// `mix deps.update` keeps their lines, and `mix deps.unlock --check-unused`
// then fails. Mix can't be asked which they are in the resolve job: with
// the project's dependencies not fetched, `mix deps.unlock --unused`
// unlocks everything an unfetched package requires.
//
// So this works from the lock's own requirement lists, and only as far as
// the update reaches: a package is an orphan when something the update
// changed or dropped used to require it and nothing requires it now.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKIP = new Set(["deps", "_build", "node_modules"]);

// The text of every mix.exs in the project: its own, and an umbrella's
// apps. Anything a dependency or a build put there is left out.
export function mixManifests(dir, depth = 4) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isDirectory() && depth > 0 && !entry.name.startsWith(".") && !SKIP.has(entry.name)) out.push(mixManifests(join(dir, entry.name), depth - 1));
    else if (entry.isFile() && entry.name === "mix.exs") out.push(readFileSync(join(dir, entry.name), "utf8"));
  }
  return out.filter(Boolean).join("\n");
}

// `base` and `next` are parseMixLock's entries, and `manifests` the text
// of the project's mix.exs files. Returns the keys in `next` to drop.
//
// A package stays if a mix.exs names its atom at all, which is wider than
// "is a dependency" and errs toward keeping it. Entries that aren't from
// Hex never go: nothing here says what requires them.
export function orphans({ base, next, manifests }) {
  const named = (key) => new RegExp(`:${key}(?![A-Za-z0-9_?!@])`).test(manifests);
  const left = new Map(next.map((e) => [e.key, e]));
  const required = (key) => [...left.values()].some((e) => e.key !== key && e.requires?.includes(key));
  const queue = base.filter((e) => left.get(e.key)?.text !== e.text).flatMap((e) => e.requires ?? []);
  const out = [];
  while (queue.length) {
    const key = queue.shift();
    const entry = left.get(key);
    if (!entry || !entry.requires || named(key) || required(key)) continue;
    left.delete(key);
    out.push(key);
    queue.push(...entry.requires);
  }
  return out.sort();
}

export function dropFromLock(text, keys) {
  const drop = new Set(keys);
  return text.split("\n").filter((line) => !drop.has(/^\s*"([A-Za-z_][A-Za-z0-9_]*)":/.exec(line)?.[1])).join("\n");
}
