// Finds package.json's outdated direct dependencies and works out each
// update on its own with a lockfile-only install: npm rewrites
// package.json and package-lock.json, downloads no tarball and runs no
// script. Every update starts from the files as checked out.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pickTarget } from "./candidates.mjs";
import { parseNpmLock } from "./npmlock.mjs";
import { FOREVER, lastLine, parseIgnore } from "./resolve.mjs";
import { parse } from "./semver.mjs";

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const PLAIN = /^([\^~]?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

// npm's caret range: the same major, or the same minor under 1.0.
const sameLine = (version, current) => {
  const [v, c] = [parse(version), parse(current)];
  return Boolean(v && c) && v.major === c.major && (c.major > 0 || v.minor === c.minor);
};

export async function resolveNpm({ dir, run, npm, cutoff, ignore = parseIgnore("") }) {
  const paths = { "package.json": join(dir, "package.json"), "package-lock.json": join(dir, "package-lock.json") };
  if (!existsSync(paths["package.json"]) || !existsSync(paths["package-lock.json"])) throw new Error("no package.json and package-lock.json in the working directory");
  const base = Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, readFileSync(path, "utf8")]));
  const restore = () => Object.entries(paths).forEach(([name, path]) => writeFileSync(path, base[name]));
  const manifest = JSON.parse(base["package.json"]);
  const locked = new Map(parseNpmLock(base["package-lock.json"]).map((e) => [e.key, e]));
  const updates = [];
  const notes = [];

  for (const section of SECTIONS) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      const entry = locked.get(`node_modules/${name}`);
      // A URL, a path, a workspace or an alias isn't the registry's to update.
      if (!entry || ignore.all(name) || /[:/]/.test(String(spec))) continue;
      const plain = PLAIN.exec(String(spec));
      if (!plain) {
        notes.push(`${name}: \`${spec}\` isn't a plain version, so it's left alone`);
        continue;
      }
      if (entry.source !== "npm") {
        notes.push(`${name}: doesn't come from registry.npmjs.org, which is all dependency-dr reads`);
        continue;
      }
      const pack = await npm.packument(name);
      if (!pack) {
        notes.push(`${name}: the registry has no package by that name`);
        continue;
      }
      const releases = pack.releases.filter((r) => !ignore(name, r.version));
      const pick = (list) => pickTarget({ current: entry.version, releases: list, cutoff: cutoff ?? FOREVER, latest: pack.latest });
      const { target, waiting } = pick(releases);
      if (!target) {
        if (waiting) notes.push(`${name}: ${waiting} is newer than min-age-days allows`);
        continue;
      }
      const near = pick(releases.filter((r) => sameLine(r.version, entry.version))).target;
      for (const version of [...new Set([target, near].filter(Boolean))]) {
        const args = ["install", `${name}@${version}`, "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
        if (plain[1] === "") args.push("--save-exact");
        if (plain[1] === "~") args.push("--save-prefix=~");
        // Keeps the packages this pulls in to releases that are old enough too.
        if (cutoff) args.push(`--before=${cutoff.toISOString()}`);
        try {
          const r = run("npm", args, { cwd: dir });
          if (r.status !== 0) {
            notes.push(`${name}: ${version} doesn't install: ${lastLine(r.stderr || r.stdout)}`);
            continue;
          }
          const files = Object.fromEntries(Object.entries(paths).map(([file, path]) => [file, readFileSync(path, "utf8")]));
          const got = parseNpmLock(files["package-lock.json"]).find((e) => e.key === `node_modules/${name}`)?.version;
          if (!got || got === entry.version) {
            notes.push(`${name}: npm left it at ${entry.version}`);
            continue;
          }
          updates.push({ name, from: entry.version, to: got, requirement: { file: "package.json", from: String(spec), to: String(JSON.parse(files["package.json"])[section]?.[name] ?? "") }, files });
          break;
        } finally {
          restore();
        }
      }
    }
  }
  return { updates, notes };
}
