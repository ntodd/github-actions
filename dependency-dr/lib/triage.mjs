// Decides what gets reviewed. The resolve job ran mix or npm, and mix runs
// code from the packages it fetches, so nothing in resolve.json is taken
// on its word. Each update is worked out again here from two things: the
// files as the checkout has them, and the new files resolve wrote. What an
// update changes is whatever differs between those lockfiles. Its manifest
// may change one requirement and nothing else. Every package it brings in
// has to come from the public registry, which is asked about each one.
//
// Then the update is matched against the pull requests and issues dependency-dr
// has already written, by the digest of its lockfile changes.

import { isDeepStrictEqual } from "node:util";
import { delta, digest, units } from "./delta.mjs";
import { branchFor, branchPrefix, idFor, parseMarker } from "./marker.mjs";
import { parseMixLock } from "./mixlock.mjs";
import { parseNpmLock } from "./npmlock.mjs";
import { declaredRequirement, rewriteRequirement, satisfies } from "./requirement.mjs";
import { signals } from "./signals.mjs";
import { orphans } from "./unused.mjs";

const REGISTRY = { mix: "hexpm", npm: "npm" };
const REGISTRY_NAME = { mix: "hex.pm", npm: "registry.npmjs.org" };
const NAME = { mix: /^[a-z][a-z0-9_]*$/, npm: /^(@[A-Za-z0-9-~][A-Za-z0-9-._~]*\/)?[A-Za-z0-9-~][A-Za-z0-9-._~]*$/ };
const MIX_EXS = /^(?:[A-Za-z0-9_][\w.-]*\/)*mix\.exs$/;
const NPM_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const LEVELS = ["block", "warn", "info"];

// Thrown for an update that won't be reviewed. The message is the reason.
class Skip extends Error {}
const skip = (reason) => {
  throw new Skip(reason);
};
const parsed = (what, fn) => {
  try {
    return fn();
  } catch (e) {
    skip(`${what} doesn't parse: ${e.message}`);
  }
};
const text = (files, path) => (typeof files[path] === "string" ? files[path] : skip(`the update has no ${path}`));

// A package dropped from the lock is one nothing pins any more: if the
// project still needs it, the next `mix deps.get` fetches whatever is
// newest. So a drop has to be an orphan of this update, worked out here
// from requirement lists the resolve job didn't write: the checkout's,
// for every entry the update leaves alone. The new versions' own lists
// are resolve's, and runTriage checks those against hex.pm.
function checkDrops({ name, base, next, changes, manifests }) {
  const dropped = changes.filter((c) => c.kind === "removed").map((c) => c.key);
  if (!dropped.length) return { dropped, signals: [] };
  const before = new Map(base.map((e) => [e.key, e]));
  const rewritten = next.find((e) => {
    const b = before.get(e.key);
    return b && b.text !== e.text && b.version === e.version && b.checksum === e.checksum && b.source === e.source;
  });
  if (rewritten) skip(`the new mix.lock rewrites ${rewritten.key} without changing its version`);
  const allowed = orphans({ base, next: [...next, ...dropped.map((key) => before.get(key))], manifests });
  const kept = dropped.find((key) => !allowed.includes(key));
  if (kept) skip(`the new mix.lock drops ${kept}, and it isn't an update of ${name} that leaves it unneeded`);

  const unread = next.filter((e) => !e.requires).map((e) => `\`${e.key}\``);
  const names = unread.length > 1 ? `${unread.slice(0, -1).join(", ")} and ${unread.at(-1)}` : unread[0];
  const caveat = (key) => (unread.length ? ` dependency-dr can't read what ${names} require${unread.length === 1 ? "s" : ""}, since ${unread.length === 1 ? "it isn't" : "they aren't"} from Hex. If ${unread.length === 1 ? "it needs" : "one needs"} ${key}, \`mix deps.get\` will lock it again at a version nobody vetted.` : "");
  return {
    dropped,
    signals: dropped.map((key) => ({ level: unread.length ? "warn" : "info", code: "unlocked", package: key, text: `${key} ${before.get(key).version} leaves the lockfile. Nothing in it requires ${key} any more.${caveat(key)}` })),
  };
}

