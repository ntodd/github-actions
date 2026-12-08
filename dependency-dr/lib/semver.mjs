// SemVer 2 versions, which is what both Hex and npm publish:
// MAJOR.MINOR.PATCH[-pre][+build].

const RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

// Null for anything else, like "1.2" or a dist-tag.
export function parse(version) {
  const m = RE.exec(String(version ?? "").trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".") : [] };
}

const sign = (n) => (n < 0 ? -1 : n > 0 ? 1 : 0);

function comparePre(a, b) {
  // A release comes after its pre-releases.
  if (!a.length || !b.length) return sign(b.length - a.length);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const na = /^\d+$/.test(a[i]);
    const nb = /^\d+$/.test(b[i]);
    if (na && nb && Number(a[i]) !== Number(b[i])) return sign(Number(a[i]) - Number(b[i]));
    if (na !== nb) return na ? -1 : 1;
    if (!na && a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// -1, 0 or 1. Both have to parse.
export function compare(a, b) {
  const x = typeof a === "string" ? parse(a) : a;
  const y = typeof b === "string" ? parse(b) : b;
  if (!x || !y) throw new Error(`can't compare ${JSON.stringify(a)} with ${JSON.stringify(b)}: not a version`);
  return sign(x.major - y.major) || sign(x.minor - y.minor) || sign(x.patch - y.patch) || comparePre(x.pre, y.pre);
}

export const stable = (version) => parse(version)?.pre.length === 0;
