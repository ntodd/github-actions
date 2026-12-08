// Finds the Mix project's outdated direct dependencies and works out each
// update on its own: the new mix.lock, and mix.exs when the requirement
// has to move. Every update starts from the files as checked out.
//
// Mix does the resolving, pinned to the version picked here, so a release
// newer than min-age-days is never chosen for the dependency itself.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pickTarget } from "./candidates.mjs";
import { parseMixLock } from "./mixlock.mjs";
import { bump, declaredRequirement, rewriteRequirement, satisfies } from "./requirement.mjs";
import { errorLine, FOREVER, parseIgnore } from "./resolve.mjs";
import { compare, parse } from "./semver.mjs";
import { dropFromLock, mixManifests, orphans } from "./unused.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "run", "direct_deps.exs");

// name → [{ package, kind, repo, file, requirement }], one per mix.exs
// that declares it.
export function directDeps({ dir, run }) {
  const r = run("elixir", [SCRIPT], { cwd: dir });
  if (r.status !== 0) throw new Error(`couldn't list the project's dependencies: ${errorLine(r.stderr || r.stdout)}`);
  const deps = new Map();
  for (const line of r.stdout.split("\n")) {
    const [tag, name, pkg, kind, repo, file, requirement = ""] = line.split("\t");
    if (tag !== "dependency-dr" || !name) continue;
    deps.set(name, [...(deps.get(name) ?? []), { package: pkg, kind, repo, file, requirement: requirement.trim() }]);
  }
  return deps;
}

// One try at one target. Returns { update } or { note }.
function attempt({ dir, run, name, declared, current, target, baseLock, base, manifests }) {
  const lockPath = join(dir, "mix.lock");
  const touched = new Map();
  try {
    let manifest = null;
    let pinned = false;
    if (declared.length === 1 && declared[0].requirement) {
      const { file, requirement } = declared[0];
      const source = readFileSync(join(dir, file), "utf8");
      const inRange = satisfies(target, requirement);
      const next = inRange === false ? bump(requirement, target) : null;
      const pin = declaredRequirement(source, name) === requirement && (inRange === true || next) ? rewriteRequirement(source, name, `== ${target}`) : null;
      if (pin) {
        touched.set(file, source);
        writeFileSync(join(dir, file), pin);
        pinned = true;
        if (next) manifest = { file, from: requirement, to: next, content: rewriteRequirement(source, name, next) };
      } else if (inRange === false) {
        return { note: `${target} is outside \`${requirement}\`, which has to change by hand` };
      }
    }

    const r = run("mix", ["deps.update", name], { cwd: dir });
    if (r.status !== 0) return { note: `${target} doesn't resolve: ${errorLine(r.stderr || r.stdout)}` };
    const written = readFileSync(lockPath, "utf8");
    const next = parseMixLock(written);
    // Mix keeps the line of a package the update left nothing requiring.
    const lock = dropFromLock(written, orphans({ base, next, manifests }));
    const got = next.find((e) => e.key === name)?.version;
    if (lock === baseLock || !got || got === current) return { note: `${target} is out, but other requirements hold it at ${current}` };
    if (!pinned && parse(got) && compare(got, target) > 0) return { note: `mix picked ${got}, which is newer than min-age-days allows` };
    return {
      update: {
        name,
        from: current,
        to: got,
        requirement: manifest ? { file: manifest.file, from: manifest.from, to: manifest.to } : null,
        files: { "mix.lock": lock, ...(manifest ? { [manifest.file]: manifest.content } : {}) },
      },
    };
  } finally {
    writeFileSync(lockPath, baseLock);
    for (const [file, source] of touched) writeFileSync(join(dir, file), source);
  }
}

export async function resolveMix({ dir, run, hex, cutoff, ignore = parseIgnore("") }) {
  const lockPath = join(dir, "mix.lock");
  if (!existsSync(lockPath)) throw new Error("no mix.lock in the working directory");
  const baseLock = readFileSync(lockPath, "utf8");
  const base = parseMixLock(baseLock);
  const locked = new Map(base.map((e) => [e.key, e]));
  const manifests = mixManifests(dir);
  const updates = [];
  const notes = [];

  for (const [name, declared] of directDeps({ dir, run })) {
    const entry = locked.get(name);
    if (!entry || declared.some((d) => d.kind !== "hex") || ignore.all(name)) continue;
    const repo = declared.find((d) => d.repo !== "hexpm")?.repo ?? (entry.source === "hexpm" ? "" : entry.source.replace(/^hex:/, ""));
    if (repo) {
      notes.push(`${name}: comes from the \`${repo}\` repository, which dependency-dr can't read`);
      continue;
    }
    const pkg = await hex.package(declared[0].package);
    if (!pkg) {
      notes.push(`${name}: hex.pm has no package named ${declared[0].package}`);
      continue;
    }
    const releases = pkg.releases.filter((r) => !ignore(name, r.version));
    const pick = (list) => pickTarget({ current: entry.version, releases: list, cutoff: cutoff ?? FOREVER });
    const { target, waiting } = pick(releases);
    if (!target) {
      if (waiting) notes.push(`${name}: ${waiting} is newer than min-age-days allows`);
      continue;
    }
    // The newest release, then the newest one the requirement already allows.
    const requirement = declared.length === 1 ? declared[0].requirement : "";
    const inRange = requirement ? pick(releases.filter((r) => satisfies(r.version, requirement) === true)).target : null;
    for (const version of [...new Set([target, inRange].filter(Boolean))]) {
      const out = attempt({ dir, run, name, declared, current: entry.version, target: version, baseLock, base, manifests });
      if (out.update) {
        updates.push(out.update);
        break;
      }
      notes.push(`${name}: ${out.note}`);
    }
  }
  return { updates, notes };
}