function checkMix({ name, files, readBase, manifests }) {
  const changed = Object.keys(files).filter((p) => p !== "mix.lock");
  const bad = changed.find((p) => !MIX_EXS.test(p)) ?? changed[1];
  if (bad !== undefined) skip(`${JSON.stringify(bad)} isn't a file an update may change`);
  const base = parsed("the checkout's mix.lock", () => parseMixLock(readBase("mix.lock")));
  const next = parsed("the new mix.lock", () => parseMixLock(text(files, "mix.lock")));
  const changes = delta(base, next);
  const direct = changes.find((c) => c.key === name && c.kind === "changed");
  if (!direct) skip(`the new mix.lock doesn't change ${name}`);
  const drops = checkDrops({ name, base, next, changes, manifests: manifests ?? readBase("mix.exs") ?? "" });

  let requirement = null;
  const [file] = changed;
  if (file) {
    const source = readBase(file) ?? skip(`the checkout has no ${file}`);
    const [from, to] = [declaredRequirement(source, name), declaredRequirement(text(files, file), name)];
    if (!from || !to || rewriteRequirement(source, name, to) !== files[file]) skip(`${file} changes more than ${name}'s requirement`);
    if (satisfies(direct.to.version, to) !== true) skip(`${file}'s new requirement \`${to}\` doesn't allow ${direct.to.version}`);
    requirement = { file, from, to };
  }
  return { base, changes, direct, requirement, ...drops, files: Object.fromEntries(["mix.lock", ...changed].map((p) => [p, files[p]])) };
}

function checkNpm({ name, files, readBase }) {
  const extra = Object.keys(files).find((p) => p !== "package.json" && p !== "package-lock.json");
  if (extra !== undefined) skip(`${JSON.stringify(extra)} isn't a file an update may change`);
  const base = parsed("the checkout's package-lock.json", () => parseNpmLock(readBase("package-lock.json")));
  const next = parsed("the new package-lock.json", () => parseNpmLock(text(files, "package-lock.json")));
  const changes = delta(base, next);
  const direct = changes.find((c) => c.key === `node_modules/${name}` && c.kind === "changed");
  if (!direct) skip(`the new package-lock.json doesn't change ${name}`);

  const before = parsed("the checkout's package.json", () => JSON.parse(readBase("package.json")));
  const after = parsed("the new package.json", () => JSON.parse(text(files, "package.json")));
  const section = NPM_SECTIONS.find((s) => typeof before?.[s]?.[name] === "string");
  const [from, to] = [before?.[section]?.[name], after?.[section]?.[name]];
  // The new spec is the locked version, with the prefix npm keeps.
  const exact = typeof to === "string" && to.replace(/^[\^~]/, "") === direct.to.version;
  if (!section || !exact) skip(`package.json changes more than ${name}'s version`);
  after[section][name] = from;
  if (!isDeepStrictEqual(before, after)) skip(`package.json changes more than ${name}'s version`);
  return { base, changes, direct, requirement: { file: "package.json", from, to }, files: { "package.json": files["package.json"], "package-lock.json": files["package-lock.json"] } };
}

const days = (ms) => Math.max(0, Math.floor(ms / 86_400_000));

// The registry's record of each side of a unit, and what stands out in it.
async function describe({ ecosystem, unit, hex, npm, cutoff, now }) {
  let from = null;
  let to;
  let sourceUrl = "";
  if (ecosystem === "mix") {
    to = await hex.release(unit.name, unit.to.version);
    if (unit.from) from = await hex.release(unit.name, unit.from.version);
    sourceUrl = (await hex.package(unit.name))?.sourceUrl ?? "";
  } else {
    const pack = await npm.packument(unit.name);
    to = pack?.versions.get(unit.to.version);
    if (unit.from) from = pack?.versions.get(unit.from.version) ?? null;
    sourceUrl = pack?.sourceUrl ?? "";
  }
  if (!to) skip(`${REGISTRY_NAME[ecosystem]} doesn't list ${unit.name} ${unit.to.version}`);
  const published = new Date(to.publishedAt);
  if (cutoff && !(published <= cutoff)) {
    const age = days(now - published);
    skip(`${unit.name} ${to.version} was published ${Number.isNaN(age) ? "at a time the registry doesn't give" : `${age} day${age === 1 ? "" : "s"} ago`}, inside min-age-days`);
  }
  const side = (lock, release) => ({ ...lock, checksum: lock.checksum || release.checksum, publishedAt: release.publishedAt, publisher: release.publisher, trusted: release.trusted, provenance: release.provenance });
  return {
    unit: { name: unit.name, sourceUrl, from: unit.from && from ? side(unit.from, from) : null, to: side(unit.to, to) },
    signals: signals({ name: unit.name, lock: unit.to, from: unit.from ? from : null, to }),
    requires: to.requires ?? [],
  };
}

