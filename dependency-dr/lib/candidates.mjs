// Picks the version to update a dependency to.

import { compare, parse, stable } from "./semver.mjs";

// `releases` is [{ version, publishedAt, retired }], `cutoff` the newest
// publish date allowed, and `latest` npm's latest dist-tag, which newer
// versions on other tags don't pass. Returns the target, and the newest
// release that would be one if it were older, both null when there's none.
export function pickTarget({ current, releases, cutoff, latest = "" }) {
  const none = { target: null, waiting: null };
  if (!parse(current)) return none;
  const newer = releases
    .filter((r) => parse(r.version) && !r.retired && compare(r.version, current) > 0)
    .filter((r) => stable(r.version) || !stable(current))
    .filter((r) => !parse(latest) || compare(r.version, latest) <= 0)
    .sort((a, b) => compare(b.version, a.version));
  const old = newer.find((r) => r.publishedAt && new Date(r.publishedAt) <= cutoff);
  const waiting = newer[0] && newer[0] !== old ? newer[0].version : null;
  return { target: old?.version ?? null, waiting };
}
