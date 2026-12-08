// Gets an update's packages ready to read. For each one: downloads the
// old and new tarballs from the registry, checks them against the
// lockfile's checksums, unpacks them side by side, and writes the list of
// changed files, the diff and the changelog. Nothing from a package is
// run, and the package manager isn't used: the bytes checked here are the
// bytes an install would get.
//
//   packages/<name>@<version>/old/   the version in use, when there is one
//   packages/<name>@<version>/new/   the version the update brings
//   packages/<name>@<version>/files.txt, changes.diff

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHANGELOG_FILE, fromFile, fromReleases, githubRepo } from "./changelog.mjs";
import { idFor } from "./marker.mjs";
import { npmTarball } from "./npmlock.mjs";
import { unpackHex, unpackNpm } from "./tar.mjs";

const MAX_TARBALL = 100 * 1024 * 1024;
const MAX_CHANGELOG = 15_000;
const HASHES = ["sha512", "sha384", "sha256", "sha1"];

// A Hex checksum is the tarball's SHA-256 in hex. An npm integrity string
// is one or more "<algorithm>-<base64>" hashes, and the strongest decides.
export function verifyTarball(ecosystem, bytes, checksum) {
  if (ecosystem === "mix") return Boolean(checksum) && createHash("sha256").update(bytes).digest("hex") === String(checksum).toLowerCase();
  const hashes = String(checksum).split(/\s+/).map((h) => /^(\w+)-(.+)$/.exec(h)).filter((m) => m && HASHES.includes(m[1]));
  hashes.sort((a, b) => HASHES.indexOf(a[1]) - HASHES.indexOf(b[1]));
  return hashes.length > 0 && createHash(hashes[0][1]).update(bytes).digest("base64") === hashes[0][2];
}

function tarballUrl(ecosystem, name, side) {
  if (ecosystem === "mix") {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !/^[0-9A-Za-z.+-]+$/.test(side.version)) throw new Error(`${name} ${side.version} isn't a Hex package and version`);
    return `https://repo.hex.pm/tarballs/${name}-${side.version}.tar`;
  }
  if (side.resolved !== npmTarball(name, side.version)) throw new Error(`${name} ${side.version}'s URL isn't a registry.npmjs.org tarball`);
  return side.resolved;
}

function walk(root, at = "") {
  if (!existsSync(join(root, at))) return [];
  return readdirSync(join(root, at), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(root, join(at, e.name)) : e.isFile() ? [join(at, e.name)] : []));
}

// "binary", "minified" (text nobody can read as a diff) or "text".
function kind(bytes) {
  if (bytes.subarray(0, 8000).includes(0)) return "binary";
  for (let start = 0; start < bytes.length; ) {
    const end = bytes.indexOf(10, start);
    if ((end < 0 ? bytes.length : end) - start > 1000) return "minified";
    if (end < 0) break;
    start = end + 1;
  }
  return "text";
}

// Every file that differs between the two trees, worked out here and not
// read from the diff, so nothing in a package decides what's listed.
function compareTrees(oldRoot, newRoot) {
  const before = new Set(oldRoot ? walk(oldRoot) : []);
  const after = new Set(walk(newRoot));
  const rows = [];
  const stats = { changed: 0, added: 0, removed: 0, binary: 0, minified: 0 };
  for (const path of [...new Set([...before, ...after])].sort()) {
    const a = before.has(path) ? readFileSync(join(oldRoot, path)) : null;
    const b = after.has(path) ? readFileSync(join(newRoot, path)) : null;
    if (a && b && a.equals(b)) continue;
    const status = !a ? "A" : !b ? "D" : "M";
    const type = kind(b ?? a);
    stats[{ A: "added", D: "removed", M: "changed" }[status]]++;
    if (b && type !== "text") stats[type]++;
    rows.push([status, path, a?.length ?? 0, b?.length ?? 0, type].join("\t"));
  }
  return { rows, stats };
}

