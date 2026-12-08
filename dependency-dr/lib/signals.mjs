// What the registry's own records say about a release, checked without
// reading a line of the package. A block-level signal flags the update
// whatever Claude makes of the code: it's the part of the review a
// package can't talk its way past.

const LEVELS = ["block", "warn", "info"];

// `unit` is { name, lock: { checksum }, from, to }, with `from` and `to`
// the registry's releases (`from` null for a package the lock didn't
// have). Returns [{ level, code, package, text }], blocks first.
export function signals({ name, lock, from, to }) {
  const out = [];
  const add = (level, code, text) => out.push({ level, code, package: name, text });
  const at = `${name} ${to.version}`;

  if (lock.checksum && to.checksum && lock.checksum !== to.checksum) {
    add("block", "checksum-mismatch", `The lockfile's checksum for ${at} isn't the one the registry lists for that release.`);
  }

  for (const [script, command] of Object.entries(to.installScripts ?? {})) {
    const before = from?.installScripts?.[script];
    if (before === undefined) add("block", "install-script-added", `${at} adds a \`${script}\` script, which runs on install: \`${command}\`.`);
    else if (before !== command) add("warn", "install-script-changed", `${at} changes its \`${script}\` script from \`${before}\` to \`${command}\`.`);
  }

  if (from?.provenance && !to.provenance) {
    add("block", "provenance-dropped", `${name} ${from.version} had a provenance attestation tying it to a source commit. ${to.version} has none.`);
  }
  if (from?.trusted && !to.trusted) {
    add("block", "trusted-publisher-dropped", `${name} ${from.version} was published from CI with a trusted publisher. ${to.version} was published with ${to.publisher ? `\`${to.publisher}\`'s` : "someone's"} own credentials.`);
  } else if (from && from.publisher && to.publisher && from.publisher !== to.publisher && !to.trusted) {
    add("warn", "publisher-changed", `${at} was published by \`${to.publisher}\`. ${from.version} was published by \`${from.publisher}\`.`);
  }

  if (!from) add("warn", "new-package", `${at} is new to the lockfile, so all of it is new code.`);
  if (to.retired) add("warn", "retired", `${at} is retired or deprecated: ${to.retired}`);

  return out.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

export const blocks = (list) => list.filter((s) => s.level === "block");