// `manifests` is the text of the project's mix.exs files, for mix.
export async function runTriage({ ecosystem, directory, repo, readBase, manifests, resolved, hex, npm, gh, now = new Date(), minAgeDays, maxOpenPrs }) {
  if (!Array.isArray(resolved?.updates)) throw new Error("resolve.json has no list of updates");
  const cutoff = minAgeDays > 0 ? new Date(now.getTime() - minAgeDays * 86_400_000) : null;
  const registry = REGISTRY[ecosystem];
  const check = ecosystem === "mix" ? checkMix : checkNpm;

  const updates = [];
  const ids = new Set();
  for (const raw of resolved.updates) {
    const name = String(raw?.name ?? "");
    const u = { id: "", name, ecosystem, directory, action: "skip", reason: "", from: "", to: "", requirement: null, branch: "", digest: "", pr: null, delta: [], units: [], signals: [], files: {} };
    updates.push(u);
    try {
      if (!NAME[ecosystem].test(name)) skip(`${JSON.stringify(name)} isn't a package name`);
      if (typeof raw.files !== "object" || raw.files === null) skip("the update has no files");
      const c = check({ name, files: raw.files, readBase, manifests });
      Object.assign(u, { from: c.direct.from.version, to: c.direct.to.version, requirement: c.requirement, delta: c.changes, digest: digest(c.changes), branch: branchFor(ecosystem, directory, name) });
      for (u.id = idFor(name); ids.has(u.id); u.id += "-") continue;
      ids.add(u.id);

      const foreign = c.changes.find((x) => x.to && x.to.source !== registry);
      if (foreign) skip(`${foreign.name} comes from \`${foreign.to.source}\`, and dependency-dr reads only ${REGISTRY_NAME[ecosystem]}`);
      // A version that came from somewhere else is nothing to diff against.
      const local = c.changes.map((x) => (x.from && x.from.source !== registry ? { ...x, from: null } : x));
      for (const unit of units(local, c.base.filter((e) => e.source === registry))) {
        const d = await describe({ ecosystem, unit, hex, npm, cutoff, now });
        const needed = d.requires.find((key) => c.dropped?.includes(key));
        if (needed) skip(`${REGISTRY_NAME[ecosystem]} lists ${needed} as a requirement of ${unit.name} ${unit.to.version}, and the new mix.lock drops it`);
        u.units.push(d.unit);
        u.signals.push(...d.signals);
      }
      u.signals.push(...(c.signals ?? []));
      u.signals.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level));
      u.files = c.files;
      u.action = "review";
    } catch (e) {
      if (!(e instanceof Skip)) throw e;
      u.reason = e.message;
    }
  }

  // What dependency-dr has already said about these updates.
  const candidates = updates.filter((u) => u.action === "review").sort((a, b) => (a.name < b.name ? -1 : 1));
  const prefix = branchPrefix(ecosystem, directory);
  const ours = (p) => p.head?.repo?.full_name === repo;
  const open = candidates.length ? (await gh.openPulls()).filter((p) => ours(p) && p.head.ref.startsWith(prefix)) : [];
  const flagged = candidates.length ? (await gh.issues()).filter((i) => !i.pull_request && /\[bot\]$/.test(i.user?.login ?? "")) : [];
  let slots = Math.max(0, maxOpenPrs - open.length);

  for (const u of candidates) {
    const settle = (action, reason) => Object.assign(u, { action, reason, ...(action === "skip" ? { files: {} } : {}) });
    const mine = (body) => {
      const m = parseMarker(body);
      return m && m.ecosystem === ecosystem && m.directory === directory && m.name === u.name ? m : null;
    };
    const pr = open.find((p) => p.head.ref === u.branch);
    if (pr) {
      u.pr = pr.number;
      if (mine(pr.body)?.digest !== u.digest) continue;
      // The same changes, but the base moved under them.
      if ((await gh.getPull(pr.number)).mergeable_state === "dirty") settle("refresh", `#${pr.number} conflicts with the base`);
      else settle("skip", `#${pr.number} is open for it`);
      continue;
    }
    const issue = flagged.find((i) => mine(i.body)?.digest === u.digest);
    if (issue) {
      settle("skip", `#${issue.number} flagged it`);
      continue;
    }
    const closed = (await gh.closedPulls(u.branch)).find((p) => ours(p) && !p.merged_at && mine(p.body)?.digest === u.digest);
    if (closed) {
      settle("skip", `#${closed.number} was closed without merging, so this version is ignored`);
      continue;
    }
    if (slots-- <= 0) settle("skip", `max-open-prs (${maxOpenPrs}) is reached`);
  }
  return { updates: updates.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
}