function gitDiff(root, ceiling) {
  const r = spawnSync("git", ["-c", "core.quotePath=false", "diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-prefix", "old", "new"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    // No config of anyone's, and no repository above this directory.
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: ceiling },
  });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git diff failed: ${(r.stderr || r.error?.message || "").trim().slice(0, 300)}`);
  return r.stdout;
}

async function changelog({ unit, newRoot, releases }) {
  const names = readdirSync(newRoot).filter((n) => CHANGELOG_FILE.test(n) && statSync(join(newRoot, n)).isFile()).sort((a, b) => Number(/\.md$/i.test(b)) - Number(/\.md$/i.test(a)));
  let text = "";
  for (const name of names) {
    if (statSync(join(newRoot, name)).size > 5 * 1024 * 1024) continue;
    text = fromFile(readFileSync(join(newRoot, name), "utf8"), unit.from?.version ?? null, unit.to.version);
    if (text) break;
  }
  const repo = text ? null : githubRepo(unit.sourceUrl);
  if (repo) {
    try {
      text = fromReleases(await releases(repo), unit.from?.version ?? null, unit.to.version, unit.name);
    } catch {
      // No releases to read is no changelog.
    }
  }
  return text.length > MAX_CHANGELOG ? `${text.slice(0, MAX_CHANGELOG)}\n\n(cut short)` : text;
}

// `update` is one of the plan's. Returns { packages, signals, readable }:
// `readable` is false when a package couldn't be checked or unpacked, and
// then there's nothing for Claude to read that can be trusted.
export async function prepareReview({ update, workDir, http, releases = async () => [], concurrency = 4 }) {
  const { ecosystem } = update;
  const unpack = ecosystem === "mix" ? unpackHex : unpackNpm;

  async function one(unit) {
    const signals = [];
    const add = (level, code, text) => signals.push({ level, code, package: unit.name, text });
    const at = `${unit.name} ${unit.to.version}`;
    const dir = `packages/${idFor(unit.name)}@${unit.to.version.replace(/[^0-9A-Za-z.+-]/g, "_")}`;
    const root = join(workDir, dir);
    mkdirSync(root, { recursive: true });

    const fresh = await http.bytes(tarballUrl(ecosystem, unit.name, unit.to), { maxBytes: MAX_TARBALL });
    if (!verifyTarball(ecosystem, fresh, unit.to.checksum)) {
      add("block", "tarball-mismatch", `The tarball the registry serves for ${at} isn't the one the lockfile names: its checksum is different.`);
      return { signals, readable: false };
    }
    let unpacked;
    try {
      unpacked = unpack(fresh, join(root, "new"));
    } catch (e) {
      rmSync(join(root, "new"), { recursive: true, force: true });
      add("block", "unpack-failed", `${at} couldn't be unpacked, so nobody read it: ${e.message}.`);
      return { signals, readable: false };
    }
    if (unpacked.skipped.length) {
      const some = unpacked.skipped.slice(0, 5).map((s) => `\`${s.path}\` (${s.reason})`).join(", ");
      add("warn", "links", `${at}'s archive has ${unpacked.skipped.length} entr${unpacked.skipped.length === 1 ? "y" : "ies"} that weren't unpacked: ${some}.`);
    }

    let readable = true;
    let from = unit.from;
    if (from) {
      try {
        const old = await http.bytes(tarballUrl(ecosystem, unit.name, from), { maxBytes: MAX_TARBALL });
        if (verifyTarball(ecosystem, old, from.checksum)) {
          unpack(old, join(root, "old"));
        } else {
          add("block", "tarball-mismatch", `The tarball the registry serves for ${unit.name} ${from.version}, the version in use, isn't the one the lockfile names: its checksum is different.`);
          readable = false;
          from = null;
        }
      } catch (e) {
        rmSync(join(root, "old"), { recursive: true, force: true });
        add("warn", "baseline-missing", `${unit.name} ${from.version} couldn't be fetched to compare with (${e.message}), so ${unit.to.version} was read whole.`);
        from = null;
      }
    }

    const listing = compareTrees(from ? join(root, "old") : null, join(root, "new"));
    writeFileSync(join(root, "files.txt"), listing.rows.join("\n") + "\n");
    let diffBytes = 0;
    if (from) {
      const diff = gitDiff(root, workDir);
      writeFileSync(join(root, "changes.diff"), diff);
      diffBytes = Buffer.byteLength(diff);
    }
    const pkg = {
      name: unit.name,
      dir,
      sourceUrl: unit.sourceUrl ?? "",
      from: from ? { version: from.version } : null,
      to: { version: unit.to.version },
      stats: listing.stats,
      diffBytes,
      changelog: await changelog({ unit, newRoot: join(root, "new"), releases }),
    };
    return { pkg, signals, readable };
  }

  // A few at a time: an update can move dozens of packages, and the
  // waiting is all downloads.
  const done = new Array(update.units.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < update.units.length; i = next++) done[i] = await one(update.units[i]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, update.units.length)) }, worker));

  return { packages: done.filter((d) => d.pkg).map((d) => d.pkg), signals: done.flatMap((d) => d.signals), readable: done.every((d) => d.readable) };
}
