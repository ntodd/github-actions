// Reads tar archives and unpacks package tarballs, without running tar.
// Only regular files come out: no links, no devices, nothing above the
// destination. What a package ships gets read by Claude and diffed by
// git, so the names either would take for their own config are changed.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

const MAX_FILES = 50_000;
const MAX_BYTES = 300 * 1024 * 1024;

const cstr = (buf) => {
  const end = buf.indexOf(0);
  return buf.subarray(0, end < 0 ? buf.length : end).toString("utf8");
};

function size(header) {
  const field = header.subarray(124, 136);
  // GNU writes sizes past 8 GB in base 256, marked by the high bit.
  if (field[0] & 0x80) {
    let n = 0;
    for (const b of field.subarray(1)) n = n * 256 + b;
    return n;
  }
  return parseInt(cstr(field).trim() || "0", 8) || 0;
}

// A pax header's records: "<length> <key>=<value>\n".
function pax(data) {
  const out = {};
  for (let pos = 0; pos < data.length; ) {
    const space = data.indexOf(0x20, pos);
    const len = space < 0 ? NaN : Number(data.subarray(pos, space).toString());
    if (!Number.isInteger(len) || len <= 0) break;
    const record = data.subarray(space + 1, pos + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    pos += len;
  }
  return out;
}

const KINDS = { 0: "file", 7: "file", 1: "link", 2: "link", 5: "dir" };

// Yields { path, type, data } with type "file", "dir", "link" or "other".
export function* entries(archive) {
  let override = {};
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) return;
    const flag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const meta = "xgLK".includes(flag);
    const length = meta ? size(header) : Number(override.size ?? size(header));
    const start = offset + 512;
    if (!Number.isSafeInteger(length) || start + length > archive.length) throw new Error("the archive is cut short");
    const data = archive.subarray(start, start + length);
    offset = start + Math.ceil(length / 512) * 512;

    if (flag === "x") override = { ...override, ...pax(data) };
    else if (flag === "L") override.path = cstr(data);
    if (meta) continue;

    const prefix = cstr(header.subarray(257, 262)) === "ustar" ? cstr(header.subarray(345, 500)) : "";
    const name = cstr(header.subarray(0, 100));
    yield { path: override.path ?? (prefix ? `${prefix}/${name}` : name), type: KINDS[flag] ?? "other", data };
    override = {};
  }
}

// Names Claude Code or git reads as configuration wherever they sit in a
// tree: a nested CLAUDE.md is instructions, a nested .claude/skills is
// skills, and a .git is a repository with a config that can run commands.
const RENAMED = new Set([".claude", ".git", "claude.md", "claude.local.md", "agents.md", ".mcp.json"]);
export const RENAME_SUFFIX = ".dependency-dr";
const CONTROL = /[\u0000-\u001f\u007f]/;

// Writes the archive's regular files under dest, which should be empty.
// `strip` drops leading path components, like tar's --strip-components.
export function extract(archive, dest, { strip = 0, maxFiles = MAX_FILES, maxBytes = MAX_BYTES } = {}) {
  let files = 0;
  let bytes = 0;
  const skipped = [];
  for (const entry of entries(archive)) {
    if (entry.type === "dir") continue;
    if (entry.type !== "file") {
      skipped.push({ path: entry.path, reason: entry.type === "link" ? "a link" : "not a regular file" });
      continue;
    }
    const raw = entry.path.split("/").filter((p) => p && p !== ".");
    if (raw.includes("..") || CONTROL.test(entry.path)) {
      skipped.push({ path: entry.path.replace(CONTROL, "?"), reason: "an unsafe path" });
      continue;
    }
    const parts = raw.slice(strip).map((p) => (RENAMED.has(p.toLowerCase()) ? p + RENAME_SUFFIX : p));
    if (!parts.length) continue;
    if (++files > maxFiles) throw new Error(`the package has more than ${maxFiles} files`);
    bytes += entry.data.length;
    if (bytes > maxBytes) throw new Error(`the package unpacks to more than ${maxBytes} bytes`);
    const target = join(dest, ...parts);
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, entry.data);
    } catch (e) {
      // A file where a directory is, or the other way round, or a name
      // the filesystem won't take.
      files--;
      skipped.push({ path: entry.path, reason: e.code ?? "couldn't be written" });
    }
  }
  return { files, bytes, skipped };
}

function gunzip(buffer, maxBytes) {
  try {
    return gunzipSync(buffer, { maxOutputLength: maxBytes });
  } catch (e) {
    if (e.code === "ERR_BUFFER_TOO_LARGE") throw new Error(`the package unpacks to more than ${maxBytes} bytes`);
    throw new Error(`the package isn't a gzip archive: ${e.message}`);
  }
}

// An npm tarball is a gzipped tar with everything under one directory,
// usually package/.
export function unpackNpm(tarball, dest, { maxFiles = MAX_FILES, maxBytes = MAX_BYTES } = {}) {
  return extract(gunzip(tarball, maxBytes), dest, { strip: 1, maxFiles, maxBytes });
}

// A Hex tarball is a tar of VERSION, CHECKSUM, metadata.config and
// contents.tar.gz, which holds the package's files.
export function unpackHex(tarball, dest, { maxFiles = MAX_FILES, maxBytes = MAX_BYTES } = {}) {
  for (const entry of entries(tarball)) {
    if (entry.type === "file" && entry.path === "contents.tar.gz") return extract(gunzip(entry.data, maxBytes), dest, { maxFiles, maxBytes });
  }
  throw new Error("the Hex tarball has no contents.tar.gz");
}
