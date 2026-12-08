// Reads package-lock.json's `packages` table (lockfileVersion 2 and 3),
// one entry per installed copy, keyed by its path under node_modules.

import { createHash } from "node:crypto";

export const NPM_REGISTRY = "https://registry.npmjs.org";

// The registry's tarball URL for a name and version. An entry resolved to
// anything else isn't one dependency-dr downloads.
export const npmTarball = (name, version) => `${NPM_REGISTRY}/${name}/-/${name.split("/").pop()}-${version}.tgz`;

// The tree npm 6 installs from, which a lockfileVersion 2 file carries
// next to its packages table, flattened to the same node_modules paths.
function legacyTree(tree, prefix = "", out = new Map()) {
  if (tree === undefined) return out;
  if (typeof tree !== "object" || tree === null) throw new Error("package-lock.json's legacy dependencies tree isn't an object");
  for (const [name, dep] of Object.entries(tree)) {
    const { dependencies, ...own } = dep ?? {};
    out.set(`${prefix}node_modules/${name}`, own);
    legacyTree(dependencies, `${prefix}node_modules/${name}/`, out);
  }
  return out;
}

// Entries sorted by key. `source` is "npm" for a public registry tarball
// with an integrity hash. Anything else keeps a source that says what it
// is (a link, a workspace package, another URL), so a change to one shows
// up in the delta as something dependency-dr can't read.
export function parseNpmLock(text) {
  const lock = JSON.parse(text);
  if (!(lock.lockfileVersion >= 2) || typeof lock.packages !== "object" || lock.packages === null) {
    throw new Error("package-lock.json needs lockfileVersion 2 or newer (npm 7+)");
  }
  const legacy = legacyTree(lock.dependencies);
  const out = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === "") continue;
    const at = key.lastIndexOf("node_modules/");
    const name = entry.name ?? (at < 0 ? key : key.slice(at + "node_modules/".length));
    const version = String(entry.version ?? "");
    const resolved = String(entry.resolved ?? "");
    let checksum = String(entry.integrity ?? "");
    let source = resolved || "unknown";
    if (entry.link) source = `link:${resolved}`;
    else if (at < 0) source = "workspace";
    else if (resolved === npmTarball(name, version) && checksum !== "") source = "npm";

    // An old npm would install from the legacy tree. For a registry
    // package it has to name the same version, URL and hash. For anything
    // else, its record counts as part of the entry, so changing it there
    // is a change.
    const old = legacy.get(key);
    legacy.delete(key);
    if (old && source === "npm") {
      if (old.version !== version || old.resolved !== resolved || old.integrity !== checksum) throw new Error(`package-lock.json's legacy dependencies tree disagrees with its packages table at ${key}`);
    } else if (old) {
      checksum += `|${createHash("sha256").update(JSON.stringify(old)).digest("hex")}`;
    }
    out.push({ key, name, version, source, checksum, resolved });
  }
  const [stray] = legacy.keys();
  if (stray !== undefined) throw new Error(`package-lock.json's legacy dependencies tree disagrees with its packages table at ${stray}`);
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
