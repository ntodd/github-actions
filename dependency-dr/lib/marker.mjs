// The hidden line at the end of every pull request and issue dependency-dr
// writes. It names the update and the digest of the lockfile changes that
// were reviewed, which is how the next run knows what it has already
// looked at.

const MARKER = /<!-- dependency-dr ecosystem=(\w+) dir=(\S+) name=(\S+) digest=([0-9a-f]{64}) -->/g;
export const ANY_MARKER = /<!--\s*dependency-dr(?:\s[^>]*)?-->/g;

export const marker = ({ ecosystem, directory, name, digest }) => `<!-- dependency-dr ecosystem=${ecosystem} dir=${encodeURIComponent(directory)} name=${encodeURIComponent(name)} digest=${digest} -->`;

// The last one: dependency-dr's always ends the body.
export function parseMarker(body) {
  const m = [...String(body ?? "").matchAll(MARKER)].at(-1);
  if (!m) return null;
  try {
    return { ecosystem: m[1], directory: decodeURIComponent(m[2]), name: decodeURIComponent(m[3]), digest: m[4] };
  } catch {
    return null;
  }
}

const slug = (s) => String(s).replace(/^@/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "x";

// dependency-dr/mix/jason at the repo's root, dependency-dr/npm-assets/esbuild under
// assets/. Flat below the second level, so no branch is a prefix of another.
export const branchPrefix = (ecosystem, directory) => `dependency-dr/${ecosystem}${directory === "." ? "" : `-${slug(directory)}`}/`;
export const branchFor = (ecosystem, directory, name) => branchPrefix(ecosystem, directory) + slug(name);
export const idFor = slug;
