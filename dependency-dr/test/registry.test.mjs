import { test } from "node:test";
import assert from "node:assert/strict";
import { hexClient, http, npmClient } from "../lib/registry.mjs";
import { pickTarget } from "../lib/candidates.mjs";
import { signals } from "../lib/signals.mjs";

// A fetch that answers from a table of URL → [status, body, headers].
function stub(table) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const next = table[url];
    const [status, body, headers = {}] = Array.isArray(next?.[0]) ? next.shift() : (next ?? [404, {}]);
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    return new Response(bytes, { status, headers });
  };
  return { fetch, calls };
}

test("retries a rate-limited request after the wait the registry asks for", async () => {
  const s = stub({ "https://x/a": [[429, {}, { "retry-after": "7" }], [503, {}], [200, { ok: true }]] });
  const waits = [];
  const h = http({ fetch: s.fetch, sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(await h.json("https://x/a"), { ok: true });
  assert.deepEqual(waits, [7000, 2000]);
  assert.equal(s.calls[0].init.headers["user-agent"], "dependency-dr");
});

test("a missing package is null, and any other failure throws without the body", async () => {
  const s = stub({ "https://x/b": [500, "secret detail"] });
  const h = http({ fetch: s.fetch, sleep: async () => {}, retries: 1 });
  assert.equal(await h.json("https://x/missing"), null);
  await assert.rejects(h.json("https://x/b"), (e) => /500/.test(e.message) && !e.message.includes("secret"));
});

test("refuses a download bigger than the limit", async () => {
  const s = stub({ "https://x/big": [200, Buffer.alloc(2000)] });
  const h = http({ fetch: s.fetch });
  await assert.rejects(h.bytes("https://x/big", { maxBytes: 1000 }), /bigger than 1000 bytes/);
  assert.equal((await h.bytes("https://x/big", { maxBytes: 5000 })).length, 2000);
});

const HEX_PACKAGE = {
  name: "plug_crypto",
  meta: { links: { Docs: "https://hexdocs.pm/plug_crypto", GitHub: "https://github.com/elixir-plug/plug_crypto" } },
  releases: [
    { version: "2.2.1", inserted_at: "2026-10-23T09:48:03.934659Z" },
    { version: "2.2.0", inserted_at: "2026-07-24T10:46:10.019987Z" },
    { version: "1.1.1", inserted_at: "2020-01-01T00:00:00Z" },
  ],
  retirements: { "1.1.1": { message: "Wrong default", reason: "invalid" } },
};
const HEX_RELEASE = {
  version: "2.2.1",
  checksum: "4417CCBD",
  inserted_at: "2026-10-23T09:48:03.934659Z",
  retirement: null,
  oidc_claims: null,
  publisher: { username: "josevalim", email: "x@example.com" },
  meta: { build_tools: ["mix"] },
  requirements: { mime: { app: "mime", optional: false, requirement: "~> 2.0" }, castore: { app: "castore", optional: true, requirement: "~> 1.0" }, d: { app: "d_app", optional: false, requirement: "~> 1.0" } },
};

test("reads a Hex package and a release", async () => {
  const s = stub({ "https://hex.pm/api/packages/plug_crypto": [200, HEX_PACKAGE], "https://hex.pm/api/packages/plug_crypto/releases/2.2.1": [200, HEX_RELEASE] });
  const hex = hexClient({ http: http({ fetch: s.fetch }) });
  const p = await hex.package("plug_crypto");
  assert.equal(p.sourceUrl, "https://github.com/elixir-plug/plug_crypto");
  assert.deepEqual(p.releases[2], { version: "1.1.1", publishedAt: "2020-01-01T00:00:00Z", retired: true });
  assert.deepEqual(await hex.release("plug_crypto", "2.2.1"), {
    version: "2.2.1",
    publishedAt: "2026-10-23T09:48:03.934659Z",
    checksum: "4417ccbd",
    publisher: "josevalim",
    trusted: false,
    provenance: false,
    installScripts: {},
    retired: null,
    requires: ["d_app", "mime"],
  });
  assert.equal(hex.tarball("plug_crypto", "2.2.1"), "https://repo.hex.pm/tarballs/plug_crypto-2.2.1.tar");
  assert.equal(await hex.package("nope"), null);
  await assert.rejects(hex.package("../users/me"), /isn't a Hex package name/);
});

const PACKUMENT = {
  name: "@scope/pkg",
  "dist-tags": { latest: "1.1.0", next: "2.0.0" },
  repository: { type: "git", url: "git+https://github.com/scope/pkg.git" },
  time: { created: "2020-01-01T00:00:00Z", "1.0.0": "2020-01-01T00:00:00Z", "1.1.0": "2026-01-01T00:00:00Z", "2.0.0": "2026-02-01T00:00:00Z" },
  versions: {
    "1.0.0": { version: "1.0.0", _npmUser: { name: "alice" }, dist: { integrity: "sha512-a", tarball: "https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz" }, scripts: { test: "x", postinstall: "node i.js" } },
    "1.1.0": {
      version: "1.1.0",
      _npmUser: { name: "GitHub Actions", trustedPublisher: { id: "github" } },
      dist: { integrity: "sha512-b", attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } },
      deprecated: "use 2.x",
    },
    "2.0.0": { version: "2.0.0", _npmUser: { name: "alice" }, dist: { integrity: "sha512-c" } },
  },
};

test("reads an npm packument", async () => {
  const s = stub({ "https://registry.npmjs.org/@scope%2fpkg": [200, PACKUMENT] });
  const npm = npmClient({ http: http({ fetch: s.fetch }) });
  const p = await npm.packument("@scope/pkg");
  assert.equal(p.latest, "1.1.0");
  assert.equal(p.sourceUrl, "git+https://github.com/scope/pkg.git");
  assert.deepEqual(p.versions.get("1.0.0"), {
    version: "1.0.0",
    publishedAt: "2020-01-01T00:00:00Z",
    checksum: "sha512-a",
    publisher: "alice",
    trusted: false,
    provenance: false,
    installScripts: { postinstall: "node i.js" },
    retired: null,
  });
  const v = p.versions.get("1.1.0");
  assert.deepEqual([v.trusted, v.provenance, v.retired], [true, true, "use 2.x"]);
  assert.deepEqual(p.releases.map((r) => [r.version, r.retired]), [["1.0.0", false], ["1.1.0", true], ["2.0.0", false]]);
  await assert.rejects(npm.packument("../-/user"), /isn't an npm package name/);
});

const day = (n) => new Date(Date.UTC(2026, 0, n)).toISOString();
const releases = (...rows) => rows.map(([version, publishedAt, retired = false]) => ({ version, publishedAt, retired }));

test("the target is the newest stable release that's old enough", () => {
  const r = releases(["1.0.0", day(1)], ["1.1.0", day(5)], ["1.2.0", day(9)], ["2.0.0-rc.1", day(6)], ["0.9.0", day(8)]);
  assert.deepEqual(pickTarget({ current: "1.0.0", releases: r, cutoff: new Date(day(7)) }), { target: "1.1.0", waiting: "1.2.0" });
  assert.deepEqual(pickTarget({ current: "1.0.0", releases: r, cutoff: new Date(day(20)) }), { target: "1.2.0", waiting: null });
  assert.deepEqual(pickTarget({ current: "1.2.0", releases: r, cutoff: new Date(day(20)) }), { target: null, waiting: null });
});

test("skips retired releases, releases past npm's latest tag, and versions that aren't versions", () => {
  const r = releases(["1.1.0", day(2)], ["1.2.0", day(3), true], ["3.0.0", day(4)], ["latest", day(4)]);
  assert.deepEqual(pickTarget({ current: "1.0.0", releases: r, cutoff: new Date(day(20)), latest: "1.2.0" }), { target: "1.1.0", waiting: null });
});

test("stays on pre-releases only when it's already on one", () => {
  const r = releases(["2.0.0-rc.2", day(2)], ["1.5.0", day(2)]);
  assert.equal(pickTarget({ current: "2.0.0-rc.1", releases: r, cutoff: new Date(day(20)) }).target, "2.0.0-rc.2");
  assert.equal(pickTarget({ current: "1.0.0", releases: r, cutoff: new Date(day(20)) }).target, "1.5.0");
  assert.equal(pickTarget({ current: "main", releases: r, cutoff: new Date(day(20)) }).target, null);
});

const rel = (over = {}) => ({ version: "1.0.0", publishedAt: day(1), checksum: "aa", publisher: "alice", trusted: false, provenance: false, installScripts: {}, retired: null, ...over });
const codes = (unit) => signals(unit).map((s) => `${s.level}:${s.code}`);

test("an ordinary update raises nothing", () => {
  assert.deepEqual(codes({ name: "x", lock: { checksum: "bb" }, from: rel(), to: rel({ version: "1.1.0", checksum: "bb" }) }), []);
});

test("blocks on a checksum the registry doesn't list, a new install script, and lost provenance", () => {
  assert.deepEqual(codes({ name: "x", lock: { checksum: "zz" }, from: rel(), to: rel({ checksum: "bb" }) }), ["block:checksum-mismatch"]);
  assert.deepEqual(codes({ name: "x", lock: { checksum: "bb" }, from: rel(), to: rel({ checksum: "bb", installScripts: { postinstall: "node x.js" } }) }), ["block:install-script-added"]);
  assert.deepEqual(codes({ name: "x", lock: { checksum: "bb" }, from: rel({ provenance: true, trusted: true }), to: rel({ checksum: "bb" }) }), ["block:provenance-dropped", "block:trusted-publisher-dropped"]);
});

test("warns on a new publisher, a changed install script, a new package and a retired release", () => {
  assert.deepEqual(codes({ name: "x", lock: { checksum: "bb" }, from: rel(), to: rel({ checksum: "bb", publisher: "mallory" }) }), ["warn:publisher-changed"]);
  assert.deepEqual(
    codes({ name: "x", lock: { checksum: "bb" }, from: rel({ installScripts: { install: "a" } }), to: rel({ checksum: "bb", installScripts: { install: "b" } }) }),
    ["warn:install-script-changed"],
  );
  assert.deepEqual(codes({ name: "x", lock: { checksum: "bb" }, from: null, to: rel({ checksum: "bb", retired: "broken" }) }), ["warn:new-package", "warn:retired"]);
  assert.deepEqual(codes({ name: "x", lock: { checksum: "bb" }, from: null, to: rel({ checksum: "bb", installScripts: { install: "a" } }) }), ["block:install-script-added", "warn:new-package"]);
});

test("a Hex lock entry from before outer checksums has nothing to compare", () => {
  assert.deepEqual(codes({ name: "x", lock: { checksum: "" }, from: rel(), to: rel({ checksum: "bb" }) }), []);
});

test("every signal says which package and what happened, in a sentence", () => {
  const [s] = signals({ name: "left-pad", lock: { checksum: "bb" }, from: rel(), to: rel({ version: "1.1.0", checksum: "bb", publisher: "mallory" }) });
  assert.equal(s.package, "left-pad");
  assert.match(s.text, /left-pad 1\.1\.0 was published by `mallory`.*1\.0\.0.*`alice`/);
});
