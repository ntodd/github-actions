// Hex version requirements, as mix.exs writes them: comparisons joined by
// `and` and `or`. Enough to tell whether a version is in range, and to
// move a simple requirement to a new version.

import { compare, parse } from "./semver.mjs";

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`;
const COMPARISON = new RegExp(String.raw`^(==|!=|>=|<=|>|<)?\s*(${VERSION})$`);
const PESSIMISTIC = new RegExp(String.raw`^~>\s*(\d+)\.(\d+)(?:\.(\d+)(-[0-9A-Za-z.-]+)?)?$`);

function matches(version, term) {
  const p = PESSIMISTIC.exec(term);
  if (p) {
    const [, major, minor, patch, pre = ""] = p;
    // ~> 1.2 allows up to 2.0.0, and ~> 1.2.3 up to 1.3.0.
    const low = `${major}.${minor}.${patch ?? 0}${pre}`;
    const high = patch === undefined ? `${Number(major) + 1}.0.0` : `${major}.${Number(minor) + 1}.0`;
    return compare(version, low) >= 0 && compare(version, high) < 0;
  }
  const c = COMPARISON.exec(term);
  if (!c) return null;
  const order = compare(version, c[2]);
  return { "==": order === 0, "!=": order !== 0, ">=": order >= 0, "<=": order <= 0, ">": order > 0, "<": order < 0 }[c[1] ?? "=="];
}

// True or false, or null when the requirement isn't one this reads.
export function satisfies(version, requirement) {
  if (!parse(version)) return null;
  let any = false;
  for (const alternative of String(requirement).split(/\s+or\s+/)) {
    let all = true;
    for (const term of alternative.split(/\s+and\s+/)) {
      const m = matches(version, term.trim());
      if (m === null) return null;
      all &&= m;
    }
    any ||= all;
  }
  return any;
}

// The same kind of requirement, for the target: "~> 1.2" becomes "~> 2.3"
// and "~> 1.2.0" becomes "~> 2.3.4". Null for anything with more to it,
// which someone has to change by hand.
export function bump(requirement, target) {
  const v = parse(target);
  const req = String(requirement).trim();
  if (!v) return null;
  const p = PESSIMISTIC.exec(req);
  if (p) return p[3] === undefined ? `~> ${v.major}.${v.minor}` : `~> ${target}`;
  const c = COMPARISON.exec(req);
  if (c && (c[1] ?? "==") === "==") return c[1] ? `== ${target}` : target;
  return null;
}

// mix.exs with the requirement of {:name, "..."} replaced, or null unless
// the file has exactly one such tuple. It's text, not Elixir: a dep
// written any other way isn't touched.
export function rewriteRequirement(source, name, requirement) {
  if (!/^[a-z][a-z0-9_]*$/.test(name) || !/^[0-9A-Za-z.~<>=! +-]+$/.test(requirement)) return null;
  const tuple = new RegExp(String.raw`(\{\s*:${name}\s*,\s*")([^"\n]*)(")`, "g");
  const found = [...source.matchAll(tuple)];
  if (found.length !== 1) return null;
  return source.replace(tuple, (m, open, old, close) => `${open}${requirement}${close}`);
}

// The requirement text rewriteRequirement would replace, or null.
export function declaredRequirement(source, name) {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) return null;
  const found = [...source.matchAll(new RegExp(String.raw`\{\s*:${name}\s*,\s*"([^"\n]*)"`, "g"))];
  return found.length === 1 ? found[0][1] : null;
}
